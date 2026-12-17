#include "wave_catalog_http.h"
#include "data_read_channel.h"
#include <ESPAsyncWebServer.h>
#include <atomic>
#include <new>
#include "../storage/storage_manager.h"

extern StorageManager storageManager;

namespace {
constexpr uint8_t waveBatch = 12, fastReadBudget = 24;
constexpr char wavePath[] = "/wave-events/catalog", fastPath[] = "/grid-events/wave-refs";
enum class jobState : uint8_t { idle, running, ready, serving };
struct catalogJob {
    std::atomic<jobState> state{jobState::idle};
    bool fast = false;
    uint32_t cursor = 0, completedMs = 0;
    String result;
    bool ok = false;
};
catalogJob job;
nandReadTicket catalogTicket;

// Lector de baja prioridad; su pagina temporal no ocupa la pila de la tarea.
struct catalogReader {
    StaticQueue_t control;
    uint8_t result[sizeof(NandIoResult)];
    QueueHandle_t queue;
    alignas(4) uint8_t page[GridEventFormat::pageSize];
    bool canceled = false;

    // Prepara la cola privada de este lote; sin parametros.
    catalogReader() : queue(xQueueCreateStatic(1, sizeof(NandIoResult), result, &control)) {}

    // Lee length bytes de block/index en page sin bloquear al servidor.
    bool read(NandPartition& part, uint16_t block, uint8_t index, size_t length) {
        if (canceled) return false;
        const uint32_t readId = catalogTicket.arm(), start = millis();
        if (!part.submitReadPage(block, index, 0, page, length, StoragePriority::low, queue,
            readId, nullptr, &catalogTicket)) {
            canceled = true;
            return false;
        }
        NandIoResult status;
        canceled = !waitStreamRead(catalogTicket, readId, queue, status,
            [start]() { return millis() - start >= 1000U; });
        return !canceled && status.success;
    }
};

// Agrega t (microsegundos Unix) como entero decimal sin perder la fraccion.
void appendUnixUs(String& json, uint64_t t) {
    char number[24];
    snprintf(number, sizeof(number), "%llu", (unsigned long long)t);
    json += number;
}

// Lee el catalogo Wave desde cursor y consulta solo cabeceras, cierre y primera pagina recuperable.
uint32_t scanWaves(catalogReader& reader, uint32_t cursor, uint32_t end, String& json) {
    auto& part = storageManager.partition(StoragePartitionId::waveEvents);
    auto& store = storageManager.waveEvents();
    uint8_t count = 0;
    while (!reader.canceled && cursor < end && count < waveBatch) {
        waveIndexEntry entry;
        bool pending = false;
        const uint32_t slot = cursor++;
        if (!store.catalogSlot(slot, entry, pending)) continue;
        waveEventFormat::commitHeader footer{};
        const char* status = "failed";
        bool sealed = false;
        if (pending) status = "pending";
        else if (entry.id && entry.version && store.pin(entry.block, entry.page, entry.id, entry.version)) {
            const bool legacy = entry.version == waveEventFormat::legacyVersion;
            const uint8_t footerPage = legacy ? 62 : entry.page + 31;
            if (reader.read(part, entry.block, footerPage, sizeof(footer))) {
                memcpy(&footer, reader.page, sizeof(footer));
                sealed = waveEventFormat::validCommit(footer) && footer.waveId == entry.id && footer.formatVersion == entry.version;
                if (sealed && legacy)
                    sealed = reader.read(part, entry.block, 63, sizeof(footer)) && !memcmp(&footer, reader.page, sizeof(footer));
            }
            bool readable = false;
            for (uint8_t i = 0; i < 31 && !readable && !reader.canceled; ++i) {
                if (legacy) {
                    waveEventFormat::packetHeader header;
                    if (!reader.read(part, entry.block, i * 2, sizeof(header))) continue;
                    memcpy(&header, reader.page, sizeof(header));
                    readable = waveEventFormat::validLegacyHeader(header) && header.waveId == entry.id && header.packetIndex == i;
                } else {
                    waveEventFormat::pageHeader header;
                    if (!reader.read(part, entry.block, entry.page + i, sizeof(reader.page))) continue;
                    memcpy(&header, reader.page, sizeof(header));
                    readable = waveEventFormat::validPageHeader(header) && header.waveId == entry.id && header.pageIndex == i &&
                        waveEventFormat::crc32(reader.page + sizeof(header), waveEventFormat::pagePayloadBytes) == header.dataCrc;
                }
                if (readable) status = sealed && i == 0 && (legacy || footer.packetCount == waveEventFormat::dataPages) ? "closed" : "partial";
                if (i && !readable) vTaskDelay(1);
            }
            store.unpin();
        } else if (entry.id && entry.version) status = "unchecked";
        if (count++) json += ',';
        char row[128];
        snprintf(row, sizeof(row), "{\"slot\":%lu,\"id\":%lu,\"block\":%u,\"page\":%u,\"version\":%u,\"state\":\"%s\",\"links\":[",
            (unsigned long)slot, (unsigned long)entry.id, entry.block, entry.page, entry.version, status);
        json += row;
        for (uint8_t i = 0; sealed && i < footer.linkCount; ++i) {
            if (i) json += ',';
            json += '['; json += footer.links[i].eventId; json += ','; appendUnixUs(json, footer.links[i].unixUs); json += ']';
        }
        json += "]}";
        vTaskDelay(1);
    }
    return cursor;
}

// Lee una pagina FAST y copia sus enlaces v5 validos para waveEpoch a ids.
bool readFastRefs(uint8_t* bytes, const GridEventFormat::ListHeader& root, uint8_t index, uint64_t waveEpoch,
    uint32_t (&ids)[GridEventFormat::maxWaveRefs], uint8_t& count) {
    using namespace GridEventFormat;
    size_t offset;
    if (!index) {
        offset = rootSampleOffset + size_t(root.sampleCount) * 16;
        uint16_t crc; memcpy(&crc, bytes + offset + sizeof(WaveRefs), sizeof(crc));
        if (crc16(bytes + sizeof(root), offset + sizeof(WaveRefs) - sizeof(root)) != crc) return false;
    } else {
        ContinuationHeader header;
        memcpy(&header, bytes, sizeof(header));
        bool erased = true;
        for (uint8_t i = 0; i < sizeof(header); ++i) if (bytes[i] != 0xff) { erased = false; break; }
        if (erased) return true;
        if (header.eventId != root.eventId || header.pageIndex != index || header.pageCount != root.pageCount ||
            header.sampleCount > continuationSamples) return false;
        offset = continuationSampleOffset + size_t(header.sampleCount) * 16;
        memset(bytes + offsetof(ContinuationHeader, pageCrc16), 0, sizeof(header.pageCrc16));
        if (crc16(bytes, offset + sizeof(WaveRefs)) != header.pageCrc16) return false;
    }
    WaveRefs refs;
    memcpy(&refs, bytes + offset, sizeof(refs));
    if (refs.epoch == waveEpoch)
        for (const auto& ref : refs.refs) if (ref.id && count < maxWaveRefs) ids[count++] = ref.id;
    return true;
}

// Recorre FAST fisicamente desde cursor y devuelve solo IDs, fechas y referencias Wave.
uint32_t scanFast(catalogReader& reader, uint32_t cursor, uint32_t end, uint64_t waveEpoch, String& json, uint8_t& uncertain) {
    using namespace GridEventFormat;
    auto& part = storageManager.partition(StoragePartitionId::gridEvents);
    constexpr uint8_t pagesPerBlock = WinbondSpiNand::pagesPerBlock;
    uint8_t reads = 0, rows = 0;
    while (!reader.canceled && cursor < end && reads < fastReadBudget && rows < waveBatch) {
        const uint16_t block = cursor / pagesPerBlock;
        const uint8_t page = cursor % pagesPerBlock;
        if (!part.isUsableBlock(block)) { cursor += pagesPerBlock - page; continue; }
        ++reads;
        if (!reader.read(part, block, page, sizeof(ListHeader))) { ++uncertain; cursor += pagesPerBlock - page; continue; }
        ListHeader root;
        memcpy(&root, reader.page, sizeof(root));
        bool erased = true;
        for (uint8_t i = 0; i < sizeof(root); ++i) if (reader.page[i] != 0xff) { erased = false; break; }
        if (erased) { cursor += pagesPerBlock - page; continue; }
        if ((root.formatVersion != version && root.formatVersion != legacyVersion) || !root.eventId ||
            !(root.timeStatus & packedFastRms) || root.pageCount < minPagesPerEvent || root.pageCount > maxPagesPerEvent ||
            root.sampleCount > (root.formatVersion == version ? preTriggerSamples : 113) ||
            page + root.pageCount > pagesPerBlock || crc16(reader.page, offsetof(ListHeader, headerCrc16)) != root.headerCrc16) {
            ++uncertain; ++cursor; continue;
        }
        uint32_t ids[maxWaveRefs] = {};
        uint8_t count = 0;
        if (root.formatVersion == version)
            for (uint8_t i = 0; i < root.pageCount; ++i) {
                ++reads;
                if (!reader.read(part, block, page + i, sizeof(reader.page)) ||
                    (!i && memcmp(reader.page, &root, sizeof(root))) ||
                    !readFastRefs(reader.page, root, i, waveEpoch, ids, count)) ++uncertain;
                vTaskDelay(1);
            }
        if (rows++) json += ',';
        json += '{'; json += "\"id\":"; json += root.eventId; json += ",\"unixUs\":";
        appendUnixUs(json, uint64_t(root.unixSeconds) * 1000000ULL + root.fraction100Us * 100ULL);
        if (root.timeStatus & timestampEstimated) json += ",\"estimated\":true";
        json += ",\"waves\":[";
        for (uint8_t i = 0; i < count; ++i) { if (i) json += ','; json += ids[i]; }
        json += "]}";
        cursor += root.pageCount;
        vTaskDelay(1);
    }
    return cursor;
}

// Prepara el lote solicitado por job; la tarea y su buffer desaparecen al terminar.
void runJob(void*) {
    uint64_t fastEpoch = 0, waveEpoch = 0, checkFast = 0, checkWave = 0;
    job.ok = storageManager.getEventCacheEpochs(fastEpoch, waveEpoch);
    job.result = "";
    auto* reader = job.ok ? new (std::nothrow) catalogReader : nullptr;
    if (reader && reader->queue && job.result.reserve(3072)) {
        char identity[105];
        snprintf(identity, sizeof(identity), "{\"fastEpoch\":\"%016llx\",\"waveEpoch\":\"%016llx\",\"rows\":[",
            (unsigned long long)fastEpoch, (unsigned long long)waveEpoch);
        job.result = identity;
        NandPartitionInfo info;
        storageManager.partition(job.fast ? StoragePartitionId::gridEvents : StoragePartitionId::waveEvents).getInfo(info);
        const uint32_t end = uint32_t(info.blockCount) * (job.fast ? WinbondSpiNand::pagesPerBlock : 2U);
        uint8_t uncertain = 0;
        const uint32_t next = job.fast ? scanFast(*reader, job.cursor, end, waveEpoch, job.result, uncertain)
            : scanWaves(*reader, job.cursor, end, job.result);
        job.result += "],\"next\":"; job.result += next;
        job.result += ",\"done\":"; job.result += next >= end ? "true" : "false";
        job.result += ",\"uncertain\":"; job.result += uncertain;
        job.result += ",\"stackFreeBytes\":"; job.result += uxTaskGetStackHighWaterMark(nullptr); job.result += '}';
        job.ok = !reader->canceled && info.enabled && storageManager.getEventCacheEpochs(checkFast, checkWave) &&
            checkFast == fastEpoch && checkWave == waveEpoch;
    } else job.ok = false;
    delete reader;
    job.completedMs = millis();
    job.state.store(jobState::ready);
    releaseDataRead();
    vTaskDelete(nullptr);
}

// Devuelve el lote de request o encola su lectura; fast selecciona la particion.
void handleCatalog(AsyncWebServerRequest* request, bool fast) {
    if (request->url() != (fast ? fastPath : wavePath)) { request->send(404); return; }
    if (request->params() != 1 || !request->hasParam("cursor")) { request->send(400); return; }
    const String& text = request->getParam("cursor")->value();
    char* end = nullptr;
    const uint32_t cursor = strtoul(text.c_str(), &end, 10);
    if (!text.length() || text[0] < '0' || text[0] > '9' || *end || cursor > 4096) { request->send(400); return; }
    if (!storageManager.isReady() ||
        storageManager.partition(StoragePartitionId::gridEvents).isFormatting() ||
        storageManager.partition(StoragePartitionId::waveEvents).isFormatting()) { request->send(503); return; }
    if (job.state.load() == jobState::running) {
        request->send(202, "application/json", "{\"ready\":false}");
        return;
    }
    dataReadGuard channel(request);
    if (!channel) return;
    auto expected = jobState::ready;
    if (job.state.compare_exchange_strong(expected, jobState::serving)) {
        if (job.fast == fast && job.cursor == cursor) {
            if (!job.ok) {
                job.result = String();
                job.state.store(jobState::idle);
                request->send(503, "application/json", "{\"reason\":\"catalog_read_failed\"}");
                return;
            }
            const size_t resultLength = job.result.length();
            auto* response = request->beginResponse("application/json", resultLength,
                [resultLength](uint8_t* buffer, size_t maxLength, size_t offset) -> size_t {
                    if (offset >= resultLength) return 0;
                    const size_t count = min(maxLength, resultLength - offset);
                    memcpy(buffer, job.result.c_str() + offset, count);
                    return count;
                });
            response->addHeader("Cache-Control", "no-store");
            retainDataRead();
            request->onDisconnect([]() {
                job.result = String();
                job.state.store(jobState::idle);
                releaseDataRead();
            });
            request->send(response); return;
        }
        job.state.store(millis() - job.completedMs >= 2000 ? jobState::idle : jobState::ready);
    }
    expected = jobState::idle;
    if (job.state.compare_exchange_strong(expected, jobState::running)) {
        job.fast = fast; job.cursor = cursor;
        retainDataRead();
        if (xTaskCreate(runJob, "waveCatalog", 5120, nullptr, 1, nullptr) != pdPASS) {
            releaseDataRead();
            job.state.store(jobState::idle); request->send(503); return;
        }
    }
    auto* response = request->beginResponse(202, "application/json", "{\"ready\":false}");
    response->addHeader("Cache-Control", "no-store"); request->send(response);
}
}

// Agrega los dos recorridos paginados a server; no lee NAND desde HTTP.
void waveCatalogHttpBegin(AsyncWebServer& server) {
    server.on(wavePath, HTTP_GET, [](AsyncWebServerRequest* request) { handleCatalog(request, false); });
    server.on(fastPath, HTTP_GET, [](AsyncWebServerRequest* request) { handleCatalog(request, true); });
}

// Libera el JSON de un lote vencido sin tocar el que esta leyendo o enviando.
void waveCatalogExpire(uint32_t nowMs) {
    static uint32_t checkedMs = 0;
    if (nowMs - checkedMs < 1000) return;
    checkedMs = nowMs;
    if (job.state.load() != jobState::ready) return;
    auto expected = jobState::ready;
    if (!job.state.compare_exchange_strong(expected, jobState::serving)) return;
    if (int32_t(nowMs - job.completedMs) >= 15000) {
        job.result = String(); job.state.store(jobState::idle);
    } else job.state.store(jobState::ready);
}
