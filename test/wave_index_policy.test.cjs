const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const header = fs.readFileSync('src/storage/wave_event_store.h', 'utf8');
const source = fs.readFileSync('src/storage/wave_event_store.cpp', 'utf8');

// Extrae el bloque delimitado por llaves que comienza con signature dentro de text.
function block(text, signature) {
    const start = text.indexOf(signature); assert.ok(start >= 0, signature);
    let end = text.indexOf('{', start) + 1, depth = 1;
    while (depth) { if (text[end] === '{') ++depth; if (text[end] === '}') --depth; ++end; }
    return text.slice(start, end);
}
const lookup = block(source, 'waveIndexStatus waveEventStore::lookup(').replace('waveIndexStatus waveEventStore::', 'constexpr waveIndexStatus ').replaceAll('millis()', 'nowMs');
const service = block(source, 'void waveEventStore::serviceIndex(').replace('void waveEventStore::', 'constexpr void ').replaceAll('millis()', 'nowMs').replace('validCommit(commit)', 'commit.magic == commitMagic');
const references = block(source, 'void waveEventStore::references(').replace('void waveEventStore::', 'constexpr void ');
const lateLinks = block(source, 'void waveEventStore::serviceLateLinks(').replace('void waveEventStore::', 'constexpr void ');
const linkEvent = block(source, 'void waveEventStore::linkEvent(').replace('void waveEventStore::', 'constexpr void ');
const code = `#include "storage/wave_event_format.h"
using namespace waveEventFormat;
#define portENTER_CRITICAL(value) do {} while (0)
#define portEXIT_CRITICAL(value) do {} while (0)
struct dataReadGuard { constexpr explicit operator bool() const { return true; } };
${block(header, 'enum class waveIndexStatus')};
${block(header, 'struct waveIndexEntry')};
${block(header, 'struct waveIndexSnapshot')};
${block(header, 'struct waveFastRef')};
struct Store {
    ${block(header, 'struct indexQuery')};
    indexQuery indexQueries[2];
    bool paused = false; int task = 1, mutex = 0, ioQueue = 0;
    uint32_t nowMs = 100, ids[640] = {};
    uint16_t blockCount = 320;
    uint8_t committedSlots[80] = {}, slotVersion[640] = {};
    waveFastRef recentRefs[8] = {};
    struct command {uint32_t eventId = 0, waveId = 0; uint64_t startUs = 0, rootUs = 0, unixUs = 0;};
    struct {command item; uint32_t receivedMs = 0;} lateLinks[8];
    struct {bool used = false; commitHeader commit = {};} pending[8];
    struct {uint32_t droppedTriggers = 0;} metrics;
    uint32_t lastLateLinkCheckMs = 0;
    constexpr void xTaskNotifyGive(int task) {}
    commitHeader footers[2] = {};
    constexpr bool read(uint16_t block, uint8_t page, commitHeader* dest, size_t size, int queue) {
        if (block || (page != 31 && page != 63)) return false;
        *dest = footers[page == 63];
        return dest->waveId != 0;
    }
    ${lookup}
    ${service}
    ${references}
    ${lateLinks}
    ${linkEvent}
};
// Usa los metodos reales para dos clientes, ocupado, resultados vacios validos y reutilizacion.
constexpr bool clients() {
    Store store; waveIndexSnapshot result;
    if (store.lookup(1,100,result) != waveIndexStatus::pending) return false;
    if (store.lookup(2,200,result) != waveIndexStatus::pending) return false;
    if (store.lookup(3,300,result) != waveIndexStatus::busy) return false;
    store.serviceIndex(); store.serviceIndex();
    store.nowMs += 3000; // Cloudflare puede entregar el primer resultado varios segundos despues.
    if (store.lookup(1,100,result) != waveIndexStatus::ready || result.count) return false;
    if (store.lookup(3,300,result) != waveIndexStatus::pending) return false;
    if (store.lookup(2,200,result) != waveIndexStatus::ready) return false;
    store.paused = true;
    return store.lookup(2,200,result) == waveIndexStatus::unavailable;
}
// No vuelve a leer el slot cero si el cursor ya llego al final con ese slot ocupado.
constexpr bool endOfScan() {
    Store store; store.committedSlots[0] = 1;
    auto& query = store.indexQueries[0]; query.status = waveIndexStatus::pending; query.cursor = 640;
    store.serviceIndex();
    return query.status == waveIndexStatus::ready;
}
// Reutiliza consultas abandonadas y conserva el vencimiento a traves del wrap de millis.
constexpr bool expiration() {
    Store store; waveIndexSnapshot result;
    for (auto& query : store.indexQueries) {query.status = waveIndexStatus::ready; query.completedMs = UINT32_MAX - 100;}
    store.nowMs = 10000;
    return store.lookup(5,500,result) == waveIndexStatus::pending;
}
// Un error de lectura se publica como failed, nunca como resultado vacio ready.
constexpr bool failedRead() {
    Store store; waveIndexSnapshot result; store.committedSlots[0] = 1;
    store.lookup(1,100,result); store.serviceIndex();
    return store.lookup(1,100,result) == waveIndexStatus::failed;
}
static_assert(clients(), "Pending is never reported as an empty completed index");
static_assert(endOfScan(), "End of scan cannot repeat slot zero");
static_assert(expiration(), "Abandoned queries expire with clock wrap");
static_assert(failedRead(), "NAND failure cannot masquerade as an empty index");
// Caida y retorno de un mismo FAST: no publicar un resultado al encontrar solo la primera Wave.
constexpr bool multipleWaves() {
    Store store; waveIndexSnapshot result;
    store.committedSlots[0] = 3;
    for (uint8_t i = 0; i < 2; ++i) {
        store.slotVersion[i] = version;
        store.ids[i] = 40 + i;
        auto& footer = store.footers[i];
        footer.magic = commitMagic; footer.formatVersion = version; footer.waveId = store.ids[i];
        footer.linkCount = 1; footer.links[0] = eventLink{7, 1000, 700};
    }
    if (store.lookup(7,700,result) != waveIndexStatus::pending) return false;
    store.serviceIndex();
    if (store.lookup(7,700,result) != waveIndexStatus::pending) return false;
    store.serviceIndex(); store.serviceIndex();
    return store.lookup(7,700,result) == waveIndexStatus::ready &&
        result.count == 2 && result.entries[0].id == 40 && result.entries[1].id == 41;
}
static_assert(multipleWaves(), "Both Waves must be returned for the same FAST event");
static_assert(!needsContinuation(494000, 744000), "250 ms is sufficient");
static_assert(needsContinuation(739000, 744000), "Retain the aftermath of a return in the last 5 ms");
static_assert(!needsContinuation(744000, 744000), "The next crossing needs an independent wave");
// Cruces confirmados en times; cada llamada llena otra pagina sin repetir ids.
constexpr bool fastReferences() {
    Store store;
    store.recentRefs[0] = waveFastRef{1000000, 1096000, 11, 0};
    store.recentRefs[1] = waveFastRef{1744000, 1739000, 12, 11};
    store.recentRefs[2] = waveFastRef{2200000, 2296000, 13, 0};
    store.recentRefs[3] = waveFastRef{3300000, 3396000, 14, 0};
    const uint64_t times[] = {1096000, 1739000, 2296000, 3396000};
    waveFastRef root[2] = {}, first[2] = {}, second[2] = {};
    const uint32_t persisted[] = {11, 12};
    store.references(times, 1, nullptr, 0, root);
    store.references(times, 4, nullptr, 0, first);
    store.references(times, 4, persisted, 2, second);
    return root[0].id == 11 && !root[1].id && first[0].id == 11 &&
        first[1].id == 12 && first[1].previousId == 11 && second[0].id == 13 && second[1].id == 14;
}
static_assert(fastReferences(), "An event may write two more Waves on its next page");

constexpr bool usesPartialCoverage() {
    Store store;
    store.recentRefs[0] = waveFastRef{1000000, 1096000, 11, 0, 1120000};
    const uint64_t earlier = 1094000, missing = 1120000;
    waveFastRef matched[2]{}, unmatched[2]{};
    store.references(&earlier, 1, nullptr, 0, matched);
    store.references(&missing, 1, nullptr, 0, unmatched);
    return matched[0].id == 11 && !unmatched[0].id;
}
static_assert(usesPartialCoverage(), "La Wave parcial cubre solo su prefijo real, incluso un cruce anterior al disparo");

constexpr bool lateLinkAfterFast() {
    Store store;
    store.lateLinks[0].item = Store::command{7, 0, 1739000, 1000000, 700};
    store.serviceLateLinks(20);
    if (!store.lateLinks[0].item.eventId) return false;
    store.recentRefs[0] = waveFastRef{1000000, 1096000, 11, 0};
    store.pending[0].used = true; store.pending[0].commit.waveId = 11;
    store.serviceLateLinks(40);
    if (store.pending[0].commit.linkCount != 1 || !store.lateLinks[0].item.eventId) return false;
    store.recentRefs[1] = waveFastRef{1744000, 1739000, 12, 11};
    store.pending[1].used = true; store.pending[1].commit.waveId = 12;
    store.serviceLateLinks(60);
    return !store.lateLinks[0].item.eventId && store.pending[0].commit.linkCount == 1 &&
        store.pending[1].commit.linkCount == 1 && store.pending[1].commit.links[0].unixUs == 700;
}
static_assert(lateLinkAfterFast(), "El respaldo conserva el enlace de la continuacion aparecida tarde, sin duplicar el padre");
`;
const output = '.pio/build/wave-index-policy-test.cpp';
fs.mkdirSync(path.dirname(output), {recursive:true}); fs.writeFileSync(output, code);
const compiler = path.join(process.env.USERPROFILE, '.platformio/packages/toolchain-xtensa-esp32/bin/xtensa-esp32-elf-g++.exe');
execFileSync(compiler, ['-std=c++14', '-Isrc', '-fsyntax-only', output], {stdio:'inherit'});
assert.doesNotMatch(block(source, 'waveIndexStatus waveEventStore::lookup('), /\bread\(|waitIo|xSemaphoreTake/);
console.log('PASS: indice Wave real, dos clientes, ocupado, final, TTL, wrap y HTTP sin NAND.');
