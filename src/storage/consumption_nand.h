#pragma once

#include "consumption_recorder.h"
#include "nand_partition.h"

// Adaptador sincrono para una tarea de Consumo. No debe llamarse desde medicion ni HTTP.
class ConsumptionNand {
public:
	using RetireCallback = bool (*)(void* context, uint8_t block);

	// Asocia partition con su bitmap persistente; persist guarda un retiro antes de confirmarlo.
	ConsumptionNand(NandPartition& partition, RetireCallback persist, void* context);

	// Valida la subregion exclusiva de 16 bloques y prepara su cola; sin parametros.
	bool begin();
	// Devuelve los bloques utilizables de fabrica, sin excluir los que luego se retiraron.
	uint16_t factoryMask() const;
	// Lee sector de block en data. El codec verifica el CRC y la fecha de los datos.
	ConsumptionFormat::SectorRead read(uint8_t block, uint8_t sector, ConsumptionFormat::Sector& data);
	// Borra block, devolviendo un fallo fisico solo si NAND lo confirma.
	ConsumptionFormat::NandWrite erase(uint8_t block);
	// Programa data en el sector de block; el buffer se conserva hasta la confirmacion NAND.
	ConsumptionFormat::NandWrite program(uint8_t block, uint8_t sector, ConsumptionFormat::Sector& data);
	// Persiste el retiro de block mediante la funcion de la region propietaria.
	bool retire(uint8_t block);

private:
	NandPartition& partition;
	RetireCallback persist;
	void* context;
	StaticQueue_t queueStorage;
	uint8_t queueData[sizeof(NandIoResult)] = {};
	QueueHandle_t completion = nullptr;
	nandReadTicket readTicket;

	// Espera la devolucion del buffer de una solicitud aceptada; result recibe el estado fisico.
	bool waitResult(NandIoResult& result);
};
