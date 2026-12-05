#pragma once

#include <stddef.h>
#include <stdint.h>

struct memoryPoolSnapshot {
    uint32_t freeBytes, allocatedBytes, largestBlock, freeBlocks, allocatedBlocks, minimumFreeBytes;
};

struct memorySnapshot {
    uint32_t id, uptimeMs, elapsedUs, allocationFailures;
    memoryPoolSnapshot internal8, dma8, internalDefault;
};

enum class memorySnapshotState : uint8_t { empty, pending, ready };

// Solicita una captura al loop; devuelve false si ya hay otra o si se pidio hace menos de un segundo.
bool requestMemorySnapshot();
// Copia la ultima captura a output cuando esta lista; informa si aun no existe o esta pendiente.
memorySnapshotState getMemorySnapshot(memorySnapshot& output);

// Registra el diagnostico de reservas fallidas; llamar despues de iniciar el puerto serie.
void memoryDiagnosticsBegin();

// Atiende fotos manuales, periodicas y fallos desde el loop, fuera del callback del heap.
void memoryDiagnosticsPoll();

// Informa memoria y su integridad; context identifica la operacion y size sus bytes previstos.
void memoryReportState(const char* context, size_t size);

// Comprueba espacio util y bloque contiguo; size incluye los datos y margin el margen restante.
bool memoryHasRoom(size_t size, size_t margin);

// Comprueba presupuesto y reserva para red; budget estima el pico adicional de la descarga.
bool memoryHasDownloadRoom(size_t budget);

struct trackedAllocation {
    const char* owner;
    uint32_t size, sinceMs, free8, freeDma8;
    char task[16];
};

// Registra una reserva exitosa: address identifica el bloque, size son bytes y owner tiene vida estatica.
void trackAllocation(const void* address, size_t size, const char* owner);

// Retira el bloque identificado por address antes de liberarlo.
void untrackAllocation(const void* address);

// Copia hasta capacity reservas desde slot y devuelve el proximo slot o cero al terminar.
uint8_t readTrackedAllocations(uint8_t slot, trackedAllocation* output, uint8_t capacity,
    uint8_t& count, uint32_t& dropped);
