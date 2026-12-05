#pragma once

#include "storage/consumption_recorder.h"

class AsyncWebServer;

struct ConsumptionStatus {
	ConsumptionFormat::Checkpoint totals;
	uint32_t epoch = 0;
	uint32_t firstUtc = 0;
	uint32_t openUtc = 0;
	uint32_t nowUtc = 0;
};

// El proveedor futuro fija la instancia y conserva el indice durante una descarga.
class ConsumptionSource {
public:
	virtual ~ConsumptionSource() = default;
	// Copia la instantanea sin tocar NAND; status recibe el resultado.
	virtual bool snapshot(ConsumptionStatus& status) = 0;
	// Fija la instancia epoch para la tarea de descarga, o rechaza si esta cambiando.
	virtual bool beginRead(uint32_t epoch) = 0;
	// Entrega raw de 512 bytes para utc; provisional selecciona la vista del anillo rapido.
	virtual ConsumptionFormat::SectorRead read(uint32_t utc, bool provisional, ConsumptionFormat::Sector& raw) = 0;
	// Libera la lectura fijada por beginRead; sin parametros.
	virtual void endRead() = 0;
};

// Registra estado y descarga en server; source puede ser nulo hasta habilitar la region real.
void consumptionHttpBegin(AsyncWebServer& server, ConsumptionSource* source = nullptr);
