#pragma once

#include <Arduino.h>

// Recupera la causa del reinicio y carga la preferencia MQTT antes de montar FAST.
void networkDiagnosticsBoot();

// Consume una sola vez la marca de arranque por recuperacion de heap o MQTT; sin parametros.
bool networkDiagnosticsConsumeQuietBoot();

// Devuelve la preferencia MQTT activa, sin consultar NVS.
bool networkDiagnosticsMqttRecoveryEnabled();

// Guarda enabled en NVS y solo lo aplica si la escritura se confirma.
bool networkDiagnosticsSetMqttRecovery(bool enabled);

// Habilita la prueba HTTP local cuando el servidor ya esta iniciado; no recibe parametros.
void networkDiagnosticsStart();

// Resume los avisos acumulados de AsyncTCP y programa las pruebas pendientes; sin parametros.
void networkDiagnosticsPoll();

// Evita rearmar la recuperacion durante una actualizacion OTA; active indica si esta en curso.
void networkDiagnosticsSetOtaActive(bool active);

// Indica si el loop debe dejar de tomar muestras historicas mientras se cierra la pagina.
bool networkDiagnosticsPreparingRestart();

// Registra un poll coalescido y la profundidad de cola observada.
extern "C" void meterAsyncTcpPollCoalesced(uint8_t queueDepth);

// Registra un poll descartado y la profundidad de cola observada.
extern "C" void meterAsyncTcpPollDiscarded(uint8_t queueDepth);

// Registra un error TCP reportado por lwIP; errorCode es el codigo de error firmado.
extern "C" void meterAsyncTcpError(int8_t errorCode);
