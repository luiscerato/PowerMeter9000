#pragma once

#include "web/consumption_http.h"

class StorageManager;

// Devuelve el proveedor HTTP cuyo estado se publica despues del primer checkpoint real.
ConsumptionSource& consumptionSource();
// Encola una muestra de contadores en Wh/varh/VAh; storage conserva las dos regiones, utc es tiempo confiable.
void consumptionPoll(StorageManager& storage, uint32_t utc, const ConsumptionFormat::Totals& meter);
