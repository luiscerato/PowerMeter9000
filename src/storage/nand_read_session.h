#pragma once

#include <Arduino.h>
#include <atomic>
#include "nand_partition.h"

// Produce una descarga secuencial NAND sin bloquear el callback HTTP.
class GridEventStore;
class NandReadSession {
public:
	// Prepara una lectura desde el inicio de partition; totalBytes define la longitud publicada.
	bool begin(NandPartition& partition, size_t totalBytes);

	// Lee pageCount paginas desde block/page; onReadFinished libera recursos al terminar el ultimo acceso NAND.
	bool begin(NandPartition& partition, uint16_t block, uint8_t page, uint32_t pageCount, void (*onReadFinished)() = nullptr,
		GridEventStore* events = nullptr, uint32_t fromId = 0, uint32_t toId = 0,
		uint8_t headers = 68, uint8_t waitMs = 100);

	// Contadores de la ultima consulta del indice FAST, sin reservar otro buffer.
	std::atomic<uint32_t> maxPrepareUs{0}, httpWaitUs{0}, retries{0};

	// Copia dest/maxLen desde index solo para la generacion id; reintenta si falta precarga.
	size_t copyChunk(uint8_t* dest, size_t maxLen, size_t index, uint32_t id);
	// Devuelve la generacion de la descarga actual; sin parametros.
	uint32_t getId() const;
	// Longitud fijada al abrir la sesion; sin parametros, SIZE_MAX indica un lote variable.
	size_t contentLength() const { return total; }
	// Cancela solo la generacion id sin liberar buffers usados por NAND.
	void cancel(uint32_t id);

	// Indica si una descarga sigue usando los buffers compartidos; sin parametros.
	bool isActive() const;

private:
	static constexpr uint8_t bufferCount = 2;
	static constexpr size_t pageSize = WinbondSpiNand::pageDataSize;
	NandPartition* source = nullptr;
	GridEventStore* grid = nullptr;
	uint8_t headerLimit = 68, indexWaitMs = 100;
	uint32_t from = 0, to = 0;
	uint16_t lengths[bufferCount] = {};
	// Produce el indice o las capturas por rango; sin parametros, usa la sesion activa.
	void streamFast();
	// Publica length bytes del buffer slot al consumidor HTTP.
	bool publishFast(uint8_t slot, uint16_t length);
	uint8_t buffers[bufferCount][pageSize] = {};
	uint8_t currentBuffer = bufferCount;
	size_t currentLength = 0;
	size_t currentOffset = 0;
	size_t total = 0;
	volatile size_t produced = 0;
	std::atomic<bool> active{false}, producerFailed{false}, consumerCopying{false}, taskRunning{false};
	std::atomic<uint32_t> lastConsumerMs{0}, sessionId{0};
	uint16_t firstBlock = 0;
	uint8_t firstPage = 0;
	QueueHandle_t freeQueue = nullptr;
	QueueHandle_t readyQueue = nullptr;
	QueueHandle_t completionQueue = nullptr;
	nandReadTicket readTicket;
	StaticQueue_t freeQueueStorage, readyQueueStorage, completionQueueStorage;
	uint8_t freeQueueData[bufferCount], readyQueueData[bufferCount];
	uint8_t completionQueueData[sizeof(NandIoResult)];
	void (*onReadFinished)() = nullptr;

	// Ejecuta la precarga secuencial en una tarea FreeRTOS; parameter identifica la sesion.
	static void readTaskEntry(void* parameter);

	// Lee paginas NAND y las deja disponibles para el callback HTTP; sin parametros.
	void readTaskLoop();
};
