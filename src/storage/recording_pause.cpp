#include "recording_pause.h"
#include <Preferences.h>
#include <atomic>
#include <freertos/semphr.h>

namespace {
std::atomic<bool> recordingPaused{false};
StaticSemaphore_t pauseMutexStorage;
SemaphoreHandle_t pauseMutex = nullptr;
}

void loadRecordingPause()
{
	pauseMutex = xSemaphoreCreateMutexStatic(&pauseMutexStorage);
	Preferences prefs;
	if (prefs.begin("recording", true))
		recordingPaused.store((prefs.getUChar("pause", 0) & 3U) != 0);
}

bool isRecordingPaused()
{
	return recordingPaused.load();
}

bool setRecordingPaused(bool paused)
{
	if (!pauseMutex || xSemaphoreTake(pauseMutex, 0) != pdTRUE) return false;
	bool saved = true;
	if (recordingPaused.load() != paused) {
		Preferences prefs;
		// Mantiene el valor 3 reconocido por firmware que aun tiene dos pausas.
		const uint8_t next = paused ? 3 : 0;
		saved = prefs.begin("recording", false) && prefs.putUChar("pause", next) == sizeof(next);
		if (saved) recordingPaused.store(paused);
	}
	xSemaphoreGive(pauseMutex);
	return saved;
}
