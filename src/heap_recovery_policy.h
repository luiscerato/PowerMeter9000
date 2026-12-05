#pragma once

#include <stdint.h>

struct heapRecoveryPolicy {
	static constexpr uint32_t minBlockBytes = 4 * 1024;
	static constexpr uint32_t rearmBlockBytes = 8 * 1024;
	uint32_t since = 0;
	bool belowLimit = false;
	bool aboveRearm = false;

	// Evalua el bloque mayor medido en now; attempted se conserva al reiniciar.
	bool update(uint32_t now, uint32_t largest, uint32_t& attempted)
	{
		const bool low = largest < minBlockBytes;
		const bool healthy = largest >= rearmBlockBytes;
		if (low != belowLimit || healthy != aboveRearm) since = now;
		belowLimit = low;
		aboveRearm = healthy;
		const uint32_t elapsed = now - since;
		if (healthy && elapsed >= 120000U) attempted = 0;
		return low && !attempted && elapsed >= 30000U;
	}
};
