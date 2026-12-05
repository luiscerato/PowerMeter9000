#pragma once

#include <stdint.h>

struct mqttRecoveryPolicy {
	uint32_t since = 0;
	bool tracking = false;
	bool wasConnected = false;

	// Evalua la conexion en now; enabled incluye Wi-Fi operativo, attempted persiste entre reinicios.
	bool update(uint32_t now, bool enabled, bool connected, uint32_t& attempted)
	{
		if (!enabled) { tracking = false; return false; }
		if (!tracking || connected != wasConnected) {
			since = now;
			tracking = true;
			wasConnected = connected;
		}
		const uint32_t elapsed = now - since;
		if (connected && elapsed >= 60000U) attempted = 0;
		return !connected && !attempted && elapsed >= 3600000U;
	}
};
