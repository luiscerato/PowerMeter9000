#include "history_read_session.h"
#include "read_copy_guard.h"
#include "../web/data_read_channel.h"
#include "ESPAsyncWebServer.h"
#include "../memory_diagnostics.h"
#include "../diagnostic_logger.h"
#include <new>
#include <esp_rom_crc.h>

#ifndef PM_HISTORY_PREFETCH
#define PM_HISTORY_PREFETCH 1
#endif

constexpr size_t HistoryReadSession::pageSize;
static portMUX_TYPE historyReadMetricsMux = portMUX_INITIALIZER_UNLOCKED;
static HistoryReadSessionMetrics historyReadMetrics;
static HistoryReadTimings historyReadTimings;
static HistoryPageTiming pageTimings[16]{};
static uint8_t pageTimingNext = 0, pageTimingCount = 0;

uint8_t HistoryReadSession::getPageTimings(HistoryPageTiming* output, uint8_t capacity)
{
	portENTER_CRITICAL(&historyReadMetricsMux);
	const uint8_t count = min(capacity, pageTimingCount);
	for (uint8_t i = 0; i < count; ++i)
		output[i] = pageTimings[(pageTimingNext + 16 - count + i) % 16];
	portEXIT_CRITICAL(&historyReadMetricsMux);
	return count;
}

// Acumula elapsedUs en timing; no almacena muestras individuales ni reserva memoria.
static void recordHistoryTiming(HistoryReadTiming& timing, uint32_t elapsedUs)
{
	portENTER_CRITICAL(&historyReadMetricsMux);
	++timing.count;
	timing.totalUs += elapsedUs;
	if (elapsedUs > timing.maxUs) timing.maxUs = elapsedUs;
	timing.over1ms += elapsedUs > 1000;
	timing.over2ms += elapsedUs > 2000;
	timing.over5ms += elapsedUs > 5000;
	timing.over10ms += elapsedUs > 10000;
	portEXIT_CRITICAL(&historyReadMetricsMux);
}

// Copia los tiempos globales protegidos; output recibe los acumulados desde el arranque.
void HistoryReadSession::getTimings(HistoryReadTimings& output)
{
	portENTER_CRITICAL(&historyReadMetricsMux);
	output = historyReadTimings;
	portEXIT_CRITICAL(&historyReadMetricsMux);
}

// Reserva recursos para la descarga; el callback solicita cada pagina a nandIo.
bool HistoryReadSession::begin(NandPartition& partition, const HistoryReadPlan& plan, const uint8_t* activeSnapshot,
	void* snapshotOwner, void (*releaseSnapshotOwner)(void*))
{
	if (!isAvailable() || !partition.isEnabled() || (!plan.storedPageCount && !plan.includesActivePage)) {
		if (snapshotOwner && releaseSnapshotOwner) releaseSnapshotOwner(snapshotOwner);
		return false;
	}
	const size_t responseBufferBytes = 2 * CONFIG_LWIP_TCP_MSS + 512;
	const size_t allocationBytes = pageSize + responseBufferBytes;
	if (!memoryHasRoom(allocationBytes, pageSize + responseBufferBytes + 16 * 1024)) {
		if (snapshotOwner && releaseSnapshotOwner) releaseSnapshotOwner(snapshotOwner);
		return false;
	}
	releaseBuffers();
	this->activeSnapshot = plan.includesActivePage ? activeSnapshot : nullptr;
	this->snapshotOwner = plan.includesActivePage ? snapshotOwner : nullptr;
	this->releaseSnapshotOwner = plan.includesActivePage ? releaseSnapshotOwner : nullptr;
	buffer = new (std::nothrow) uint8_t[pageSize];
	trackAllocation(buffer, pageSize, "historyRead");
	if (!buffer || (plan.includesActivePage && !activeSnapshot)) { releaseBuffers(); return false; }
	completionQueue = xQueueCreateStatic(1, sizeof(NandIoResult), completionQueueData, &completionQueueStorage);
	if (!completionQueue) { releaseBuffers(); return false; }
	source = &partition;
	nextBlock = plan.firstBlock;
	nextPage = plan.firstPage;
	nextSequence = plan.firstSequence;
	remainingPhysicalPages = plan.physicalPageCount;
	totalPhysicalPages = plan.physicalPageCount;
	fromTimestamp = plan.fromTimestamp;
	toTimestamp = plan.toTimestamp;
	snapshotPending = plan.includesActivePage;
	// La respuesta conserva todas las paginas fisicas del tramo. Las paginas invalidas
	// se transmiten como huecos para mantener el archivo alineado en 2 KiB.
	totalBytes = size_t(plan.physicalPageCount + (plan.includesActivePage ? 1U : 0U)) * pageSize;
	currentOffset = pageSize;
	readPending = false;
	nandFailureCount = invalidPageCount = 0;
	startedMs = millis();
	stopReason = "complete";
	lastConsumerMs = millis();
	if (++sessionId == 0) ++sessionId;
	Serial.printf("[history] start session=%p pages=%lu bytes=%lu activePage=%u range=%lu..%lu heap=%u minHeap=%u\n",
		this, (unsigned long)totalPhysicalPages, (unsigned long)totalBytes,
		plan.includesActivePage ? 1U : 0U, (unsigned long)fromTimestamp,
		(unsigned long)toTimestamp, ESP.getFreeHeap(), ESP.getMinFreeHeap());
	retainDataRead();
	active = true;
	taskRunning = true;
	return true;
}

// Copia metricas acumuladas desde el arranque; output recibe la instantanea protegida.
void HistoryReadSession::getMetrics(HistoryReadSessionMetrics& output)
{
	portENTER_CRITICAL(&historyReadMetricsMux);
	output = historyReadMetrics;
	portEXIT_CRITICAL(&historyReadMetricsMux);
}

// Copia al destino HTTP sin reutilizar una pagina hasta consumirla completa.
size_t HistoryReadSession::copyChunk(uint8_t* destination, size_t maxLength, size_t offset, uint32_t id)
{
	readCopyGuard copy(consumerCopying);
	if (id != sessionId || !active) return 0;
	if (!copy || !maxLength) return RESPONSE_TRY_AGAIN;
	if (offset >= totalBytes || !destination) { cancel(id); return 0; }
	const uint32_t startedUs = micros();
	maxLength = min(maxLength, size_t(CONFIG_LWIP_TCP_MSS) * 4);
	size_t copied = 0;
	while (active && copied < maxLength && offset + copied < totalBytes) {
		if (currentOffset == pageSize) {
			const uint32_t elapsedUs = uint32_t(micros() - startedUs);
			// No arranca otra pagina al agotarse el presupuesto de este callback.
			if (elapsedUs >= 50000U) break;
			const uint32_t waitUs = 50000U - elapsedUs;
			if (!preparePage(PM_HISTORY_PREFETCH && copied ? 0 : waitUs)) break;
			currentOffset = 0;
		}
		const size_t count = min(maxLength - copied, pageSize - currentOffset);
		memcpy(destination + copied, buffer + currentOffset, count);
		copied += count;
		currentOffset += count;
		lastConsumerMs = millis();
		if (PM_HISTORY_PREFETCH && currentOffset == pageSize && remainingPhysicalPages && active && !enqueuePage()) break;
	}
	if (offset + copied == totalBytes) cancel(id);
	return copied ? copied : active ? RESPONSE_TRY_AGAIN : 0;
}

// Devuelve la generacion de la respuesta actual; sin parametros.
uint32_t HistoryReadSession::getId() const { return sessionId; }

// Cancela id sin permitir que una desconexion vieja afecte a otra respuesta.
void HistoryReadSession::cancel(uint32_t id)
{
	if (id == sessionId) active = false;
}

// Indica que no queda una respuesta ni una lectura activa usando los buffers.
bool HistoryReadSession::isAvailable()
{
	return !active && !taskRunning;
}

// Cierra sesiones inactivas; nunca recoge una pagina de una descarga activa.
void HistoryReadSession::poll()
{
	if (!taskRunning || (active && uint32_t(millis() - lastConsumerMs) <= 5000U)) return;
	readCopyGuard guard(consumerCopying);
	if (!guard || !taskRunning) return;
	if (active) {
		if (uint32_t(millis() - lastConsumerMs) <= 5000U) return;
		active = false;
		stopReason = "consumer_idle_timeout";
	}
	if (readPending) {
		NandIoResult result{};
		if (!readTicket.claim(readRequestId) && xQueueReceive(completionQueue, &result, 0) != pdPASS) return;
		readPending = false;
	}
	releaseBuffers();
	releaseDataRead();
	Serial.printf("[history] end reason=%s pages=%lu/%lu elapsedMs=%lu nandFail=%lu invalid=%lu\n",
		stopReason, (unsigned long)(totalPhysicalPages - remainingPhysicalPages), (unsigned long)totalPhysicalPages,
		(unsigned long)(millis() - startedMs), (unsigned long)nandFailureCount, (unsigned long)invalidPageCount);
	taskRunning = false;
}

// Encola la pagina siguiente sin bloquear ni tomar otro buffer.
bool HistoryReadSession::enqueuePage()
{
	if (!readPending) {
		readRequestId = readTicket.arm();
		requestedUs = micros();
		if (!source->submitReadPage(nextBlock, nextPage, 0, buffer, pageSize, StoragePriority::low,
			completionQueue, readRequestId, nullptr, &readTicket)) {
			stopReason = "submit_rejected";
			DIAG_WARN(DiagnosticModule::storage, "History NAND submit rejected block=%u page=%u",
				unsigned(nextBlock), unsigned(nextPage));
			active = false;
			return false;
		}
		readPending = true;
	}
	return true;
}

// Obtiene la pagina pendiente o pide la primera; budgetUs limita el bloqueo del callback.
bool HistoryReadSession::preparePage(uint32_t budgetUs)
{
	if (remainingPhysicalPages && !enqueuePage()) return false;
	if (readPending) {
		NandIoResult result{};
		const uint32_t ageUs = uint32_t(micros() - requestedUs);
		const uint32_t remainingUs = ageUs < 50000U ? 50000U - ageUs : 0;
		const uint32_t waitUs = min(budgetUs, remainingUs);
		const uint32_t waitStartedUs = micros();
		const bool received = xQueueReceive(completionQueue, &result, pdMS_TO_TICKS(waitUs / 1000U)) == pdPASS;
		recordHistoryTiming(historyReadTimings.queue, uint32_t(micros() - waitStartedUs));
		if (!received) {
			portENTER_CRITICAL(&historyReadMetricsMux);
			++historyReadMetrics.emptyBufferCalls;
			++historyReadMetrics.emptyBufferEpisodes;
			portEXIT_CRITICAL(&historyReadMetricsMux);
			if (waitUs == remainingUs || uint32_t(micros() - requestedUs) >= 50000U) {
				stopReason = "read_timeout";
				DIAG_ERROR(DiagnosticModule::storage, "History NAND timeout block=%u page=%u us=%lu",
					unsigned(nextBlock), unsigned(nextPage), (unsigned long)uint32_t(micros() - requestedUs));
				active = false;
			}
			return false;
		}
		readPending = false;
		const uint32_t queuedUs = result.startedUs - requestedUs;
		portENTER_CRITICAL(&historyReadMetricsMux);
		pageTimings[pageTimingNext] = {requestedUs, result.startedUs, result.elapsedUs, nextBlock, nextPage, uint8_t(result.success)};
		pageTimingNext = (pageTimingNext + 1) % 16;
		if (pageTimingCount < 16) ++pageTimingCount;
		historyReadMetrics.totalBufferWaitUs += queuedUs;
		historyReadMetrics.lastBufferWaitUs = queuedUs;
		if (queuedUs > historyReadMetrics.maxBufferWaitUs) historyReadMetrics.maxBufferWaitUs = queuedUs;
		portEXIT_CRITICAL(&historyReadMetricsMux);
		recordHistoryTiming(historyReadTimings.nand, result.elapsedUs);
		if (uint64_t(queuedUs) + result.elapsedUs > 50000U) {
			stopReason = "read_timeout";
			DIAG_ERROR(DiagnosticModule::storage, "History NAND late completion block=%u page=%u",
				unsigned(nextBlock), unsigned(nextPage));
			active = false;
			return false;
		}
		const uint32_t prepareStartedUs = micros();
		const bool valid = result.success && isValidPage(buffer);
		if (!result.success) ++nandFailureCount;
		else if (!valid) ++invalidPageCount;
		if (!valid) memset(buffer, 0xFF, pageSize);
		recordHistoryTiming(historyReadTimings.prepare, micros() - prepareStartedUs);
		if (--remainingPhysicalPages && !advancePage()) {
			stopReason = "partition_end";
			active = false;
			return false;
		}
		return active;
	}
	if (!snapshotPending) return false;
	const uint32_t prepareStartedUs = micros();
	memcpy(buffer, activeSnapshot, pageSize);
	snapshotPending = false;
	releaseSnapshot();
	recordHistoryTiming(historyReadTimings.prepare, micros() - prepareStartedUs);
	return active;
}

// Libera la pagina de transferencia y su snapshot, si aun existe.
void HistoryReadSession::releaseBuffers()
{
	untrackAllocation(buffer);
	delete[] buffer;
	buffer = nullptr;
	releaseSnapshot();
}

// Libera el plan cuya pagina activa ya se copio; owner es el contexto y release destruye su almacenamiento.
void HistoryReadSession::releaseSnapshot()
{
	void* owner = snapshotOwner;
	auto release = releaseSnapshotOwner;
	snapshotOwner = nullptr;
	releaseSnapshotOwner = nullptr;
	activeSnapshot = nullptr;
	if (owner && release) release(owner);
}

// Avanza una pagina dentro de la particion, con salto sobre bloques no utilizables.
bool HistoryReadSession::advancePage()
{
	if (++nextPage < WinbondSpiNand::pagesPerBlock) return true;
	nextPage = 0;
	nextBlock = source->nextUsableBlock(nextBlock);
	return nextBlock != NandPartition::invalidBlock;
}

// Verifica el formato y los CRC de una pagina leida desde NAND.
bool HistoryReadSession::isValidPage(const uint8_t* data) const
{
	const auto* header = reinterpret_cast<const HistoryFormat::PageHeader*>(data);
	const uint32_t config = uint32_t(header->groupConfig[0]) | uint32_t(header->groupConfig[1]) << 8 | uint32_t(header->groupConfig[2]) << 16;
	const size_t sampleSize = HistoryFormat::sampleSize(header->formatVersion, config);
	const size_t payloadBytes = size_t(header->sampleCount) * sampleSize;
	return sampleSize && header->sampleCount && header->samplePeriod &&
		HistoryFormat::isValidGroupConfig(header->formatVersion, config) && payloadBytes <= HistoryFormat::payloadSize &&
		// La ROM aplica complemento de entrada/salida: invertir su resultado conserva CCITT-FALSE (init FFFF).
		header->headerCrc16 == uint16_t(~esp_rom_crc16_be(0, data, 16)) &&
		header->payloadCrc16 == uint16_t(~esp_rom_crc16_be(0, data + HistoryFormat::headerSize, payloadBytes));
}

// Indica si una pagina valida se solapa con el intervalo temporal de esta descarga.
bool HistoryReadSession::pageIntersectsRange(const uint8_t* data) const
{
	const auto* header = reinterpret_cast<const HistoryFormat::PageHeader*>(data);
	const uint32_t endTimestamp = header->timestamp + uint32_t(header->sampleCount - 1) * header->samplePeriod / 10U;
	return endTimestamp >= fromTimestamp && header->timestamp <= toTimestamp;
}
