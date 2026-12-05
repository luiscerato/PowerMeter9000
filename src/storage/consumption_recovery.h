#pragma once

#include "consumption_format.h"

namespace ConsumptionFormat {
struct HistoryEnergyPoint {
	int32_t value[counterCount] = {};
	uint32_t timestampUtc = 0;
	uint32_t epoch = 0;
	uint8_t validCounters = 0;
};

// Completa saved con el avance entre anchor y recent. epoch debe haber sido validada por quien lee Historico.
inline uint8_t mergeHistoryDelta(Checkpoint& saved, const HistoryEnergyPoint& anchor, const HistoryEnergyPoint& recent)
{
	if (!saved.epoch || !saved.timestampUtc || anchor.epoch != saved.epoch || recent.epoch != saved.epoch ||
		anchor.timestampUtc != saved.timestampUtc || recent.timestampUtc <= saved.timestampUtc) return 0;
	uint8_t applied = 0;
	for (uint8_t i = 0; i < counterCount; ++i) {
		const uint8_t bit = 1U << i;
		if (!(anchor.validCounters & recent.validCounters & bit)) continue;
		const int32_t before = anchor.value[i], after = recent.value[i];
		if ((before > 0 && after < INT32_MIN + before) || (before < 0 && after > INT32_MAX + before)) continue;
		const int32_t delta = after - before;
		// No se presume exportacion ni aparente negativa en una recuperacion de Historico.
		if (i != 3 && delta < 0) continue;
		saved.totals.device[i] = addEnergy(saved.totals.device[i], delta);
		saved.totals.user[i] = addEnergy(saved.totals.user[i], delta);
		applied |= bit;
	}
	if (applied) saved.timestampUtc = recent.timestampUtc;
	return applied;
}
}
