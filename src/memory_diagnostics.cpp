#include "memory_diagnostics.h"
#include "diagnostic_logger.h"
#include <esp_heap_caps.h>
#include <esp_timer.h>
#include <Arduino.h>
#include <rom/ets_sys.h>
#include <cstring>

struct memoryFailure {
    size_t requested = 0;
    uint32_t caps = 0;
    int64_t uptimeUs = 0;
    int core = 0;
    char task[configMAX_TASK_NAME_LEN] = {};
    char function[32] = {};
};

static portMUX_TYPE memoryMutex = portMUX_INITIALIZER_UNLOCKED;
static memoryFailure lastFailure;
static uint32_t failureCount = 0;
static portMUX_TYPE snapshotMutex = portMUX_INITIALIZER_UNLOCKED;
static memorySnapshot lastSnapshot{};
static bool snapshotPending = false;
static bool hasPsram = false;

static portMUX_TYPE allocationMutex = portMUX_INITIALIZER_UNLOCKED;
static struct {
    const void* address;
    trackedAllocation data;
} allocationSlots[24]{};
static uint32_t droppedAllocations = 0;

void trackAllocation(const void* address, size_t size, const char* owner)
{
    if (!address) return;
    trackedAllocation data{owner, uint32_t(size), millis(),
        heap_caps_get_free_size(MALLOC_CAP_8BIT),
        heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA | MALLOC_CAP_8BIT), {}};
    strncpy(data.task, pcTaskGetName(nullptr), sizeof(data.task) - 1);
    portENTER_CRITICAL(&allocationMutex);
    for (auto& slot : allocationSlots) {
        if (slot.address) continue;
        slot = {address, data};
        portEXIT_CRITICAL(&allocationMutex);
        return;
    }
    ++droppedAllocations;
    portEXIT_CRITICAL(&allocationMutex);
}

void untrackAllocation(const void* address)
{
    if (!address) return;
    portENTER_CRITICAL(&allocationMutex);
    for (auto& slot : allocationSlots) {
        if (slot.address != address) continue;
        slot.address = nullptr;
        break;
    }
    portEXIT_CRITICAL(&allocationMutex);
}

uint8_t readTrackedAllocations(uint8_t slot, trackedAllocation* output, uint8_t capacity,
    uint8_t& count, uint32_t& dropped)
{
    constexpr uint8_t slotCount = sizeof(allocationSlots) / sizeof(allocationSlots[0]);
    count = 0;
    portENTER_CRITICAL(&allocationMutex);
    for (; slot < slotCount && count < capacity; ++slot) {
        if (allocationSlots[slot].address) output[count++] = allocationSlots[slot].data;
    }
    dropped = droppedAllocations;
    portEXIT_CRITICAL(&allocationMutex);
    return slot < slotCount ? slot : 0;
}

bool requestMemorySnapshot()
{
    const uint32_t now = millis();
    portENTER_CRITICAL(&snapshotMutex);
    const bool accepted = !snapshotPending && (!lastSnapshot.id || uint32_t(now - lastSnapshot.uptimeMs) >= 1000U);
    if (accepted) snapshotPending = true;
    portEXIT_CRITICAL(&snapshotMutex);
    return accepted;
}

memorySnapshotState getMemorySnapshot(memorySnapshot& output)
{
    portENTER_CRITICAL(&snapshotMutex);
    const auto state = snapshotPending ? memorySnapshotState::pending :
        lastSnapshot.id ? memorySnapshotState::ready : memorySnapshotState::empty;
    if (state == memorySnapshotState::ready) output = lastSnapshot;
    portEXIT_CRITICAL(&snapshotMutex);
    return state;
}

// Resume las regiones que cumplen caps, sin guardar direcciones ni reservar heap.
static memoryPoolSnapshot readMemoryPool(uint32_t caps)
{
    multi_heap_info_t info{};
    heap_caps_get_info(&info, caps);
    return {info.total_free_bytes, info.total_allocated_bytes, info.largest_free_block,
        info.free_blocks, info.allocated_blocks, info.minimum_free_bytes};
}

// Registra next en lineas breves; source distingue un pedido manual de una muestra periodica.
static void logMemorySnapshot(const memorySnapshot& next, const char* source)
{
    static uint32_t lastLoggedFailures = 0;
    const uint32_t newFailures = next.allocationFailures - lastLoggedFailures;
    lastLoggedFailures = next.allocationFailures;
    const auto level = next.dma8.largestBlock < 4096U || newFailures ?
        DiagnosticLevel::warn : DiagnosticLevel::info;
    diagnosticLogger.log(DiagnosticModule::heap, level, __LINE__,
        "heap#%u %s upMs=%u scanUs=%u fails=%u +%u", unsigned(next.id), source,
        unsigned(next.uptimeMs), unsigned(next.elapsedUs), unsigned(next.allocationFailures), unsigned(newFailures));
    const char* names[] = {"dma8", "int8", "normal"};
    const memoryPoolSnapshot* pools[] = {&next.dma8, &next.internal8, &next.internalDefault};
    for (uint8_t i = 0; i < 3; ++i) {
        const auto& pool = *pools[i];
        diagnosticLogger.log(DiagnosticModule::heap, level, __LINE__,
            "heap#%u %s F=%u A=%u L=%u min=%u BF=%u BA=%u", unsigned(next.id), names[i],
            unsigned(pool.freeBytes), unsigned(pool.allocatedBytes), unsigned(pool.largestBlock),
            unsigned(pool.minimumFreeBytes), unsigned(pool.freeBlocks), unsigned(pool.allocatedBlocks));
    }
}

// Ejecuta las capturas pedidas por HTTP y la medicion periodica; sin parametros.
static void pollMemorySnapshot()
{
    constexpr uint32_t periodMs = 30U * 60U * 1000U, manualLogIntervalMs = 60000U;
    static uint32_t lastPeriodicMs = 0, lastManualLogMs = 0;
    static bool sampledPeriodic = false, loggedManual = false;
    const uint32_t now = millis();
    const bool periodic = sampledPeriodic ? uint32_t(now - lastPeriodicMs) >= periodMs : now >= 30000U;
    portENTER_CRITICAL(&snapshotMutex);
    const bool manual = snapshotPending;
    if (periodic) snapshotPending = true;
    const uint32_t previousId = lastSnapshot.id;
    portEXIT_CRITICAL(&snapshotMutex);
    if (!manual && !periodic) return;

    memorySnapshot next{};
    next.id = previousId == UINT32_MAX ? 1U : previousId + 1U;
    next.uptimeMs = now;
    const int64_t startedUs = esp_timer_get_time();
    next.internal8 = readMemoryPool(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    next.dma8 = readMemoryPool(MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA | MALLOC_CAP_8BIT);
    next.internalDefault = readMemoryPool(MALLOC_CAP_INTERNAL | MALLOC_CAP_DEFAULT);
    next.elapsedUs = uint32_t(esp_timer_get_time() - startedUs);
    portENTER_CRITICAL(&memoryMutex);
    next.allocationFailures = failureCount;
    portEXIT_CRITICAL(&memoryMutex);
    portENTER_CRITICAL(&snapshotMutex);
    lastSnapshot = next;
    snapshotPending = false;
    portEXIT_CRITICAL(&snapshotMutex);
    if (periodic) {
        sampledPeriodic = true;
        lastPeriodicMs = now;
    }
    const bool logManual = manual && (!loggedManual || uint32_t(now - lastManualLogMs) >= manualLogIntervalMs);
    if (logManual) {
        loggedManual = true;
        lastManualLogMs = now;
    }
    if (periodic || logManual) logMemorySnapshot(next, manual ? "manual" : "periodic");
}

// Captura el entorno sin asignar memoria; size/caps/function describen la reserva fallida.
static void memoryAllocationFailed(size_t size, uint32_t caps, const char* function)
{
    // El SDK prueba PSRAM antes de usar RAM interna; sin ese chip no es un fallo final.
    if ((caps & MALLOC_CAP_SPIRAM) && !hasPsram) return;
    memoryFailure failure;
    failure.requested = size;
    failure.caps = caps;
    failure.uptimeUs = esp_timer_get_time();
    failure.core = xPortGetCoreID();
    strncpy(failure.task, pcTaskGetName(nullptr), sizeof(failure.task) - 1);
    strncpy(failure.function, function ? function : "?", sizeof(failure.function) - 1);
    portENTER_CRITICAL(&memoryMutex);
    lastFailure = failure;
    ++failureCount;
    portEXIT_CRITICAL(&memoryMutex);
}

// Instala el callback temprano para registrar fallos incluso durante la inicializacion.
void memoryDiagnosticsBegin()
{
    hasPsram = heap_caps_get_total_size(MALLOC_CAP_SPIRAM) != 0;
    if (heap_caps_register_failed_alloc_callback(memoryAllocationFailed) != ESP_OK)
        ets_printf("[memory] allocation callback unavailable\n");
}

// Copia el ultimo fallo al logger sin usarlo desde el callback de asignacion.
void memoryDiagnosticsPoll()
{
    pollMemorySnapshot();
    static uint32_t reported = 0;
    static int64_t nextReportUs = 0;
    const int64_t nowUs = esp_timer_get_time();
    if (nowUs < nextReportUs) return;
    memoryFailure failure;
    portENTER_CRITICAL(&memoryMutex);
    const uint32_t count = failureCount;
    if (count != reported) failure = lastFailure;
    portEXIT_CRITICAL(&memoryMutex);
    if (count == reported) return;
    reported = count;
    nextReportUs = nowUs + 1000000;
    // El callback registra el fallo; estos valores se muestrean despues, desde el loop.
    const auto pool = readMemoryPool(failure.caps);
    ets_printf("[alloc-fail] count=%u us=%llu size=%u caps=0x%x afterFree=%u afterLargest=%u task=%s core=%d fn=%s\n",
        unsigned(count), static_cast<unsigned long long>(failure.uptimeUs), unsigned(failure.requested),
        unsigned(failure.caps), unsigned(pool.freeBytes), unsigned(pool.largestBlock), failure.task, failure.core, failure.function);
    DIAG_ERROR(DiagnosticModule::main,
        "alloc-fail #%lu us=%llu size=%u caps=%x afterFree=%u afterLargest=%u task=%s core=%d fn=%s",
        static_cast<unsigned long>(count), static_cast<unsigned long long>(failure.uptimeUs),
        unsigned(failure.requested), unsigned(failure.caps), unsigned(pool.freeBytes),
        unsigned(pool.largestBlock), failure.task, failure.core, failure.function);
}

// Informa rechazos sin recorrer todo el heap; context nombra la operacion y size sus bytes previstos.
void memoryReportState(const char* context, size_t size)
{
    static uint32_t previousMs = 0;
    static bool reported = false;
    const uint32_t now = millis();
    portENTER_CRITICAL(&memoryMutex);
    const bool due = !reported || uint32_t(now - previousMs) >= 1000U;
    if (due) { previousMs = now; reported = true; }
    portEXIT_CRITICAL(&memoryMutex);
    if (!due) return;
    const unsigned freeBytes = heap_caps_get_free_size(MALLOC_CAP_8BIT);
    const unsigned largest = heap_caps_get_largest_free_block(MALLOC_CAP_8BIT);
    DIAG_WARN(DiagnosticModule::main, "%s size=%u free8=%u largest8=%u",
        context, unsigned(size), freeBytes, largest);
}

// Comprueba bytes libres y contiguos; size es la reserva prevista y margin el minimo restante.
bool memoryHasRoom(size_t size, size_t margin)
{
    const size_t freeBytes = heap_caps_get_free_size(MALLOC_CAP_8BIT);
    return freeBytes >= margin && size <= freeBytes - margin &&
        size <= heap_caps_get_largest_free_block(MALLOC_CAP_8BIT);
}

bool memoryHasDownloadRoom(size_t budget)
{
    constexpr size_t networkReserve = 20 * 1024;
    constexpr size_t largestDmaReserve = 4 * 1024;
    const uint32_t caps = MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA | MALLOC_CAP_8BIT;
    const size_t freeDma = heap_caps_get_free_size(caps);
    return freeDma >= networkReserve && budget <= freeDma - networkReserve &&
        heap_caps_get_largest_free_block(caps) >= largestDmaReserve &&
        memoryHasRoom(4096, budget + networkReserve - 4096);
}
