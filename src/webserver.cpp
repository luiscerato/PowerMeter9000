#include "Arduino.h"
#include "ESPAsyncWebServer.h"
#include "esp_system.h"
#include <esp_heap_caps.h>
#include <atomic>
#include "memory_diagnostics.h"
#include "Preferences.h"
#include "webserver.h"
#include "wifiUtils.h"
#include "network_diagnostics.h"
#include "web/data_read_channel.h"
#include "meter.h"
#include "meter_timing.h"
#include "cpu_usage.h"
#include "event_capture_config.h"
#include "bl0942/bl0942.h"
#include "manager_api.h"
#include "storage/winbond_spi_nand.h"
#include "storage/nand_benchmark.h"
#include "storage/storage_manager.h"
#include "diagnostic_logger.h"
#include "rtc_clock.h"
#include "boot_timing.h"
#include "storage/nand_read_session.h"
#include "storage/history_read_session.h"
#include "storage/diagnostic_read_session.h"
#include "storage/history_recorder.h"
#include "storage/recording_pause.h"
#include "web/webfs_http.h"
#include "web/consumption_http.h"
#include "storage/consumption_runtime.h"
#include "web/events_http.h"
#include "web/wave_catalog_http.h"
#include "event_settings.h"
#include "../base/json_writer.h"
#include <math.h>
#include <new>
#include <errno.h>
#include <stdlib.h>
#include <errno.h>
#include <string.h>


// Create AsyncWebServer object on port 80
AsyncWebServer server(80);
AsyncWebSocket scopeWS("/ws");
AsyncWebSocket remoteScreen("/screen");
extern WinbondSpiNand eventFlash;
extern bool flashDetected;
extern BL0942 bl0942;
extern StorageManager storageManager;
extern HistoryRecorder historyRecorder;
// Las descargas binarias comparten dos paginas; una segunda solicitud recibe ocupado.
static NandReadSession nandReadSession;

// Identifica el origen de un binario; wave elige particion, buffer/size reciben MAC y generacion.
static bool captureCacheIdentity(bool wave, char* buffer, size_t size)
{
	uint64_t fastEpoch = 0, waveEpoch = 0;
	const auto id = wave ? StoragePartitionId::waveEvents : StoragePartitionId::gridEvents;
	if (!storageManager.isReady() || storageManager.partition(id).isFormatting() ||
		!storageManager.getEventCacheEpochs(fastEpoch, waveEpoch)) return false;
	snprintf(buffer, size, "%012llx:%016llx", ESP.getEfuseMac() & 0xFFFFFFFFFFFFULL, wave ? waveEpoch : fastEpoch);
	return true;
}

// Vincula la respuesta con su generacion; response es el binario y wave indica su particion.
static void addCaptureCacheIdentity(AsyncWebServerResponse* response, bool wave)
{
	char identity[32];
	if (captureCacheIdentity(wave, identity, sizeof(identity))) response->addHeader("X-Capture-Identity", identity);
	response->addHeader("Access-Control-Expose-Headers", "X-Capture-Identity");
}
// Mantiene como maximo dos descargas activas: una visible y una auxiliar.
static constexpr uint8_t historyReadSessionCount = 1;

// Forma la identidad del historico desde RAM; buffer/size reciben MAC y generacion persistente.
static bool historyCacheIdentity(char* buffer, size_t size)
{
	uint64_t epoch = 0;
	if (!storageManager.isReady() || storageManager.partition(StoragePartitionId::history).isFormatting() ||
		!storageManager.getHistoryCacheEpoch(epoch)) return false;
	snprintf(buffer, size, "%012llx:%016llx", ESP.getEfuseMac() & 0xFFFFFFFFFFFFULL, epoch);
	return true;
}
static HistoryReadSession historyReadSessions[historyReadSessionCount];
static DiagnosticReadSession diagnosticReadSessions[2];
static StaticSemaphore_t diagnosticReadControl;
static SemaphoreHandle_t diagnosticReadMutex = nullptr;

// Convierte el estado de montaje NAND a un identificador JSON estable.
static const char* storageStateName(StorageState state)
{
	switch (state) {
	case StorageState::unformatted: return "unformatted";
	case StorageState::formatting: return "formatting";
	case StorageState::ready: return "ready";
	case StorageState::formatError: return "format_error";
	default: return "not_detected";
	}
}

// Agrega el estado de formato a json usando la capacidad de info y el avance de progress.
static void appendPartitionStatus(String& json, const NandPartitionInfo& info,
	const NandPartitionFormatProgress& progress)
{
	json += "{\"blocks\":";
	json += info.blockCount;
	json += ",\"usableBlocks\":";
	json += info.usableBlockCount;
	json += ",\"enabled\":";
	json += info.enabled ? "true" : "false";
	if (!progress.active && !progress.done) {
		json += "}";
		return;
	}
	json += ",\"format\":{\"active\":";
	json += progress.active ? "true" : "false";
	json += ",\"done\":";
	json += progress.done ? "true" : "false";
	json += ",\"success\":";
	json += progress.success ? "true" : "false";
	json += ",\"bytesDone\":";
	json += progress.bytesDone;
	json += ",\"bytesErased\":";
	json += progress.bytesErased;
	json += ",\"totalBytes\":";
	json += progress.totalBytes;
	json += ",\"blocksDone\":";
	json += progress.blocksDone;
	json += ",\"blocksTotal\":";
	json += progress.blocksTotal;
	json += ",\"failedBlocks\":";
	json += progress.failedBlocks;
	json += ",\"percent\":";
	json += progress.percent;
	json += "}}";
}

// Convierte el motivo de reinicio ESP en una etiqueta estable para diagnostico web.
static const char* resetReasonName(esp_reset_reason_t reason)
{
	switch (reason) {
	case ESP_RST_POWERON: return "power_on";
	case ESP_RST_EXT: return "external";
	case ESP_RST_SW: return "software";
	case ESP_RST_PANIC: return "panic";
	case ESP_RST_INT_WDT: return "interrupt_watchdog";
	case ESP_RST_TASK_WDT: return "task_watchdog";
	case ESP_RST_WDT: return "other_watchdog";
	case ESP_RST_DEEPSLEEP: return "deep_sleep";
	case ESP_RST_BROWNOUT: return "brownout";
	case ESP_RST_SDIO: return "sdio";
	default: return "unknown";
	}
}

// Convierte una operacion NAND al identificador estable publicado por el estado web.
static const char* nandOperationName(NandOperation operation)
{
	switch (operation) {
	case NandOperation::readPage: return "read";
	case NandOperation::programPage: return "program";
	case NandOperation::eraseBlock: return "erase";
	default: return "read_bad_block_marker";
	}
}

// Convierte un error NAND al identificador estable publicado por el estado web.
static const char* nandIoErrorName(NandIoError error)
{
	switch (error) {
	case NandIoError::none: return "none";
	case NandIoError::notRunning: return "not_running";
	case NandIoError::queueFull: return "queue_full";
	case NandIoError::invalidRequest: return "invalid_request";
	case NandIoError::timeout: return "timeout";
	case NandIoError::nandFailure: return "nand_failure";
	default: return "completion_queue_full";
	}
}

// Calcula bytes por segundo sin perder precision en el producto intermedio.
static uint32_t nandRateBytesPerSecond(uint64_t bytes, uint64_t elapsedUs)
{
	if (!elapsedUs) return 0;
	const uint64_t rate = (bytes * 1000000ULL) / elapsedUs;
	return rate > UINT32_MAX ? UINT32_MAX : uint32_t(rate);
}

// Lee un parametro decimal de 32 bits; request contiene la URL y name identifica el parametro.
static bool getUint32Parameter(AsyncWebServerRequest* request, const char* name, uint32_t& value, bool post = false)
{
	if (!request->hasParam(name, post)) return false;
	const String text = request->getParam(name, post)->value();
	char* end = nullptr;
	const unsigned long parsed = strtoul(text.c_str(), &end, 10);
	if (!end || end == text.c_str() || *end || parsed > UINT32_MAX) return false;
	value = uint32_t(parsed);
	return true;
}

// Agrega texto escapado como valor JSON; text y length definen el tramo original.
static void appendJsonString(String& json, const char* text, size_t length)
{
	static const char hex[] = "0123456789abcdef";
	json += '"';
	for (size_t index = 0; index < length; ++index) {
		const uint8_t value = uint8_t(text[index]);
		if (value == '"' || value == '\\') { json += '\\'; json += char(value); }
		else if (value == '\n') json += "\\n";
		else if (value == '\r') json += "\\r";
		else if (value == '\t') json += "\\t";
		else if (value < 0x20) {
			json += "\\u00";
			json += hex[value >> 4];
			json += hex[value & 0x0F];
		} else json += char(value);
	}
	json += '"';
}

// Devuelve una etiqueta corta para el nivel registrado; level identifica el enum.
static const char* diagnosticLevelName(uint8_t level)
{
	switch (DiagnosticLevel(level)) {
	case DiagnosticLevel::error: return "ERR";
	case DiagnosticLevel::warn: return "WRN";
	case DiagnosticLevel::info: return "INF";
	case DiagnosticLevel::verbose: return "VRB";
	case DiagnosticLevel::debug: return "DBG";
	default: return "OFF";
	}
}

// Rechaza subrutas no registradas; request es la solicitud y path la ruta exacta esperada.
static bool requireExactPath(AsyncWebServerRequest* request, const char* path)
{
	if (request->url() == path) return true;
	request->send(404, "application/json", "{\"error\":\"not_found\"}");
	return false;
}

// Lee name como entero decimal de 64 bits; request aporta el parametro y value recibe el resultado.
static bool getUint64Parameter(AsyncWebServerRequest* request, const char* name, uint64_t& value) {
    if (!request->hasParam(name)) return false;
    const String& text = request->getParam(name)->value();
    if (!text.length() || text[0] < '0' || text[0] > '9') return false;
    char* end = nullptr; errno = 0;
    const unsigned long long parsed = strtoull(text.c_str(), &end, 10);
    if (errno == ERANGE || !end || *end) return false;
    value = parsed; return true;
}

// Devuelve una sesion de descarga libre; las sesiones conservan buffers solo mientras transmiten.
static HistoryReadSession* findHistoryReadSession()
{
	for (HistoryReadSession& session : historyReadSessions) {
		if (session.isAvailable()) return &session;
	}
	return nullptr;
}

static constexpr uint8_t fastListMaxEntries = 8;

static constexpr size_t fastListJsonCapacity = 1280;

struct fastListJsonWriter {
	char* data;
	size_t capacity;
	size_t length = 0;
	bool valid = true;

	// Agrega texto sin exceder capacity; text es la cadena terminada en cero.
	void append(const char* text)
	{
		const size_t size = strlen(text);
		if (!valid || size >= capacity - length) { valid = false; return; }
		memcpy(data + length, text, size);
		length += size;
		data[length] = '\0';
	}

	// Agrega un entero sin signo; value es el numero que se serializa.
	void append(uint64_t value)
	{
		char number[21];
		snprintf(number, sizeof(number), "%llu", static_cast<unsigned long long>(value));
		append(number);
	}

	// Agrega bytes sin interpretarlos; data y size describen el bloque binario.
	void appendRaw(const void* data, size_t size)
	{
		if (!valid || size > capacity - length) { valid = false; return; }
		memcpy(this->data + length, data, size);
		length += size;
	}
};

// Convierte una cabecera Grid al resumen compacto usado por el visor web; writer recibe el JSON y entry la cabecera.
static void appendGridEventJson(fastListJsonWriter& writer, const GridEventIndexEntry& entry)
{
	const GridEventFormat::ListHeader& header = entry.header;
	const uint64_t changedAtTenthMs = uint64_t(header.unixSeconds) * 10000ULL + header.fraction100Us;
	const uint64_t previousAt = changedAtTenthMs >= uint64_t(header.previousStateDuration10Ms) * 100ULL ?
		(changedAtTenthMs - uint64_t(header.previousStateDuration10Ms) * 100ULL) / 10ULL : 0;
	const uint8_t subject = header.subjectAndStates & 0x07U;
	const uint8_t previous = header.subjectAndStates >> 3 & 0x07U;
	const uint8_t current = header.subjectAndStates >> 6 & 0x07U;
	const bool point = GridEventFormat::isPointEvent(header.subjectAndStates);
	const char* subjects[] = { "R", "S", "T", "N", "G" };
	const char* phaseStates[] = { "?", "N", "L", "H", "X", "C", "?", "?" };
	const char* gridStates[] = { "?", "N", "A", "O", "?", "?", "?", "?" };
	const char* const* states = subject == uint8_t(GridEventFormat::Subject::grid) ? gridStates : phaseStates;
	writer.append("{\"i\":");
	writer.append(header.eventId);
	writer.append(",\"y\":\"");
	writer.append(subject < 5 ? subjects[subject] : "?");
	writer.append("\",\"p\":\"");
	writer.append(states[previous]);
	writer.append("\",\"a\":");
	writer.append(previousAt);
	writer.append(",\"s\":\"");
	writer.append(states[current]);
	writer.append("\",\"t\":");
	writer.append(changedAtTenthMs / 10ULL);
	writer.append(".");
	writer.append(changedAtTenthMs % 10ULL);
	writer.append(",\"v\":[");
	writer.append(header.previousVoltage);
	writer.append(",");
	writer.append(header.currentVoltage);
	writer.append("]");
	if (!point && (header.subjectAndStates & 0x0400U)) writer.append(",\"c\":true");
	if (header.timeStatus & (GridEventFormat::startupPowerOn | GridEventFormat::startupBrownout | GridEventFormat::startupRecovered)) writer.append(",\"b\":1");
	if (point) {
		writer.append(",\"k\":");
		writer.append((header.subjectAndStates >> 10) & 31U);
		writer.append(",\"l\":");
		writer.append((header.subjectAndStates & 0x8000U) ? "true" : "false");
	}
	if (header.timeStatus & GridEventFormat::timestampEstimated) writer.append(",\"e\":1");
	writer.append("}");
}

struct FastListQuery {
	uint32_t from, to;
	uint8_t limit;
	bool last;
};

// Sin rango envia el indice; from/to seleccionan las capturas completas por ID.
static void streamGridEvents(AsyncWebServerRequest* request)
{
	dataReadGuard channel(request);
	if (!channel) return;
	uint32_t from = 0, to = 0;
	uint32_t headers = 68, waitMs = 100;
	if (request->hasParam("headers")) {
		if (request->params() != 2 || !getUint32Parameter(request, "headers", headers) ||
			!getUint32Parameter(request, "waitMs", waitMs) ||
			(headers != 32 && headers != 48 && headers != 68) || (waitMs != 25 && waitMs != 50 && waitMs != 100)) {
			request->send(400); return;
		}
	} else if (request->params() && (request->params() != 2 || !getUint32Parameter(request, "from", from) ||
		!getUint32Parameter(request, "to", to) || !from || from > to)) {
		request->send(400); return;
	}
	auto& partition = storageManager.partition(StoragePartitionId::gridEvents);
	if (!storageManager.isReady() || partition.isFormatting() || !memoryHasRoom(4096, 24 * 1024) ||
		!nandReadSession.begin(partition, 0, 0, 0, nullptr, &storageManager.gridEvents(), from, to, headers, waitMs)) {
		request->send(503, "application/json", "{\"reason\":\"grid_stream_busy\"}"); return;
	}
	const auto id = nandReadSession.getId();
	const auto fill = [id](uint8_t* dest, size_t length, size_t offset) {
		return nandReadSession.copyChunk(dest, length, offset, id);
	};
	auto* response = from ? request->beginChunkedResponse("application/octet-stream", fill) :
		request->beginResponse("application/octet-stream", nandReadSession.contentLength(), fill);
	if (!response) { nandReadSession.cancel(id); request->send(503); return; }
	retainDataRead();
	request->onDisconnect([id]() { nandReadSession.cancel(id); releaseDataRead(); });
	response->addHeader("Cache-Control", "no-store");
	addCaptureCacheIdentity(response, false);
	request->send(response);
}

using fastListBuilder = bool (*)(const FastListQuery&, fastListJsonWriter&);
static struct {
	std::atomic<bool> running{false};
	FastListQuery query{};
	fastListBuilder build = nullptr;
	char result[fastListJsonCapacity] = {};
	size_t resultLength = 0;
	uint32_t completedMs = 0;
	uint64_t epoch = 0;
	const char* contentType = "application/json";
	bool ok = false;
} fastListJob;

// Construye el listado fuera de AsyncTCP; parameter no se usa.
static void runFastListJob(void* parameter)
{
	(void)parameter;
	fastListJsonWriter writer;
	writer.data = fastListJob.result;
	writer.capacity = sizeof(fastListJob.result);
	fastListJob.resultLength = 0;
	fastListJob.ok = fastListJob.build(fastListJob.query, writer);
	fastListJob.resultLength = writer.length;
	fastListJob.completedMs = millis();
	fastListJob.running.store(false, std::memory_order_release);
	releaseDataRead();
	vTaskDelete(nullptr);
}

// Sirve o encola una consulta en el worker compartido; request, query, build y contentType describen respuesta.
static void serveFastList(AsyncWebServerRequest* request, FastListQuery query, fastListBuilder build,
	const char* contentType = "application/json")
{
	if (!fastListJob.running.load(std::memory_order_acquire)) {
		dataReadGuard channel(request);
		if (!channel) return;
		uint64_t epoch = 0, waveEpoch = 0;
		if (!storageManager.getEventCacheEpochs(epoch, waveEpoch) ||
			storageManager.partition(StoragePartitionId::gridEvents).isFormatting()) {
			request->send(503, "application/json", "{\"reason\":\"storage_unavailable\"}");
			return;
		}
		const auto& previous = fastListJob.query;
		const uint32_t age = millis() - fastListJob.completedMs;
		if (fastListJob.build == build && fastListJob.epoch == epoch && age < 2000 &&
			previous.from == query.from && previous.to == query.to &&
			previous.limit == query.limit && previous.last == query.last) {
			if (!fastListJob.ok) {
				fastListJob.build = nullptr;
				request->send(503, "application/json", "{\"reason\":\"fast_list_failed\"}");
				return;
			}
			const size_t resultLength = fastListJob.resultLength;
			auto* response = request->beginResponse(fastListJob.contentType, resultLength,
				[resultLength](uint8_t* buffer, size_t maxLength, size_t offset) -> size_t {
					if (offset >= resultLength) return 0;
					const size_t count = min(maxLength, resultLength - offset);
					memcpy(buffer, fastListJob.result + offset, count);
					return count;
				});
			fastListJob.build = nullptr;
			response->addHeader("Cache-Control", "no-store");
			retainDataRead();
			request->onDisconnect([]() { releaseDataRead(); });
			request->send(response);
			return;
		}
		if (!fastListJob.build || age >= 600 || fastListJob.epoch != epoch) {
			fastListJob.resultLength = 0;
			if (!memoryHasRoom(1536, 24 * 1024)) {
				request->send(503, "application/json", "{\"reason\":\"insufficient_memory\"}");
				return;
			}
			fastListJob.query = query;
			fastListJob.build = build;
			fastListJob.epoch = epoch;
			fastListJob.contentType = contentType;
			fastListJob.running.store(true, std::memory_order_relaxed);
			retainDataRead();
			if (xTaskCreate(runFastListJob, "fastList", 5120, nullptr, 1, nullptr) != pdPASS) {
				releaseDataRead();
				fastListJob.build = nullptr;
				fastListJob.running.store(false, std::memory_order_release);
				request->send(503, "application/json", "{\"reason\":\"fast_list_worker_unavailable\"}");
				return;
			}
		}
	}
	auto* response = request->beginResponse(202, "application/json", "{\"ready\":false}");
	response->addHeader("Cache-Control", "no-store");
	request->send(response);
}

enum class HistoryRangeStatus : uint8_t { ready, invalid, empty };

// Resuelve filtros last o from/to a un intervalo Unix concreto; request identifica la consulta recibida.
static HistoryRangeStatus resolveHistoryRange(AsyncWebServerRequest* request, uint32_t& fromTimestamp, uint32_t& toTimestamp)
{
	uint32_t lastSeconds = 0;
	const bool hasFrom = getUint32Parameter(request, "from", fromTimestamp);
	const bool hasTo = getUint32Parameter(request, "to", toTimestamp);
	const bool hasLast = getUint32Parameter(request, "last", lastSeconds);
	if (request->hasParam("from") && !hasFrom || request->hasParam("to") && !hasTo || request->hasParam("last") && !hasLast)
		return HistoryRangeStatus::invalid;
	if (hasLast && (hasFrom || hasTo || !lastSeconds)) return HistoryRangeStatus::invalid;
	if (hasLast || (!hasFrom && !hasTo)) {
		uint32_t oldestTimestamp = 0, newestTimestamp = 0;
		storageManager.history().getTimestampRange(oldestTimestamp, newestTimestamp);
		if (!newestTimestamp) return HistoryRangeStatus::empty;
		if (!hasLast) lastSeconds = 300;
		toTimestamp = newestTimestamp;
		fromTimestamp = toTimestamp > lastSeconds ? toTimestamp - lastSeconds : 0;
		return HistoryRangeStatus::ready;
	}
	return hasFrom && hasTo && fromTimestamp <= toTimestamp ? HistoryRangeStatus::ready : HistoryRangeStatus::invalid;
}

struct httpHistoryPlan {
	uint32_t from, to, last, pages, before;
	char identity[32] = {};
	HistoryReadPlan plan;
	HistoryReadPlanStatus status = HistoryReadPlanStatus::ioError;
	uint32_t completedMs = 0;
	uint8_t activePage[HistoryFormat::pageSize];

	// Retira la reserva del plan al destruirlo, incluso si se abandono la descarga.
	~httpHistoryPlan() { untrackAllocation(this); }
};

// Libera el plan cuya pagina activa conserva el lector; owner apunta al plan transferido.
static void releaseHttpHistoryPlan(void* owner)
{
	delete static_cast<httpHistoryPlan*>(owner);
}

static portMUX_TYPE historyPlanMux = portMUX_INITIALIZER_UNLOCKED;
static httpHistoryPlan* readyHistoryPlan = nullptr;
static std::atomic<bool> historyPlanRunning{false};

// Completa el plan de job fuera de AsyncTCP y publica el resultado sin conservar el request.
static void runHttpHistoryPlan(void* parameter)
{
	auto* job = static_cast<httpHistoryPlan*>(parameter);
	job->status = storageManager.history().buildReadPlan(job->from, job->to, job->plan,
		job->activePage, sizeof(job->activePage), job->pages, job->before);
	job->completedMs = millis();
	portENTER_CRITICAL(&historyPlanMux);
	readyHistoryPlan = job;
	portEXIT_CRITICAL(&historyPlanMux);
	historyPlanRunning = false;
	releaseDataRead();
	vTaskDelete(nullptr);
}

// Descarta un resultado abandonado despues del plazo; now es el reloj monotono.
static void expireHttpHistoryPlan(uint32_t now)
{
	httpHistoryPlan* expired = nullptr;
	portENTER_CRITICAL(&historyPlanMux);
	if (readyHistoryPlan && int32_t(now - readyHistoryPlan->completedMs) >= 15000) {
		expired = readyHistoryPlan;
		readyHistoryPlan = nullptr;
	}
	portEXIT_CRITICAL(&historyPlanMux);
	delete expired;
}

// Informa a request que debe volver a consultar el mismo rango, sin retener la conexion.
static void sendHistoryPlanPending(AsyncWebServerRequest* request)
{
	auto* response = request->beginResponse(202, "application/json", "{\"ready\":false,\"reason\":\"history_plan_pending\"}");
	response->addHeader("Cache-Control", "no-store");
	request->send(response);
}

// Toma el plan de from/to o lo encola; identity, pages y before fijan la generacion y el cursor.
static httpHistoryPlan* takeHttpHistoryPlan(AsyncWebServerRequest* request, uint32_t from, uint32_t to,
	const char* identity, uint32_t pages = 4096, uint32_t before = UINT32_MAX)
{
	uint32_t last = 0;
	if (!getUint32Parameter(request, "last", last) && !request->hasParam("from")) last = 300;
	const uint32_t now = millis();
	portENTER_CRITICAL(&historyPlanMux);
	auto* job = readyHistoryPlan;
	const bool matches = job && job->last == last && (last || (job->from == from && job->to == to)) &&
		job->pages == pages && job->before == before && !strcmp(job->identity, identity);
	const bool reserved = job && !matches && int32_t(now - job->completedMs) < 500;
	if (!reserved) readyHistoryPlan = nullptr;
	portEXIT_CRITICAL(&historyPlanMux);
	if (reserved) { sendHistoryPlanPending(request); return nullptr; }
	if (matches && int32_t(now - job->completedMs) < 15000) return job;
	delete job;
	if (!memoryHasRoom(3072, sizeof(httpHistoryPlan) + 16 * 1024)) {
		request->send(503, "application/json", "{\"reason\":\"insufficient_memory\"}");
		return nullptr;
	}
	job = new (std::nothrow) httpHistoryPlan;
	if (!job) { request->send(503); return nullptr; }
	trackAllocation(job, sizeof(httpHistoryPlan), "historyPlan");
	job->from = from; job->to = to; job->last = last; job->pages = pages; job->before = before;
	snprintf(job->identity, sizeof(job->identity), "%s", identity);
	retainDataRead();
	historyPlanRunning = true;
	if (xTaskCreate(runHttpHistoryPlan, "historyPlan", 3072, job, 1, nullptr) != pdPASS) {
		historyPlanRunning = false;
		releaseDataRead();
		delete job;
		request->send(503, "application/json", "{\"reason\":\"history_plan_worker_unavailable\"}");
	} else sendHistoryPlanPending(request);
	return nullptr;
}

// Agrega al JSON los datos de capacidad del perfil; json es destino, config el perfil y status el estado NAND.
static void appendHistoryEstimate(String& json, const HistoryRecorderConfig& config, const StorageManagerStatus& status)
{
	const size_t sampleSize = HistoryFormat::sampleSize(config.groupConfig);
	const uint32_t samplesPerPage = sampleSize ? HistoryFormat::payloadSize / sampleSize : 0;
	const bool available = status.state == StorageState::ready && status.history.enabled && samplesPerPage;
	const uint32_t usableBlocks = available ? status.history.usableBlockCount : 0;
	const uint32_t capacityPages = usableBlocks * WinbondSpiNand::pagesPerBlock;
	const uint64_t estimatedSamples = uint64_t(capacityPages) * samplesPerPage;
	const uint64_t estimatedDuration = estimatedSamples * config.samplePeriod / 10ULL;
	json += "\"sampleSize\":";
	json += sampleSize;
	json += ",\"samplesPerPage\":";
	json += samplesPerPage;
	json += ",\"ready\":";
	json += available ? "true" : "false";
	json += ",\"usableBlocks\":";
	json += usableBlocks;
	json += ",\"capacityPages\":";
	json += capacityPages;
	json += ",\"estimatedSamples\":";
	managerAppendUint64(json, estimatedSamples);
	json += ",\"duration\":";
	managerAppendUint64(json, estimatedDuration);
}

// Devuelve el nombre del modo de un grupo; groupConfig contiene el bitmap y shift la posicion del campo.
static const char* historyModeName(uint32_t groupConfig, uint8_t shift)
{
	const uint8_t mode = (groupConfig >> shift) & 0x03U;
	return mode == HistoryFormat::powerModeFull ? "full" :
		mode == HistoryFormat::powerModeCompact ? "compact" : "off";
}

// Lee un parametro de consulta o formulario; request es la solicitud y body el origen esperado.
static bool getHistoryParam(AsyncWebServerRequest* request, const char* name, bool body, String& value)
{
	if (!request->hasParam(name, body)) return false;
	value = request->getParam(name, body)->value();
	return true;
}

// Interpreta un booleano true/false o 1/0; text es el valor recibido y result el destino.
static bool parseHistoryBool(const String& text, bool& result)
{
	if (text.equalsIgnoreCase("true") || text == "1") { result = true; return true; }
	if (text.equalsIgnoreCase("false") || text == "0") { result = false; return true; }
	return false;
}

// Convierte el nombre de nivel recibido en el enum del logger.
static bool parseDiagnosticLevel(const String& text, DiagnosticLevel& level)
{
	if (text.equalsIgnoreCase("none") || text.equalsIgnoreCase("off")) level = DiagnosticLevel::none;
	else if (text.equalsIgnoreCase("error")) level = DiagnosticLevel::error;
	else if (text.equalsIgnoreCase("warn")) level = DiagnosticLevel::warn;
	else if (text.equalsIgnoreCase("info")) level = DiagnosticLevel::info;
	else if (text.equalsIgnoreCase("verbose")) level = DiagnosticLevel::verbose;
	else if (text.equalsIgnoreCase("debug")) level = DiagnosticLevel::debug;
	else return false;
	return true;
}

// Convierte off/compact/full en el modo del formato; text es entrada y mode el resultado.
static bool parseHistoryMode(const String& text, uint8_t& mode)
{
	if (text.equalsIgnoreCase("off")) { mode = HistoryFormat::powerModeOff; return true; }
	if (text.equalsIgnoreCase("compact")) { mode = HistoryFormat::powerModeCompact; return true; }
	if (text.equalsIgnoreCase("full")) { mode = HistoryFormat::powerModeFull; return true; }
	return false;
}

// Construye la configuracion desde opciones legibles; body selecciona POST o query y includeEnabled incluye el interruptor.
static bool parseHistoryOptions(AsyncWebServerRequest* request, bool body, bool includeEnabled, HistoryRecorderConfig& config)
{
	String text;
	if (includeEnabled) {
		if (!getHistoryParam(request, "enabled", body, text) || !parseHistoryBool(text, config.enabled)) return false;
	}
	if (!getHistoryParam(request, "samplePeriod", body, text)) return false;
	char* end = nullptr;
	const double seconds = strtod(text.c_str(), &end);
	if (!end || end == text.c_str() || *end || !isfinite(seconds) || seconds < 0.1 || seconds > 300.0) return false;
	const double deciseconds = seconds * 10.0;
	const long roundedPeriod = lround(deciseconds);
	if (fabs(deciseconds - roundedPeriod) > 0.001) return false;
	config.samplePeriod = uint16_t(roundedPeriod);

	uint32_t groupConfig = 0;
	if (!getHistoryParam(request, "voltageMode", body, text)) return false;
	if (text.equalsIgnoreCase("full")) groupConfig |= HistoryFormat::voltageFullBit;
	else if (!text.equalsIgnoreCase("basic")) return false;
	const char* const modeNames[] = {"activePower", "reactivePower", "apparentPower", "frequency"};
	const uint8_t modeShifts[] = {HistoryFormat::activePowerModeShift, HistoryFormat::reactivePowerModeShift,
		HistoryFormat::apparentPowerModeShift, HistoryFormat::frequencyModeShift};
	for (uint8_t index = 0; index < 4; ++index) {
		uint8_t mode = 0;
		if (!getHistoryParam(request, modeNames[index], body, text) || !parseHistoryMode(text, mode)) return false;
		groupConfig |= uint32_t(mode) << modeShifts[index];
	}
	const char* const boolNames[] = {"powerFactor", "voltageThd", "currentThd", "voltageAngles", "battery", "energy"};
	const uint32_t boolBits[] = {HistoryFormat::powerFactorBit, HistoryFormat::voltageThdBit, HistoryFormat::currentThdBit,
		HistoryFormat::voltageAnglesBit, HistoryFormat::batteryBit, HistoryFormat::energyBit};
	bool energyEnabled = false;
	for (uint8_t index = 0; index < 6; ++index) {
		bool enabled = false;
		if (!getHistoryParam(request, boolNames[index], body, text) || !parseHistoryBool(text, enabled)) return false;
		if (enabled) groupConfig |= boolBits[index];
		if (index == 5) energyEnabled = enabled;
	}
	if (!getHistoryParam(request, "energyExtraMode", body, text)) return false;
	char* modeEnd = nullptr;
	const unsigned long energyMode = strtoul(text.c_str(), &modeEnd, 10);
	if (!modeEnd || modeEnd == text.c_str() || *modeEnd || energyMode > 7) return false;
	if (energyEnabled) groupConfig |= uint32_t(energyMode) << HistoryFormat::energyExtraModeShift;
	config.groupConfig = groupConfig;
	return true;
}

// Serializa el perfil activo y su estado desde una sola instantanea RAM; sin parametros.
static String historyConfigJson()
{
	HistoryRecorderConfig config; const char* status = nullptr; historyRecorder.getConfig(config, &status);
	String json = "{\"enabled\":";
	json += config.enabled ? "true" : "false";
	json += ",\"samplePeriod\":";
	json += config.samplePeriod / 10.0f;
	json += ",\"voltageMode\":\"";
	json += config.groupConfig & HistoryFormat::voltageFullBit ? "full" : "basic";
	json += "\",\"activePower\":\"";
	json += historyModeName(config.groupConfig, HistoryFormat::activePowerModeShift);
	json += "\",\"reactivePower\":\"";
	json += historyModeName(config.groupConfig, HistoryFormat::reactivePowerModeShift);
	json += "\",\"apparentPower\":\"";
	json += historyModeName(config.groupConfig, HistoryFormat::apparentPowerModeShift);
	json += "\",\"powerFactor\":";
	json += config.groupConfig & HistoryFormat::powerFactorBit ? "true" : "false";
	json += ",\"voltageThd\":";
	json += config.groupConfig & HistoryFormat::voltageThdBit ? "true" : "false";
	json += ",\"currentThd\":";
	json += config.groupConfig & HistoryFormat::currentThdBit ? "true" : "false";
	json += ",\"frequency\":\"";
	json += historyModeName(config.groupConfig, HistoryFormat::frequencyModeShift);
	json += "\",\"voltageAngles\":";
	json += config.groupConfig & HistoryFormat::voltageAnglesBit ? "true" : "false";
	json += ",\"battery\":";
	json += config.groupConfig & HistoryFormat::batteryBit ? "true" : "false";
	json += ",\"energy\":";
	json += config.groupConfig & HistoryFormat::energyBit ? "true" : "false";
	json += ",\"energyExtraMode\":";
	json += config.groupConfig & HistoryFormat::energyBit ?
		((config.groupConfig >> HistoryFormat::energyExtraModeShift) & 0x07U) : 0;
	json += ",\"apply\":\""; json += status; json += '"';
	json += "}";
	return json;
}

// Agrega metricas de una operacion NAND; json recibe el objeto y operation selecciona sus acumulados.
static void appendNandOperationMetrics(String& json, const char* name, const NandIoMetrics& metrics, NandOperation operation)
{
	const uint8_t index = uint8_t(operation);
	json += "\"";
	json += name;
	json += "\":{\"completed\":";
	json += metrics.completed[index];
	json += ",\"failed\":";
	json += metrics.failed[index];
	json += ",\"timeouts\":";
	json += metrics.timeouts[index];
	json += ",\"lastBytes\":";
	json += metrics.lastTransferredBytes[index];
	json += ",\"lastElapsedUs\":";
	json += metrics.lastElapsedUs[index];
	json += ",\"lastBytesPerSecond\":";
	json += nandRateBytesPerSecond(metrics.lastTransferredBytes[index], metrics.lastElapsedUs[index]);
	json += ",\"averageBytesPerSecond\":";
	json += nandRateBytesPerSecond(
		operation == NandOperation::readPage ? metrics.bytesRead :
		operation == NandOperation::programPage ? metrics.bytesWritten : 0,
		metrics.totalElapsedUs[index]);
	const uint32_t operationCount = metrics.completed[index] + metrics.failed[index];
	json += ",\"averageElapsedUs\":";
	json += operationCount ? uint32_t(metrics.totalElapsedUs[index] / operationCount) : 0;
	json += ",\"maxElapsedUs\":";
	json += metrics.maxElapsedUs[index];
	json += "}";
}


WSeventFunctionCallback meterEvents = nullptr, screenEvents = nullptr;		//Punteros a los callback de los eventos de los websockets
//

enum class BackupOptionType : uint8_t { invalid, string, boolean, signedInt, unsignedInt, floatingPoint };

struct BackupOptionValue {
	String key;
	String text;
	BackupOptionType type;
	int32_t signedValue;
	uint32_t unsignedValue;
	float floatValue;
	bool boolValue;
};

// Comprueba si una clave pertenece a una lista cerrada.
// key: clave NVS. keys: lista permitida. count: cantidad de elementos.
static bool backupKeyInList(const String& key, const char* const* keys, size_t count)
{
	for (size_t i = 0; i < count; ++i) if (key == keys[i]) return true;
	return false;
}

// Resuelve el tipo persistente permitido para una opcion importada.
// nameSpace: namespace NVS. key: clave que se desea importar.
static BackupOptionType backupOptionType(const String& nameSpace, const String& key)
{
	static const char* const wifiBool[] = {"staticIp", "ap-hide", "ap-custom-ip", "ota-enabled", "time-sync", "mqtt-enabled"};
	static const char* const wifiSigned[] = {"wifi-mode", "time-dsttime", "time-minwest"};
	static const char* const wifiUnsigned[] = {"time-start", "mqtt-port"};
	static const char* const wifiStrings[] = {"sta-ssid", "sta-pass", "sta-ip", "sta-mask", "sta-gw", "sta-dns1", "sta-dns2", "udp-key",
		"ap-ssid", "ap-pass", "ap-ip", "ap-mask", "ap-gw", "ota-name", "ota-pass", "time-server",
		"mqtt-server", "mqtt-user", "mqtt-pass"};
	static const char* const meterBool[] = {"dipEnabled", "swellEnabled", "overcurrent"};
	static const char* const meterFloat[] = {"ocCurrent", "ocHyst", "rWattH", "rVarH", "rVaH",
		"sWattH", "sVarH", "sVaH", "tWattH", "tVarH", "tVaH", "WattH", "VarH", "VaH"};
	static const char* const meterSigned[] = {"dipMs", "swellMs", "ocMs"};
	static const char* const calibration[] = {"APHCAL0", "BPHCAL0", "CPHCAL0", "NPHCAL", "AIGAIN", "BIGAIN", "CIGAIN", "NIGAIN",
		"AVGAIN", "BVGAIN", "CVGAIN", "AIRMSOS", "BIRMSOS", "CIRMSOS", "NIRMSOS", "AVRMSOS", "BVRMSOS", "CVRMSOS",
		"AIFRMSOS", "BIFRMSOS", "CIFRMSOS", "AVFRMSOS", "BVFRMSOS", "CVFRMSOS", "AIRMSONEOS", "BIRMSONEOS", "CIRMSONEOS",
		"NIRMSONEOS", "AVRMSONEOS", "BVRMSONEOS", "CVRMSONEOS", "AIRMS1012OS", "BIRMS1012OS", "CIRMS1012OS", "NIRMS1012OS",
		"AVRMS1012OS", "BVRMS1012OS", "CVRMS1012OS"};
	if (nameSpace == "wifi-stuff") {
		if (backupKeyInList(key, wifiBool, sizeof(wifiBool) / sizeof(wifiBool[0]))) return BackupOptionType::boolean;
		if (backupKeyInList(key, wifiSigned, sizeof(wifiSigned) / sizeof(wifiSigned[0]))) return BackupOptionType::signedInt;
		if (backupKeyInList(key, wifiUnsigned, sizeof(wifiUnsigned) / sizeof(wifiUnsigned[0]))) return BackupOptionType::unsignedInt;
		if (backupKeyInList(key, wifiStrings, sizeof(wifiStrings) / sizeof(wifiStrings[0]))) return BackupOptionType::string;
	}
	else if (nameSpace == "meter") {
		if (backupKeyInList(key, meterBool, sizeof(meterBool) / sizeof(meterBool[0]))) return BackupOptionType::boolean;
		if (backupKeyInList(key, meterFloat, sizeof(meterFloat) / sizeof(meterFloat[0]))) return BackupOptionType::floatingPoint;
		if (backupKeyInList(key, meterSigned, sizeof(meterSigned) / sizeof(meterSigned[0]))) return BackupOptionType::signedInt;
	}
	else if (nameSpace == "web" && key == "kilo") return BackupOptionType::boolean;
	else if (nameSpace == "ADE9000" && (key == "neutralRms" || key == "neutralFast"))
		return BackupOptionType::floatingPoint;
	else if (nameSpace == "ADE9000" && backupKeyInList(key, calibration, sizeof(calibration) / sizeof(calibration[0])))
		return BackupOptionType::signedInt;
	return BackupOptionType::invalid;
}

// Valida y convierte el valor recibido antes de tocar NVS.
// item: opcion recibida. nameSpace: namespace que define su esquema.
static bool parseBackupOption(BackupOptionValue& item, const String& nameSpace)
{
	item.type = backupOptionType(nameSpace, item.key);
	if (item.type == BackupOptionType::invalid) return false;
	if (item.type == BackupOptionType::string) return item.text.length() <= 255;
	if (item.text.isEmpty() || isspace(static_cast<unsigned char>(item.text[0]))) return false;
	if (item.type == BackupOptionType::boolean) {
		if (item.text == "1" || item.text.equalsIgnoreCase("true")) item.boolValue = true;
		else if (item.text == "0" || item.text.equalsIgnoreCase("false")) item.boolValue = false;
		else return false;
		return true;
	}
	char* end = nullptr;
	errno = 0;
	if (item.type == BackupOptionType::floatingPoint) {
		item.floatValue = strtof(item.text.c_str(), &end);
		if (nameSpace == "meter" && (item.key == "ocHyst" || item.key == "ocCurrent") &&
			(item.floatValue < 0 || item.floatValue > 163.82f || (item.key == "ocCurrent" && item.floatValue == 0))) return false;
		if (nameSpace == "ADE9000" && (item.floatValue < 0.1f || item.floatValue > 10)) return false;
		return end != item.text.c_str() && *end == '\0' && errno != ERANGE && isfinite(item.floatValue);
	}
	if (item.type == BackupOptionType::signedInt && nameSpace == "ADE9000" &&
		(item.text.startsWith("0x") || item.text.startsWith("0X"))) {
		const unsigned long raw = strtoul(item.text.c_str(), &end, 16);
		if (item.text.length() > 10 || end == item.text.c_str() + 2 || *end || errno == ERANGE || raw > UINT32_MAX) return false;
		item.signedValue = static_cast<int32_t>(static_cast<uint32_t>(raw));
		return true;
	}
	if (item.type == BackupOptionType::signedInt) {
		const long long value = strtoll(item.text.c_str(), &end, 10);
		if (end == item.text.c_str() || *end || errno == ERANGE || value < INT32_MIN || value > INT32_MAX) return false;
		if (nameSpace == "meter" && (item.key == "dipMs" || item.key == "swellMs" || item.key == "ocMs") &&
			(value < 10 || value > eventConfirmMaxMs || value % 10)) return false;
		item.signedValue = static_cast<int32_t>(value);
		return true;
	}
	const unsigned long long value = strtoull(item.text.c_str(), &end, 10);
	if (end == item.text.c_str() || *end || errno == ERANGE || item.text.startsWith("-") || value > UINT32_MAX) return false;
	item.unsignedValue = static_cast<uint32_t>(value);
	return true;
}

// Identifica key de eventos que ya pertenece exclusivamente al servicio unificado.
static bool isEventOptionKey(const String& key) {
	const char* keys[] = {"dipEnabled", "swellEnabled", "overcurrent", "dipMs", "swellMs", "ocMs", "ocCurrent", "ocHyst"};
	for (const char* name : keys) if (key == name) return true;
	return false;
}

// Convierte ip a un entero de orden de red para comprobar subredes y mascaras.
static uint32_t networkIpNumber(const IPAddress& ip)
{
	return (uint32_t(ip[0])<<24) | (uint32_t(ip[1])<<16) | (uint32_t(ip[2])<<8) | ip[3];
}

// Valida values/count antes de escribir y deja en invalidKey la primera clave que falla.
static bool validateNetworkOptions(const BackupOptionValue* values, size_t count, String& invalidKey)
{
	Preferences options;
	if (!options.begin("wifi-stuff", true)) return false;
	const auto text = [&](const char* key, const char* fallback) {
		for (size_t i=0; i<count; ++i) if (values[i].key == key) return values[i].text;
		return options.getString(key, fallback);
	};
	const auto toggle = [&](const char* key) {
		for (size_t i=0; i<count; ++i) if (values[i].key == key) return values[i].boolValue;
		return options.getBool(key, false);
	};
	for (size_t i=0; i<count; ++i) {
		const auto& item=values[i];
		bool valid = true;
		if (item.key == "wifi-mode") valid = item.signedValue >= 0 && item.signedValue <= 3;
		if (item.key == "time-minwest") valid = item.signedValue >= -840 && item.signedValue <= 840;
		if (item.key == "time-dsttime") valid = item.signedValue >= -120 && item.signedValue <= 120;
		if (item.key == "mqtt-port") valid = item.unsignedValue >= 1 && item.unsignedValue <= 65535;
		if (item.key == "mqtt-server") valid = item.text.length() < 64;
		if (item.key == "mqtt-user" || item.key == "mqtt-pass") valid = item.text.length() < 32;
		if (item.key == "udp-key") valid = item.text.length() >= 16 && item.text.length() <= 64;
		if (item.key == "sta-ssid" || item.key == "ap-ssid") valid = item.text.length() <= 32;
		if (item.key == "ap-ssid") valid &= !item.text.isEmpty();
		if (item.key == "sta-pass" || item.key == "ap-pass") {
			const size_t length=item.text.length();
			bool hex=length==64 && item.key=="sta-pass";
			for (size_t k=0; hex && k<length; ++k) hex=isxdigit(item.text[k]);
			valid = valid && (length==0 || (length>=8 && length<=63) || hex);
		}
		if (item.key == "time-server") {
			valid = !item.text.isEmpty() && item.text.length()<48;
			for (size_t k=0; k<item.text.length(); ++k) {
				const char c=item.text[k]; valid = valid && (isalnum(c) || c=='.' || c=='-');
			}
		}
		if (!valid) { invalidKey = item.key; options.end(); return false; }
	}
	for (const char* prefix : {"sta", "ap"}) {
		if (!toggle(prefix[0]=='s' ? "staticIp" : "ap-custom-ip")) continue;
		IPAddress ip, mask, gateway;
		const String base=String(prefix)+"-";
		if (!ip.fromString(text((base+"ip").c_str(),"192.168.4.1"))) { invalidKey = base+"ip"; options.end(); return false; }
		if (!mask.fromString(text((base+"mask").c_str(),"255.255.255.0"))) { invalidKey = base+"mask"; options.end(); return false; }
		if (!gateway.fromString(text((base+"gw").c_str(),"192.168.4.1"))) { invalidKey = base+"gw"; options.end(); return false; }
		const uint32_t ipNumber=networkIpNumber(ip), maskNumber=networkIpNumber(mask), gatewayNumber=networkIpNumber(gateway);
		const uint32_t hostMask=~maskNumber;
		if (!maskNumber || !hostMask || (hostMask & (hostMask+1))!=0) { invalidKey = base+"mask"; options.end(); return false; }
		if (ip[0]==0 || ip[0]>=224 || (ipNumber&hostMask)==0 || (ipNumber&hostMask)==hostMask) { invalidKey = base+"ip"; options.end(); return false; }
		if (gateway[0]==0 || gateway[0]>=224 || (gatewayNumber&hostMask)==0 || (gatewayNumber&hostMask)==hostMask ||
			(ipNumber&maskNumber)!=(gatewayNumber&maskNumber)) { invalidKey = base+"gw"; options.end(); return false; }
	}
	for (const char* key : {"sta-dns1","sta-dns2"}) { IPAddress address; if (!address.fromString(text(key,"0.0.0.0"))) { invalidKey = key; options.end(); return false; } }
	options.end();
	return true;
}

// Devuelve un error de opciones con la clave causante, sin incluir su valor.
// request: respuesta HTTP. code: estado HTTP. error: codigo estable. key: clave rechazada, sin su valor.
static void sendOptionError(AsyncWebServerRequest* request, int code, const char* error, const String& key)
{
	char buffer[320]; JsonWriter json(buffer, sizeof(buffer));
	json.objBegin(); json.objAppendBool("ok", false); json.objAppendString("error", error);
	if (key.length()) json.objAppendString("key", key.c_str());
	json.objEnd();
	request->send(code, "application/json", json.valid() ? json.c_str() : "{\"error\":\"response_overflow\"}");
}

// Escribe un grupo previamente validado con los tipos que espera cada consumidor.
// request: formulario POST. nameSpace: namespace NVS. restartRequired: indica si hay que reiniciar.
static void writeBackupOptions(AsyncWebServerRequest* request, const String& nameSpace, bool restartRequired)
{
	if (nameSpace == "meter") {
		for (size_t i = 0; i < request->params(); ++i) if (isEventOptionKey(request->getParam(i)->name())) {
			request->send(410, "application/json", "{\"error\":\"use_events_config\"}"); return;
		}
	}
	BackupOptionValue values[40];
	size_t count = 0;
	for (size_t i = 0; i < request->params(); ++i) {
		const AsyncWebParameter* param = request->getParam(i);
		if (!param->isPost() || param->name() == "ns") continue;
		if (count >= sizeof(values) / sizeof(values[0])) {
			request->send(413, "application/json", "{\"ok\":false,\"error\":\"too_many_options\"}");
			return;
		}
		values[count].key = param->name();
		values[count].text = param->value();
		for (size_t j = 0; j < count; ++j) {
			if (values[j].key == values[count].key) {
				sendOptionError(request, 400, "duplicate_option", values[count].key);
				return;
			}
		}
		if (!parseBackupOption(values[count], nameSpace)) {
			sendOptionError(request, 400, "invalid_or_unsupported_option", values[count].key);
			return;
		}
		++count;
	}
	if (!count) {
		request->send(400, "application/json", "{\"ok\":false,\"error\":\"options_required\"}");
		return;
	}
	networkSettingsGuard networkGuard(nameSpace == "wifi-stuff");
	if (!networkGuard.locked) { request->send(409, "application/json", "{\"error\":\"config_busy\"}"); return; }
	String invalidKey;
	if (nameSpace == "wifi-stuff" && !validateNetworkOptions(values,count,invalidKey)) {
		sendOptionError(request, 400, "invalid_network_config", invalidKey); return;
	}
	Preferences options;
	if (!options.begin(nameSpace.c_str(), false)) {
		request->send(503, "application/json", "{\"ok\":false,\"error\":\"preferences_unavailable\"}");
		return;
	}
	size_t writtenCount = 0;
	uint8_t networkServices = 0;
	if (nameSpace == "wifi-stuff") restartRequired = false;
	if (nameSpace == "ADE9000" || nameSpace == "meter") restartRequired = true;
	if (nameSpace == "meter") {
		float current = options.getFloat("ocCurrent", 50), hysteresis = options.getFloat("ocHyst", 1);
		for (size_t i = 0; i < count; ++i) {
			if (values[i].key == "ocCurrent") current = values[i].floatValue;
			if (values[i].key == "ocHyst") hysteresis = values[i].floatValue;
		}
		if (hysteresis >= current) { options.end(); sendOptionError(request, 400, "invalid_current_hysteresis", "ocHyst"); return; }
	}
	for (; writtenCount < count; ++writtenCount) {
		BackupOptionValue& item = values[writtenCount];
		bool unchanged = options.isKey(item.key.c_str());
		switch (item.type) {
		case BackupOptionType::string: unchanged &= options.getString(item.key.c_str()) == item.text; break;
		case BackupOptionType::boolean: unchanged &= options.getBool(item.key.c_str()) == item.boolValue; break;
		case BackupOptionType::signedInt: unchanged &= options.getInt(item.key.c_str()) == item.signedValue; break;
		case BackupOptionType::unsignedInt: unchanged &= options.getUInt(item.key.c_str()) == item.unsignedValue; break;
		case BackupOptionType::floatingPoint: unchanged &= options.getFloat(item.key.c_str()) == item.floatValue; break;
		default: break;
		}
		if (unchanged) continue;
		size_t written = 0;
		switch (item.type) {
		case BackupOptionType::string:
			written = options.putString(item.key.c_str(), item.text.c_str());
			if (!written && item.text.isEmpty() && options.getString(item.key.c_str(), "missing").isEmpty()) written=1;
			break;
		case BackupOptionType::boolean: written = options.putBool(item.key.c_str(), item.boolValue); break;
		case BackupOptionType::signedInt: written = options.putInt(item.key.c_str(), item.signedValue); break;
		case BackupOptionType::unsignedInt: written = options.putUInt(item.key.c_str(), item.unsignedValue); break;
		case BackupOptionType::floatingPoint: written = options.putFloat(item.key.c_str(), item.floatValue); break;
		default: break;
		}
		if (!written) break;
		if (nameSpace == "wifi-stuff") {
			if (item.key.startsWith("sta-") || item.key.startsWith("ap-") || item.key == "staticIp" || item.key == "wifi-mode") networkServices |= 1;
			else if (item.key.startsWith("time-") && item.key != "time-start") networkServices |= 2;
			else if (item.key != "udp-key") restartRequired = true;
		}
	}
	bool verified = writtenCount == count;
	String failedKey;
	if (!verified && writtenCount < count) failedKey = values[writtenCount].key;
	for (size_t i = 0; verified && i < count; ++i) {
		const auto& item = values[i];
		if (!options.isKey(item.key.c_str())) { verified = false; failedKey = item.key; break; }
		switch (item.type) {
		case BackupOptionType::string: verified = options.getString(item.key.c_str()) == item.text; break;
		case BackupOptionType::boolean: verified = options.getBool(item.key.c_str()) == item.boolValue; break;
		case BackupOptionType::signedInt: verified = options.getInt(item.key.c_str()) == item.signedValue; break;
		case BackupOptionType::unsignedInt: verified = options.getUInt(item.key.c_str()) == item.unsignedValue; break;
		case BackupOptionType::floatingPoint: verified = options.getFloat(item.key.c_str()) == item.floatValue; break;
		default: verified = false; break;
		}
		if (!verified) failedKey = item.key;
	}
	options.end();
	if (writtenCount != count) {
		sendOptionError(request, 500, "write_failed", failedKey);
		return;
	}
	if (!verified) { sendOptionError(request, 500, "verification_failed", failedKey); return; }
	const bool deferred = request->hasParam("defer") && request->getParam("defer")->value() == "1";
	if (networkServices && !deferred) networkQueueApply(networkServices);
	char response[160];
	snprintf(response, sizeof(response), "{\"ok\":true,\"verified\":true,\"written\":%u,\"restartRequired\":%s,\"pending\":%u,\"apply\":\"%s\"}",
		unsigned(count), restartRequired ? "true" : "false", networkServices,
		networkServices ? deferred ? "saved" : "wait" : "ok");
	request->send(networkServices && !deferred ? 202 : 200, "application/json", response);
}

// Codifica texto para incluirlo de forma segura en una cadena JSON.
// value: texto de Preferences.
static String quoteJsonString(const String& value)
{
	static const char hex[] = "0123456789abcdef";
	String result;
	result.reserve(value.length() + 2);
	result += '"';
	for (size_t i = 0; i < value.length(); ++i) {
		const uint8_t ch = uint8_t(value[i]);
		if (ch == '"' || ch == '\\') { result += '\\'; result += char(ch); }
		else if (ch == '\n') result += "\\n";
		else if (ch == '\r') result += "\\r";
		else if (ch == '\t') result += "\\t";
		else if (ch < 0x20) { result += "\\u00"; result += hex[ch >> 4]; result += hex[ch & 0x0f]; }
		else result += char(ch);
	}
	result += '"';
	return result;
}

// Agrega al JSON una opción de red persistida, respetando su tipo NVS.
// json: objeto en construcción. options: namespace abierto. key: nombre de la preferencia.
static void appendNetworkOptionJson(String& json, Preferences& options, const char* key)
{
	if (!options.isKey(key)) return;
	if (json.length() > 1) json += ',';
	json += quoteJsonString(String(key));
	json += ':';
	switch (backupOptionType("wifi-stuff", key)) {
	case BackupOptionType::string: json += quoteJsonString(options.getString(key, "")); break;
	case BackupOptionType::boolean: json += options.getBool(key, false) ? "true" : "false"; break;
	case BackupOptionType::signedInt: json += options.getInt(key, 0); break;
	case BackupOptionType::unsignedInt: json += options.getUInt(key, 0); break;
	default: json += "null"; break;
	}
}

// Devuelve los ajustes persistidos de Wi-Fi y servicios, incluidas sus credenciales.
// request: solicitud HTTP GET.
static void handleNetworkConfigGet(AsyncWebServerRequest* request)
{
	if (request->hasParam("view") && request->getParam("view")->value()=="setup") {
		networkSettingsGuard guard;
		if (!guard.locked) { request->send(409, "application/json", "{\"error\":\"config_busy\"}"); return; }
		Preferences options;
		if (!options.begin("wifi-stuff", true)) { request->send(503); return; }
		char buffer[1536]; JsonWriter json(buffer,sizeof(buffer)); json.objBegin();
		json.objAppendInt("wifi-mode",options.getInt("wifi-mode",1));
		const char* const keys[]={"sta-ssid","sta-ip","sta-mask","sta-gw","sta-dns1","sta-dns2","ap-ssid","ap-ip","ap-mask","ap-gw","time-server"};
		const char* const defaults[]={"","192.168.1.90","255.255.254.0","192.168.0.1","8.8.8.8","4.4.4.4","PowerMeter9000","192.168.4.1","255.255.255.0","192.168.4.1","ar.pool.ntp.org"};
		for (size_t i=0; i<sizeof(keys)/sizeof(keys[0]); ++i) json.objAppendString(keys[i],options.getString(keys[i],defaults[i]).c_str());
		for (const char* key : {"staticIp","ap-hide","ap-custom-ip"}) json.objAppendBool(key,options.getBool(key,false));
		json.objAppendBool("time-sync",options.getBool("time-sync",true));
		json.objAppendInt("time-minwest",options.getInt("time-minwest",-180));
		json.objAppendInt("time-dsttime",options.getInt("time-dsttime",0));
		char rescueKey[65];
		json.objAppendBool("udpHasKey",options.getString("udp-key",rescueKey,sizeof(rescueKey))>1);
		json.objAppendBool("staHasPass",!options.getString("sta-pass","").isEmpty());
		json.objAppendBool("apHasPass",!options.getString("ap-pass","").isEmpty());
		options.end();
		json.objAppendString("apply",networkApplyStatus());
		json.objAppendBool("connected",WiFi.isConnected());
		json.objAppendString("address",WiFi.localIP().toString().c_str());
		json.objAppendBool("recovery",wifiRecoveryApActive());
		json.objAppendBool("mqttRecovery",networkDiagnosticsMqttRecoveryEnabled());
		json.objAppendBool("mqttEnabled",mqttServiceEnabled());
		json.objAppendBool("apActive",(WiFi.getMode() & WIFI_MODE_AP)!=0);
		json.objAppendString("apAddress",WiFi.softAPIP().toString().c_str());
		json.objEnd();
		if (!json.valid()) { request->send(500); return; }
		auto* response=request->beginResponse(200,"application/json",json.c_str());
		response->addHeader("Cache-Control","no-store"); request->send(response); return;
	}
	static const char* const keys[] = {
		"wifi-mode", "sta-ssid", "sta-pass", "staticIp", "sta-ip", "sta-mask", "sta-gw", "sta-dns1", "sta-dns2",
		"ap-ssid", "ap-pass", "ap-hide", "ap-custom-ip", "ap-ip", "ap-mask", "ap-gw", "ota-enabled", "ota-name", "ota-pass",
		"time-start", "time-dsttime", "time-minwest", "time-server", "time-sync", "udp-key",
		"mqtt-enabled", "mqtt-server", "mqtt-port", "mqtt-user", "mqtt-pass"
	};
	networkSettingsGuard guard;
	if (!guard.locked) { request->send(409, "application/json", "{\"error\":\"config_busy\"}"); return; }
	Preferences options;
	if (!options.begin("wifi-stuff", true)) {
		request->send(503, "application/json", "{\"ok\":false,\"error\":\"preferences_unavailable\"}");
		return;
	}
	String json = "{";
	for (const char* key : keys) appendNetworkOptionJson(json, options, key);
	options.end();
	json += '}';
	auto* response = request->beginResponse(200, "application/json", json);
	response->addHeader("Cache-Control", "no-store");
	request->send(response);
}

// Guarda opciones generales del respaldo a partir del namespace incluido en el POST.
// request: formulario POST con ns y opciones permitidas.
static void handleBackupOptionsPost(AsyncWebServerRequest* request)
{
	if (!request->hasParam("ns", true)) {
		request->send(400, "application/json", "{\"ok\":false,\"error\":\"ns_required\"}");
		return;
	}
	const String nameSpace = request->getParam("ns", true)->value();
	if (nameSpace != "wifi-stuff" && nameSpace != "meter" && nameSpace != "ADE9000" && nameSpace != "web") {
		request->send(400, "application/json", "{\"ok\":false,\"error\":\"namespace_not_allowed\"}");
		return;
	}
	writeBackupOptions(request, nameSpace, false);
}

// Guarda el formulario y marca los servicios de red/hora que deben consumirlo.
// request: formulario POST con opciones del namespace wifi-stuff.
static void handleNetworkConfigPost(AsyncWebServerRequest* request)
{
	writeBackupOptions(request, "wifi-stuff", true);
}

// Conserva la lectura antigua; request POST debe usar la configuracion unificada.
static void handleGridSettings(AsyncWebServerRequest* request) {
	if (request->method() == HTTP_POST) { request->send(410, "application/json", "{\"error\":\"use_events_config\"}"); return; }
	eventSettingsSnapshot settings; eventSettingsGet(settings);
	const gridSettings& config = settings.config.grid;
	char json[640];
	snprintf(json, sizeof(json), "{\"schemaVersion\":1,\"lowR\":%.2f,\"highR\":%.2f,"
		"\"lowS\":%.2f,\"highS\":%.2f,\"lowT\":%.2f,\"highT\":%.2f,"
		"\"noVoltage\":%.2f,\"hysteresis\":%.2f,\"lossConfirmMs\":%u,"
		"\"pointLimitMs\":%u,\"recoveryConfirmMs\":%u,\"capturePages\":%u,"
		"\"neutralHigh\":%.3f,\"neutralHysteresis\":%.3f,\"neutralConfirmMs\":%u,\"neutralRecoveryMs\":%u}",
		config.phases[0].lowVoltage, config.phases[0].highVoltage,
		config.phases[1].lowVoltage, config.phases[1].highVoltage,
		config.phases[2].lowVoltage, config.phases[2].highVoltage,
		config.noVoltage, config.hysteresis, config.lossConfirmMs,
		config.voltageConfirmMs, config.recoveryConfirmMs, config.capturePages,
		config.neutral.highVoltage, config.neutral.hysteresis,
		config.neutral.confirmMs, config.neutral.recoveryMs);
	auto* response = request->beginResponse(200, "application/json", json);
	response->addHeader("Cache-Control", "no-store");
	request->send(response);
}

void webServerSetMeterEvents(WSeventFunctionCallback func)
{
	if (func != nullptr) {
		meterEvents = func;
		scopeWS.onEvent(meterEvents);
	}
}

AsyncWebSocket* webServerGetMeterWS()
{
	return &scopeWS;
}

// Retira clientes WebSocket desconectados y vence cursores de logs inactivos; sin parametros.
void webServerCleanupClients()
{
	scopeWS.cleanupClients();
	remoteScreen.cleanupClients();
	for (HistoryReadSession& session : historyReadSessions) session.poll();
	static uint32_t lastSessionCleanupMs = 0;
	if (uint32_t(millis() - lastSessionCleanupMs) < 1000U) return;
	lastSessionCleanupMs = millis();
	expireHttpHistoryPlan(lastSessionCleanupMs);
	if (!diagnosticReadMutex || xSemaphoreTake(diagnosticReadMutex, 0) != pdTRUE) return;
	for (DiagnosticReadSession& session : diagnosticReadSessions)
		if (session.isExpired()) session.invalidate();
	xSemaphoreGive(diagnosticReadMutex);
}



void Init_WebServer()
{
	static bool CORS = false;
	if (!diagnosticReadMutex) diagnosticReadMutex = xSemaphoreCreateMutexStatic(&diagnosticReadControl);

	debugI("Iniciando servidor web...");
	server.reset();			//Crear el servidor web desde 0
	webFsHttpBegin(server, storageManager);
	consumptionHttpBegin(server, &consumptionSource());

	scopeWS.onEvent(meterEvents);
	server.addHandler(&scopeWS);

	// server.addHandler(&remoteScreen);

	// Web Server Root URL
	server.on("/", HTTP_GET, [](AsyncWebServerRequest* request) { webFsHttpHandleAsset(request); });

	server.on("/scope.html", HTTP_GET, [](AsyncWebServerRequest* request) {
		AsyncWebServerResponse* response = request->beginResponse(302, "text/plain", "");
		response->addHeader("Location", "/index.html#scopePage");
		response->addHeader("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
		request->send(response);
		});

	server.on("/nav.html", HTTP_GET, [](AsyncWebServerRequest* request) {
		AsyncWebServerResponse* response = request->beginResponse(302, "text/plain", "");
		response->addHeader("Location", "/index.html");
		response->addHeader("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
		request->send(response);
		});

	/*
		Prueba de como enviar un archivo especificando solo la ruta del directorio
		Se controla que la extención sea .log o .raw, sino se devuelve error.
	*/
	server.on("/test/*", HTTP_GET, [](AsyncWebServerRequest* request) {
		static String url;
		url = request->url();
		debugI("test url: %s", url.c_str());

		if (url.endsWith(".log") || url.endsWith(".raw")) {
			request->send("text/plain", 128 * 1024, [](uint8_t* buffer, size_t maxLen, size_t index) -> size_t {
				//Write up to "maxLen" bytes into "buffer" and return the amount written.
				//index equals the amount of bytes that have been already sent
				//You will not be asked for more bytes once the content length has been reached.
				//Keep in mind that you can not delay or yield waiting for more data!
				//Send what you currently have and you will be asked for more again
				uint32_t count;
				for (count = 0; count < maxLen && index < (128 * 1024); count++)
					*buffer++ = '*';
				return count;
				});
		}
		else if (url.endsWith(".csv")) {
			request->send("text/plain", 16 * 1024 * 1024, [](uint8_t* buffer, size_t maxLen, size_t index) -> size_t {
				//Write up to "maxLen" bytes into "buffer" and return the amount written.
				//index equals the amount of bytes that have been already sent
				//You will not be asked for more bytes once the content length has been reached.
				//Keep in mind that you can not delay or yield waiting for more data!
				//Send what you currently have and you will be asked for more again
				uint32_t count;
				for (count = 0; count < maxLen && index < (16 * 1024 * 1024); count++)
					*buffer++ = '*';
				return count;
				});
		}
		else {
			request->send(404, "text/plain", "Page Not Found");
		}

		});

	server.on("/ping", HTTP_GET, [](AsyncWebServerRequest* request) {
		request->send(200, "text/plain", "ok");
		});

	server.on("/restart", HTTP_POST, [](AsyncWebServerRequest* request) {
		request->send(202, "application/json", "{\"ok\":true,\"restarting\":true}");
		MeterWriteEnergyRegisters();
		delay(100);
		ESP.restart();
		});

	server.on("/energy/reset", HTTP_POST, [](AsyncWebServerRequest* request) {
		request->send(200, "text/plain", "ok");
		MeterWriteEnergyRegisters(true);		//Reiniciar contadores de energía
		});

	server.on("/status", HTTP_GET, [](AsyncWebServerRequest* request) {
		String status;
		getStatus(status);
		request->send(200, "application/json", status);
		});

	server.on("/debug/memory/snapshot", HTTP_POST, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/debug/memory/snapshot")) return;
		const bool accepted = requestMemorySnapshot();
		request->send(accepted ? 202 : 429, "application/json",
			accepted ? "{\"state\":\"pending\"}" : "{\"state\":\"busy\"}");
	});

	server.on("/debug/memory/snapshot", HTTP_GET, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/debug/memory/snapshot")) return;
		memorySnapshot snapshot{};
		const auto state = getMemorySnapshot(snapshot);
		char buffer[704];
		JsonWriter json(buffer, sizeof(buffer));
		json.objBegin();
		json.objAppendString("state", state == memorySnapshotState::ready ? "ready" :
			state == memorySnapshotState::pending ? "pending" : "empty");
		if (state == memorySnapshotState::ready) {
			json.objAppendUInt("id", snapshot.id);
			json.objAppendUInt("uptimeMs", snapshot.uptimeMs);
			json.objAppendUInt("elapsedUs", snapshot.elapsedUs);
			json.objAppendUInt("allocationFailures", snapshot.allocationFailures);
			const char* names[] = {"internal8", "dma8", "internalDefault"};
			const memoryPoolSnapshot* pools[] = {&snapshot.internal8, &snapshot.dma8, &snapshot.internalDefault};
			for (uint8_t i = 0; i < 3; ++i) {
				const auto& pool = *pools[i];
				json.objBegin(names[i]);
				json.objAppendUInt("freeBytes", pool.freeBytes);
				json.objAppendUInt("allocatedBytes", pool.allocatedBytes);
				json.objAppendUInt("largestBlock", pool.largestBlock);
				json.objAppendUInt("freeBlocks", pool.freeBlocks);
				json.objAppendUInt("allocatedBlocks", pool.allocatedBlocks);
				json.objAppendUInt("minimumFreeBytes", pool.minimumFreeBytes);
				json.objEnd();
			}
		}
		json.objEnd();
		const int code = state == memorySnapshotState::empty ? 404 : state == memorySnapshotState::pending ? 202 : 200;
		auto* response = request->beginResponse(json.valid() ? code : 500, "application/json",
			json.valid() ? json.c_str() : "{\"error\":\"response_overflow\"}");
		if (!response) { request->send(503); return; }
		response->addHeader("Cache-Control", "no-store");
		request->send(response);
	});

	server.on("/debug/memory/allocations", HTTP_GET, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/debug/memory/allocations")) return;
		uint32_t slot = 0;
		if (request->hasParam("slot") && (!getUint32Parameter(request, "slot", slot) || slot > UINT8_MAX)) {
			request->send(400, "application/json", "{\"error\":\"invalid_slot\"}");
			return;
		}
		trackedAllocation entries[4];
		uint8_t count;
		uint32_t dropped;
		const uint8_t next = readTrackedAllocations(uint8_t(slot), entries, 4, count, dropped);
		char buffer[960];
		JsonWriter json(buffer, sizeof(buffer));
		json.objBegin();
		json.objAppendUInt("uptimeMs", millis());
		json.objAppendUInt("next", next);
		json.objAppendUInt("dropped", dropped);
		json.arrBegin("active");
		for (uint8_t i = 0; i < count; ++i) {
			const auto& entry = entries[i];
			json.objBegin();
			json.objAppendString("owner", entry.owner);
			json.objAppendString("task", entry.task);
			json.objAppendUInt("bytes", entry.size);
			json.objAppendUInt("sinceMs", entry.sinceMs);
			json.objAppendUInt("free8After", entry.free8);
			json.objAppendUInt("freeDma8After", entry.freeDma8);
			json.objEnd();
		}
		json.arrEnd();
		json.objEnd();
		auto* response = request->beginResponse(json.valid() ? 200 : 500, "application/json",
			json.valid() ? json.c_str() : "{\"error\":\"response_overflow\"}");
		if (!response) { request->send(503); return; }
		response->addHeader("Cache-Control", "no-store");
		request->send(response);
	});

	server.on("/debug/history/timings", HTTP_GET, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/debug/history/timings")) return;
		HistoryPageTiming entries[16];
		const uint8_t count = HistoryReadSession::getPageTimings(entries, 16);
		String json = "{\"unit\":\"us\",\"clock\":\"uptime32\",\"readings\":[";
		for (uint8_t i = 0; i < count; ++i) {
			if (i) json += ',';
			const auto& item = entries[i];
			json += "{\"requested\":"; json += item.requestUs;
			json += ",\"started\":"; json += item.startedUs;
			json += ",\"duration\":"; json += item.elapsedUs;
			json += ",\"block\":"; json += item.block;
			json += ",\"page\":"; json += item.page;
			json += ",\"ok\":"; json += item.ok ? "true}" : "false}";
		}
		json += "]}";
		request->send(200, "application/json", json);
	});

	server.on("/debug/recent", HTTP_GET, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/debug/recent")) return;
		uint32_t after = 0, before = 0, requestedCount = 16;
		const bool hasAfter = getUint32Parameter(request, "after", after);
		const bool hasBefore = getUint32Parameter(request, "before", before);
		const bool hasCount = getUint32Parameter(request, "count", requestedCount);
		if ((request->hasParam("after") && !hasAfter) || (request->hasParam("before") && !hasBefore) ||
			(request->hasParam("count") && !hasCount) || (after && before) || !requestedCount || requestedCount > 16) {
			request->send(400, "application/json", "{\"error\":\"invalid_cursor_or_count\"}");
			return;
		}
		DiagnosticRecentChunk items[16];
		uint32_t oldest = 0, newest = 0;
		bool gap = false;
		const uint8_t count = diagnosticLogger.getRecentChunks(after, before, items, uint8_t(requestedCount), oldest, newest, gap);
		String json;
		json.reserve(4200);
		json = "{\"oldest\":";
		json += oldest;
		json += ",\"newest\":";
		json += newest;
		json += ",\"gap\":";
		json += gap ? "true" : "false";
		json += ",\"logs\":[";
		for (uint8_t index = 0; index < count; ++index) {
			const DiagnosticChunk& chunk = items[index].chunk;
			if (index) json += ',';
			json += "{\"i\":";
			json += items[index].sequence;
			json += ",\"u\":";
			managerAppendUint64(json, chunk.uptimeUs);
			json += ",\"t\":";
			managerAppendUint64(json, chunk.unixUs);
			json += ",\"m\":";
			json += chunk.moduleId;
			json += ",\"n\":";
			const char* name = "global";
			for (uint8_t module = 0; module < DiagnosticLogger::getModuleCount(); ++module) {
				uint32_t moduleId;
				const char* moduleName;
				if (DiagnosticLogger::getModuleInfo(module, moduleId, moduleName) && moduleId == chunk.moduleId) {
					name = moduleName;
					break;
				}
			}
			appendJsonString(json, name, strlen(name));
			json += ",\"l\":";
			appendJsonString(json, diagnosticLevelName(chunk.level), 3);
			json += ",\"s\":";
			json += chunk.sourceLine;
			json += ",\"f\":";
			json += chunk.flags;
			json += ",\"p\":";
			json += chunk.partIndex;
			json += ",\"x\":";
			appendJsonString(json, chunk.text, chunk.textLength);
			json += '}';
		}
		json += "]}";
		request->send(200, "application/json", json);
	});

	server.on("/debug/nand", HTTP_GET, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/debug/nand")) return;
		dataReadGuard channel(request);
		if (!channel) return;
		uint32_t countValue = 16, blockValue = 0, pageValue = 0, offsetValue = 0;
		uint32_t anchorBlockValue = 0, anchorPageValue = 0;
		const bool hasCount = getUint32Parameter(request, "count", countValue);
		const bool hasBlock = getUint32Parameter(request, "b", blockValue);
		const bool hasPage = getUint32Parameter(request, "p", pageValue);
		const bool hasOffset = getUint32Parameter(request, "o", offsetValue);
		const bool hasAnchorBlock = getUint32Parameter(request, "ab", anchorBlockValue);
		const bool hasAnchorPage = getUint32Parameter(request, "ap", anchorPageValue);
		const bool hasCursor = hasBlock || hasPage || hasOffset;
		const bool hasAnchor = hasAnchorBlock || hasAnchorPage;
		if ((request->hasParam("count") && !hasCount) || (request->hasParam("b") && !hasBlock) ||
			(request->hasParam("p") && !hasPage) || (request->hasParam("o") && !hasOffset) ||
			(request->hasParam("ab") && !hasAnchorBlock) || (request->hasParam("ap") && !hasAnchorPage) ||
			!countValue || countValue > 16 || (hasCursor && (!hasBlock || !hasPage || !hasOffset || !hasAnchorBlock || !hasAnchorPage)) ||
			(!hasCursor && hasAnchor) || blockValue >= NandPartition::invalidBlock || pageValue >= WinbondSpiNand::pagesPerBlock ||
			offsetValue > UINT16_MAX || anchorBlockValue >= NandPartition::invalidBlock ||
			anchorPageValue >= WinbondSpiNand::pagesPerBlock) {
			request->send(400, "application/json", "{\"error\":\"invalid_cursor_or_count\"}");
			return;
		}
		if (!diagnosticReadMutex || xSemaphoreTake(diagnosticReadMutex, 0) != pdTRUE) {
			request->send(503, "application/json", "{\"error\":\"diagnostic_reader_unavailable\"}");
			return;
		}
		if (diagnosticLogger.isFormatRunning()) {
			xSemaphoreGive(diagnosticReadMutex);
			request->send(409, "application/json", "{\"error\":\"diagnostic_format_in_progress\"}");
			return;
		}
		DiagnosticStoredChunk items[16];
		uint8_t count = 0, nextPage = 0, nextAnchorPage = 0;
		uint16_t nextBlock = NandPartition::invalidBlock, nextOffset = 0;
		uint16_t nextAnchorBlock = NandPartition::invalidBlock;
		bool done = false;
		const bool readOk = storageManager.diagnostics().readPrevious(items, uint8_t(countValue), hasCursor,
			uint16_t(blockValue), uint8_t(pageValue), uint16_t(offsetValue), hasAnchor,
			uint16_t(anchorBlockValue), uint8_t(anchorPageValue), count, nextBlock, nextPage,
			nextOffset, nextAnchorBlock, nextAnchorPage, done);
		xSemaphoreGive(diagnosticReadMutex);
		if (!readOk) {
			request->send(503, "application/json", "{\"error\":\"diagnostic_storage_busy_or_unavailable\"}");
			return;
		}
		String json;
		json.reserve(4600);
		json = "{\"done\":";
		json += done ? "true" : "false";
		json += ",\"next\":";
		if (done) json += "null";
		else {
			json += "{\"b\":"; json += nextBlock;
			json += ",\"p\":"; json += nextPage;
			json += ",\"o\":"; json += nextOffset;
			json += ",\"ab\":"; json += nextAnchorBlock;
			json += ",\"ap\":"; json += nextAnchorPage;
			json += '}';
		}
		json += ",\"logs\":[";
		for (uint8_t index = 0; index < count; ++index) {
			const DiagnosticChunk& chunk = items[index].chunk;
			if (index) json += ',';
			json += "{\"g\":"; json += items[index].pageSequence;
			json += ",\"r\":"; json += items[index].recordIndex;
			json += ",\"u\":"; managerAppendUint64(json, chunk.uptimeUs);
			json += ",\"t\":"; managerAppendUint64(json, chunk.unixUs);
			json += ",\"m\":"; json += chunk.moduleId;
			json += ",\"n\":";
			const char* name = "global";
			for (uint8_t module = 0; module < DiagnosticLogger::getModuleCount(); ++module) {
				uint32_t moduleId;
				const char* moduleName;
				if (DiagnosticLogger::getModuleInfo(module, moduleId, moduleName) && moduleId == chunk.moduleId) {
					name = moduleName;
					break;
				}
			}
			appendJsonString(json, name, strlen(name));
			json += ",\"l\":"; appendJsonString(json, diagnosticLevelName(chunk.level), 3);
			json += ",\"s\":"; json += chunk.sourceLine;
			json += ",\"f\":"; json += chunk.flags;
			json += ",\"p\":"; json += chunk.partIndex;
			json += ",\"x\":"; appendJsonString(json, chunk.text, chunk.textLength);
			json += '}';
		}
		json += "]}";
		request->send(200, "application/json", json);
	});

	server.on("/debug/binary", HTTP_GET, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/debug/binary")) return;
		const bool continuing = request->hasParam("session");
		const bool refreshing = request->hasParam("refresh");
		uint32_t token = 0, before = 0, refreshToken = 0;
		if ((continuing && (!getUint32Parameter(request, "session", token) || !token ||
			!getUint32Parameter(request, "before", before) || before >= NandPartition::invalidBlock)) ||
			(refreshing && (!getUint32Parameter(request, "refresh", refreshToken) || !refreshToken)) ||
			(continuing && refreshing) || (!continuing && request->hasParam("before"))) {
			request->send(400, "application/json", "{\"error\":\"invalid_diagnostic_cursor\"}");
			return;
		}
		if (!diagnosticReadMutex || xSemaphoreTake(diagnosticReadMutex, pdMS_TO_TICKS(5000)) != pdTRUE) {
			request->send(503, "application/json", "{\"error\":\"diagnostic_reader_unavailable\"}");
			return;
		}
		if (diagnosticLogger.isFormatRunning()) {
			xSemaphoreGive(diagnosticReadMutex);
			request->send(409, "application/json", "{\"error\":\"diagnostic_format_in_progress\"}");
			return;
		}
		DiagnosticReadSession* session = nullptr;
		for (DiagnosticReadSession& candidate : diagnosticReadSessions) {
			if (continuing ? candidate.matches(token) :
				refreshing ? candidate.matches(refreshToken) : candidate.isExpired()) {
				session = &candidate;
				break;
			}
		}
		if (!session || !session->isAvailable()) {
			xSemaphoreGive(diagnosticReadMutex);
			request->send(429, "application/json", "{\"error\":\"diagnostic_reader_busy\"}");
			return;
		}
		bool done = false;
		dataReadGuard channel(request);
		if (!channel) { xSemaphoreGive(diagnosticReadMutex); return; }
		const bool started = continuing
			? session->beginPrevious(storageManager.diagnostics(), token, uint16_t(before), done)
			: session->beginLatest(diagnosticLogger, storageManager.diagnostics(),
				storageManager.partition(StoragePartitionId::diagnostics));
		xSemaphoreGive(diagnosticReadMutex);
		if (!started) {
			request->send(503, "application/json", "{\"error\":\"diagnostic_reader_unavailable\"}");
			return;
		}
		if (done) {
			request->send(204);
			return;
		}
		const uint32_t sessionId = session->getId();
		AsyncWebServerResponse* response = request->beginResponse("application/octet-stream",
			session->contentLength(), [session, sessionId](uint8_t* data, size_t capacity, size_t offset) -> size_t {
				return session->copyChunk(data, capacity, offset, sessionId);
			});
		retainDataRead();
		request->onDisconnect([session, sessionId]() { session->cancel(sessionId); releaseDataRead(); });
		response->addHeader("Cache-Control", "no-store");
		request->send(response);
	});

	server.on("/debug/format", HTTP_POST, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/debug/format")) return;
		if (!diagnosticReadMutex || xSemaphoreTake(diagnosticReadMutex, pdMS_TO_TICKS(5000)) != pdTRUE) {
			request->send(503, "application/json", "{\"error\":\"diagnostic_reader_unavailable\"}");
			return;
		}
		if (diagnosticLogger.isFormatRunning()) {
			xSemaphoreGive(diagnosticReadMutex);
			request->send(409, "application/json", "{\"error\":\"diagnostic_format_in_progress\"}");
			return;
		}
		for (DiagnosticReadSession& session : diagnosticReadSessions) {
			if (!session.isAvailable()) {
				xSemaphoreGive(diagnosticReadMutex);
				request->send(409, "application/json", "{\"error\":\"diagnostic_read_in_progress\"}");
				return;
			}
		}
		for (DiagnosticReadSession& session : diagnosticReadSessions) session.invalidate();
		const bool started = storageManager.startPartitionFormat(StoragePartitionId::diagnostics);
		xSemaphoreGive(diagnosticReadMutex);
		request->send(started ? 202 : 503, "application/json", started
			? "{\"ok\":true,\"formatting\":true}"
			: "{\"ok\":false,\"error\":\"format_start_failed\"}");
	});

	server.on("/debug/config", HTTP_POST, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/debug/config")) return;
		const bool hasGlobal = request->hasParam("globalLevel", true);
		const bool hasModule = request->hasParam("moduleId", true) || request->hasParam("level", true);
		const bool hasSerial = request->hasParam("serial", true);
		const bool hasNand = request->hasParam("nand", true);
		if (!hasGlobal && !hasModule && !hasSerial && !hasNand) {
			request->send(400, "application/json", "{\"ok\":false,\"reason\":\"empty_config\"}");
			return;
		}
		DiagnosticLoggerConfig config;
		diagnosticLogger.getConfig(config);
		DiagnosticLevel globalLevel = config.globalLevel, moduleLevel = DiagnosticLevel::info;
		bool serialEnabled = config.serialEnabled, nandEnabled = config.nandEnabled;
		uint32_t moduleId = 0;
		bool inherit = false, validModule = false;
		if (hasGlobal && !parseDiagnosticLevel(request->getParam("globalLevel", true)->value(), globalLevel)) {
			request->send(400, "application/json", "{\"ok\":false,\"reason\":\"invalid_level\"}");
			return;
		}
		if (hasModule) {
			if (!request->hasParam("moduleId", true) || !request->hasParam("level", true)) {
				request->send(400, "application/json", "{\"ok\":false,\"reason\":\"missing_module_option\"}");
				return;
			}
			const String idText = request->getParam("moduleId", true)->value();
			char* end = nullptr;
			moduleId = strtoul(idText.c_str(), &end, 10);
			for (uint8_t index = 0; index < DiagnosticLogger::getModuleCount(); ++index) {
				uint32_t knownId;
				const char* name;
				if (DiagnosticLogger::getModuleInfo(index, knownId, name) && knownId == moduleId) validModule = true;
			}
			const String levelText = request->getParam("level", true)->value();
			inherit = levelText.equalsIgnoreCase("inherit");
			if (!idText.length() || !end || *end || !validModule ||
				(!inherit && !parseDiagnosticLevel(levelText, moduleLevel))) {
				request->send(400, "application/json", "{\"ok\":false,\"reason\":\"invalid_module\"}");
				return;
			}
		}
		if ((hasSerial && !parseHistoryBool(request->getParam("serial", true)->value(), serialEnabled)) ||
			(hasNand && !parseHistoryBool(request->getParam("nand", true)->value(), nandEnabled))) {
			request->send(400, "application/json", "{\"ok\":false,\"reason\":\"invalid_output\"}");
			return;
		}
		const bool saved = (!hasGlobal || diagnosticLogger.setGlobalLevel(globalLevel)) &&
			(!hasModule || (inherit ? diagnosticLogger.clearModuleLevel(moduleId) :
				diagnosticLogger.setModuleLevel(moduleId, moduleLevel))) &&
			(!hasSerial && !hasNand || diagnosticLogger.setOutputs(serialEnabled, nandEnabled));
		request->send(saved ? 200 : 500, "application/json", saved ? "{\"ok\":true}" :
			"{\"ok\":false,\"reason\":\"nvs_write_failed\"}");
	});

	server.on("/debug", HTTP_GET, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/debug")) return;
		DiagnosticLoggerConfig config;
		DiagnosticLoggerMetrics loggerMetrics;
		DiagnosticStoreMetrics storeMetrics;
		diagnosticLogger.getConfig(config);
		diagnosticLogger.getMetrics(loggerMetrics);
		storageManager.diagnostics().getMetrics(storeMetrics);
		const uint32_t usedPercent = storeMetrics.capacityBytes
			? min(100U, storeMetrics.usedBytes * 100U / storeMetrics.capacityBytes) : 0;
		String json;
		json.reserve(512);
		json = "{\"globalLevel\":" + String(uint8_t(config.globalLevel)) +
			",\"serial\":" + (config.serialEnabled ? "true" : "false") +
			",\"nand\":" + (config.nandEnabled ? "true" : "false") +
			",\"queue\":{\"capacity\":" + String(DiagnosticLogger::queueLength) + ",\"used\":" + String(loggerMetrics.queueUsed) +
			",\"peak\":" + String(loggerMetrics.queueHighWater) +
			",\"full\":" + String(loggerMetrics.queueFull) +
			",\"lostParts\":" + String(loggerMetrics.lostChunks) +
			",\"incomplete\":" + String(loggerMetrics.incompleteMessages) +
			",\"truncated\":" + String(loggerMetrics.truncatedMessages) +
			",\"stackFreeWords\":" + String(loggerMetrics.stackFreeWords) +
			"},\"serialDrops\":" + String(loggerMetrics.serialDrops) +
			",\"nandDrops\":" + String(loggerMetrics.nandDrops) +
			",\"storage\":{\"ready\":" + (storeMetrics.ready ? "true" : "false") +
			",\"writtenPages\":" + String(storeMetrics.writtenPages) +
			",\"failedWrites\":" + String(storeMetrics.failedWrites) +
			",\"recoveredPages\":" + String(storeMetrics.recoveredPages) +
			",\"block\":" + String(storeMetrics.currentBlock) +
			",\"page\":" + String(storeMetrics.currentPage) +
			",\"activeBytes\":" + String(storeMetrics.activeBytes) +
			",\"recordsThisRun\":" + String(storeMetrics.recordsThisRun) +
			",\"usedBlocks\":" + String(storeMetrics.usedBlocks) +
			",\"usedPages\":" + String(storeMetrics.usedPages) +
			",\"usedBytes\":" + String(storeMetrics.usedBytes) +
			",\"capacityBytes\":" + String(storeMetrics.capacityBytes) +
			",\"usedPercent\":" + String(usedPercent) +
			",\"formatting\":" + (storeMetrics.formatting ? "true" : "false") +
			",\"formatDone\":" + (storeMetrics.formatDone ? "true" : "false") +
			",\"formatSuccess\":" + (storeMetrics.formatSuccess ? "true" : "false") +
			",\"formatBlocksDone\":" + String(storeMetrics.formatBlocksDone) +
			",\"formatBlocksTotal\":" + String(storeMetrics.formatBlocksTotal) +
			",\"formatBytesDone\":" + String(storeMetrics.formatBytesDone) +
			",\"formatBytesErased\":" + String(storeMetrics.formatBytesErased) +
			",\"formatBytesTotal\":" + String(storeMetrics.formatBytesTotal) +
			",\"formatPercent\":" + String(storeMetrics.formatPercent) + "},\"modules\":[";
		for (uint8_t index = 0; index < DiagnosticLogger::getModuleCount(); ++index) {
			uint32_t moduleId;
			const char* name;
			if (!DiagnosticLogger::getModuleInfo(index, moduleId, name)) continue;
			if (index) json += ',';
			json += "{\"id\":" + String(moduleId) + ",\"name\":\"" + name +
				"\",\"level\":" + String(config.moduleLevels[index]) + '}';
		}
		json += "]}";
		request->send(200, "application/json", json);
	});

	server.on("/manager/discovery", HTTP_GET, [](AsyncWebServerRequest* request) {
		String response;
		managerGetDiscoveryJson(response);
		request->send(200, "application/json", response);
		});

	server.on("/manager/status", HTTP_GET, [](AsyncWebServerRequest* request) {
		String response;
		managerGetStatusJson(response);
		request->send(200, "application/json", response);
		});

	server.on("/recording/maintenance", HTTP_GET | HTTP_POST, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/recording/maintenance")) return;
		if (request->method() == HTTP_POST) {
			// Un formulario de otro sitio no puede adjuntar esta cabecera; no se habilita por CORS.
			if (!request->hasHeader("X-PowerMeter-Maintenance") ||
				request->getHeader("X-PowerMeter-Maintenance")->value() != "1") {
				request->send(403, "application/json", "{\"error\":\"maintenance_header_required\"}");
				return;
			}
			const auto* param = request->getParam("paused", true);
			if (!param || (param->value() != "1" && param->value() != "0")) {
				request->send(400, "application/json", "{\"error\":\"invalid_pause\"}");
				return;
			}
			if (!setRecordingPaused(param->value() == "1")) {
				request->send(503, "application/json", "{\"error\":\"pause_not_saved\"}");
				return;
			}
		}
		auto* response = request->beginResponse(200, "application/json",
			isRecordingPaused() ? "{\"paused\":true}" : "{\"paused\":false}");
		response->addHeader("Cache-Control", "no-store");
		request->send(response);
		});

	server.on("/storage/test", HTTP_POST, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/storage/test")) return;
		if (!flashDetected) {
			request->send(503, "application/json", "{\"schemaVersion\":1,\"success\":false,\"reason\":\"nand_not_detected\"}");
			return;
		}
		if (storageManager.state() != StorageState::unformatted) {
			request->send(409, "application/json", "{\"schemaVersion\":1,\"success\":false,\"reason\":\"storage_active\"}");
			return;
		}
		if (!nandDiagnosticTryAcquire()) {
			request->send(409, "application/json", "{\"schemaVersion\":1,\"success\":false,\"reason\":\"diagnostic_busy\"}");
			return;
		}

		const WinbondSpiNandGeometry& geometry = eventFlash.geometry();
		uint16_t testBlock = geometry.blockCount - 1;
		if (request->hasParam("block", true)) {
			const long requestedBlock = request->getParam("block", true)->value().toInt();
			if (requestedBlock < 0 || requestedBlock >= geometry.blockCount) {
				nandDiagnosticRelease();
				request->send(400, "application/json", "{\"schemaVersion\":1,\"success\":false,\"reason\":\"invalid_block\"}");
				return;
			}
			testBlock = uint16_t(requestedBlock);
		}
		WinbondSpiNandTestResult result;
		eventFlash.runBlockTest(testBlock, result);
		nandDiagnosticRelease();

		char json[640];
		snprintf(json, sizeof(json), "{\"schemaVersion\":1,\"success\":%s,\"model\":\"%s\","
			"\"capacityBytes\":%u,\"blockCount\":%u,\"pageDataSize\":%u,\"spareSize\":%u,\"block\":%u,"
			"\"badBlock\":%s,\"badBlockMarker\":\"%02X\","
			"\"registers\":{\"protectionBefore\":\"%02X\",\"protectionDuring\":\"%02X\","
			"\"configurationBefore\":\"%02X\",\"configurationDuring\":\"%02X\"},"
			"\"erase\":{\"ok\":%s,\"status\":\"%02X\",\"timeUs\":%u},"
			"\"program\":{\"ok\":%s,\"status\":\"%02X\",\"timeUs\":%u},"
			"\"read\":{\"ok\":%s,\"status\":\"%02X\",\"timeUs\":%u},"
			"\"dataMatch\":%s,\"expectedCrc32\":\"%08X\",\"readCrc32\":\"%08X\"}",
			result.success ? "true" : "false", eventFlash.modelName(), eventFlash.capacityBytes(),
			geometry.blockCount, geometry.pageDataSize, geometry.spareSize, result.block,
			result.badBlock ? "true" : "false", result.badBlockMarker,
			result.protectionBefore, result.protectionDuring,
			result.configurationBefore, result.configurationDuring,
			result.eraseOk ? "true" : "false", result.eraseStatus, result.eraseUs,
			result.programOk ? "true" : "false", result.programStatus, result.programUs,
			result.readOk ? "true" : "false", result.readStatus, result.readUs,
			result.dataMatch ? "true" : "false", result.expectedCrc32, result.readCrc32);
		auto* response = request->beginResponse(result.success ? 200 : 500, "application/json", json);
		response->addHeader("Cache-Control", "no-store");
		request->send(response);
		});

	server.on("/storage/benchmark", HTTP_GET | HTTP_POST, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/storage/benchmark")) return;
		if (request->method() == HTTP_POST) {
			const String modeText = request->hasParam("mode", true) ? request->getParam("mode", true)->value() : "quick";
			const uint8_t speedMHz = request->hasParam("speedMHz", true) ? request->getParam("speedMHz", true)->value().toInt() : 20;
			const uint16_t startBlock = request->hasParam("startBlock", true) ? request->getParam("startBlock", true)->value().toInt() : 0;
			const uint16_t blockCount = request->hasParam("blockCount", true) ? request->getParam("blockCount", true)->value().toInt() : 0;
			if (modeText != "quick" && modeText != "full" && modeText != "verify") {
				request->send(400, "application/json", "{\"schemaVersion\":1,\"started\":false,\"reason\":\"invalid_mode\"}"); return;
			}
			const NandBenchmarkMode mode = modeText == "full" ? NandBenchmarkMode::full :
				modeText == "verify" ? NandBenchmarkMode::verify : NandBenchmarkMode::quick;
			if (!nandBenchmarkStart(mode, speedMHz, startBlock, blockCount)) {
				request->send(409, "application/json", "{\"schemaVersion\":1,\"started\":false,\"reason\":\"invalid_speed_or_busy\"}"); return;
			}
		}
		String json;
		nandBenchmarkGetJson(json);
		auto* response = request->beginResponse(request->method() == HTTP_POST ? 202 : 200, "application/json", json);
		response->addHeader("Cache-Control", "no-store");
		request->send(response);
		});

	server.on("/storage/benchmark/cancel", HTTP_POST, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/storage/benchmark/cancel")) return;
		request->send(nandBenchmarkCancel() ? 202 : 409, "application/json",
			"{\"schemaVersion\":1,\"cancelRequested\":true}");
		});

	server.on("/storage/partition/format", HTTP_POST, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/storage/partition/format")) return;
		String confirm, name;
		if (request->hasParam("confirm", true)) confirm = request->getParam("confirm", true)->value();
		if (request->hasParam("partition", true)) name = request->getParam("partition", true)->value();
		if (confirm != "FORMAT") {
			request->send(400, "application/json", "{\"ok\":false,\"error\":\"confirmation_required\"}");
			return;
		}
		StoragePartitionId id;
		if (name == "history") id = StoragePartitionId::history;
		else if (name == "waveEvents") id = StoragePartitionId::waveEvents;
		else if (name == "gridEvents") id = StoragePartitionId::gridEvents;
		else if (name == "diagnostics") id = StoragePartitionId::diagnostics;
		else if (name == "webFsA") id = StoragePartitionId::webFsA;
		else if (name == "webFsB") id = StoragePartitionId::webFsB;
		else {
			request->send(400, "application/json", "{\"ok\":false,\"error\":\"unknown_partition\"}");
			return;
		}
		if (id == StoragePartitionId::diagnostics) {
			if (!diagnosticReadMutex || xSemaphoreTake(diagnosticReadMutex, pdMS_TO_TICKS(5000)) != pdTRUE) {
				request->send(503, "application/json", "{\"ok\":false,\"error\":\"diagnostic_reader_unavailable\"}");
				return;
			}
			if (diagnosticLogger.isFormatRunning()) {
				xSemaphoreGive(diagnosticReadMutex);
				request->send(409, "application/json", "{\"ok\":false,\"error\":\"format_in_progress\"}");
				return;
			}
			for (DiagnosticReadSession& session : diagnosticReadSessions) {
				if (!session.isAvailable()) {
					xSemaphoreGive(diagnosticReadMutex);
					request->send(409, "application/json", "{\"ok\":false,\"error\":\"diagnostic_read_in_progress\"}");
					return;
				}
			}
			for (DiagnosticReadSession& session : diagnosticReadSessions) session.invalidate();
			const bool started = storageManager.startPartitionFormat(id);
			xSemaphoreGive(diagnosticReadMutex);
			request->send(started ? 202 : 409, "application/json", started
				? "{\"ok\":true,\"formatting\":true}"
				: "{\"ok\":false,\"error\":\"storage_busy_or_unavailable\"}");
			return;
		}
		const bool started = storageManager.startPartitionFormat(id);
		request->send(started ? 202 : 409, "application/json", started
			? "{\"ok\":true,\"formatting\":true}"
			: "{\"ok\":false,\"error\":\"storage_busy_or_unavailable\"}");
	});

	// Mantener antes de /storage: el servidor tambien hace coincidir rutas por prefijo.
	server.on("/storage/test-download", HTTP_GET, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/storage/test-download")) return;
		dataReadGuard channel(request);
		if (!channel) return;
		StorageManagerStatus status;
		storageManager.getStatus(status);
		const size_t defaultSize = 3U * 1024U * 1024U;
		size_t size = request->hasParam("size") ? strtoul(request->getParam("size")->value().c_str(), nullptr, 10) : defaultSize;
		if (status.state != StorageState::ready || !size || size > status.history.usableBytes) {
			request->send(400, "application/json", "{\"schemaVersion\":1,\"ok\":false,\"reason\":\"invalid_size_or_storage_unavailable\"}");
			return;
		}
		if (!nandReadSession.begin(storageManager.partition(StoragePartitionId::history), size)) {
			request->send(409, "application/json", "{\"schemaVersion\":1,\"ok\":false,\"reason\":\"download_busy\"}");
			return;
		}
		const uint32_t sessionId = nandReadSession.getId();
		AsyncWebServerResponse* response = request->beginResponse("application/octet-stream", size,
			[sessionId](uint8_t* buffer, size_t maxLen, size_t index) -> size_t {
				return nandReadSession.copyChunk(buffer, maxLen, index, sessionId);
			});
		retainDataRead();
		request->onDisconnect([sessionId]() { nandReadSession.cancel(sessionId); releaseDataRead(); });
		response->addHeader("Content-Disposition", "attachment; filename=nand-history-test.bin");
		response->addHeader("Cache-Control", "no-store");
		request->send(response);
		});

	server.on("/storage", HTTP_GET, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/storage")) return;
		StorageManagerStatus status;
		storageManager.getStatus(status);
		const bool includeDetails = request->hasParam("detail") && request->getParam("detail")->value() == "1";
		HistoryReadSessionMetrics historyReadMetrics{};
		if (includeDetails) HistoryReadSession::getMetrics(historyReadMetrics);
		String json;
		json.reserve(includeDetails ? 3600 : 1300);
		json += "{\"state\":\"";
		json += storageStateName(status.state);
		json += "\",\"nand\":{\"blocks\":";
		json += status.nandBlockCount;
		json += ",\"capacityBytes\":";
		json += status.capacityBytes;
		json += "},\"partitions\":{\"history\":";
		appendPartitionStatus(json, status.history, status.historyFormat);
		json += ",\"waveEvents\":";
		appendPartitionStatus(json, status.waveEvents, status.waveEventsFormat);
		json += ",\"gridEvents\":";
		appendPartitionStatus(json, status.gridEvents, status.gridEventsFormat);
		json += ",\"diagnostics\":";
		appendPartitionStatus(json, status.diagnostics, status.diagnosticsFormat);
		json += ",\"webFsA\":";
		appendPartitionStatus(json, status.webFsA, status.webFsAFormat);
		json += ",\"webFsB\":";
		appendPartitionStatus(json, status.webFsB, status.webFsBFormat);
		json += "},\"historyStore\":{\"writtenPages\":";
		json += status.historyStore.writtenPages;
		json += ",\"mountReadyMs\":";
		json += status.historyStore.mountReadyMs;
		json += ",\"writeReadyMs\":";
		json += status.historyStore.writeReadyMs;
		if (includeDetails) {
			json += ",\"acceptedSamples\":";
			json += status.historyStore.acceptedSamples;
			json += ",\"rejectedSamples\":";
			json += status.historyStore.rejectedSamples;
			json += ",\"failedPages\":";
			json += status.historyStore.failedPages;
			json += ",\"verificationFailures\":";
			json += status.historyStore.verificationFailures;
			json += ",\"activeSamples\":";
			json += status.historyStore.activeSamples;
			json += ",\"block\":";
			json += status.historyStore.currentBlock;
			json += ",\"page\":";
			json += status.historyStore.currentPage;
			json += ",\"writePending\":";
			json += status.historyStore.writePending ? "true" : "false";
		}
		json += "},\"gridStore\":{\"recoveredEvents\":";
		json += status.gridStore.recoveredEvents;
		json += ",\"acceptedEvents\":";
		json += status.gridStore.acceptedEvents;
		json += ",\"mountReadyMs\":";
		json += status.gridStore.mountReadyMs;
		json += ",\"writeReadyMs\":";
		json += status.gridStore.writeReadyMs;
		if (includeDetails) {
			json += ",\"firstObserveMs\":";
			json += status.gridStore.firstObserveMs;
			json += ",\"discardedCandidates\":";
			json += status.gridStore.discardedCandidates;
			json += ",\"writtenPages\":";
			json += status.gridStore.writtenPages;
			json += ",\"failedPages\":";
			json += status.gridStore.failedPages;
			json += ",\"failedEvents\":";
			json += status.gridStore.failedEvents;
			json += ",\"nextEventId\":";
			json += status.gridStore.nextEventId;
			json += ",\"captureActive\":";
			json += status.gridStore.captureActive ? "true" : "false";
			json += ",\"rootPending\":";
			json += status.gridStore.rootPending ? "true" : "false";
		}
		json += "},\"format\":{\"active\":";
		json += status.format.active ? "true" : "false";
		json += ",\"completed\":";
		json += status.format.completed ? "true" : "false";
		json += ",\"failed\":";
		json += status.format.failed ? "true" : "false";
		json += ",\"currentBlock\":";
		json += status.format.currentBlock;
		json += ",\"totalBlocks\":";
		json += status.format.totalBlocks;
		json += ",\"scannedBlocks\":";
		json += status.format.scannedBlocks;
		json += ",\"erasedBlocks\":";
		json += status.format.erasedBlocks;
		json += ",\"usableBlocks\":";
		json += status.format.usableBlocks;
		json += ",\"badBlocks\":";
		json += status.format.badBlocks;
		json += ",\"failedBlocks\":";
		json += status.format.failedBlocks;
		json += "}";
		if (includeDetails) {
			const uint32_t recentAgeUs = status.ioMetrics.recentWindowStartedUs ?
				micros() - status.ioMetrics.recentWindowStartedUs : UINT32_MAX;
			const bool recentActive = recentAgeUs < 1000000U;
			const uint32_t recentReadBytes = recentActive ? status.ioMetrics.recentReadBytes : 0;
			const uint32_t recentWrittenBytes = recentActive ? status.ioMetrics.recentWrittenBytes : 0;
			json += ",\"system\":{\"uptimeMs\":";
			json += millis();
			json += ",\"resetReason\":\"";
			json += resetReasonName(esp_reset_reason());
			json += "\",\"freeHeap\":";
			json += ESP.getFreeHeap();
			json += ",\"minFreeHeap\":";
			json += ESP.getMinFreeHeap();
			json += ",\"free8\":";
			json += heap_caps_get_free_size(MALLOC_CAP_8BIT);
			json += ",\"largest8\":";
			json += heap_caps_get_largest_free_block(MALLOC_CAP_8BIT);
			json += ",\"min8\":";
			json += heap_caps_get_minimum_free_size(MALLOC_CAP_8BIT);
			json += "},\"tasks\":{\"meterStackFreeWords\":";
			json += meterGetStackFreeWords();
			json += "},\"boot\":";
			bootTimingAppendJson(json);
			json += ",\"historyRecovery\":{\"headerReads\":";
			json += status.historyRecovery.headerReads;
			json += ",\"validHeaders\":";
			json += status.historyRecovery.validHeaders;
			json += ",\"elapsedUs\":";
			json += status.historyRecovery.elapsedUs;
			json += ",\"historyFound\":";
			json += status.historyRecovery.historyFound ? "true" : "false";
			json += "},\"historyRead\":{\"emptyBufferCalls\":";
			json += historyReadMetrics.emptyBufferCalls;
			json += ",\"emptyBufferEpisodes\":";
			json += historyReadMetrics.emptyBufferEpisodes;
			json += ",\"totalBufferWaitUs\":";
			managerAppendUint64(json, historyReadMetrics.totalBufferWaitUs);
			json += ",\"lastBufferWaitUs\":";
			json += historyReadMetrics.lastBufferWaitUs;
			json += ",\"maxBufferWaitUs\":";
			json += historyReadMetrics.maxBufferWaitUs;
			HistoryReadTimings readTimings;
			HistoryReadSession::getTimings(readTimings);
			const char* timingNames[] = {"nand", "prepare", "queue"};
			const HistoryReadTiming* timings[] = {&readTimings.nand, &readTimings.prepare, &readTimings.queue};
			for (uint8_t index = 0; index < 3; ++index) {
				const auto& timing = *timings[index];
				json += ",\""; json += timingNames[index]; json += "\":{\"count\":"; json += timing.count;
				json += ",\"totalUs\":"; managerAppendUint64(json, timing.totalUs);
				json += ",\"maxUs\":"; json += timing.maxUs;
				json += ",\"over1ms\":"; json += timing.over1ms;
				json += ",\"over2ms\":"; json += timing.over2ms;
				json += ",\"over5ms\":"; json += timing.over5ms;
				json += ",\"over10ms\":"; json += timing.over10ms;
				json += '}';
			}
			json += "},\"io\":{\"readBytes\":";
			json += status.ioMetrics.bytesRead;
			json += ",\"writtenBytes\":";
			json += status.ioMetrics.bytesWritten;
			json += ",\"highQueueMax\":";
			json += status.ioMetrics.maxQueueDepth[uint8_t(StoragePriority::high)];
			json += ",\"mediumQueueMax\":";
			json += status.ioMetrics.maxQueueDepth[uint8_t(StoragePriority::medium)];
			json += ",\"lowQueueMax\":";
			json += status.ioMetrics.maxQueueDepth[uint8_t(StoragePriority::low)];
			json += ",\"stackFreeWords\":";
			json += status.ioMetrics.stackFreeWords;
			json += ",\"lastOperation\":\"";
			json += nandOperationName(status.ioMetrics.lastOperation);
			json += "\",\"lastError\":\"";
			json += nandIoErrorName(status.ioMetrics.lastError);
			json += "\",\"recent\":{\"active\":";
			json += recentActive ? "true" : "false";
			json += ",\"windowAgeUs\":";
			json += recentActive ? recentAgeUs : 0;
			json += ",\"readBytes\":";
			json += recentReadBytes;
			json += ",\"writtenBytes\":";
			json += recentWrittenBytes;
			json += ",\"readBytesPerSecond\":";
			json += recentActive ? nandRateBytesPerSecond(recentReadBytes, recentAgeUs) : 0;
			json += ",\"writeBytesPerSecond\":";
			json += recentActive ? nandRateBytesPerSecond(recentWrittenBytes, recentAgeUs) : 0;
			json += "},\"operations\":{";
			appendNandOperationMetrics(json, "read", status.ioMetrics, NandOperation::readPage);
			json += ",";
			appendNandOperationMetrics(json, "program", status.ioMetrics, NandOperation::programPage);
			json += ",";
			appendNandOperationMetrics(json, "erase", status.ioMetrics, NandOperation::eraseBlock);
			json += ",";
			appendNandOperationMetrics(json, "badBlockMarker", status.ioMetrics, NandOperation::readBadBlockMarker);
			json += "}}";
		}
		json += "}";
		auto* response = request->beginResponse(200, "application/json", json);
		response->addHeader("Cache-Control", "no-store");
		request->send(response);
		});

	server.on("/storage/format", HTTP_POST, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/storage/format")) return;
		if (!flashDetected) {
			request->send(503, "application/json", "{\"schemaVersion\":1,\"started\":false,\"reason\":\"nand_not_detected\"}");
			return;
		}
		String confirm;
		if (request->hasParam("confirm", true)) confirm = request->getParam("confirm", true)->value();
		if (confirm != "FORMAT") {
			request->send(400, "application/json", "{\"schemaVersion\":1,\"started\":false,\"reason\":\"confirmation_required\"}");
			return;
		}
		if (!storageManager.startFormat()) {
			request->send(409, "application/json", "{\"schemaVersion\":1,\"started\":false,\"reason\":\"storage_unavailable_or_busy\"}");
			return;
		}
		request->send(202, "application/json", "{\"schemaVersion\":1,\"started\":true,\"state\":\"formatting\"}");
		});

	server.on("/telemetry", HTTP_GET, [](AsyncWebServerRequest* request) {
		String response;
		managerGetTelemetryCurrentJson(response);
		request->send(200, "application/json", response);
		});

	server.on("/history/config", HTTP_GET, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/history/config")) return;
		HistoryRecorderConfig config;
		historyRecorder.getConfig(config);
		AsyncWebServerResponse* response = request->beginResponse(200, "application/json", historyConfigJson());
		response->addHeader("Cache-Control", "no-store");
		request->send(response);
	});

	server.on("/history/estimate", HTTP_GET, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/history/estimate")) return;
		HistoryRecorderConfig config;
		historyRecorder.getConfig(config);
		if (!parseHistoryOptions(request, false, false, config)) {
			request->send(400, "application/json", "{\"ok\":false,\"reason\":\"invalid_history_options\"}");
			return;
		}
		if (!HistoryRecorder::isConfigSupported(config)) {
			request->send(422, "application/json", "{\"ok\":false,\"reason\":\"unsupported_history_config\"}");
			return;
		}
		StorageManagerStatus status;
		storageManager.getStatus(status);
		if (status.state != StorageState::ready) {
			request->send(503, "application/json", "{\"ok\":false,\"reason\":\"storage_unavailable\"}");
			return;
		}
		String json = "{";
		appendHistoryEstimate(json, config, status);
		json += "}";
		AsyncWebServerResponse* response = request->beginResponse(200, "application/json", json);
		response->addHeader("Cache-Control", "no-store");
		request->send(response);
	});

	server.on("/history/config", HTTP_POST, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/history/config")) return;
		HistoryRecorderConfig config;
		historyRecorder.getConfig(config);
		if (!parseHistoryOptions(request, true, true, config)) {
			request->send(400, "application/json", "{\"ok\":false,\"reason\":\"invalid_history_options\"}");
			return;
		}
		if (!HistoryRecorder::isConfigSupported(config)) {
			request->send(422, "application/json", "{\"ok\":false,\"reason\":\"unsupported_history_config\"}");
			return;
		}
		if (!historyRecorder.setConfig(config)) { request->send(409, "application/json", "{\"error\":\"config_busy\"}"); return; }
		AsyncWebServerResponse* response = request->beginResponse(202, "application/json", historyConfigJson());
		response->addHeader("Cache-Control", "no-store");
		request->send(response);
	});

	// Registra la ruta raíz después de /history/data porque el servidor también coincide por prefijo.
	auto registerHistoryRoot = []() {
	server.on("/history", HTTP_GET, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/history")) return;
		StorageManagerStatus status;
		storageManager.getStatus(status);
		if (request->hasParam("from") || request->hasParam("to") || request->hasParam("last")) {
			if (historyPlanRunning) { sendHistoryPlanPending(request); return; }
			dataReadGuard channel(request);
			if (!channel) return;
			if (status.state != StorageState::ready) {
				request->send(503, "application/json", "{\"schemaVersion\":1,\"ok\":false,\"reason\":\"storage_unavailable\"}");
				return;
			}
			uint32_t fromTimestamp = 0, toTimestamp = 0;
			const HistoryRangeStatus rangeStatus = resolveHistoryRange(request, fromTimestamp, toTimestamp);
			if (rangeStatus != HistoryRangeStatus::ready) {
				request->send(rangeStatus == HistoryRangeStatus::empty ? 404 : 400, "application/json",
					rangeStatus == HistoryRangeStatus::empty ? "{\"schemaVersion\":1,\"ok\":false,\"reason\":\"history_empty\"}" :
					"{\"schemaVersion\":1,\"ok\":false,\"reason\":\"invalid_time_range\"}");
				return;
			}
			char identity[32] = {};
			if (!historyCacheIdentity(identity, sizeof(identity))) { request->send(503); return; }
			std::unique_ptr<httpHistoryPlan> job(takeHttpHistoryPlan(request, fromTimestamp, toTimestamp, identity));
			if (!job) return;
			const auto& plan = job->plan;
			const auto planStatus = job->status;
			if (planStatus != HistoryReadPlanStatus::ready) {
				const char* reason = planStatus == HistoryReadPlanStatus::noData ? "history_empty_in_range" :
					planStatus == HistoryReadPlanStatus::rangeTooLarge ? "range_too_large" : "history_read_failed";
				String json = String("{\"schemaVersion\":1,\"ok\":false,\"reason\":\"") + reason + "\",\"searchElapsedUs\":";
				json += plan.searchElapsedUs;
				json += ",\"searchHeaderReads\":";
				json += plan.searchHeaderReads;
				json += "}";
				request->send(planStatus == HistoryReadPlanStatus::noData ? 404 :
					planStatus == HistoryReadPlanStatus::rangeTooLarge ? 413 : 503, "application/json",
					json);
				return;
			}
			const uint32_t validPages = plan.storedPageCount + (plan.includesActivePage ? 1U : 0U);
			const uint32_t skippedPages = plan.physicalPageCount - plan.storedPageCount;
			String json = "{\"schemaVersion\":1,\"from\":";
			json += job->from;
			json += ",\"to\":";
			json += job->to;
			json += ",\"searchElapsedUs\":";
			json += plan.searchElapsedUs;
			json += ",\"searchHeaderReads\":";
			json += plan.searchHeaderReads;
			json += ",\"validPages\":";
			json += validPages;
			json += ",\"nandPages\":";
			json += plan.storedPageCount;
			json += ",\"physicalPages\":";
			json += plan.physicalPageCount;
			json += ",\"skippedInvalidPages\":";
			json += skippedPages;
			json += ",\"includesActivePage\":";
			json += plan.includesActivePage ? "true" : "false";
			json += ",\"samples\":";
			json += plan.sampleCount + plan.activeSampleCount;
			json += ",\"downloadBytes\":";
			json += (plan.physicalPageCount + (plan.includesActivePage ? 1U : 0U)) * HistoryFormat::pageSize;
			json += ",\"hasGaps\":";
			json += skippedPages ? "true" : "false";
			json += "}";
			AsyncWebServerResponse* response = request->beginResponse(200, "application/json", json);
			response->addHeader("Cache-Control", "no-store");
			request->send(response);
			return;
		}
		uint32_t oldestTimestamp = 0, newestTimestamp = 0;
		storageManager.history().getTimestampRange(oldestTimestamp, newestTimestamp);
		HistoryRecorderConfig historyConfig;
		historyRecorder.getConfig(historyConfig);
		const uint32_t capacityPages = uint32_t(status.history.usableBlockCount) * WinbondSpiNand::pagesPerBlock;
		const uint32_t committedPages = status.historyStore.hasCommittedPages ? min(status.historyStore.latestSequence + 1U, capacityPages) : 0;
		String json = "{\"schemaVersion\":1,\"ready\":";
		json += status.state == StorageState::ready ? "true" : "false";
		json += ",\"oldestTimestamp\":";
		json += oldestTimestamp;
		json += ",\"newestTimestamp\":";
		json += newestTimestamp;
		json += ",\"committedPages\":";
		json += committedPages;
		json += ",\"committedBytes\":";
		json += uint32_t(committedPages * HistoryFormat::pageSize);
		json += ",\"activeSamples\":";
		json += status.historyStore.activeSamples;
		json += ",\"activeBytes\":";
		json += uint32_t(status.historyStore.activeSamples) * HistoryFormat::sampleSize(historyConfig.groupConfig);
		char identity[32] = {};
		historyCacheIdentity(identity, sizeof(identity));
		json += ",\"identity\":\"";
		json += identity;
		json += "\",\"committedTo\":";
		json += status.historyStore.newestTimestamp;
		json += ",\"latestSequence\":";
		json += status.historyStore.latestSequence;
		json += ",\"writePending\":";
		json += status.historyStore.writePending ? "true" : "false";
		json += ",\"pageSize\":";
		json += HistoryFormat::pageSize;
		json += "}";
		AsyncWebServerResponse* response = request->beginResponse(200, "application/json", json);
		response->addHeader("Cache-Control", "no-store");
		request->send(response);
		});
	};

	server.on("/history/data", HTTP_GET, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/history/data")) return;
		if (historyPlanRunning) { sendHistoryPlanPending(request); return; }
		dataReadGuard channel(request);
		if (!channel) return;
		if (request->hasParam("bg")) {
			bool busy = scopeWS.count() || nandReadSession.isActive();
			for (auto& reader : historyReadSessions) busy = busy || !reader.isAvailable();
			if (busy) {request->send(409, "application/json", "{\"ok\":false,\"reason\":\"history_background_busy\"}"); return;}
		}
		uint32_t maxPages = 4096, beforeSequence = UINT32_MAX;
		if ((request->hasParam("pages") && (!getUint32Parameter(request, "pages", maxPages) || !maxPages || maxPages > 256)) ||
			(request->hasParam("before") && (!request->hasParam("pages") ||
				!getUint32Parameter(request, "before", beforeSequence) || beforeSequence > 0xFFFFFFU))) {
			request->send(400, "application/json", "{\"ok\":false,\"reason\":\"invalid_chunk\"}"); return;
		}
		char identity[32] = {};
		if (!historyCacheIdentity(identity, sizeof(identity)) ||
			(request->hasParam("identity") && request->getParam("identity")->value() != identity)) {
			request->send(409, "application/json", "{\"ok\":false,\"reason\":\"history_identity_changed\"}"); return;
		}
		StorageManagerStatus status;
		storageManager.getStatus(status);
		if (status.state != StorageState::ready) {
			request->send(503, "application/json", "{\"schemaVersion\":1,\"ok\":false,\"reason\":\"storage_unavailable\"}");
			return;
		}
		uint32_t fromTimestamp = 0, toTimestamp = 0;
		const HistoryRangeStatus rangeStatus = resolveHistoryRange(request, fromTimestamp, toTimestamp);
		if (rangeStatus != HistoryRangeStatus::ready) {
			request->send(rangeStatus == HistoryRangeStatus::empty ? 404 : 400, "application/json",
				rangeStatus == HistoryRangeStatus::empty ? "{\"schemaVersion\":1,\"ok\":false,\"reason\":\"history_empty\"}" :
				"{\"schemaVersion\":1,\"ok\":false,\"reason\":\"invalid_time_range\"}");
			return;
		}
		HistoryReadSession* session = findHistoryReadSession();
		if (!session) {
			request->send(429, "application/json", "{\"schemaVersion\":1,\"ok\":false,\"reason\":\"too_many_history_downloads\"}");
			return;
		}
		std::unique_ptr<httpHistoryPlan> job(takeHttpHistoryPlan(request, fromTimestamp, toTimestamp, identity,
			maxPages, beforeSequence));
		if (!job) return;
		const HistoryReadPlan plan = job->plan;
		const auto planStatus = job->status;
		if (planStatus != HistoryReadPlanStatus::ready) {
			const char* reason = planStatus == HistoryReadPlanStatus::noData ? "history_empty_in_range" :
				planStatus == HistoryReadPlanStatus::rangeTooLarge ? "range_too_large" : "history_read_failed";
			request->send(planStatus == HistoryReadPlanStatus::noData ? 404 :
				planStatus == HistoryReadPlanStatus::rangeTooLarge ? 413 : 503, "application/json",
				String("{\"schemaVersion\":1,\"ok\":false,\"reason\":\"") + reason + "\"}");
			return;
		}
		const bool keepPlan = plan.includesActivePage;
		const uint32_t responseFrom = job->from, responseTo = job->to;
		auto* snapshotOwner = keepPlan ? job.release() : nullptr;
		if (!session->begin(storageManager.partition(StoragePartitionId::history), plan,
			keepPlan ? snapshotOwner->activePage : job->activePage, snapshotOwner,
			keepPlan ? releaseHttpHistoryPlan : nullptr)) {
			request->send(503, "application/json", "{\"schemaVersion\":1,\"ok\":false,\"reason\":\"history_session_unavailable\"}");
			return;
		}
		const size_t dataSize = size_t(plan.physicalPageCount + (plan.includesActivePage ? 1U : 0U)) * HistoryFormat::pageSize;
		const uint32_t sessionId = session->getId();
		AsyncWebServerResponse* response = request->beginResponse("application/octet-stream", dataSize,
			[session, sessionId](uint8_t* buffer, size_t maxLength, size_t offset) -> size_t {
				return session->copyChunk(buffer, maxLength, offset, sessionId);
			});
		retainDataRead();
		request->onDisconnect([session, sessionId]() { session->cancel(sessionId); releaseDataRead(); });
		response->addHeader("Content-Disposition", "attachment; filename=power-meter-history.bin");
		response->addHeader("Cache-Control", "no-store");
		response->addHeader("X-History-From", String(responseFrom));
		response->addHeader("X-History-To", String(responseTo));
		response->addHeader("X-History-Page-Size", String(HistoryFormat::pageSize));
		response->addHeader("X-History-Identity", identity);
		response->addHeader("X-History-First-Sequence", String(plan.firstSequence));
		response->addHeader("X-History-Pages", String(plan.physicalPageCount));
		response->addHeader("Access-Control-Expose-Headers", "X-History-Identity,X-History-First-Sequence,X-History-Pages");
		request->send(response);
		});
	registerHistoryRoot();

	// Registra la raíz después de las subrutas para que no las intercepte.
	auto registerGridEventsRoot = []() {
	server.on("/grid-events", HTTP_GET, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/grid-events")) return;
		StorageManagerStatus status;
		storageManager.getStatus(status);
		GridEventCatalog catalog;
		const bool ready = status.state == StorageState::ready && status.gridEvents.enabled &&
			storageManager.gridEvents().getCatalog(catalog);
		String json = "{\"schemaVersion\":1,\"ready\":";
		json += ready ? "true" : "false";
		json += ",\"pageSize\":";
		json += GridEventFormat::pageSize;
		json += ",\"partitionBytes\":";
		json += status.gridEvents.usableBytes;
		json += ",\"eventCount\":";
		json += catalog.eventCount;
		json += ",\"oldestId\":";
		json += catalog.oldestId;
		json += ",\"newestId\":";
		json += catalog.newestId;
		json += ",\"captureActive\":";
		json += status.gridStore.captureActive ? "true" : "false";
		json += ",\"writtenPages\":";
		json += status.gridStore.writtenPages;
		json += ",\"points\":";
		json += status.gridStore.completedPoints;
		json += ",\"limited\":";
		json += status.gridStore.limitedPoints;
		json += ",\"dropped\":";
		json += status.gridStore.droppedRecords;
		json += "}";
		auto* response = request->beginResponse(200, "application/json", json);
		response->addHeader("Cache-Control", "no-store");
		request->send(response);
		});
	};

	// Las rutas especificas van antes de sus prefijos: evita que otra ruta intercepte la descarga.
	server.on("/capture-cache", HTTP_GET, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/capture-cache")) return;
		uint64_t fast = 0, wave = 0;
		const bool ready = storageManager.isReady() && !storageManager.partition(StoragePartitionId::gridEvents).isFormatting() &&
			!storageManager.partition(StoragePartitionId::waveEvents).isFormatting() && storageManager.getEventCacheEpochs(fast, wave);
		char json[224];
		snprintf(json, sizeof(json), "{\"schemaVersion\":1,\"ready\":%s,\"deviceId\":\"%012llx\",\"fastEpoch\":\"%016llx\",\"waveEpoch\":\"%016llx\"}",
			ready ? "true" : "false", ESP.getEfuseMac() & 0xFFFFFFFFFFFFULL, fast, wave);
		auto* response = request->beginResponse(200, "application/json", json);
		response->addHeader("Cache-Control", "no-store"); request->send(response);
	});
	waveCatalogHttpBegin(server);
	server.on("/wave-events/refs", HTTP_GET, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/wave-events/refs")) return;
		uint64_t epoch = 0, fastEpoch = 0, waveEpoch = 0;
		uint32_t id = 0;
		if (request->params() != 2 || !getUint32Parameter(request, "waveId", id) || !id ||
			!getUint64Parameter(request, "epoch", epoch) || !epoch) {
			request->send(400, "application/json", "{\"error\":\"invalid_query\"}"); return;
		}
		waveIndexEntry entry;
		const auto state = storageManager.waveEvents().locate(id, entry);
		if (!storageManager.getEventCacheEpochs(fastEpoch, waveEpoch) || waveEpoch != epoch ||
			(state != waveIndexStatus::ready && state != waveIndexStatus::pending)) {
			request->send(404, "application/json", "{\"error\":\"wave_not_available\"}"); return;
		}
		if (state == waveIndexStatus::pending) {
			auto* response = request->beginResponse(202, "application/json", "{\"ready\":false}");
			response->addHeader("Cache-Control", "no-store"); request->send(response); return;
		}
		char json[112];
		snprintf(json, sizeof(json), "{\"id\":%lu,\"block\":%u,\"page\":%u,\"version\":%u}",
			(unsigned long)entry.id, entry.block, entry.page, entry.version);
		auto* response = request->beginResponse(200, "application/json", json);
		response->addHeader("Cache-Control", "no-store"); request->send(response);
	});
	server.on("/wave-events/data", HTTP_GET, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/wave-events/data")) return;
		dataReadGuard channel(request);
		if (!channel) return;
		uint32_t block = 0, id = 0, page = 0, formatVersion = 0;
		const bool legacyRequest = request->params() == 2;
		const bool baseParamsValid = getUint32Parameter(request, "block", block) && getUint32Parameter(request, "waveId", id);
		const bool layoutParamsValid = legacyRequest ||
			(getUint32Parameter(request, "page", page) && getUint32Parameter(request, "version", formatVersion));
		const bool hasEpoch = request->hasParam("epoch");
		uint64_t epoch = 0;
		if (!baseParamsValid || !layoutParamsValid || (!legacyRequest && request->params() != (hasEpoch ? 5 : 4)) ||
			(hasEpoch && (!getUint64Parameter(request, "epoch", epoch) || !epoch)) ||
			block >= 320 || !id || (page != 0 && page != 32) ||
			(formatVersion != waveEventFormat::legacyVersion && formatVersion != waveEventFormat::version)) {
			request->send(400, "text/plain", "invalid_query"); return;
		}
		if (legacyRequest) formatVersion = waveEventFormat::legacyVersion;
		auto& store = storageManager.waveEvents();
		// FAST y Wave comparten las dos paginas de lectura; otra descarga recibe ocupado.
		if (nandReadSession.isActive() || !store.pin(uint16_t(block), uint8_t(page), id, uint8_t(formatVersion))) {
			request->send(409, "text/plain", "wave_unavailable_or_busy"); return;
		}
		uint64_t fastEpoch = 0, waveEpoch = 0;
		if (hasEpoch && (!storageManager.getEventCacheEpochs(fastEpoch, waveEpoch) || waveEpoch != epoch)) {
			store.unpin(); request->send(404, "text/plain", "wave_generation_changed"); return;
		}
		const uint32_t pageCount = formatVersion == waveEventFormat::legacyVersion ? 64 : 32;
		const size_t contentLength = size_t(pageCount) * 2048;
		if (!nandReadSession.begin(storageManager.partition(StoragePartitionId::waveEvents), uint16_t(block), uint8_t(page), pageCount,
			[]() { storageManager.waveEvents().unpin(); })) {
			store.unpin(); request->send(503, "text/plain", "wave_reader_unavailable"); return;
		}
		const uint32_t sessionId = nandReadSession.getId();
		AsyncWebServerResponse* response = request->beginResponse("application/octet-stream", contentLength,
			[sessionId](uint8_t* buffer, size_t length, size_t offset) -> size_t { return nandReadSession.copyChunk(buffer, length, offset, sessionId); });
		retainDataRead();
		request->onDisconnect([sessionId]() { nandReadSession.cancel(sessionId); releaseDataRead(); });
		response->addHeader("Cache-Control", "no-store");
		addCaptureCacheIdentity(response, true);
		request->send(response);
	});
	server.on("/wave-events", HTTP_GET, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/wave-events")) return;
		dataReadGuard channel(request);
		if (!channel) return;
		uint32_t eventId = 0;
		uint64_t unixUs = 0;
		if (!getUint32Parameter(request, "eventId", eventId) || !eventId ||
			!getUint64Parameter(request, "unixUs", unixUs) || request->params() != 2) {
			request->send(400, "text/plain", "eventId_and_unixUs_required"); return;
		}
		waveIndexSnapshot index;
		const auto state = storageManager.waveEvents().lookup(eventId, unixUs, index);
		if (state != waveIndexStatus::ready) {
			const bool pending = state == waveIndexStatus::pending;
			const char* reason = pending ? "wave_index_pending" : state == waveIndexStatus::busy ? "wave_index_busy" :
				state == waveIndexStatus::failed ? "wave_index_read_failed" : "wave_index_unavailable";
			char json[96]; snprintf(json, sizeof(json), "{\"ready\":false,\"reason\":\"%s\"}", reason);
			auto* response = request->beginResponse(pending ? 202 : state == waveIndexStatus::failed ? 500 : 503, "application/json", json);
			response->addHeader("Cache-Control", "no-store");
			if (!pending) response->addHeader("Retry-After", "1");
			request->send(response); return;
		}
		char fastIdentity[32] = {}, waveIdentity[32] = {};
		captureCacheIdentity(false, fastIdentity, sizeof(fastIdentity)); captureCacheIdentity(true, waveIdentity, sizeof(waveIdentity));
		String json = "{\"fastIdentity\":\"";
		json += fastIdentity; json += "\",\"waveIdentity\":\""; json += waveIdentity;
		json += "\",\"eventTimestamp\":"; json += String(double(unixUs) / 1000.0, 1); json += ",\"captures\":[";
		for (uint8_t count = 0; count < index.count; ++count) {
			const auto& capture = index.entries[count];
			if (count) json += ',';
			char item[160];
			snprintf(item, sizeof(item), "{\"id\":%lu,\"block\":%u,\"page\":%u,\"version\":%u,\"triggerUs\":%llu,\"endUs\":%llu}",
				(unsigned long)capture.id, capture.block, capture.page, capture.version, capture.triggerUs, capture.endUs);
			json += item;
		}
		json += "]}";
		request->send(200, "application/json", json);
	});
	eventsHttpBegin(server);
	server.on("/wave/config", HTTP_GET, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/wave/config")) return;
		waveStoreMetrics metrics; storageManager.waveEvents().getMetrics(metrics);
		eventSettingsSnapshot settings; eventSettingsGet(settings);
		const uint16_t requested = settings.config.preMs; const bool saveEnabled = settings.config.waveEnabled;
		const uint8_t pointMask = settings.config.waveMask;
		char json[720];
		snprintf(json, sizeof(json), "{\"preMs\":%u,\"actualPreMs\":%u,\"triggerConfirmMs\":%u,\"reservedBytes\":%lu,\"enabled\":%s,\"capturing\":%s,"
			"\"captures\":%lu,\"committed\":%lu,\"orphans\":%lu,\"gaps\":%lu,\"droppedTriggers\":%lu,"
			"\"failedWrites\":%lu,\"erasedBlocks\":%u,\"pendingLinks\":%lu,\"publishedSlices\":%lu,\"wordHeapBytes\":%lu,\"stackFreeBytes\":%u,\"saveEnabled\":%s,\"occupiedSlots\":%u,\"totalSlots\":%u,\"storedCaptures\":%u,\"pointMask\":%u}", requested,
			metrics.actualPreMs, unsigned(waveConfirmMs), (unsigned long)metrics.reservedBytes, metrics.enabled ? "true" : "false", metrics.capturing ? "true" : "false",
			(unsigned long)metrics.captures, (unsigned long)metrics.committed, (unsigned long)metrics.orphans, (unsigned long)metrics.gaps,
			(unsigned long)metrics.droppedTriggers, (unsigned long)metrics.failedWrites, metrics.erasedBlocks,
			(unsigned long)metrics.pendingLinks, (unsigned long)metrics.publishedSlices, (unsigned long)metrics.wordHeapBytes, metrics.stackFreeBytes,
			saveEnabled ? "true" : "false", metrics.occupiedSlots, metrics.totalSlots, metrics.storedCaptures, pointMask);
		request->send(200, "application/json", json);
	});
	server.on("/wave/config", HTTP_POST, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/wave/config")) return;
		request->send(410, "application/json", "{\"error\":\"use_events_config\"}");
	});
	server.on("/grid-events/data", HTTP_GET, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/grid-events/data")) return;
		dataReadGuard channel(request);
		if (!channel) return;
		StorageManagerStatus status;
		storageManager.getStatus(status);
		if (status.state != StorageState::ready) {
			request->send(503, "application/json", "{\"schemaVersion\":1,\"ok\":false,\"reason\":\"storage_unavailable\"}");
			return;
		}
		uint32_t eventId = 0;
		if (!getUint32Parameter(request, "eventId", eventId) || !eventId || request->params() != 1) {
			request->send(400, "application/json", "{\"schemaVersion\":1,\"ok\":false,\"reason\":\"eventId_required\"}");
			return;
		}
		GridEventIndexEntry entry;
		if (fastListJob.running.load(std::memory_order_acquire) || nandReadSession.isActive()) {
			request->send(429, "application/json", "{\"reason\":\"grid_download_busy\"}");
			return;
		}
		if (!storageManager.gridEvents().findEntry(eventId, entry)) {
			request->send(404, "application/json", "{\"schemaVersion\":1,\"ok\":false,\"reason\":\"event_not_found\"}");
			return;
		}
		if (nandReadSession.isActive() || !nandReadSession.begin(storageManager.partition(StoragePartitionId::gridEvents), entry.block, entry.page, entry.header.pageCount)) {
			request->send(429, "application/json", "{\"schemaVersion\":1,\"ok\":false,\"reason\":\"grid_download_busy\"}");
			return;
		}
		const size_t size = size_t(entry.header.pageCount) * GridEventFormat::pageSize;
		const uint32_t sessionId = nandReadSession.getId();
		AsyncWebServerResponse* response = request->beginResponse("application/octet-stream", size,
			[sessionId](uint8_t* buffer, size_t maxLength, size_t offset) -> size_t { return nandReadSession.copyChunk(buffer, maxLength, offset, sessionId); });
		retainDataRead();
		request->onDisconnect([sessionId]() { nandReadSession.cancel(sessionId); releaseDataRead(); });
		response->addHeader("Content-Disposition", "attachment; filename=power-meter-grid-event-" + String(eventId) + ".bin");
		response->addHeader("Cache-Control", "no-store");
		addCaptureCacheIdentity(response, false);
		request->send(response);
		});

	server.on("/grid-events/list", HTTP_GET, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/grid-events/list")) return;
		StorageManagerStatus status;
		storageManager.getStatus(status);
		if (status.state != StorageState::ready) {
			request->send(503, "application/json", "{\"schemaVersion\":1,\"ok\":false,\"reason\":\"storage_unavailable\"}");
			return;
		}
		uint32_t fromId = 0, toId = 0, last = 0;
		const bool hasFrom = getUint32Parameter(request, "from", fromId);
		const bool hasTo = getUint32Parameter(request, "to", toId);
		const bool hasLast = getUint32Parameter(request, "last", last);
		if ((request->hasParam("from") && !hasFrom) ||
			(request->hasParam("to") && !hasTo) || (request->hasParam("last") && !hasLast)) {
			request->send(400, "application/json", "{\"schemaVersion\":1,\"ok\":false,\"reason\":\"invalid_query\"}");
			return;
		}
		if ((hasLast && (hasFrom || hasTo)) || (!hasLast && (!hasFrom || !hasTo))) {
			request->send(400, "application/json", "{\"schemaVersion\":1,\"ok\":false,\"reason\":\"use_last_or_from_to\"}");
			return;
		}
		if (hasLast && !last) last = 64;
		if (hasLast) { fromId = 0; toId = 0; }
		else if (fromId > toId) { request->send(200, "application/json", "{\"schemaVersion\":1,\"events\":[]}"); return; }
			const uint8_t limit = hasLast ? uint8_t(min<uint32_t>(last, fastListMaxEntries)) :
			uint8_t(min<uint32_t>(toId - fromId, fastListMaxEntries - 1) + 1);
		serveFastList(request, {fromId, toId, limit, hasLast}, [](const FastListQuery& query, fastListJsonWriter& json) {
		GridEventIndexEntry entries[fastListMaxEntries];
		GridEventCatalog catalog;
		const uint8_t count = storageManager.gridEvents().getEntries(query.from, query.to, query.last, entries, query.limit, catalog);
		json.append("{\"schemaVersion\":1,\"eventCount\":");
		json.append(catalog.eventCount);
		json.append(",\"oldestId\":");
		json.append(catalog.oldestId);
		json.append(",\"newestId\":");
		json.append(catalog.newestId);
		json.append(",\"events\":[");
		for (uint8_t index = 0; index < count; ++index) {
			if (index) json.append(",");
			appendGridEventJson(json, entries[index]);
		}
		json.append("]}");
		return json.valid;
		});
		});

	server.on("/grid-events/index-timing", HTTP_GET, [](AsyncWebServerRequest* request) {
		char json[112];
		snprintf(json, sizeof(json), "{\"maxPrepareUs\":%u,\"httpWaitUs\":%u,\"retries\":%u}",
			unsigned(nandReadSession.maxPrepareUs.load()), unsigned(nandReadSession.httpWaitUs.load()),
			unsigned(nandReadSession.retries.load()));
		request->send(200, "application/json", json);
	});
	server.on("/grid-events/stream", HTTP_GET, streamGridEvents);


	server.on("/grid-events/test", HTTP_POST, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/grid-events/test")) return;
		const String type = request->hasParam("type", true) ? request->getParam("type", true)->value() : "mixed";
		const uint8_t code = type.equalsIgnoreCase("state") ? 1 : type.equalsIgnoreCase("dip") ? 2 :
			type.equalsIgnoreCase("swell") ? 3 : type.equalsIgnoreCase("overcurrent") ? 4 : type.equalsIgnoreCase("mixed") ? 5 : 0;
		if (!code) { request->send(400, "application/json", "{\"error\":\"invalid_type\"}"); return; }
		if (!gridEventStoreRequestTest(code)) { request->send(409, "application/json", "{\"error\":\"test_pending\"}"); return; }
		request->send(202, "application/json", "{\"schemaVersion\":1,\"accepted\":true}");
		});
	registerGridEventsRoot();

	server.on("/network/config", HTTP_GET, handleNetworkConfigGet);
	server.on("/network/status", HTTP_GET, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/network/status")) return;
		char json[192];
		snprintf(json, sizeof(json), "{\"apply\":\"%s\",\"connected\":%s,\"address\":\"%s\",\"apAddress\":\"%s\"}",
			networkApplyStatus(), WiFi.isConnected() ? "true" : "false", WiFi.localIP().toString().c_str(), WiFi.softAPIP().toString().c_str());
		auto* response = request->beginResponse(200, "application/json", json);
		response->addHeader("Cache-Control", "no-store"); request->send(response);
	});
	server.on("/network/config", HTTP_POST, handleNetworkConfigPost);
	server.on("/network/mqtt-recovery", HTTP_POST, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/network/mqtt-recovery")) return;
		const auto* header = request->getHeader("X-PowerMeter-Maintenance");
		if (!header || header->value() != "1") { request->send(403); return; }
		const auto* param = request->getParam("enabled", true);
		if (!param || (param->value() != "0" && param->value() != "1")) { request->send(400); return; }
		if (!networkDiagnosticsSetMqttRecovery(param->value() == "1")) { request->send(503); return; }
		request->send(200, "application/json",
			networkDiagnosticsMqttRecoveryEnabled() ? "{\"enabled\":true}" : "{\"enabled\":false}");
	});
	server.on("/network/apply", HTTP_POST, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/network/apply")) return;
		if (request->params() != 1 || !request->hasParam("services", true)) { request->send(400); return; }
		const String value = request->getParam("services", true)->value();
		if (value != "1" && value != "2" && value != "3") { request->send(400); return; }
		networkSettingsGuard guard;
		if (!guard.locked) { request->send(409, "application/json", "{\"error\":\"config_busy\"}"); return; }
		networkQueueApply(uint8_t(value.toInt()));
		request->send(202, "application/json", "{\"ok\":true,\"apply\":\"wait\"}");
	});

	server.on("/network/scan", HTTP_GET, [](AsyncWebServerRequest* request) {
		String status;
		scanWifiGetJson(status);
		request->send(200, "application/json", status);
		});

	server.on("/meter", HTTP_GET, [](AsyncWebServerRequest* request) {
		char value[1280];
		bool valid = true;
		if (request->params() > 0) {
			const String& param = request->getParam(0)->name();
			if (param == "energy")
				valid = Meter.getJsonEnergy(value, sizeof(value));
			else if (param == "fast")
				valid = Meter.getJsonFastMeasures(value, sizeof(value));
			else if (param == "timing") {
				String timing;
				meterTimingGetJson(timing);
				request->send(200, "application/json", timing);
				return;
			}
			else if (param == "phaseR")
				valid = Meter.phaseR.getJson(value, sizeof(value));
			else if (param == "phaseS")
				valid = Meter.phaseS.getJson(value, sizeof(value));
			else if (param == "phaseT")
				valid = Meter.phaseT.getJson(value, sizeof(value));
			else if (param == "neutral")
				valid = Meter.neutral.getJson(value, sizeof(value));
			else if (param == "angles")
				valid = Meter.getJsonAngles(value, sizeof(value));
			else if (param == "thd")
				valid = Meter.getJsonTHD(value, sizeof(value));
			else
			{
				request->send(404, "text/plain", "Page Not Found");
				return;
			}
		}
		else
			valid = Meter.getJsonBasic(value, sizeof(value));
		if (!valid) {
			request->send(500, "application/json", "{\"error\":\"json_buffer_too_small\"}");
			return;
		}
		request->send(200, "application/json", value);
		});


	server.on("/clock/rtc", HTTP_GET, [](AsyncWebServerRequest* request) {
		rtcClockInfo info;
		rtcClockGetInfo(info);
		String json = "{\"present\":";
		json += info.present ? "true" : "false";
		json += ",\"valid\":";
		json += info.valid ? "true" : "false";
		json += ",\"lostPower\":";
		json += info.lostPower ? "true" : "false";
		json += ",\"rtc\":" + String(info.rtcEpoch);
		json += ",\"system\":" + String(info.systemEpoch);
		json += ",\"driftSec\":" + String(info.driftSeconds);
		json += ",\"source\":\"" + String(managerClockSource()) + "\"}";
		request->send(200, "application/json", json);
		});

	server.on("/clock", HTTP_POST | HTTP_GET, [](AsyncWebServerRequest* request) {
		if (request->hasParam("time", true)) {
			const int32_t requestedTime = request->getParam("time", true)->value().toInt();
			setTimeTo(requestedTime);
			rtcClockSyncFromSystem();
			managerSetClockSynchronized("rtc");
		}
		uint32_t time = getTime(nullptr);
		request->send(200, "text/plain", String(time));
		});

	server.on("/calibration/neutral", HTTP_GET | HTTP_POST, [](AsyncWebServerRequest* request) {
		if (request->method() == HTTP_POST) {
			String phase = request->hasParam("phase", true) ? request->getParam("phase", true)->value() : "r";
			phase.toLowerCase();
			if (phase != "r" && phase != "s" && phase != "t") {
				request->send(400, "application/json", "{\"error\":\"invalid_phase\"}");
				return;
			}
			if (!bl0942.startCalibration(phase == "r" ? 0 : phase == "s" ? 1 : 2)) {
				request->send(409, "application/json", "{\"error\":\"busy_or_unavailable\"}");
				return;
			}
			request->send(202, "application/json", "{\"status\":\"queued\"}");
			return;
		}
		const neutralCalibration result = bl0942.getCalibration();
		char json[320];
		snprintf(json, sizeof(json), "{\"status\":\"%s\",\"error\":\"%s\",\"phase\":\"%c\",\"samples\":%u,\"rmsSamples\":%u,\"reference\":%.4f,\"rmsFactor\":%.8f,\"fastFactor\":%.8f}",
			result.status, result.error, "rst"[result.phase], result.samples, result.rmsSamples,
			result.reference, result.rmsFactor, result.fastFactor);
		request->send(200, "application/json", json);
		});

	server.on("/calibration/restore", HTTP_POST, [](AsyncWebServerRequest* request) {
		if (!requireExactPath(request, "/calibration/restore")) return;
		const bool saved = ade.restoreCalibration();
		request->send(saved ? 200 : 500, "application/json", saved ?
			"{\"ok\":true,\"verified\":true,\"restartRequired\":true}" : "{\"error\":\"verification_failed\"}");
		});

	server.on("/options/reload", HTTP_POST, [](AsyncWebServerRequest* request) {
		request->send(410, "application/json", "{\"error\":\"use_events_config\"}");
		});
	server.on("/grid/config", HTTP_GET | HTTP_POST, handleGridSettings);


	server.on("/options", HTTP_POST, handleBackupOptionsPost);
	server.on("/options", HTTP_GET, [](AsyncWebServerRequest* request) {
		uint32_t time = micros();
		String res = "{";
		if (request->params() > 1) {
			Preferences opts;
			const String& nameSpace = request->getParam(0)->value();
			if (nameSpace == "meter") for (size_t i = 1; i < request->params(); ++i) if (isEventOptionKey(request->getParam(i)->name())) {
				request->send(410, "application/json", "{\"error\":\"use_events_config\"}"); return;
			}
			if (request->getParam(0)->name() == "ns" && opts.begin(nameSpace.c_str())) {
				for (int32_t i = 1; i < request->params(); i++) {
					String value;
					const String& key = request->getParam(i)->name();
					if (key == "_") continue;
					PreferenceType type = opts.getType(key.c_str());
					if (opts.isKey(key.c_str())) {
						if (type == PT_I8)
							value = opts.getChar(key.c_str());
						else if (type == PT_U8)
							value = opts.getUChar(key.c_str());
						else if (type == PT_I16)
							value = opts.getShort(key.c_str());
						else if (type == PT_U16)
							value = opts.getUShort(key.c_str());
						else if (type == PT_I32)
							value = opts.getInt(key.c_str());
						else if (type == PT_U32)
							value = opts.getUInt(key.c_str());
						else if (type == PT_I64)
							value = (float)opts.getLong64(key.c_str());
						else if (type == PT_U64)
							value = (float)opts.getULong64(key.c_str());
						else if (type == PT_BLOB) {
							int32_t size = opts.getBytesLength(key.c_str());
							if (size == sizeof(float) || size == sizeof(double)) {
								char number[32];
								snprintf(number, sizeof(number), size == sizeof(float) ? "%.9g" : "%.17g",
									size == sizeof(float) ? double(opts.getFloat(key.c_str())) : opts.getDouble(key.c_str()));
								value = number;
							}
							else
								value = "\"invalid type\"";
						}
						else if (type == PT_STR)
							value = quoteJsonString(opts.getString(key.c_str()));	//Prepapararlo para Json
						else
							value = "\"invalid type\"";
					}
					else 
						value = "\"key no existe\"";
					if (res.length() > 3) res += ", ";
					res += quoteJsonString(key) + ": " + value;
				}
				res += "}";
			}
			else
				res = "{\"error\":\"no se puede abrir el namespace o no existe\"}";
			opts.end();
		}
		else
			res = "{\"error\":\"se debe indicar el nombre del namespace y una clave a leer o escribir\"}";
		time = micros() - time;
		debugI("Tiempo de ejecucion opts: %Uus", time);
		auto* response = request->beginResponse(200, "application/json", res);
		response->addHeader("Cache-Control", "no-store"); request->send(response);
		});


	// Para habilitar CORS. Al simular desde un servidor local no se puede llamar a la API. Con esto se soluciona.
	if (!CORS) {
		CORS = true;	//Solo agregarlos una vez
		DefaultHeaders::Instance().addHeader("Access-Control-Allow-Origin", "*");
		DefaultHeaders::Instance().addHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH");
		DefaultHeaders::Instance().addHeader("Access-Control-Allow-Headers", "Content-Type");
	}

	server.onNotFound([](AsyncWebServerRequest* request) {
		if (request->method() == HTTP_GET) webFsHttpHandleAsset(request);
		else request->send(404, "text/plain", "Page Not Found");
		});

	//Start server
	server.begin();
}


void getStatus(String& str) {
	StorageManagerStatus storageStatus;
	storageManager.getStatus(storageStatus);
	const uint32_t recentAgeUs = storageStatus.ioMetrics.recentWindowStartedUs ?
		micros() - storageStatus.ioMetrics.recentWindowStartedUs : UINT32_MAX;
	const bool recentActive = recentAgeUs < 1000000U;
	const uint32_t readBytesPerSecond = recentActive ? nandRateBytesPerSecond(storageStatus.ioMetrics.recentReadBytes, recentAgeUs) : 0;
	const uint32_t writeBytesPerSecond = recentActive ? nandRateBytesPerSecond(storageStatus.ioMetrics.recentWrittenBytes, recentAgeUs) : 0;
	int16_t cpu[2]; cpuUsageRead(cpu);
	char data[480]; JsonWriter json(data, sizeof(data));
	json.objBegin();
	json.objAppendString("ssid", getWiFiSSID().c_str());
	json.objAppendInt("rssi", getWiFiRSSI());
	json.objAppendString("ip", WiFi.localIP().toString().c_str());
	json.objAppendUInt("heap", ESP.getHeapSize()); json.objAppendUInt("free", ESP.getFreeHeap());
	json.objAppendUInt("largest", heap_caps_get_largest_free_block(MALLOC_CAP_8BIT));
	if (storageStatus.gridStore.mountReadyMs) {
		json.objAppendUInt("fastV4AtBoot", storageStatus.gridStore.fastV4AtBoot);
		json.objAppendUInt("fastV5AtBoot", storageStatus.gridStore.fastV5AtBoot);
	}
	json.objBegin("nand");
	json.objAppendUInt("readBytesPerSecond", readBytesPerSecond);
	json.objAppendUInt("writeBytesPerSecond", writeBytesPerSecond); json.objEnd();
	json.objBegin("cpu");
	for (uint8_t core = 0; core < 2; ++core) {
		const char* key = core ? "c1" : "c0";
		if (cpu[core] < 0) json.objAppendNull(key);
		else json.objAppendFloat(key, cpu[core] / 10.0, 1);
	}
	json.objEnd(); json.objEnd();
	str = json.valid() ? json.c_str() : "{}";
}


int32_t scanWifiGetJson(String& List)
{
	static String list = "";
	static bool first = true;
	int32_t count = WIFI_SCAN_RUNNING;

	if (first) {
		wifiScanStart();
		count = wifiScanStatus();
		first = false;
	}
	else {
		String ssid;
		int32_t rssi;
		uint8_t encType;

		count = wifiScanStatus();
		if (count >= 0) {	//Una vez terminado el escaneo, crear un array de objetos con la info de la red
			list = "";	//Limpiar lista
			for (int32_t i = 0; i < count; i++) {
				if (wifiScanGetNetwork(i, ssid, encType, rssi)) {	//Obtener info de la red
					char entry[320]; JsonWriter json(entry,sizeof(entry));
					json.objBegin(); json.objAppendString("ssid",ssid.c_str());
					json.objAppendInt("rssi",rssi); json.objAppendString("auth",getWifiAuthMode(encType)); json.objEnd();
					if (!json.valid()) continue;
					if (list.length()) list += ",";
					list += json.c_str();
				}
			}
			first = true;
		}
	}
	if (count == WIFI_SCAN_FAILED) {
		List = "{\"scan\":\"failed\", \"list\":[]}";
		first = true;
	}
	else if (count == WIFI_SCAN_RUNNING)
		List = "{\"scan\":\"running\", \"list\":[" + list + "]}";
	else
		List = "{\"scan\":\"completed\", \"list\":[" + list + "]}";
	return count;
}


const char* getWifiAuthMode(uint8_t mode)
{
	switch (mode)
	{
	case WIFI_AUTH_OPEN:
		return "OPEN";
	case WIFI_AUTH_WEP:
		return "WEP";
	case WIFI_AUTH_WPA_PSK:
		return "WPA_PSK";
	case WIFI_AUTH_WPA2_PSK:
		return "WPA2_PSK";
	case WIFI_AUTH_WPA_WPA2_PSK:
		return "WPA_WPA2_PSK";
	case WIFI_AUTH_WPA2_ENTERPRISE:
		return "WPA2_ENTERPRISE";
	case WIFI_AUTH_WPA3_PSK:
		return "WPA3_PSK";
	case WIFI_AUTH_WPA2_WPA3_PSK:
		return "WPA2_WPA3_PSK";
	case WIFI_AUTH_WAPI_PSK:
		return "WAPI_PSK";
	default:
		return "";
	}
}
