const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const source = fs.readFileSync('src/storage/wave_event_store.cpp', 'utf8');
// Extrae el metodo real type/name para probar la politica sin cargar el runtime ESP.
function method(type, name) {
    const signature = `${type} waveEventStore::${name}(`, start = source.indexOf(signature);
    if (start < 0) throw Error(`No se encontro ${name}`);
    let end = source.indexOf('{', start) + 1, depth = 1;
    while (depth) { if (source[end] === '{') ++depth; if (source[end] === '}') --depth; ++end; }
    return source.slice(start, end).replace(`${type} waveEventStore::`, `constexpr ${type} `);
}
const code = `#include <stdint.h>
constexpr int pdTRUE = 1;
struct Store {
    struct command {uint32_t eventId = 0; uint64_t startUs = 0, endUs = 0, rootUs = 0, unixUs = 0;};
    struct Mask {uint8_t value = 7; constexpr uint8_t load() const {return value;}} wavePointMask;
    bool paused = false, queueReady = true, saveEnabled = true;
    uint32_t nvsHoldUntilMs = 0, spaces = 16;
    int commands = 0, task = 0, queued = 0, triggerDrops = 0;
    constexpr uint32_t millis() const {return 0;}
    constexpr uint32_t uxQueueSpacesAvailable(int queue) const {return spaces;}
    constexpr int xQueueSend(int queue, const command* item, int wait) {if (!queueReady) return 0; ++queued; return 1;}
    constexpr void xTaskNotifyGive(int handle) {}
    ${method('bool', 'allows')}
    ${method('bool', 'trigger')}
};
// Comprueba la politica real para mask, incluidos estados, puntuales y capturas compartidas.
constexpr bool matches(uint8_t mask) {
    for (uint8_t events = 1; events < 16; ++events) {
        Store store; store.wavePointMask.value = mask;
        if (store.allows(events) != bool(events & (1U | (mask << 1)))) return false;
    }
    return true;
}
constexpr bool failures() {
    Store store; store.paused = true; store.trigger(1000, false);
    if (store.queued || store.allows(15)) return false;
    store.paused = false; store.saveEnabled = false; store.trigger(1000, false);
    if (store.queued || store.allows(15)) return false;
    store.saveEnabled = true; store.queueReady = false;
    if (store.trigger(1000, true) || store.triggerDrops != 1 || store.nvsHoldUntilMs) return false;
    store.queueReady = true; store.spaces = 4;
    return !store.trigger(1000, false) && store.trigger(1000, true) && store.nvsHoldUntilMs == 2000;
}
static_assert(matches(0) && matches(1) && matches(2) && matches(3) && matches(4) && matches(5) && matches(6) && matches(7), "Per-type Wave policy");
static_assert(failures(), "Pause, disabled recording and full queue");
`;
const output = '.pio/build/wave-config-policy-test.cpp';
fs.mkdirSync(path.dirname(output), {recursive:true});
fs.writeFileSync(output, code);
const compiler = path.join(process.env.USERPROFILE, '.platformio/packages/toolchain-xtensa-esp32/bin/xtensa-esp32-elf-g++.exe');
execFileSync(compiler, ['-std=c++14', '-fsyntax-only', output], {stdio:'inherit'});
console.log('PASS: politica Wave real, ocho habilitaciones, tipos compartidos, pausa y cola llena.');
