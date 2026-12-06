const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const source = fs.readFileSync('src/storage/history_read_session.cpp', 'utf8');

// Extrae el metodo real para probarlo con una cola NAND controlada.
function method(name, nextComment) {
    const start = source.indexOf('HistoryReadSession::' + name + '(');
    return source.slice(source.lastIndexOf('\n', start) + 1, source.indexOf(nextComment, start))
        .replace('HistoryReadSession::', '');
}
const ticket = fs.readFileSync('src/storage/nand_read_ticket.h', 'utf8')
    .replace('#pragma once', '').replace('#include <atomic>', '')
    .replace('std::atomic<uint32_t>', 'simulatedAtomic')
    .replace('uint32_t arm()', 'constexpr uint32_t arm()')
    .replace('bool claim(', 'constexpr bool claim(');
const harness = `
#include <cstdint>
#include <cstddef>
struct simulatedAtomic {
    uint32_t value;
    constexpr uint32_t load() const { return value; }
    constexpr void operator=(uint32_t next) { value = next; }
    constexpr bool compare_exchange_strong(uint32_t& expected, uint32_t desired) {
        if (value != expected) { expected = value; return false; }
        value = desired; return true;
    }
};
${ticket}
constexpr void* memcpy(uint8_t* out,const uint8_t* in,size_t count) {
    for(size_t i=0;i<count;++i) out[i]=in[i];
    return out;
}
constexpr void* memset(uint8_t* out,int value,size_t count) {
    for(size_t i=0;i<count;++i) out[i]=value;
    return out;
}
using TickType_t = uint32_t;
constexpr size_t RESPONSE_TRY_AGAIN = size_t(-1);
constexpr size_t CONFIG_LWIP_TCP_MSS = 1436;
#define PM_HISTORY_PREFETCH 1
constexpr int pdPASS = 1;
#define pdMS_TO_TICKS(ms) (ms)
#define DIAG_WARN(...) do {} while (0)
#define DIAG_ERROR(...) do {} while (0)
#define portENTER_CRITICAL(...) do {} while (0)
#define portEXIT_CRITICAL(...) do {} while (0)
struct { template<class... Args> constexpr void printf(Args...) {} } Serial;
template<class T> constexpr T min(T a,T b) { return a < b ? a : b; }
struct readCopyGuard {
    bool held;
    constexpr readCopyGuard(bool& f): held(!f) {}
    constexpr explicit operator bool() const { return held; }
};
enum class StoragePriority { low };
struct NandIoResult { uint32_t startedUs = 0, elapsedUs = 0; bool success = true; };
struct HistoryPageTiming { uint32_t requestUs, startedUs, elapsedUs; uint16_t block; uint8_t page, ok; };
HistoryPageTiming pageTimings[16]{};
uint8_t pageTimingNext = 0, pageTimingCount = 0;
struct {unsigned emptyBufferCalls, emptyBufferEpisodes, totalBufferWaitUs, lastBufferWaitUs, maxBufferWaitUs;} historyReadMetrics{};
struct { unsigned nand, queue, prepare; } historyReadTimings{};
constexpr void recordHistoryTiming(unsigned&, uint32_t) {}
struct Reader {
    static constexpr size_t pageSize = 2048;
    uint8_t buffer[2048]{}, snapshot[2048]{};
    const uint8_t* activeSnapshot = snapshot;
    size_t totalBytes = 4096, currentOffset = 2048;
    uint32_t sessionId = 1, now = 0, startedMs = 0, lastConsumerMs = 0, requestedUs = 0, readRequestId = 0;
    uint32_t remainingPhysicalPages = 2, totalPhysicalPages = 2, nandFailureCount = 0, invalidPageCount = 0;
    uint16_t nextBlock = 0; uint8_t nextPage = 0;
    bool active = true, readPending = false, consumerCopying = false, taskRunning = true, snapshotPending = false;
    bool reject = false, complete = true, take = true;
    unsigned delay = 3, submits = 0, freed = 0, channelReleased = 0;
    const char* stopReason = "complete";
    int completionQueue = 1;
    decltype(::historyReadMetrics) historyReadMetrics{};
    decltype(::historyReadTimings) historyReadTimings{};
    HistoryPageTiming pageTimings[16]{};
    uint8_t pageTimingNext = 0, pageTimingCount = 0;
    nandReadTicket readTicket;
    Reader* source = this;
    constexpr uint32_t millis() { return now / 1000; }
    constexpr uint32_t micros() { return now; }
    constexpr bool isValidPage(const uint8_t*) { return true; }
    constexpr bool advancePage() { ++nextPage; return true; }
    constexpr void cancel(uint32_t id) { if (id == sessionId) active = false; }
    constexpr void releaseSnapshot() { activeSnapshot = nullptr; }
    constexpr void releaseBuffers() { ++freed; }
    constexpr void releaseDataRead() { ++channelReleased; }
    constexpr bool submitReadPage(uint16_t, uint8_t, int, uint8_t*, size_t, StoragePriority, int,
        uint32_t id, void*, nandReadTicket* ticket) {
        ++submits;
        if (reject) return false;
        if (take) ticket->claim(id);
        return true;
    }
    constexpr int xQueueReceive(int, NandIoResult* result, unsigned wait) {
        if (!complete || delay > wait) { now += wait * 1000; return 0; }
        now += delay * 1000;
        *result = {requestedUs, delay * 1000, true};
        memset(buffer, nextPage + 1, sizeof buffer);
        return pdPASS;
    }
    constexpr ${method('copyChunk','// Devuelve la generacion')}
    constexpr ${method('poll','// Encola la pagina siguiente')}
    constexpr ${method('enqueuePage','// Obtiene la pagina pendiente')}
    constexpr ${method('preparePage','// Libera la pagina')}
};
constexpr int verify() {
    uint8_t out[4096]{};
    Reader ok;
    if (ok.copyChunk(out, 1000, 0, 1) != 1000 || ok.submits != 1) return 1;
    if (ok.copyChunk(out, 3096, 1000, 1) != 1048 || ok.submits != 2 ||
        out[1047] != 1 || !ok.active || ok.now != 3000) return 2;
    if (ok.copyChunk(out, 2048, 2048, 1) != 2048 || out[0] != 2 || ok.active) return 15;
    ok.poll();
    if (ok.freed != 1 || ok.channelReleased != 1) return 3;

    Reader queued;
    queued.take = queued.complete = false;
    if (queued.copyChunk(out, 1000, 0, 1) || queued.now != 50000) return 4;
    queued.poll();
    if (queued.freed != 1 || queued.readTicket.claim(queued.readRequestId)) return 5;

    Reader running;
    running.complete = false;
    if (running.copyChunk(out, 1000, 0, 1) || running.now != 50000) return 6;
    running.poll();
    if (running.freed || !running.readPending) return 7;
    running.complete = true; running.delay = 0;
    running.poll();
    if (running.freed != 1 || running.channelReleased != 1) return 8;

    Reader partial;
    partial.delay = 30;
    if (partial.copyChunk(out, 4096, 0, 1) != 2048 || partial.now != 30000 ||
        !partial.active || !partial.readPending || partial.submits != 2) return 9;
    partial.delay = 0;
    if (partial.copyChunk(out, 2048, 2048, 1) != 2048 || partial.submits != 2) return 10;

    Reader rejected;
    rejected.reject = true;
    if (rejected.copyChunk(out, 1000, 0, 1) || rejected.active || rejected.readPending) return 11;

    Reader busy;
    busy.consumerCopying = true;
    if (busy.copyChunk(out, 1000, 0, 1) != RESPONSE_TRY_AGAIN || busy.submits) return 12;
    busy.cancel(1); busy.poll();
    if (busy.freed) return 13;
    busy.consumerCopying = false; busy.poll();
    return busy.freed == 1 ? 0 : 14;
}
template<int Code> struct Outcome;
template<> struct Outcome<0> {};
Outcome<verify()> verified;
`;
assert.doesNotMatch(method('poll','// Encola la pagina siguiente'), /submitReadPage/);
const output = path.join('.pio', 'build', 'history-stream-test.cpp');
fs.mkdirSync(path.dirname(output), {recursive:true});
fs.writeFileSync(output, harness);
const compiler = path.join(process.env.USERPROFILE, '.platformio/packages/toolchain-xtensa-esp32/bin/xtensa-esp32-elf-g++.exe');
execFileSync(compiler, ['-std=c++14', '-fsyntax-only', output], {stdio:'inherit'});
console.log('PASS: pagina parcial, presupuesto HTTP, timeout NAND, cancelacion segura y rechazo de cola.');
