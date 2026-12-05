#pragma once

#include "consumption_format.h"

namespace ConsumptionFormat {
struct ExportPlan {
	uint32_t firstUtc = 0;
	uint32_t liveUtc = 0;
	uint16_t closed = 0;
	bool cacheable = false;

	// Devuelve la cantidad total de sectores de la respuesta.
	uint16_t count() const { return closed + (liveUtc != 0); }

	// Calcula el tramo civil del sector index; el provisional, si existe, va primero.
	uint32_t sectorUtc(uint16_t index) const
	{
		if (!index && liveUtc) return liveUtc;
		return firstUtc + (index - (liveUtc != 0)) * secondsPerArchiveSlot;
	}
};

// Fija el plan para un anio local: from y to son fronteras UTC, openUtc identifica el tramo no cerrado.
inline bool planExport(uint32_t from, uint32_t to, uint32_t openUtc, bool currentYear, ExportPlan& plan)
{
	if (!from || to <= from || to - from > 368UL * 86400 || !openUtc ||
		openUtc % secondsPerArchiveSlot || from >= openUtc + uint64_t(secondsPerArchiveSlot)) return false;
	const uint32_t first = from - from % secondsPerArchiveSlot;
	const uint64_t end = (uint64_t(to) + secondsPerArchiveSlot - 1) / secondsPerArchiveSlot * secondsPerArchiveSlot;
	const uint64_t closedEnd = end < openUtc ? end : openUtc;
	const uint16_t closed = closedEnd <= first ? 0 : (closedEnd - first) / secondsPerArchiveSlot;
	plan.firstUtc = first;
	plan.liveUtc = currentYear && openUtc >= first && openUtc < end ? openUtc : 0;
	plan.closed = closed;
	plan.cacheable = !currentYear && end <= openUtc;
	return true;
}
}
