#include "history_read_session.h"
#include "read_copy_guard.h"
#include "../web/data_read_channel.h"
#include "ESPAsyncWebServer.h"
#include "../memory_diagnostics.h"
#include <new>
#include <esp_rom_crc.h>

constexpr size_t HistoryReadSession::pageSize;
static portMUX_TYPE historyReadMetricsMux = portMUX_INITIALIZER_UNLOCKED;
static HistoryReadSessionMetrics historyReadMetrics;
static HistoryReadTimings historyReadTimings;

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

// Reserva recursos para la descarga; poll avanza la lectura sin crear otra tarea.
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
	for (uint8_t index = 0; index < bufferCount; ++index) {
		buffers[index] = new (std::nothrow) uint8_t[pageSize];
		trackAllocation(buffers[index], pageSize, "historyRead");
		if (!buffers[index]) {
			Serial.printf("[history] start failed session=%p reason=buffer_alloc index=%u heap=%u\n",
				this, index, ESP.getFreeHeap());
			releaseBuffers();
			return false;
		}
	}
	if (plan.includesActivePage && !activeSnapshot) { releaseBuffers(); return false; }
	freeQueue = xQueueCreateStatic(bufferCount, sizeof(uint8_t), freeQueueData, &freeQueueStorage);
	readyQueue = xQueueCreateStatic(bufferCount, sizeof(uint8_t), readyQueueData, &readyQueueStorage);
	completionQueue = xQueueCreateStatic(1, sizeof(NandIoResult), completionQueueData, &completionQueueStorage);
	if (!freeQueue || !readyQueue || !completionQueue) {
		releaseBuffers();
		return false;
	}
	for (uint8_t index = 0; index < bufferCount; ++index) xQueueSend(freeQueue, &index, 0);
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
	producedBytes = 0;
	currentBuffer = bufferCount;
	currentLength = currentOffset = 0;
	producerFailed = false;
	readPending = false;
	producerBufferReady = false;
	submitWaiting = false;
	readRequestId = 0;
	nandFailureCount = invalidPageCount = lastReadElapsedUs = 0;
	startedMs = millis();
	stopReason = "complete";
	waitingForBuffer = false;
	bufferWaitStartedUs = 0;
	lastConsumerMs = millis();
	portENTER_CRITICAL(&historyReadMetricsMux);
	sessionMetrics = {};
	portEXIT_CRITICAL(&historyReadMetricsMux);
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

// Entrega bytes en orden al servidor web, sin tocar NAND desde el callback asincronico.
size_t HistoryReadSession::copyChunk(uint8_t* destination, size_t maxLength, size_t offset, uint32_t id)
{
	readCopyGuard copy(consumerCopying);
	if (!copy || id != sessionId || !active) return 0;
	if (offset >= totalBytes || !destination) { cancel(id); return 0; }
	const uint32_t startedMs = millis();
	// Aprovecha la ventana TCP completa, sin cortar al final de cada pagina NAND.
	maxLength = min(maxLength, size_t(CONFIG_LWIP_TCP_MSS) * 4);
	size_t copied = 0;
	while (copied < maxLength && offset + copied < totalBytes) {
		if (currentBuffer == bufferCount) {
			// Una cola vacia puede postergar HTTP hasta el poll TCP (~500 ms).
			// El presupuesto de 20 ms se comparte entre paginas: sin espera activa ni acceso NAND aqui.
			const uint32_t waitedMs = uint32_t(millis() - startedMs);
			const TickType_t waitTicks = pdMS_TO_TICKS(waitedMs < 20 ? 20 - waitedMs : 0);
			bool received = xQueueReceive(readyQueue, &currentBuffer, 0) == pdPASS;
			if (!received) {
				const uint32_t waitStartedUs = micros();
				received = xQueueReceive(readyQueue, &currentBuffer, waitTicks) == pdPASS;
				recordHistoryTiming(historyReadTimings.queue, micros() - waitStartedUs);
			}
			if (!received) {
				// Entrega lo ya reunido sin perderlo; solo pide reintento cuando no hay ningun byte.
				if (copied) return copied;
				const uint32_t nowUs = micros();
				const bool failed = producerFailed;
				portENTER_CRITICAL(&historyReadMetricsMux);
				++historyReadMetrics.emptyBufferCalls;
				++sessionMetrics.emptyBufferCalls;
				if (!waitingForBuffer) {
					waitingForBuffer = true;
					bufferWaitStartedUs = nowUs;
					++historyReadMetrics.emptyBufferEpisodes;
					++sessionMetrics.emptyBufferEpisodes;
				}
				if (failed) {
					const uint32_t waitUs = nowUs - bufferWaitStartedUs;
					historyReadMetrics.totalBufferWaitUs += waitUs;
					historyReadMetrics.lastBufferWaitUs = waitUs;
					if (waitUs > historyReadMetrics.maxBufferWaitUs) historyReadMetrics.maxBufferWaitUs = waitUs;
					sessionMetrics.totalBufferWaitUs += waitUs;
					sessionMetrics.lastBufferWaitUs = waitUs;
					if (waitUs > sessionMetrics.maxBufferWaitUs) sessionMetrics.maxBufferWaitUs = waitUs;
					waitingForBuffer = false;
				}
				portEXIT_CRITICAL(&historyReadMetricsMux);
				if (failed) { cancel(id); return 0; }
				return RESPONSE_TRY_AGAIN;
			}
			if (waitingForBuffer) {
				const uint32_t waitUs = micros() - bufferWaitStartedUs;
				portENTER_CRITICAL(&historyReadMetricsMux);
				historyReadMetrics.totalBufferWaitUs += waitUs;
				historyReadMetrics.lastBufferWaitUs = waitUs;
				if (waitUs > historyReadMetrics.maxBufferWaitUs) historyReadMetrics.maxBufferWaitUs = waitUs;
				sessionMetrics.totalBufferWaitUs += waitUs;
				sessionMetrics.lastBufferWaitUs = waitUs;
				if (waitUs > sessionMetrics.maxBufferWaitUs) sessionMetrics.maxBufferWaitUs = waitUs;
				waitingForBuffer = false;
				portEXIT_CRITICAL(&historyReadMetricsMux);
			}
			currentLength = min(pageSize, totalBytes - offset - copied);
			currentOffset = 0;
		}
		const size_t count = min(maxLength - copied, currentLength - currentOffset);
		memcpy(destination + copied, buffers[currentBuffer] + currentOffset, count);
		copied += count;
		if (count) lastConsumerMs = millis();
		currentOffset += count;
		if (currentOffset == currentLength) {
			xQueueSend(freeQueue, &currentBuffer, 0);
			currentBuffer = bufferCount;
		}
	}
	if (offset + copied == totalBytes) cancel(id);
	return copied;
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

// Avanza una lectura de pagina sin bloquear; llamar periodicamente desde el loop principal.
void HistoryReadSession::poll()
{
	if (!taskRunning) return;
	if (!active && readPending) {
		if (readTicket.claim(readRequestId)) readPending = false;
		else {
			NandIoResult ignored{};
			if (xQueueReceive(completionQueue, &ignored, 0) != pdPASS) return;
			readPending = false;
		}
	}
	if (!active) {
		if (consumerCopying) return;
		releaseBuffers();
		releaseDataRead();
		taskRunning = false;
		Serial.printf("[history] producer_end session=%p reason=%s failed=%u pages=%lu/%lu bytes=%lu/%lu elapsedMs=%lu nandFail=%lu invalid=%lu heap=%u minHeap=%u\n",
			this, stopReason, producerFailed ? 1U : 0U,
			(unsigned long)(totalPhysicalPages - remainingPhysicalPages), (unsigned long)totalPhysicalPages,
			(unsigned long)producedBytes, (unsigned long)totalBytes,
			(unsigned long)(millis() - startedMs), (unsigned long)nandFailureCount,
			(unsigned long)invalidPageCount, ESP.getFreeHeap(), ESP.getMinFreeHeap());
		return;
	}
	if (uint32_t(millis() - lastConsumerMs) > 5000U) {
		stopReason = "consumer_idle_timeout";
		producerFailed = true;
		active = false;
		return;
	}
	if (producedBytes >= totalBytes) return;
	if (!producerBufferReady) {
		if (xQueueReceive(freeQueue, &producerBuffer, 0) != pdPASS) return;
		producerBufferReady = true;
	}
	if (readPending) {
		NandIoResult result{};
		if (xQueueReceive(completionQueue, &result, 0) != pdPASS) return;
		readPending = false;
		submitWaiting = false;
		lastReadElapsedUs = result.elapsedUs;
		recordHistoryTiming(historyReadTimings.nand, result.elapsedUs);
		if (!result.success) {
			++nandFailureCount;
			Serial.printf("[history] nand_fail session=%p block=%u page=%u error=%u status=%02X elapsedUs=%lu\n",
				this, readBlock, readPage, uint8_t(result.error), result.nandStatus, (unsigned long)result.elapsedUs);
		}
		const uint32_t prepareStartedUs = micros();
		const bool validPage = result.success && isValidPage(buffers[producerBuffer]);
		if (result.success && !validPage) ++invalidPageCount;
		if (!validPage) memset(buffers[producerBuffer], 0xFF, pageSize);
		recordHistoryTiming(historyReadTimings.prepare, micros() - prepareStartedUs);
		--remainingPhysicalPages;
		if (remainingPhysicalPages && !advancePage()) {
			stopReason = "partition_end";
			producerFailed = true;
			active = false;
			return;
		}
	} else if (remainingPhysicalPages) {
		if (!submitWaiting) {
			readBlock = nextBlock;
			readPage = nextPage;
			readRequestId = readTicket.arm();
			submitStartedMs = millis();
			submitWaiting = true;
		}
		if (source->submitReadPage(readBlock, readPage, 0, buffers[producerBuffer], pageSize,
			StoragePriority::low, completionQueue, readRequestId, nullptr, &readTicket)) {
			readPending = true;
			return;
		}
		if (uint32_t(millis() - submitStartedMs) > 5000U) {
			stopReason = "submit_timeout";
			producerFailed = true;
			active = false;
		}
		return;
	} else if (snapshotPending) {
		const uint32_t prepareStartedUs = micros();
		memcpy(buffers[producerBuffer], activeSnapshot, pageSize);
		snapshotPending = false;
		releaseSnapshot();
		recordHistoryTiming(historyReadTimings.prepare, micros() - prepareStartedUs);
	} else {
		stopReason = "no_data_ready";
		producerFailed = true;
		active = false;
		return;
	}
	producedBytes += pageSize;
	if (xQueueSend(readyQueue, &producerBuffer, 0) != pdPASS) {
		stopReason = "ready_queue_full";
		producerFailed = true;
		active = false;
		return;
	}
	producerBufferReady = false;
}

// Libera memoria temporal de una descarga que ya termino.
void HistoryReadSession::releaseBuffers()
{
	for (uint8_t index = 0; index < bufferCount; ++index) {
		untrackAllocation(buffers[index]);
		delete[] buffers[index];
		buffers[index] = nullptr;
	}
	activeSnapshot = nullptr;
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
