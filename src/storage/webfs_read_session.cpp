#include "webfs_read_session.h"
#include "read_copy_guard.h"
#include "ESPAsyncWebServer.h"
#include "../memory_diagnostics.h"
#include <new>

// Inicia la lectura de un archivo ya localizado; store contiene los bancos y file describe el rango.
bool WebFsReadSession::begin(WebFsStore& store, const WebFsFile& file)
{
	if (isActive() || file.bank == WebFsBank::none || !file.entry.storedSize ||
		file.entry.dataOffset % WebFsFormat::pageSize) return false;
	// Reserva buffers y pila solo cuando queda margen suficiente para no presionar AsyncTCP.
	if (!memoryHasRoom(2048, bufferCount * WebFsFormat::pageSize + 16 * 1024)) {
		memoryReportState("WebFS download deferred", bufferCount * WebFsFormat::pageSize);
		return false;
	}
	releaseBuffers();
	freeQueue = xQueueCreateStatic(bufferCount, sizeof(uint8_t), freeQueueData, &freeQueueStorage);
	readyQueue = xQueueCreateStatic(bufferCount, sizeof(uint8_t), readyQueueData, &readyQueueStorage);
	completionQueue = xQueueCreateStatic(1, sizeof(NandIoResult), completionQueueData, &completionQueueStorage);
	if (!freeQueue || !readyQueue || !completionQueue) return false;
	for (uint8_t index = 0; index < bufferCount; ++index) {
		buffers[index] = new (std::nothrow) uint8_t[WebFsFormat::pageSize];
		trackAllocation(buffers[index], WebFsFormat::pageSize, "webfsRead");
		if (!buffers[index]) {
			releaseBuffers();
			memoryReportState("WebFS page allocation failed", WebFsFormat::pageSize);
			return false;
		}
		xQueueSend(freeQueue, &index, 0);
	}
	source = &store;
	bank = file.bank;
	firstPage = file.entry.dataOffset / WebFsFormat::pageSize;
	firstColumn = file.entry.dataOffset % WebFsFormat::pageSize;
	totalBytes = file.entry.storedSize;
	producedBytes = 0;
	currentBuffer = bufferCount;
	currentOffset = 0;
	currentLength = 0;
	producerFailed = false;
	lastConsumerMs = millis();
	if (++sessionId == 0) ++sessionId;
	taskRunning = true;
	active = true;
	if (xTaskCreatePinnedToCore(readTaskEntry, "webfsRead", 2048, this, 1, nullptr, tskNO_AFFINITY) != pdPASS) {
		active = false;
		releaseBuffers();
		taskRunning = false;
		memoryReportState("WebFS task allocation failed", 2048);
		return false;
	}
	return true;
}

// Copia bytes precargados o indica que AsyncWebServer debe reintentar; data, maxLength y offset describen la respuesta.
size_t WebFsReadSession::copyChunk(uint8_t* data, size_t maxLength, size_t offset, uint32_t id)
{
	readCopyGuard copy(consumerCopying);
	if (!copy || id != sessionId || !active) return 0;
	if (!data || offset >= totalBytes) { cancel(id); return 0; }
	if (currentBuffer == bufferCount) {
		const auto ready = xQueueReceive(readyQueue, &currentBuffer, pdMS_TO_TICKS(20));
		if (!active) return 0;
		if (ready != pdPASS) {
			if (!producerFailed) return RESPONSE_TRY_AGAIN;
			cancel(id);
			return 0;
		}
		currentOffset = 0;
		currentLength = min<size_t>(WebFsFormat::pageSize - firstColumn, totalBytes - offset);
		if (offset >= WebFsFormat::pageSize - firstColumn) currentLength = min<size_t>(WebFsFormat::pageSize, totalBytes - offset);
	}
	const size_t count = min(maxLength, currentLength - currentOffset);
	const uint16_t sourceOffset = offset ? 0 : firstColumn;
	memcpy(data, buffers[currentBuffer] + sourceOffset + currentOffset, count);
	currentOffset += count;
	if (count) lastConsumerMs = millis();
	if (currentOffset == currentLength) {
		xQueueSend(freeQueue, &currentBuffer, 0);
		currentBuffer = bufferCount;
	}
	if (offset + count == totalBytes) cancel(id);
	return count;
}

// Devuelve la generacion actual de la sesion; sin parametros.
uint32_t WebFsReadSession::getId() const { return sessionId; }

// Detiene la generacion id sin reciclar memoria que NAND todavia puede estar usando.
void WebFsReadSession::cancel(uint32_t id)
{
	if (id != sessionId) return;
	active = false;
}

// Indica si una respuesta sigue reteniendo la sesion; sin parametros.
bool WebFsReadSession::isActive() const
{
	return active || taskRunning;
}

// Libera las paginas reservadas para esta descarga; sin parametros.
void WebFsReadSession::releaseBuffers()
{
	for (uint8_t index = 0; index < bufferCount; ++index) {
		untrackAllocation(buffers[index]);
		delete[] buffers[index];
		buffers[index] = nullptr;
	}
}

// Deriva la tarea FreeRTOS a esta sesion; parameter identifica el objeto.
void WebFsReadSession::readTaskEntry(void* parameter)
{
	static_cast<WebFsReadSession*>(parameter)->readTaskLoop();
	vTaskDelete(nullptr);
}

// Precarga paginas enteras de NAND y las ofrece al callback HTTP; sin parametros.
void WebFsReadSession::readTaskLoop()
{
	while (producedBytes < totalBytes && active) {
		uint8_t bufferIndex = 0;
		if (xQueueReceive(freeQueue, &bufferIndex, pdMS_TO_TICKS(50)) != pdPASS) {
			if (millis() - lastConsumerMs > 5000U) active = false;
			continue;
		}
		if (!active) break;
		const uint32_t readId = readTicket.arm();
		const uint32_t page = firstPage + (producedBytes + firstColumn) / WebFsFormat::pageSize;
		if (!source->readImagePage(bank, page, buffers[bufferIndex], completionQueue, readId, &readTicket)) {
			producerFailed = true;
			break;
		}
		NandIoResult result;
		if (!waitStreamRead(readTicket, readId, completionQueue, result, [this]() {
			if (millis() - lastConsumerMs > 5000U) active = false;
			return !active;
		}) || !active) break;
		if (!result.success) {
			producerFailed = true;
			break;
		}
		const size_t pageBytes = producedBytes ? WebFsFormat::pageSize : WebFsFormat::pageSize - firstColumn;
		producedBytes += min(pageBytes, totalBytes - producedBytes);
		if (active) xQueueSend(readyQueue, &bufferIndex, 0); // Cada pagina dispone de un lugar en readyQueue.
	}
	// El ultimo bloque precargado no implica que HTTP ya lo haya consumido.
	while (active && millis() - lastConsumerMs <= 5000U) ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(50));
	active = false;
	while (consumerCopying) vTaskDelay(1);
	releaseBuffers();
	taskRunning = false;
}
