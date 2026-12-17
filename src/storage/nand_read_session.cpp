#include "nand_read_session.h"
#include "grid_event_store.h"
#include "read_copy_guard.h"
#include "../web/data_read_channel.h"
#include "ESPAsyncWebServer.h"

constexpr size_t NandReadSession::pageSize;

// Prepara las colas y arranca el productor que lee la particion solicitada.
bool NandReadSession::begin(NandPartition& partition, size_t totalBytes)
{
	if (!totalBytes || totalBytes % pageSize) return false;
	return begin(partition, 0, 0, uint32_t(totalBytes / pageSize));
}

// Prepara una lectura contigua de paginas NAND desde una ubicacion relativa concreta.
bool NandReadSession::begin(NandPartition& partition, uint16_t block, uint8_t page, uint32_t pageCount,
	void (*finished)(), GridEventStore* events, uint32_t fromId, uint32_t toId, uint8_t headers, uint8_t waitMs)
{
	size_t totalBytes = events ? SIZE_MAX : size_t(pageCount) * pageSize;
	if (isActive() || !partition.isEnabled() || !totalBytes) return false;
	grid = events;
	from = fromId;
	to = toId;
	if (grid && !from) {
		if (!headers || headers > pageSize / sizeof(GridEventFormat::ListHeader) || waitMs > 100) return false;
		headerLimit = headers;
		indexWaitMs = waitMs;
		maxPrepareUs = 0;
		httpWaitUs = 0;
		retries = 0;
		// Fijar longitud y ultimo ID juntos antes de iniciar HTTP y el productor.
		GridEventCatalog catalog;
		block = grid->startFastScan(catalog);
		to = catalog.newestId;
		totalBytes = size_t(catalog.eventCount) * sizeof(GridEventFormat::ListHeader) + 1;
	}
	onReadFinished = finished;
	freeQueue = xQueueCreateStatic(bufferCount, sizeof(uint8_t), freeQueueData, &freeQueueStorage);
	readyQueue = xQueueCreateStatic(bufferCount, sizeof(uint8_t), readyQueueData, &readyQueueStorage);
	completionQueue = xQueueCreateStatic(1, sizeof(NandIoResult), completionQueueData, &completionQueueStorage);
	if (!freeQueue || !readyQueue || !completionQueue) return false;
	for (uint8_t index = 0; index < bufferCount; ++index) xQueueSend(freeQueue, &index, 0);
	source = &partition; total = totalBytes; produced = 0; currentBuffer = bufferCount; lastConsumerMs = millis();
	firstBlock = block; firstPage = page;
	currentLength = 0; currentOffset = 0; producerFailed = false;
	if (++sessionId == 0) ++sessionId;
	taskRunning = true;
	active = true;
	retainDataRead();
	if (xTaskCreatePinnedToCore(readTaskEntry, "nandRead", grid ? 4096 : 2048, this, 1, nullptr, tskNO_AFFINITY) != pdPASS) {
		releaseDataRead();
		active = false; taskRunning = false; return false;
	}
	return true;
}

// Copia datos ya precargados o pide al servidor que reintente cuando el productor aun esta leyendo.
size_t NandReadSession::copyChunk(uint8_t* dest, size_t maxLen, size_t index, uint32_t id)
{
	readCopyGuard copy(consumerCopying);
	if (!copy || id != sessionId || !active) return 0;
	if (!dest || index >= total) { cancel(id); return 0; }
	if (currentBuffer == bufferCount) {
		const bool readingIndex = grid && !from;
		const uint32_t started = readingIndex ? micros() : 0;
		const auto ready = xQueueReceive(readyQueue, &currentBuffer, pdMS_TO_TICKS(readingIndex ? indexWaitMs : 20));
		if (!active) return 0;
		if (readingIndex) httpWaitUs += micros() - started;
		if (ready != pdPASS) {
			if (producerFailed && !uxQueueMessagesWaiting(readyQueue)) { cancel(id); return 0; }
			if (readingIndex) ++retries;
			return RESPONSE_TRY_AGAIN;
		}
		currentLength = grid ? lengths[currentBuffer] : min(pageSize, total - index); currentOffset = 0;
	}
	const size_t count = min(maxLen, currentLength - currentOffset);
	memcpy(dest, buffers[currentBuffer] + currentOffset, count);
	if (count) lastConsumerMs = millis();
	currentOffset += count;
	if (currentOffset == currentLength) {
		xQueueSend(freeQueue, &currentBuffer, 0); currentBuffer = bufferCount;
	}
	if (index + count == total || (grid && currentLength == 1)) cancel(id);
	return count;
}

// Obtiene la generacion actual para asociarla a callbacks HTTP; sin parametros.
uint32_t NandReadSession::getId() const { return sessionId; }

// Detiene exclusivamente id; el productor conserva los buffers hasta completar la operacion NAND.
void NandReadSession::cancel(uint32_t id) { if (id == sessionId) active = false; }

// Indica si la sesion aun reserva buffers para una respuesta HTTP.
bool NandReadSession::isActive() const { return active || taskRunning; }

// Entra al productor de paginas y elimina la tarea al finalizar.
void NandReadSession::readTaskEntry(void* parameter)
{
	static_cast<NandReadSession*>(parameter)->readTaskLoop();
	releaseDataRead();
	vTaskDelete(nullptr);
}

// Lee paginas en orden desde la particion y entrega sus buffers al callback HTTP.
void NandReadSession::readTaskLoop()
{
	if (grid) { streamFast(); producerFailed = true; }
	while (!grid && produced < total && active) {
		uint8_t bufferIndex;
		if (xQueueReceive(freeQueue, &bufferIndex, pdMS_TO_TICKS(250)) != pdPASS) {
			if (millis() - lastConsumerMs > 5000U) active = false;
			continue;
		}
		const uint32_t pageIndex = produced / pageSize + firstPage;
		const uint16_t block = firstBlock + pageIndex / WinbondSpiNand::pagesPerBlock;
		const uint8_t page = pageIndex % WinbondSpiNand::pagesPerBlock;
		const size_t length = min(pageSize, total - produced);
		NandIoResult result;
		const uint32_t readId = readTicket.arm();
		if (!source->submitReadPage(block, page, 0, buffers[bufferIndex], length,
			StoragePriority::low, completionQueue, readId, nullptr, &readTicket)) {
			producerFailed = true; break;
		}
		const bool completed = waitStreamRead(readTicket, readId, completionQueue, result, [this]() {
			if (millis() - lastConsumerMs > 5000U) active = false;
			return !active;
		});
		if (!completed || !active || !result.success) {
			producerFailed = true; break;
		}
		produced += length;
		while (active && xQueueSend(readyQueue, &bufferIndex, pdMS_TO_TICKS(250)) != pdPASS) {
			if (millis() - lastConsumerMs > 5000U) active = false;
		}
	}
	if (!grid && produced < total) active = false;
	if (onReadFinished) { onReadFinished(); onReadFinished = nullptr; }
	while (active && millis() - lastConsumerMs <= 5000U) ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(50));
	active = false;
	while (consumerCopying) vTaskDelay(1);
	taskRunning = false;
}

// Publica la longitud junto con el slot; la cola garantiza que el lector vea ambos.
bool NandReadSession::publishFast(uint8_t slot, uint16_t length)
{
	lengths[slot] = length;
	return active && xQueueSend(readyQueue, &slot, 0) == pdPASS;
}

// Un byte cero al final distingue un recorrido completo de una cancelacion o un error NAND.
void NandReadSession::streamFast()
{
	GridEventIndexEntry entries[WinbondSpiNand::pagesPerBlock / GridEventFormat::minPagesPerEvent];
	GridEventCatalog catalog;
	const uint16_t newest = from ? grid->startFastScan(catalog) : firstBlock;
	const uint32_t limit = from ? min(to, catalog.newestId) : to;
	uint16_t step = 0;
	uint8_t remaining = 0, page = 0;
	uint32_t sent = 0;
	while (active) {
		uint8_t slot;
		if (xQueueReceive(freeQueue, &slot, pdMS_TO_TICKS(100)) != pdPASS) {
			if (millis() - lastConsumerMs > 5000U) return;
			continue;
		}
		auto* data = buffers[slot];
		if (!from) {
			const uint32_t started = micros();
			uint16_t used = 0;
			while (active && used < headerLimit * sizeof(GridEventFormat::ListHeader)) {
				if (!remaining && !grid->nextFastBlock(newest, step, from, limit, entries, remaining)) return;
				if (!remaining) {
					if (sent + 1 != total) return;
					data[used++] = 0;
					break;
				}
				const auto& header = entries[--remaining].header;
				if (sent + sizeof(header) >= total) return;
				memcpy(data + used, &header, sizeof(header));
				used += sizeof(header);
				sent += sizeof(header);
			}
			const uint32_t elapsed = micros() - started;
			if (elapsed > maxPrepareUs.load()) maxPrepareUs = elapsed;
			if (!publishFast(slot, used) || used % sizeof(GridEventFormat::ListHeader)) return;
			continue;
		}
		if (!remaining && !grid->nextFastBlock(newest, step, from, limit, entries, remaining)) return;
		if (!remaining) {
			data[0] = 0;
			publishFast(slot, 1);
			return;
		}
		const auto& entry = entries[remaining - 1];
		const uint32_t id = readTicket.arm();
		if (!source->submitReadPage(entry.block, entry.page + page, 0, data, pageSize,
			StoragePriority::low, completionQueue, id, nullptr, &readTicket)) return;
		NandIoResult result;
		if (!waitStreamRead(readTicket, id, completionQueue, result, [this]() {
			return !active || millis() - lastConsumerMs > 5000U;
		}) || !result.success) return;
		if (!page && memcmp(data, &entry.header, sizeof(entry.header))) return;
		if (!publishFast(slot, pageSize)) return;
		if (++page == entry.header.pageCount) { page = 0; --remaining; }
	}
}
