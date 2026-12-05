#include "wave_event_store.h"
#include "../web/data_read_channel.h"
#include "recording_pause.h"
#include "../event_settings.h"
#include <esp_timer.h>
#include <esp_heap_caps.h>
#include "../diagnostic_logger.h"
#include <algorithm>
#include <stdlib.h>

using namespace waveEventFormat;
static std::atomic<waveEventStore*> mountedWaveStore{nullptr};

// Copia length bytes alineados de source a dest usando solo palabras: IRAM no admite accesos de bytes ni float.
static void copyWaveWords(void* dest, const void* source, size_t length) {
    auto* output = static_cast<volatile uint32_t*>(dest);
    const auto* input = static_cast<const volatile uint32_t*>(source);
    for (size_t index = 0; index < length / 4; ++index) output[index] = input[index];
}

// Reserva size bytes para Wave en el heap de palabras, preservando DRAM para red y FAST.
static void* allocateWaveWords(size_t size) {
    constexpr uint32_t caps = MALLOC_CAP_EXEC | MALLOC_CAP_32BIT;
    if (heap_caps_get_largest_free_block(caps) < size) return nullptr;
    return heap_caps_malloc(size, caps);
}

// Monta la particion y reserva paginas compactas, reduciendo prehistoria si falta heap.
bool waveEventStore::begin() {
    NandPartitionInfo info;
    partition.getInfo(info);
    if (!info.enabled || !info.blockCount || info.blockCount > 320 || task) return false;
    blockCount = info.blockCount;
    commands = xQueueCreateStatic(16, sizeof(command), commandData, &commandControl);
    ioQueue = xQueueCreateStatic(1, sizeof(NandIoResult), ioData, &ioControl);
    readQueue = xQueueCreateStatic(1, sizeof(NandIoResult), readData, &readControl);
    if (!commands || !ioQueue || !readQueue) return false;
    acquisition = static_cast<slice*>(allocateWaveWords(3 * sizeof(slice)));
    if (!acquisition) return false;
    eventSettingsSnapshot settings; eventSettingsGet(settings);
    metrics.requestedPreMs = settings.config.preMs;
    applyConfig(settings.config.waveEnabled, settings.config.waveMask);
    if (metrics.requestedPreMs < 48 || metrics.requestedPreMs > maxWavePreMs || metrics.requestedPreMs % 48)
        metrics.requestedPreMs = maxWavePreMs;
    uint32_t newestId = 0;
    uint16_t newestSlot = 0;
    for (uint16_t block = 0; block < blockCount; ++block) {
        if (!partition.isUsableBlock(block)) continue;
        uint8_t raw[64];
        if (!read(block, 0, raw, sizeof(raw), readQueue)) { blockState[block] = 3; ++metrics.failedWrites; continue; }
        packetHeader legacy;
        memcpy(&legacy, raw, sizeof(legacy));
        if (validLegacyHeader(legacy)) {
            ids[block * 2] = legacy.waveId;
            slotState[block * 2] = slotState[block * 2 + 1] = 2;
            slotVersion[block * 2] = legacyVersion;
            commitHeader footer, duplicate;
            const bool committed = read(block, 62, &footer, sizeof(footer), readQueue) && validCommit(footer) && footer.waveId == legacy.waveId &&
                read(block, 63, &duplicate, sizeof(duplicate), readQueue) && !memcmp(&footer, &duplicate, sizeof(footer));
            if (committed) committedSlots[(block * 2) / 8] |= 1U << ((block * 2) % 8);
            blockState[block] = 0;
            if (!newestId || int32_t(legacy.waveId - newestId) > 0) { newestId = legacy.waveId; newestSlot = block * 2; }
            continue;
        }
        for (uint8_t half = 0; half < 2; ++half) {
            const uint8_t firstPage = half * 32;
            if (half && !read(block, firstPage, raw, sizeof(pageHeader), readQueue)) {
                blockState[block] = 3; ++metrics.failedWrites; break;
            }
            pageHeader page;
            memcpy(&page, raw, sizeof(page));
            const uint16_t slotIndex = block * 2 + half;
            if (validPageHeader(page) && page.pageIndex == 0) {
                ids[slotIndex] = page.waveId; slotState[slotIndex] = 2; slotVersion[slotIndex] = version;
                commitHeader footer;
                const bool committed = read(block, firstPage + 31, &footer, sizeof(footer), readQueue) && validCommit(footer) &&
                    footer.waveId == page.waveId && footer.formatVersion == version;
                if (committed) committedSlots[slotIndex / 8] |= 1U << (slotIndex % 8);
                if (!newestId || int32_t(page.waveId - newestId) > 0) { newestId = page.waveId; newestSlot = slotIndex; }
            } else {
                bool programmed = false;
                for (uint8_t index = 0; index < sizeof(page); ++index) if (raw[index] != 0xff) programmed = true;
                if (programmed) slotState[slotIndex] = 2;
            }
        }
        if (blockState[block] != 3) blockState[block] = slotState[block * 2] == 2 && slotState[block * 2 + 1] == 2 ? 0 : 1;
    }
    if (newestId) {
        metrics.nextId = newestId + 1;
        if (!metrics.nextId) metrics.nextId = 1;
        writeCursor = (newestSlot + 1) % (blockCount * 2);
    }
    // Conserva una pagina extra porque el disparo puede caer en cualquier punto de la pagina actual.
    const uint8_t wanted = metrics.requestedPreMs / (pageUs / 1000) + 3;
    for (; slotCount < wanted && slotCount < sizeof(slots) / sizeof(slots[0]); ++slotCount) {
        slots[slotCount].words = static_cast<uint32_t*>(allocateWaveWords(pagePayloadBytes));
        if (!slots[slotCount].words) break;
    }
    if (slotCount < 4) {
        for (auto& item : slots) { free(item.words); item.words = nullptr; }
        slotCount = 0;
        free(acquisition); acquisition = nullptr;
        return false;
    }
    preSlots = slotCount - 2;
    // Informa el minimo garantizado, no la capacidad total del anillo.
    metrics.actualPreMs = (preSlots - 1) * 24;
    metrics.reservedBytes = slotCount * pagePayloadBytes + 3 * sizeof(slice);
    metrics.wordHeapBytes = metrics.reservedBytes;
    metrics.enabled = true;
    paused = false;
    if (xTaskCreate(taskEntry, "waveStore", taskStackWords, this, 2, &task) != pdPASS) {
        paused = true; metrics.enabled = false;
        for (auto& item : slots) { free(item.words); item = slot{}; }
        free(acquisition); acquisition = nullptr;
        slotCount = 0;
        return false;
    }
    mountedWaveStore.store(this);
    DIAG_INFO(DiagnosticModule::storage, "Wave previo=%u/%ums wordHeap=%lu free8=%u largest8=%u",
        metrics.actualPreMs, metrics.requestedPreMs, (unsigned long)metrics.wordHeapBytes,
        heap_caps_get_free_size(MALLOC_CAP_8BIT), heap_caps_get_largest_free_block(MALLOC_CAP_8BIT));
    return true;
}

// Publica payload de 16 ms con numero de secuencia; la seccion critica solo copia 1344 bytes.
void waveEventStore::publish(const uint8_t* payload, uint64_t firstUs, uint16_t flags) {
    if (paused || !payload) return;
    portENTER_CRITICAL(&mutex);
    slice& dest = acquisition[published % 3];
    dest.firstUs = firstUs; dest.sequence = published + 1; dest.flags = flags;
    copyWaveWords(dest.payload, payload, sliceBytes);
    ++published;
    portEXIT_CRITICAL(&mutex);
    xTaskNotifyGive(task);
}

// Encola el primer cruce firstUs sin esperar a confirmacion ni bloquear MeterTask.
bool waveEventStore::trigger(uint64_t firstUs, bool confirmed) {
    if (paused || isRecordingPaused() || !saveEnabled || !firstUs) return false;
    command item; item.startUs = firstUs;
    if ((!confirmed && uxQueueSpacesAvailable(commands) <= 4) || xQueueSend(commands, &item, 0) != pdTRUE) {
        ++triggerDrops;
        return false;
    }
    nvsHoldUntilMs = millis() + 2000U;
    xTaskNotifyGive(task);
    return true;
}

// Encola el vinculo exacto de una pagina FAST, sin esperar a que Wave termine.
void waveEventStore::confirmRef(uint32_t waveId, uint32_t eventId, uint64_t rootUs, uint64_t unixUs) {
    if (paused || !waveId || !eventId) return;
    command item; item.eventId = eventId; item.waveId = waveId;
    item.rootUs = rootUs; item.unixUs = unixUs;
    if (xQueueSend(commands, &item, 0) != pdTRUE) ++triggerDrops;
    else xTaskNotifyGive(task);
}

// Encola el cruce de un FAST durable; rootUs/unixUs permiten enlazarlo al escribir el cierre Wave.
bool waveEventStore::confirmCrossing(uint64_t crossingUs, uint32_t eventId, uint64_t rootUs, uint64_t unixUs) {
    if (paused || !crossingUs || !eventId) return false;
    command item; item.eventId = eventId; item.startUs = crossingUs; item.rootUs = rootUs; item.unixUs = unixUs;
    if (xQueueSend(commands, &item, 0) != pdTRUE) { ++triggerDrops; return false; }
    xTaskNotifyGive(task);
    return true;
}

// Copia la instantanea ya publicada por el guardador a dest.
void waveEventStore::getMetrics(waveStoreMetrics& dest) {
    portENTER_CRITICAL(&mutex);
    dest = snapshot;
    dest.totalSlots = blockCount * 2;
    dest.occupiedSlots = 0;
    dest.storedCaptures = 0;
    for (uint16_t index = 0; index < dest.totalSlots; ++index) {
        if (slotState[index]) ++dest.occupiedSlots;
        if (committedSlots[index / 8] & (1U << (index % 8))) ++dest.storedCaptures;
    }
    portEXIT_CRITICAL(&mutex);
    if (paused) dest.enabled = false;
}

// Incluye comandos aun no atendidos por el guardador; al vencer hold limpia solo ese mismo plazo.
bool waveEventStore::isAcquiring() {
    if (paused) return false;
    uint32_t hold = nvsHoldUntilMs.load();
    if (hold && int32_t(millis() - hold) >= 0) { nvsHoldUntilMs.compare_exchange_strong(hold, 0); hold = nvsHoldUntilMs.load(); }
    return acquisitionActive || hold != 0;
}

// Cambia solo los controles RAM; enabled y pointMask provienen de una configuracion confirmada.
void waveEventStore::applyConfig(bool enabled, uint8_t pointMask) { saveEnabled = enabled; wavePointMask = pointMask; }

// Espera queue sin liberar anticipadamente el puntero que sigue usando NandIoService.
bool waveEventStore::waitIo(QueueHandle_t queue) {
    NandIoResult result;
    uint8_t waited = 0;
    while (xQueueReceive(queue, &result, pdMS_TO_TICKS(100)) != pdTRUE) {
        if (waited < 5 && ++waited == 5) DIAG_WARN(DiagnosticModule::storage, "Wave: NAND no responde desde hace 500 ms");
        vTaskDelay(1);
    }
    return result.success;
}

// Lee un encabezado pequeno de block/page a data usando una cola exclusiva.
bool waveEventStore::read(uint16_t block, uint8_t page, void* data, size_t length, QueueHandle_t queue) {
    return partition.submitReadPage(block, page, 0, static_cast<uint8_t*>(data), length,
        StoragePriority::low, queue) && waitIo(queue);
}

// Inicia la tarea usando parameter como instancia del guardador.
void waveEventStore::taskEntry(void* parameter) { static_cast<waveEventStore*>(parameter)->run(); }

// Obtiene espacio sin tocar el paquete actual ni paquetes congelados para escritura.
int8_t waveEventStore::freeSlot() {
    int8_t oldest = -1;
    for (uint8_t index = 0; index < slotCount; ++index) {
        if (index == currentSlot || slots[index].queued) continue;
        if (!slots[index].dataBytes) return index;
        if (oldest < 0 || slots[index].order < slots[oldest].order) oldest = index;
    }
    return oldest;
}

// Congela prehistoria y el paquete parcial al primer cruce triggerUs; no borra destinos aqui.
void waveEventStore::startCapture(uint64_t triggerUs, uint32_t previousId) {
    if (isRecordingPaused()) return;
    if (active >= 0) {
        const auto& capture = pending[active];
        const uint64_t endUs = packetIndex == dataPages ? capture.commit.endUs + 125ULL : capture.firstUs ?
            capture.firstUs + dataPages * pageUs : capture.commit.triggerUs + dataPages * pageUs - metrics.actualPreMs * 1000U;
        if (!nextTriggerUs && triggerUs >= capture.commit.triggerUs && !capture.failed) {
            if (needsContinuation(triggerUs, endUs)) {
                continuationOf = capture.commit.waveId;
                nextTriggerUs = triggerUs;
            } else if (triggerUs >= endUs) nextTriggerUs = triggerUs;
        }
        else if (nextTriggerUs && triggerUs >= endUs + dataPages * pageUs - continuationMarginUs) ++metrics.droppedTriggers;
        return;
    }
    const bool afterClose = !previousId && lastWaveId && triggerUs >= lastWaveTriggerUs &&
        triggerUs < lastWaveBoundaryUs;
    if (afterClose) {
        if (!needsContinuation(triggerUs, lastWaveBoundaryUs)) return;
        previousId = lastWaveId;
    }
    int8_t reference = -1;
    for (uint8_t i = 0; i < 8; ++i) if (!pending[i].used) { reference = i; break; }
    uint16_t slotIndex = UINT16_MAX;
    portENTER_CRITICAL(&mutex);
    for (uint16_t offset = 0; offset < blockCount * 2; ++offset) {
        const uint16_t candidate = (writeCursor + offset) % (blockCount * 2);
        if (slotState[candidate] == 0 && partition.isUsableBlock(candidate / 2) && blockState[candidate / 2] != 2 && blockState[candidate / 2] != 3) {
            slotIndex = candidate; slotState[slotIndex] = 1; break;
        }
    }
    portEXIT_CRITICAL(&mutex);
    if (reference < 0 || slotIndex == UINT16_MAX) {
        if (slotIndex != UINT16_MAX) slotState[slotIndex] = 0;
        ++metrics.droppedTriggers; return;
    }
    active = reference;
    lastSliceMs = millis();
    acquisitionActive = true;
    pendingCapture& capture = pending[active]; capture = pendingCapture{};
    capture.previousId = previousId;
    capture.used = true; capture.slotIndex = slotIndex; capture.block = slotIndex / 2;
    capture.firstPage = (slotIndex & 1) ? 32 : 0;
    capture.commit.magic = commitMagic; capture.commit.waveId = metrics.nextId++;
    if (!metrics.nextId) ++metrics.nextId;
    capture.commit.triggerUs = triggerUs; capture.commit.formatVersion = version;
    portENTER_CRITICAL(&mutex);
    ids[slotIndex] = capture.commit.waveId; slotVersion[slotIndex] = version;
    portEXIT_CRITICAL(&mutex);
    writeCursor = (slotIndex + 1) % (blockCount * 2);
    packetIndex = 0; ++metrics.captures;
    // Congela paginas completas anteriores, conservando la pagina parcial para terminarla al llegar muestras.
    const uint64_t preUs = uint64_t(metrics.actualPreMs) * 1000ULL;
    const uint64_t firstUseful = triggerUs > preUs ? triggerUs - preUs : 0;
    if (!previousId || afterClose)
        for (uint8_t i = 0; i < slotCount; ++i) {
            auto& item = slots[i];
            if (i != currentSlot && item.dataBytes == pagePayloadBytes &&
                (afterClose ? item.header.firstUs + 1000ULL >= lastWaveBoundaryUs :
                    item.header.firstUs + pageUs > firstUseful)) item.queued = true;
        }
}

// Divide cada tramo de 16 ms entre paginas de 24 ms y conserva sus tiempos exactos.
void waveEventStore::appendSlice(const slice& value) {
    if (value.flags & acquisitionGap) ++metrics.gaps;
    size_t sourceOffset = 0;
    while (sourceOffset < sliceBytes) {
        slot& item = slots[currentSlot];
        if (!item.dataBytes) {
            item.header = pageHeader{};
            item.header.magic = pageMagic; item.header.firstUs = value.firstUs + (sourceOffset ? 8000 : 0);
            item.header.firstSequence = uint16_t((value.sequence - 1) * 128 + (sourceOffset ? 64 : 0));
            item.header.formatVersion = version; item.header.sampleCount = samplesPerPage;
            item.crcState = ~0U; item.order = ++slotOrder; item.previousSequence = value.sequence; item.slices = 1;
        } else if (!sourceOffset && value.sequence != item.previousSequence + 1) {
            item.header.flags |= acquisitionGap;
            ++metrics.gaps;
        }
        item.header.flags |= value.flags;
        item.previousSequence = value.sequence;
        const size_t count = min(size_t(sliceBytes) - sourceOffset, size_t(pagePayloadBytes - item.dataBytes));
        copyWaveWords(item.words + item.dataBytes / 4, value.payload + sourceOffset / 4, count);
        item.crcState = updateCrc32(item.crcState, value.payload + sourceOffset / 4, count);
        item.dataBytes += count; sourceOffset += count;
        if (item.dataBytes != pagePayloadBytes) continue;
        if (active >= 0) item.queued = true;
        const int8_t next = freeSlot();
        if (next < 0) { ++metrics.gaps; return; }
        currentSlot = next; slots[currentSlot].dataBytes = 0; slots[currentSlot].slices = 0;
        if (active < 0) {
            uint8_t complete = 0;
            for (uint8_t index = 0; index < slotCount; ++index)
                if (index != currentSlot && slots[index].dataBytes == pagePayloadBytes) ++complete;
            while (complete > preSlots) {
                int8_t oldest = -1;
                for (uint8_t index = 0; index < slotCount; ++index)
                    if (index != currentSlot && slots[index].dataBytes == pagePayloadBytes &&
                        (oldest < 0 || slots[index].order < slots[oldest].order)) oldest = index;
                if (oldest < 0) break;
                slots[oldest].dataBytes = 0; slots[oldest].slices = 0; --complete;
            }
        }
    }
}

// Escribe una pagina de 2 KiB y cierra la captura al completar sus 31 paginas de datos.
void waveEventStore::writeSlot(uint8_t index, uint8_t* pageBuffer) {
    if (active < 0) return;
    slot& item = slots[index]; pendingCapture& capture = pending[active];
    auto* header = &item.header;
    header->waveId = capture.commit.waveId; header->pageIndex = packetIndex;
    if (!packetIndex) {
        capture.firstUs = header->firstUs;
        const uint64_t expectedPreUs = uint64_t(metrics.actualPreMs) * 1000;
        if (!capture.previousId && (header->firstUs > capture.commit.triggerUs || capture.commit.triggerUs - header->firstUs < expectedPreUs))
            header->flags |= prehistoryMissing;
    }
    header->dataCrc = ~item.crcState; header->headerCrc = 0;
    header->headerCrc = crc32(header, sizeof(*header));
    memset(pageBuffer, 0xff, pageBytes);
    copyWaveWords(pageBuffer, header, sizeof(*header));
    copyWaveWords(pageBuffer + sizeof(*header), item.words, pagePayloadBytes);
    if (!partition.submitProgramPage(capture.block, capture.firstPage + packetIndex, pageBuffer, pageBytes,
        StoragePriority::high, ioQueue) || !waitIo(ioQueue)) { capture.failed = true; ++metrics.failedWrites; }
    if (!packetIndex && !capture.failed) {
        portENTER_CRITICAL(&mutex);
        auto& ref = recentRefs[recentRefCursor++ % recentRefCount];
        ref.firstUs = header->firstUs; ref.triggerUs = capture.commit.triggerUs;
        ref.id = capture.commit.waveId; ref.previousId = capture.previousId; ref.endUs = 0;
        portEXIT_CRITICAL(&mutex);
    }
    if (!capture.failed) capture.commit.endUs = header->firstUs + (samplesPerPage - 1) * 125ULL;
    item.queued = false; item.dataBytes = 0; item.slices = 0;
    if (!capture.failed) ++packetIndex;
    if (capture.failed || packetIndex == dataPages) finishActive(packetIndex);
}

// Termina la adquisicion con pages paginas validas; no pierde el siguiente cruce si falla la anterior.
void waveEventStore::finishActive(uint8_t pages) {
    auto& capture = pending[active];
    const bool full = pages == dataPages;
    if (full) {
        serviceCommands();
        lastWaveId = capture.commit.waveId;
        lastWaveTriggerUs = capture.commit.triggerUs;
        lastWaveBoundaryUs = capture.commit.endUs + 125ULL;
    } else for (auto& value : slots) value.queued = false;
    portENTER_CRITICAL(&mutex);
    for (auto& ref : recentRefs) if (ref.id == capture.commit.waveId) ref.endUs = capture.commit.endUs + 125ULL;
    portEXIT_CRITICAL(&mutex);
    capture.complete = true; capture.commit.packetCount = pages;
    capture.deadlineUs = uint64_t(esp_timer_get_time()) + 6000000ULL;
    const uint64_t nextUs = nextTriggerUs;
    const uint32_t nextOf = full ? continuationOf : 0;
    continuationOf = 0; nextTriggerUs = 0;
    active = -1;
    acquisitionActive = false;
    if (nextUs) startCapture(nextUs, nextOf);
    if (active < 0) for (auto& value : slots) value.queued = false;
}

// Confirma en una pagina final; sin enlace deja la captura huerfana para la proxima vuelta.
void waveEventStore::sealPending(uint64_t nowUs, uint8_t* pageBuffer) {
    for (auto& capture : pending) {
        if (!capture.used || !capture.complete || (!capture.commit.linkCount && nowUs < capture.deadlineUs)) continue;
        bool committed = false;
        if (capture.commit.packetCount && capture.commit.linkCount) {
            capture.commit.crc = crc32(&capture.commit, offsetof(commitHeader, crc));
            memset(pageBuffer, 0xff, 2048); memcpy(pageBuffer, &capture.commit, sizeof(capture.commit));
            committed = partition.submitProgramPage(capture.block, capture.firstPage + 31, pageBuffer, 2048,
                StoragePriority::high, ioQueue) && waitIo(ioQueue);
            if (!committed) ++metrics.failedWrites;
        }
        if (committed) ++metrics.committed; else ++metrics.orphans;
        portENTER_CRITICAL(&mutex);
        if (committed) committedSlots[capture.slotIndex / 8] |= 1U << (capture.slotIndex % 8);
        slotState[capture.slotIndex] = 2;
        blockState[capture.block] = slotState[capture.block * 2] == 2 && slotState[capture.block * 2 + 1] == 2 ? 0 : 1;
        portEXIT_CRITICAL(&mutex);
        capture.used = false;
    }
}

// Mantiene cuatro bloques ya borrados; no inicia borrados mientras captura ni sobre una descarga.
void waveEventStore::reserveBlocks() {
    if (active >= 0 || paused || isRecordingPaused()) return;
    uint16_t erased = 0, candidate = UINT16_MAX;
    portENTER_CRITICAL(&mutex);
    for (uint16_t i = 0; i < blockCount; ++i)
        if (blockState[i] == 1 && !slotState[i * 2] && !slotState[i * 2 + 1]) ++erased;
    if (erased < 4) for (uint16_t offset = 0; offset < blockCount; ++offset) {
        const uint16_t block = (writeCursor / 2 + offset) % blockCount;
        if (blockState[block] == 0 && slotState[block * 2] == 2 && slotState[block * 2 + 1] == 2 &&
            pinnedBlock != block && partition.isUsableBlock(block)) {
            candidate = block; blockState[block] = 2; break;
        }
    }
    portEXIT_CRITICAL(&mutex);
    metrics.erasedBlocks = erased;
    if (candidate == UINT16_MAX) return;
    const bool erasedOk = partition.submitEraseBlock(candidate, StoragePriority::low, ioQueue) && waitIo(ioQueue);
    portENTER_CRITICAL(&mutex);
    blockState[candidate] = erasedOk ? 1 : 3;
    if (erasedOk) {
        for (uint8_t half = 0; half < 2; ++half) {
            const uint16_t index = candidate * 2 + half;
            for (auto& ref : recentRefs) if (ref.id == ids[index]) ref = waveFastRef{};
            ids[index] = 0; slotState[index] = 0; slotVersion[index] = 0;
            committedSlots[index / 8] &= ~(1U << (index % 8));
        }
    }
    portEXIT_CRITICAL(&mutex);
    if (!erasedOk) ++metrics.failedWrites;
}

// Registra el vinculo exacto de item si su cierre todavia no se ha escrito.
void waveEventStore::linkEvent(const command& item) {
    for (auto& capture : pending) {
        if (!capture.used || capture.commit.waveId != item.waveId) continue;
        bool duplicate = false;
        for (uint8_t i = 0; i < capture.commit.linkCount; ++i) if (capture.commit.links[i].eventId == item.eventId) duplicate = true;
        if (duplicate) continue;
        if (capture.commit.linkCount == 4) { ++metrics.droppedTriggers; continue; }
        capture.commit.links[capture.commit.linkCount++] = eventLink{item.eventId, item.rootUs, item.unixUs};
    }
}

// Atiende el lote que ya estaba en cola para no demorar la toma de muestras.
void waveEventStore::serviceCommands() {
    command item;
    for (uint8_t count = 0; count < 16 && xQueueReceive(commands, &item, 0) == pdTRUE; ++count) {
        if (!item.eventId) startCapture(item.startUs);
        else if (item.waveId) linkEvent(item);
        else {
            lateLink* free = nullptr;
            for (auto& link : lateLinks) if (!link.item.eventId) { free = &link; break; }
            if (free) { free->item = item; free->receivedMs = millis(); }
            else ++metrics.droppedTriggers;
        }
    }
}

// Revisa los cruces confirmados durante 1,6 s; nowMs es el reloj monotono del guardador.
void waveEventStore::serviceLateLinks(uint32_t nowMs) {
    if (uint32_t(nowMs - lastLateLinkCheckMs) < 16U) return;
    lastLateLinkCheckMs = nowMs;
    for (auto& link : lateLinks) {
        if (!link.item.eventId) continue;
        waveFastRef matches[2]{};
        references(&link.item.startUs, 1, nullptr, 0, matches);
        for (const auto& ref : matches) if (ref.id) {
            command item = link.item; item.waveId = ref.id; linkEvent(item);
        }
        const auto& base = matches[0];
        const uint64_t end = base.endUs ? base.endUs : base.firstUs + dataPages * pageUs;
        if ((base.id && (matches[1].id || !needsContinuation(link.item.startUs, end))) ||
            uint32_t(nowMs - link.receivedMs) >= 1600U) link.item.eventId = 0;
    }
}

// Atiende todas las muestras disponibles antes de cada escritura; las perdidas siempre incrementan gaps.
void waveEventStore::run() {
    // Recepcion y escritura son secuenciales: comparten espacio de pila, sin otra pagina global de 2 KiB.
    workerBuffer buffer;
    uint32_t stackCheckMs = 0;
    for (;;) {
        if (paused) { workerPaused = true; vTaskDelay(1); continue; }
        workerPaused = false;
        serviceCommands();
        for (uint8_t count = 0; count < 3; ++count) {
            bool available = false;
            portENTER_CRITICAL(&mutex);
            const uint32_t backlog = published - consumed;
            if (backlog > 3) { metrics.gaps += backlog - 3; consumed = published - 3; }
            if (published != consumed) { copyWaveWords(&buffer.sample, &acquisition[consumed % 3], sizeof(slice)); ++consumed; available = true; }
            portEXIT_CRITICAL(&mutex);
            if (!available) break;
            lastSliceMs = millis();
            appendSlice(buffer.sample);
        }
        int8_t queued = -1;
        for (uint8_t i = 0; i < slotCount; ++i) if (slots[i].queued &&
            (queued < 0 || slots[i].order < slots[queued].order)) queued = i;
        if (queued >= 0) writeSlot(queued, buffer.page);
        else if (active >= 0 && uint32_t(millis() - lastSliceMs) >= 200U) {
            ++metrics.gaps;
            finishActive(packetIndex);
        }
        serviceLateLinks(millis());
        sealPending(esp_timer_get_time(), buffer.page);
        reserveBlocks();
        if (queued < 0 && active < 0)
            for (uint8_t count = 0; count < 4; ++count) serviceIndex();
        metrics.pendingLinks = 0;
        for (const auto& capture : pending) if (capture.used) ++metrics.pendingLinks;
        metrics.capturing = active >= 0; metrics.droppedTriggers += triggerDrops.exchange(0);
        if (uint32_t(millis() - stackCheckMs) >= 1000) {
            metrics.stackFreeBytes = uint16_t(uxTaskGetStackHighWaterMark(nullptr) * sizeof(StackType_t));
            stackCheckMs = millis();
        }
        portENTER_CRITICAL(&mutex);
        metrics.publishedSlices = published; snapshot = metrics;
        portEXIT_CRITICAL(&mutex);
        if (queued < 0) ulTaskNotifyTake(pdTRUE, 1);
    }
}

// Pausa el escritor sin destruir buffers pendientes; una descarga fijada impide el formato.
bool waveEventStore::prepareFormat() {
    if (!task) return true;
    paused = true;
    const uint32_t started = millis();
    while (!workerPaused && millis() - started < 2000) vTaskDelay(1);
    if (!workerPaused) { paused = false; return false; }
    portENTER_CRITICAL(&mutex);
    const bool ready = pinnedBlock == UINT16_MAX;
    portEXIT_CRITICAL(&mutex);
    if (!ready) paused = false;
    return ready;
}

// Reinicia el anillo despues del borrado; ante fallo mantiene el guardador detenido.
void waveEventStore::finishFormat(bool success) {
    portENTER_CRITICAL(&mutex);
    for (auto& query : indexQueries) query = indexQuery{};
    for (auto& ref : recentRefs) ref = waveFastRef{};
    recentRefCursor = 0;
    portEXIT_CRITICAL(&mutex);
    if (!success) { metrics.enabled = false; return; }
    memset(ids, 0, sizeof(ids)); memset(slotState, 0, sizeof(slotState)); memset(slotVersion, 0, sizeof(slotVersion));
    memset(committedSlots, 0, sizeof(committedSlots));
    memset(blockState, 1, sizeof(blockState));
    for (auto& capture : pending) capture = pendingCapture{};
    for (auto& link : lateLinks) link = lateLink{};
    for (auto& item : slots) { item.dataBytes = 0; item.slices = 0; item.queued = false; }
    if (commands) xQueueReset(commands);
    consumed = published; active = -1; currentSlot = 0; writeCursor = 0;
    continuationOf = 0; nextTriggerUs = 0;
    lastWaveId = 0; lastWaveTriggerUs = lastWaveBoundaryUs = 0;
    acquisitionActive = false; nvsHoldUntilMs = 0;
    // Los IDs no se reciclan al formatear: evita asociar una captura Wave anterior al FAST nuevo.
    if (task) { metrics.enabled = true; paused = false; }
}

// Obtiene o inicia la consulta eventId/unixUs; dest recibe una instantanea acotada sin leer NAND.
waveIndexStatus waveEventStore::lookup(uint32_t eventId, uint64_t unixUs, waveIndexSnapshot& dest) {
    if (paused || !task) return waveIndexStatus::unavailable;
    const uint32_t now = millis();
    waveIndexStatus status = waveIndexStatus::busy;
    portENTER_CRITICAL(&mutex);
    indexQuery* available = nullptr;
    for (auto& query : indexQueries) {
        const bool expired = query.status != waveIndexStatus::pending &&
            uint32_t(now - query.completedMs) >= (query.delivered ? 2000U : 10000U);
        if (query.eventId == eventId && query.unixUs == unixUs && !expired) {
            status = query.status;
            if (status == waveIndexStatus::ready) dest = query.result;
            if (status != waveIndexStatus::pending) query.delivered = true;
            portEXIT_CRITICAL(&mutex);
            return status;
        }
        if (query.status == waveIndexStatus::empty || expired || query.delivered) available = &query;
    }
    if (available) {
        *available = indexQuery{}; available->eventId = eventId; available->unixUs = unixUs;
        available->status = status = waveIndexStatus::pending;
    }
    portEXIT_CRITICAL(&mutex);
    if (status == waveIndexStatus::pending) xTaskNotifyGive(task);
    return status;
}

// Busca una cabecera por turno en la tarea Wave; no usa el pin reservado a las descargas.
void waveEventStore::serviceIndex() {
    bool pending = false;
    portENTER_CRITICAL(&mutex);
    for (const auto& item : indexQueries) if (item.status == waveIndexStatus::pending) { pending = true; break; }
    portEXIT_CRITICAL(&mutex);
    if (!pending) return;
    dataReadGuard channel;
    if (!channel) return;
    indexQuery* query = nullptr;
    uint16_t slotIndex = 0;
    portENTER_CRITICAL(&mutex);
    for (auto& item : indexQueries) if (item.status == waveIndexStatus::pending) { query = &item; break; }
    if (query) {
        bool selected = false;
        while (query->cursor < blockCount * 2) {
            slotIndex = query->cursor++;
            if (committedSlots[slotIndex / 8] & (1U << (slotIndex % 8))) { selected = true; break; }
        }
        if (!selected) {
            query->completedMs = millis(); query->status = waveIndexStatus::ready; query = nullptr;
        }
    }
    portEXIT_CRITICAL(&mutex);
    if (!query) return;
    const uint16_t block = slotIndex / 2;
    const uint8_t firstPage = (slotIndex & 1) ? 32 : 0, format = slotVersion[slotIndex];
    const uint8_t footer = format == legacyVersion ? 62 : firstPage + 31;
    commitHeader commit{}, duplicate{};
    bool valid = read(block, footer, &commit, sizeof(commit), ioQueue) && validCommit(commit) &&
        commit.waveId == ids[slotIndex] && commit.formatVersion == format;
    if (valid && format == legacyVersion)
        valid = read(block, footer + 1, &duplicate, sizeof(duplicate), ioQueue) && !memcmp(&commit, &duplicate, sizeof(commit));
    bool matches = false;
    if (valid) for (uint8_t i = 0; i < commit.linkCount; ++i)
        if (commit.links[i].eventId == query->eventId && commit.links[i].unixUs == query->unixUs) matches = true;
    portENTER_CRITICAL(&mutex);
    if (matches) {
        auto& entry = query->result.entries[query->result.count++];
        entry.id = commit.waveId; entry.block = block; entry.page = firstPage; entry.version = format;
        entry.triggerUs = commit.triggerUs; entry.endUs = commit.endUs;
    }
    if (!valid || query->cursor == blockCount * 2 || query->result.count == sizeof(query->result.entries) / sizeof(query->result.entries[0])) {
        query->completedMs = millis(); query->status = valid ? waveIndexStatus::ready : waveIndexStatus::failed;
    }
    portEXIT_CRITICAL(&mutex);
}

// Busca id en los slots v2, aun cuando falte el cierre; dest recibe la ubicacion.
waveIndexStatus waveEventStore::locate(uint32_t id, waveIndexEntry& dest) {
    if (!id || paused) return waveIndexStatus::unavailable;
    portENTER_CRITICAL(&mutex);
    waveIndexStatus status = waveIndexStatus::empty;
    for (uint16_t i = 0; i < blockCount * 2U; ++i) {
        if (ids[i] != id || slotVersion[i] != version || !slotState[i] || blockState[i / 2] >= 2) continue;
        dest.id = id; dest.block = i / 2; dest.page = uint8_t(i % 2 * 32); dest.version = version;
        status = slotState[i] == 2 ? waveIndexStatus::ready : waveIndexStatus::pending;
        break;
    }
    portEXIT_CRITICAL(&mutex);
    return status;
}

// Lee el indice RAM de slot evitando contar dos veces un bloque Wave v1.
bool waveEventStore::catalogSlot(uint16_t slot, waveIndexEntry& dest, bool& pending) {
    if (paused || slot >= blockCount * 2U) return false;
    portENTER_CRITICAL(&mutex);
    const bool occupied = slotState[slot] && blockState[slot / 2] != 2 &&
        (!(slot & 1U) || slotVersion[slot - 1] != legacyVersion);
    if (occupied) {
        dest.id = ids[slot]; dest.block = slot / 2; dest.page = uint8_t(slot % 2 * 32);
        dest.version = slotVersion[slot]; pending = slotState[slot] == 1;
    }
    portEXIT_CRITICAL(&mutex);
    return occupied;
}
// Llena solo los lugares de la proxima pagina; ids contiene las referencias ya escritas.
void waveEventStore::references(const uint64_t* times, uint8_t count, const uint32_t* ids, uint8_t idCount, waveFastRef (&dest)[2]) {
    if (paused) return;
    uint8_t output = 0;
    portENTER_CRITICAL(&mutex);
    for (uint8_t i = 0; i < count && output < 2; ++i) {
        const uint64_t time = times[i];
        const waveFastRef* base = nullptr;
        for (const auto& ref : recentRefs) {
            if (!ref.id || (time < ref.firstUs && (ref.previousId || time + 1000ULL < ref.triggerUs)) ||
                time >= (ref.endUs ? ref.endUs : ref.firstUs + dataPages * pageUs)) continue;
            if (!base || ref.firstUs > base->firstUs) base = &ref;
        }
        if (!base) continue;
        const waveFastRef* follow = nullptr;
        if (needsContinuation(time, base->endUs ? base->endUs : base->firstUs + dataPages * pageUs))
            for (const auto& ref : recentRefs) {
                if (ref.previousId == base->id && time + 1000ULL >= ref.triggerUs) { follow = &ref; break; }
            }
        const waveFastRef* matches[] = {base, follow};
        for (const auto* ref : matches) {
            if (!ref || output == 2) continue;
            bool duplicate = false, hasParent = false;
            for (uint8_t j = 0; j < idCount; ++j) {
                duplicate |= ids[j] == ref->id;
                hasParent |= ids[j] == ref->previousId;
            }
            for (uint8_t j = 0; j < output; ++j) {
                duplicate |= dest[j].id == ref->id;
                hasParent |= dest[j].id == ref->previousId;
            }
            if (!duplicate) {
                dest[output] = *ref;
                if (!hasParent) dest[output].previousId = 0;
                ++output;
            }
        }
    }
    portEXIT_CRITICAL(&mutex);
}

// Los estados siempre son elegibles con guardado activo; mask tambien contiene los tipos puntuales.
bool waveEventStore::allows(uint8_t mask) const {
    return !paused && saveEnabled && (mask & (1U | (wavePointMask.load() << 1)));
}

// Fija bloque, media captura e identificador contra el borrado circular.
bool waveEventStore::pin(uint16_t block, uint8_t firstPage, uint32_t id, uint8_t formatVersion) {
    if (paused || block >= blockCount || (firstPage != 0 && firstPage != 32)) return false;
    portENTER_CRITICAL(&mutex);
    const uint8_t half = firstPage == 32 ? 1 : 0;
    const uint16_t slotIndex = block * 2 + half;
    bool ready = ids[slotIndex] == id &&
        slotVersion[slotIndex] == formatVersion && slotState[slotIndex] == 2 &&
        blockState[block] != 2 && blockState[block] != 3 && pinnedBlock == UINT16_MAX;
    if (ready && formatVersion == legacyVersion) ready = firstPage == 0;
    if (ready) pinnedBlock = block;
    portEXIT_CRITICAL(&mutex);
    return ready;
}

// Libera el bloque que la descarga ya no necesita.
void waveEventStore::unpin() { portENTER_CRITICAL(&mutex); pinnedBlock = UINT16_MAX; portEXIT_CRITICAL(&mutex); }

// Publica payload/firstUs/flags solamente si el guardador pudo montar su reserva.
void waveCapturePublish(const uint8_t* payload, uint64_t firstUs, uint16_t flags) {
    if (auto* store = mountedWaveStore.load()) store->publish(payload, firstUs, flags);
}
// Solicita captura en firstUs sin acoplar MeterTask al administrador de almacenamiento.
bool waveCaptureTrigger(uint64_t firstUs, bool confirmed) {
    if (auto* store = mountedWaveStore.load()) return store->trigger(firstUs, confirmed);
    return false;
}

// Entrega un cruce para el FAST durable, sin esperar la escritura de Wave.
bool waveCaptureConfirmCrossing(uint64_t crossingUs, uint32_t eventId, uint64_t rootUs, uint64_t unixUs) {
    if (auto* store = mountedWaveStore.load()) return store->confirmCrossing(crossingUs, eventId, rootUs, unixUs);
    return false;
}
// Permite al loop principal diferir NVS sin reservar memoria ni esperar una cola.
bool waveCaptureBusy() { auto* store = mountedWaveStore.load(); return store && store->isAcquiring(); }
// Evita lecturas y empaquetado sin consumidor durante el montaje inicial; sin parametros.
bool waveCaptureReady() { return mountedWaveStore.load() != nullptr; }
// Copia a dest las Wave de times, omitiendo los idCount enlaces persistidos de ids.
void waveCaptureReferences(const uint64_t* times, uint8_t count, const uint32_t* ids, uint8_t idCount, waveFastRef (&dest)[2]) {
    if (auto* store = mountedWaveStore.load()) store->references(times, count, ids, idCount, dest);
}
// Consulta si mask habilita oscilografia para este tipo de cruce.
bool waveCaptureAllows(uint8_t mask) {
    auto* store = mountedWaveStore.load();
    return !isRecordingPaused() && store && store->allows(mask);
}
// Envia la referencia durable waveId del evento FAST con sus relojes.
void waveCaptureConfirmRef(uint32_t waveId, uint32_t eventId, uint64_t rootUs, uint64_t unixUs) {
    if (auto* store = mountedWaveStore.load()) store->confirmRef(waveId, eventId, rootUs, unixUs);
}
