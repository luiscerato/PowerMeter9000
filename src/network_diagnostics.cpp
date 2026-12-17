#include "network_diagnostics.h"
#include "diagnostic_logger.h"
#include "heap_recovery_policy.h"
#include "memory_diagnostics.h"
#include "mqtt_recovery_policy.h"
#include "storage/storage_manager.h"
#include "wifiUtils.h"
#include <Preferences.h>
#include <WiFi.h>
#include <WiFiClient.h>
#include <atomic>
#include <stdio.h>
#include <esp_attr.h>
#include <esp_heap_caps.h>
#include <esp_system.h>

extern StorageManager storageManager;

namespace {
constexpr uint32_t firstProbeDelayMs = 20000;
constexpr uint32_t probeIntervalMs = 60000;
constexpr uint32_t healthyLogIntervalMs = 3600000;
constexpr uint32_t tcpSummaryIntervalMs = 60000;
constexpr uint32_t tcpUrgentIntervalMs = 10000;
constexpr uint32_t probeRetryDelayMs = 10000;
constexpr size_t probeStackBytes = 4096;
constexpr uint32_t probeMemoryMargin = 24 * 1024;
constexpr uint8_t urgentDiscardCount = 3;

std::atomic<uint32_t> coalescedPolls{0};
std::atomic<uint32_t> discardedPolls{0};
std::atomic<uint32_t> tcpErrors{0};
std::atomic<int8_t> lastTcpError{0};
std::atomic<uint8_t> peakQueueDepth{0};
std::atomic<bool> probeRunning{false};
std::atomic<uint32_t> queueWaiters{0};
uint32_t queueBlockedSinceMs = 0;
bool queueBlockReported = false;
bool serverAvailable = false;
bool probeHasRun = false;
uint32_t serverStartedMs = 0;
uint32_t lastProbeMs = 0;
uint32_t lastProbeAttemptMs = 0;
uint32_t lastDeferredLogMs = 0;
bool probeRequested = false;
std::atomic<bool> probeFailed{false};
std::atomic<uint8_t> failures{0}, successes{0};
std::atomic<bool> otaActive{false};
uint32_t lastTcpSummaryMs = 0;
uint32_t lastHealthyLogMs = 0;
uint32_t recoveryStartedMs = 0;
enum class recoveryReason : uint32_t { none, http, mqtt, heap };
recoveryReason preparingReason = recoveryReason::none;
bool historyFlushed = false;
constexpr uint32_t recoveryMagic = 0x504D5744;
RTC_NOINIT_ATTR uint32_t recoveryTag;
RTC_NOINIT_ATTR uint32_t recoveryAttempts;
RTC_NOINIT_ATTR uint32_t recoveryPending;
RTC_NOINIT_ATTR uint32_t mqttRecoveryAttempted;
RTC_NOINIT_ATTR uint32_t heapRecoveryAttempted, restartHeapFree, restartHeapLargest;
std::atomic<bool> mqttRecoveryEnabled{true};
bool quietBoot = false;
mqttRecoveryPolicy mqttRecovery;
heapRecoveryPolicy heapRecovery;
constexpr uint32_t watchedHeapCaps = MALLOC_CAP_INTERNAL | MALLOC_CAP_DEFAULT;
uint32_t lastHeapSampleMs = 0;
bool heapFailed = false;
multi_heap_info_t heapSnapshot{};

// Conserva la mayor profundidad de cola hasta el siguiente resumen; queueDepth es la lectura actual.
void recordQueueDepth(uint8_t queueDepth)
{
	uint8_t peak = peakQueueDepth.load(std::memory_order_relaxed);
	while (queueDepth > peak && !peakQueueDepth.compare_exchange_weak(peak, queueDepth,
		std::memory_order_relaxed, std::memory_order_relaxed)) {}
}

// Lee la primera linea HTTP; client es la conexion, line/capacity definen el buffer y timeoutMs limita la espera.
bool readHttpStatusLine(WiFiClient& client, char* line, size_t capacity, uint32_t timeoutMs)
{
	if (!line || capacity < 2) return false;
	const uint32_t startedMs = millis();
	size_t length = 0;
	while (uint32_t(millis() - startedMs) < timeoutMs) {
		while (client.available()) {
			const int value = client.read();
			if (value < 0) break;
			if (value == '\n') { line[length] = '\0'; return length != 0; }
			if (value != '\r') {
				if (length + 1 >= capacity) { line[length] = '\0'; return false; }
				line[length++] = char(value);
			}
		}
		if (!client.connected()) break;
		vTaskDelay(pdMS_TO_TICKS(5));
	}
	line[length] = '\0';
	return false;
}

// Consulta /ping en la IP local con timeouts acotados; no recibe parametros.
void runLocalHttpProbe()
{
	const uint32_t startedMs = millis();
	IPAddress address = WiFi.localIP();
	if (address == IPAddress(0, 0, 0, 0)) address = WiFi.softAPIP();
	const bool connected = address != IPAddress(0, 0, 0, 0);
	const char* failure = connected ? "connect_timeout" : "no_local_ip";
	uint16_t statusCode = 0;
	char statusLine[64] = {};
	WiFiClient client;

	if (connected && client.connect(address, 80, 1000)) {
		client.setNoDelay(true);
		char request[96];
		const int requestLength = snprintf(request, sizeof(request),
			"GET /ping HTTP/1.0\r\nHost: %u.%u.%u.%u\r\nConnection: close\r\n\r\n",
			address[0], address[1], address[2], address[3]);
		if (requestLength > 0 && size_t(requestLength) < sizeof(request) &&
			client.write(reinterpret_cast<const uint8_t*>(request), size_t(requestLength)) == size_t(requestLength)) {
			failure = "response_timeout";
			if (readHttpStatusLine(client, statusLine, sizeof(statusLine), 1000)) {
				if (sscanf(statusLine, "HTTP/%*s %hu", &statusCode) == 1)
					failure = statusCode == 200 ? nullptr : "http_status";
				else failure = "bad_status_line";
			}
		}
		else failure = "send_failed";
	}
	client.stop();
	const bool wasFailed = probeFailed.exchange(failure != nullptr);
	if (failure) {
		successes = 0;
		if (connected && WiFi.status() == WL_CONNECTED && !otaActive)
			failures = min<unsigned>(uint8_t(failures) + 1U, 255U);
		else failures = 0;
	} else {
		failures = 0;
		successes = min<unsigned>(uint8_t(successes) + 1U, 2U);
	}
	const uint32_t elapsedMs = millis() - startedMs;
	if (failure) {
		DIAG_WARN(DiagnosticModule::health, "Autoprueba HTTP local fallo=%s ms=%lu ip=%u.%u.%u.%u",
			failure, static_cast<unsigned long>(elapsedMs), address[0], address[1], address[2], address[3]);
	}
	else if (wasFailed || !lastHealthyLogMs || millis() - lastHealthyLogMs >= healthyLogIntervalMs) {
		lastHealthyLogMs = millis();
		DIAG_INFO(DiagnosticModule::health, "Autoprueba HTTP local OK status=%u ms=%lu ip=%u.%u.%u.%u",
			statusCode, static_cast<unsigned long>(elapsedMs), address[0], address[1], address[2], address[3]);
	}
}

// Ejecuta la prueba fuera del loop principal y libera su pila al terminar; parameter no se usa.
void localProbeTask(void* parameter)
{
	(void)parameter;
	runLocalHttpProbe();
	probeRunning.store(false, std::memory_order_release);
	vTaskDelete(nullptr);
}

// Mide el heap interno cada 5 s tras el arranque; now es uptime.
void pollHeapRecovery(uint32_t now)
{
	if (now - lastHeapSampleMs < 5000U || (!lastHeapSampleMs && now < 60000U)) return;
	lastHeapSampleMs = now;
	heap_caps_get_info(&heapSnapshot, watchedHeapCaps);
	heapFailed = heapRecovery.update(now, heapSnapshot.largest_free_block, heapRecoveryAttempted);
}

// Prioriza la memoria y atiende HTTP/MQTT sin interrumpir OTA, WebFS ni formatos; now es uptime.
void pollNetworkRecovery(uint32_t now)
{
	if (successes >= 2) recoveryAttempts = 0;
	const bool wifiReady = WiFi.status() == WL_CONNECTED;
	const bool enabled = mqttRecoveryEnabled.load();
	if (!enabled) mqttRecoveryAttempted = 0;
	const bool mqttFailed = mqttRecovery.update(now, enabled && mqttServiceEnabled() && wifiReady,
		mqtt.connected(), mqttRecoveryAttempted);
	const bool httpFailed = serverAvailable && wifiReady && failures >= 5 && recoveryAttempts < 2 &&
		now - serverStartedMs >= 300000U;
	const recoveryReason reason = otaActive ? recoveryReason::none :
		heapFailed ? recoveryReason::heap : httpFailed ? recoveryReason::http :
		mqttFailed ? recoveryReason::mqtt : recoveryReason::none;
	if (preparingReason != recoveryReason::none && preparingReason != reason) {
		preparingReason = recoveryReason::none;
		storageManager.releaseNetworkRecovery();
	}
	if (reason == recoveryReason::none) return;
	if (preparingReason == recoveryReason::none) {
		if (!storageManager.reserveNetworkRecovery()) return;
		preparingReason = reason;
		historyFlushed = false;
		recoveryStartedMs = now;
		if (reason == recoveryReason::heap)
			DIAG_WARN(DiagnosticModule::health, "Recuperacion heap: critico 30 s, libre=%u mayor=%u bytes; preparando reinicio",
				unsigned(heapSnapshot.total_free_bytes), unsigned(heapSnapshot.largest_free_block));
		else if (reason == recoveryReason::mqtt)
			DIAG_WARN(DiagnosticModule::health, "Recuperacion MQTT: 10 min sin broker con Wi-Fi, preparando reinicio");
		else
			DIAG_WARN(DiagnosticModule::health, "Recuperacion web: %u fallas de /ping local, preparando reinicio",
				unsigned(failures.load()));
	}
	HistoryStoreMetrics history;
	if (storageManager.isReady()) {
		if (!historyFlushed) historyFlushed = storageManager.history().flush();
		storageManager.history().getMetrics(history);
	} else historyFlushed = true;
	if ((!historyFlushed || history.writePending) && now - recoveryStartedMs < 5000U) return;
	if (otaActive || (reason != recoveryReason::heap && WiFi.status() != WL_CONNECTED)) return;
	if (reason == recoveryReason::mqtt && (mqtt.connected() || !mqttRecoveryEnabled.load())) return;
	if (reason == recoveryReason::heap) {
		multi_heap_info_t info;
		heap_caps_get_info(&info, watchedHeapCaps);
		if (info.largest_free_block >= heapRecoveryPolicy::minBlockBytes) {
			heapFailed = heapRecovery.update(now, info.largest_free_block, heapRecoveryAttempted);
			return;
		}
		restartHeapFree = info.total_free_bytes;
		restartHeapLargest = info.largest_free_block;
		heapRecoveryAttempted = 1;
	}
	recoveryTag = recoveryMagic;
	if (reason == recoveryReason::mqtt) mqttRecoveryAttempted = 1;
	if (reason == recoveryReason::http) ++recoveryAttempts;
	recoveryPending = static_cast<uint32_t>(reason);
	ESP.restart();
}
}

// Cuenta productores esperando espacio TCP; entering indica entrada o salida de la espera.
extern "C" void meterAsyncTcpQueueWait(bool entering)
{
	if (entering) queueWaiters.fetch_add(1, std::memory_order_relaxed);
	else queueWaiters.fetch_sub(1, std::memory_order_relaxed);
}

// Carga la preferencia y valida el motivo de arranque antes de que FAST monte; sin parametros.
void networkDiagnosticsBoot()
{
	Preferences options;
	if (options.begin("net-recovery", true))
		mqttRecoveryEnabled = options.getBool("mqtt-restart", true);
	if (esp_reset_reason() != ESP_RST_SW || recoveryTag != recoveryMagic) {
		recoveryTag = recoveryMagic;
		recoveryAttempts = 0;
		recoveryPending = 0;
		mqttRecoveryAttempted = 0;
		heapRecoveryAttempted = 0;
	}
	const auto reason = static_cast<recoveryReason>(recoveryPending);
	quietBoot = reason == recoveryReason::mqtt || reason == recoveryReason::heap;
	if (reason == recoveryReason::heap)
		DIAG_WARN(DiagnosticModule::health, "Arranque tras recuperacion heap interno: libre=%u mayor=%u bytes; sin FAST de arranque",
			unsigned(restartHeapFree), unsigned(restartHeapLargest));
	else if (reason == recoveryReason::mqtt)
		DIAG_WARN(DiagnosticModule::health, "Arranque tras reinicio automatico por falta de MQTT; FAST de arranque omitido");
	else if (reason == recoveryReason::http)
		DIAG_WARN(DiagnosticModule::health, "Arranque tras recuperacion HTTP automatica, intento=%lu",
			static_cast<unsigned long>(recoveryAttempts));
	recoveryPending = 0;
}

// Consume la marca solo en el primer montaje FAST de este arranque; sin parametros.
bool networkDiagnosticsConsumeQuietBoot()
{
	const bool skip = quietBoot;
	quietBoot = false;
	return skip;
}

// Devuelve la preferencia aplicada, sin parametros.
bool networkDiagnosticsMqttRecoveryEnabled() { return mqttRecoveryEnabled.load(); }

// Persiste enabled sin alterar Wi-Fi ni MQTT; serializa las escrituras concurrentes.
bool networkDiagnosticsSetMqttRecovery(bool enabled)
{
	networkSettingsGuard guard;
	if (!guard.locked) return false;
	if (mqttRecoveryEnabled.load() == enabled) return true;
	Preferences options;
	if (!options.begin("net-recovery", false) || options.putBool("mqtt-restart", enabled) != 1) return false;
	mqttRecoveryEnabled = enabled;
	return true;
}

// Marca el inicio del intervalo para la primera prueba; no recibe parametros.
void networkDiagnosticsStart()
{
	if (serverAvailable) return;
	serverAvailable = true;
	serverStartedMs = millis();
	lastTcpSummaryMs = serverStartedMs;
}

void networkDiagnosticsSetOtaActive(bool active) { otaActive = active; }

bool networkDiagnosticsPreparingRestart() { return preparingReason != recoveryReason::none; }

// Cuenta una coalescencia sin formatear ni escribir desde la tarea AsyncTCP.
extern "C" void meterAsyncTcpPollCoalesced(uint8_t queueDepth)
{
	coalescedPolls.fetch_add(1, std::memory_order_relaxed);
	recordQueueDepth(queueDepth);
}

// Cuenta un descarte de poll sin formatear ni escribir desde la tarea AsyncTCP.
extern "C" void meterAsyncTcpPollDiscarded(uint8_t queueDepth)
{
	discardedPolls.fetch_add(1, std::memory_order_relaxed);
	recordQueueDepth(queueDepth);
}

// Cuenta errores lwIP para resumirlos desde el loop; errorCode conserva el ultimo codigo recibido.
extern "C" void meterAsyncTcpError(int8_t errorCode)
{
	tcpErrors.fetch_add(1, std::memory_order_relaxed);
	lastTcpError.store(errorCode, std::memory_order_relaxed);
}

// Emite resumen TCP y lanza la autoprueba HTTP cada minuto.
void networkDiagnosticsPoll()
{
	const uint32_t now = millis();
	if (WiFi.status() != WL_CONNECTED) failures = 0;
	pollHeapRecovery(now);
	pollNetworkRecovery(now);
	if (!serverAvailable) return;
	if (queueWaiters.load(std::memory_order_relaxed)) {
		if (!queueBlockedSinceMs) queueBlockedSinceMs = now;
		const uint32_t blockedMs = now - queueBlockedSinceMs;
		if (blockedMs >= 60000U && !queueBlockReported) {
			queueBlockReported = true;
			DIAG_WARN(DiagnosticModule::tcp, "Cola AsyncTCP bloqueada mas de 60s");
		}
		if (blockedMs >= 60000U) probeRequested = true;
	} else {
		queueBlockedSinceMs = 0;
		queueBlockReported = false;
	}
	const uint32_t discarded = discardedPolls.load(std::memory_order_relaxed);
	const uint32_t errors = tcpErrors.load(std::memory_order_relaxed);
	const uint32_t summaryAge = now - lastTcpSummaryMs;
	const bool urgentTcpIssue = discarded >= urgentDiscardCount || errors >= 3;
	if (summaryAge >= tcpSummaryIntervalMs || (urgentTcpIssue && summaryAge >= tcpUrgentIntervalMs)) {
		lastTcpSummaryMs = now;
		const uint32_t coalescedSummary = coalescedPolls.exchange(0, std::memory_order_relaxed);
		const uint32_t discardedSummary = discardedPolls.exchange(0, std::memory_order_relaxed);
		const uint32_t errorSummary = tcpErrors.exchange(0, std::memory_order_relaxed);
		const int8_t lastError = lastTcpError.exchange(0, std::memory_order_relaxed);
		const uint8_t peak = peakQueueDepth.exchange(0, std::memory_order_relaxed);
		if (errorSummary >= 3 || discardedSummary >= urgentDiscardCount) probeRequested = true;
		if (coalescedSummary || discardedSummary || errorSummary)
			DIAG_WARN(DiagnosticModule::tcp, "AsyncTCP errores=%lu ultimo_err=%d coalescidos=%lu descartados=%lu pico=%u",
				static_cast<unsigned long>(errorSummary), int(lastError), static_cast<unsigned long>(coalescedSummary),
				static_cast<unsigned long>(discardedSummary), unsigned(peak));
	}

	const bool firstProbeDue = !probeHasRun && uint32_t(now - serverStartedMs) >= firstProbeDelayMs;
	const bool periodicProbeDue = probeHasRun && uint32_t(now - lastProbeMs) >= probeIntervalMs;
	const bool incidentDue = (probeRequested || probeFailed.load(std::memory_order_relaxed)) &&
		uint32_t(now - lastProbeMs) >= 60000;
	if (otaActive || (!firstProbeDue && !periodicProbeDue && !incidentDue) ||
		uint32_t(now - lastProbeAttemptMs) < probeRetryDelayMs || probeRunning.load()) return;
	lastProbeAttemptMs = now;
	if (!memoryHasRoom(probeStackBytes, probeMemoryMargin)) {
		if (!lastDeferredLogMs || uint32_t(now - lastDeferredLogMs) >= 300000) {
			lastDeferredLogMs = now;
			DIAG_WARN(DiagnosticModule::health, "HTTP omitido por RAM: libre=%u bloque=%u",
				unsigned(ESP.getFreeHeap()), unsigned(ESP.getMaxAllocHeap()));
		}
		return;
	}
	if (probeRunning.exchange(true, std::memory_order_acq_rel)) return;
	if (xTaskCreate(localProbeTask, "localHttpProbe", probeStackBytes, nullptr, 1, nullptr) != pdPASS) {
		probeRunning.store(false, std::memory_order_release);
		DIAG_WARN(DiagnosticModule::health, "No se pudo crear la tarea de autoprueba HTTP");
		return;
	}
	probeHasRun = true;
	probeRequested = false;
	lastProbeMs = now;
}
