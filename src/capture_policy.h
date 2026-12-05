#pragma once
#include <stdint.h>

constexpr uint8_t eventCapturePages = 5;
constexpr uint16_t eventPreSamples = 112;
constexpr uint16_t eventContinuationSamples = 117;
constexpr uint32_t eventPostMs = 1000;
constexpr uint32_t waveConfirmMs = 20;
constexpr uint32_t waveTriggerRetryMs = 40;
constexpr uint32_t waveLinkGraceMs = 500;

// Permite esperar un enlace pendiente desde startedMs hasta nowMs, salvo que haya un evento en cola.
constexpr bool waveLinkGraceActive(uint32_t startedMs, uint32_t nowMs, bool eventQueued) {
    return !eventQueued && uint32_t(nowMs - startedMs) < waveLinkGraceMs;
}

// Comprueba persistencia del cruce startedMs hasta nowMs, sin demorar una confirmacion mas corta.
constexpr bool waveTriggerConfirmed(uint32_t startedMs, uint32_t nowMs, uint32_t confirmMs) {
    return uint32_t(nowMs - startedMs) >= (confirmMs < waveConfirmMs ? confirmMs : waveConfirmMs);
}

struct waveTriggerGate {
    uint32_t startedMs = 0;
    bool sent = false;

    // Autoriza una sola Wave para el cruce started; pending se apaga si vuelve al umbral.
    bool update(bool pending, uint32_t started, uint32_t now, uint32_t confirmMs) {
        if (!pending || started != startedMs) sent = false;
        startedMs = started;
        if (!pending || sent || !waveTriggerConfirmed(started, now, confirmMs)) return false;
        sent = true;
        return true;
    }
};
// Valida samples y coveredMs previos; tolera una muestra y 20 ms de fase/jitter del muestreo.
constexpr bool eventPreHistoryComplete(uint16_t samples, uint32_t coveredMs) {
    return samples + 1U >= eventPreSamples && coveredMs + 20U >= eventPreSamples * 10U;
}
// Reserva el retorno y dos muestras de margen; sin parametros, depende del formato FAST fijo.
constexpr uint32_t eventPointLimitMs() {
    return (eventCapturePages - 1U) * eventContinuationSamples * 10U - eventPostMs - 20U;
}
