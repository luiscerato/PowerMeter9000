const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {codec, gridFixture} = require('./grid_fixture.cjs');
vm.runInContext(fs.readFileSync('data/wave_events_ui.js', 'utf8'), codec);

// Escribe una referencia FAST de epoch fijo en at; timing incluye el bit de continuacion.
function putRef(view, at, id, timing) {
    view.setBigUint64(at, 0xfedcba9876543210n, true);
    view.setUint32(at + 8, id, true);
    view.setUint16(at + 12, timing, true);
}

const bytes = gridFixture(), view = new DataView(bytes.buffer);
const rootRef = 234 + 2 * 16, nextRef = 2048 + 154 + 16;
view.setUint8(0, 5);
putRef(view, rootRef, 100, 2048 - 384);
putRef(view, nextRef, 101, 0x8000 | (2048 + 2592));
view.setUint16(28, codec.gridCrc16(bytes, 0, 28), true);
view.setUint16(rootRef + 20, codec.gridCrc16(bytes, 30, rootRef + 20 - 30), true);
for (let page = 2048; page <= 4096; page += 2048)
    view.setUint16(page + 8, codec.gridCrc16(bytes, page, 190, page + 8), true);
const event = codec.decodeGridEvent(bytes.buffer);
assert.equal(event.partial, false);
assert.equal(event.samples.length, 4);
assert.deepEqual(JSON.parse(JSON.stringify(event.waveRefs)), [
    {id: 100, epoch: 'fedcba9876543210', offsetUs: -96000, continuation: false},
    {id: 101, epoch: 'fedcba9876543210', offsetUs: 648000, continuation: true}
]);
const torn = bytes.slice();
torn.fill(255, 2048);
assert.equal(codec.decodeGridEvent(torn.buffer).waveRefs.length, 1);
torn[rootRef + 8] ^= 1;
assert.equal(codec.decodeGridEvent(torn.buffer).waveRefs.length, 0);
assert.equal(codec.decodeGridEvent(gridFixture().buffer).format, 4);
const multi = bytes.slice(), multiView = new DataView(multi.buffer);
multiView.setUint32(rootRef + 14, 99, true);
multiView.setUint16(rootRef + 18, 2048 - 768, true);
multiView.setUint32(nextRef + 14, 102, true);
multiView.setUint16(nextRef + 18, 2048 + 8000, true);
multiView.setUint16(rootRef + 20, codec.gridCrc16(multi, 30, rootRef + 20 - 30), true);
multiView.setUint16(2056, codec.gridCrc16(multi, 2048, 190, 2056), true);
const multiEvent = codec.decodeGridEvent(multi.buffer);
assert.deepEqual(Array.from(multiEvent.waveRefs, ref => ref.id), [99, 100, 101, 102]);
const late = multi.slice(), lateView = new DataView(late.buffer);
late[2055] |= 64;
lateView.setUint16(2056, codec.gridCrc16(late, 2048, 190, 2056), true);
const lateEvent = codec.decodeGridEvent(late.buffer);
assert.equal(lateEvent.lateWaveLookup, true);
assert.equal(lateEvent.partial, false);

// Construye una Wave v2 sin cierre; id/firstUs/sequence/pages definen el prefijo que sobrevivio.
function wavePrefix(id, firstUs, sequence, pages) {
    const block = new Uint8Array(65536).fill(255), wave = new DataView(block.buffer);
    for (let i = 0; i < pages; ++i) {
        const at = i * 2048;
        block.fill(0, at, at + 2048);
        wave.setUint32(at, 0x32564157, true);
        wave.setUint32(at + 4, id, true);
        wave.setBigUint64(at + 8, BigInt(firstUs + i * 24000), true);
        wave.setUint16(at + 16, sequence + i * 192, true);
        wave.setUint32(at + 20, codec.waveCrc32(block, at + 32, 2016), true);
        wave.setUint8(at + 28, 2);
        wave.setUint8(at + 29, i);
        wave.setUint16(at + 30, 192, true);
        wave.setUint32(at + 24, codec.waveCrc32(block, at, 32, at + 24), true);
    }
    return block.buffer;
}

const start = 904000, end = start + 744000, seq = 65000;
const baseBytes = wavePrefix(100, start, seq, 31), tailBytes = wavePrefix(101, end, seq + 31 * 192, 2);
const decode = (buffer, ref) => codec.decodeWaveEvent(buffer, 77, ref);
assert.throws(() => decode(baseBytes), /sin cierre válido|sin cierre valido/);
assert.throws(() => decode(tailBytes, event.waveRefs[0]), /referencia temporal/);
const base = decode(baseBytes, event.waveRefs[0]), tail = decode(tailBytes, event.waveRefs[1]);
assert.equal(base.rootUs, 1000000);
assert.equal(tail.rootUs, 1000000);
assert.equal(tail.partial, true);
assert.equal(tail.samples.length, 384);
const partialBytes = tailBytes.slice(0), footer = 31 * 2048, partialView = new DataView(partialBytes);
partialView.setUint32(footer, 0x31435657, true); partialView.setUint32(footer + 4, 101, true);
partialView.setBigUint64(footer + 8, BigInt(end), true);
partialView.setUint8(footer + 24, 2); partialView.setUint8(footer + 25, 2); partialView.setUint8(footer + 26, 1);
partialView.setUint32(footer + 28, 77, true); partialView.setBigUint64(footer + 32, 1000000n, true);
partialView.setUint32(footer + 108, codec.waveCrc32(new Uint8Array(partialBytes), footer, 108), true);
const sealedPartial = decode(partialBytes);
assert.equal(sealedPartial.partial, true);
assert.equal(sealedPartial.samples.length, 384);
assert.equal(sealedPartial.invalidPackets, 0);
codec.appendWaveContinuation(base, tail);
assert.equal(base.samples.length, 33 * 192);
assert.equal(base.flags & 2, 0);
assert.equal(base.samples[31 * 192].relativeMs - base.samples[31 * 192 - 1].relativeMs, 0.125);
const thirdUs = end + 2 * 24000;
codec.appendWaveContinuation(base, decode(wavePrefix(103, thirdUs, seq + 33 * 192, 1),
    {...event.waveRefs[1], id: 103, offsetUs: thirdUs - 1000000}));
assert.equal(base.samples.length, 34 * 192);
assert.equal(base.flags & 2, 0);
assert.deepEqual(Array.from(base.continuationIds), [101, 103]);
const gapped = decode(baseBytes, event.waveRefs[0]);
codec.appendWaveContinuation(gapped, decode(wavePrefix(101, end + 16000, seq + 31 * 192 + 128, 1), event.waveRefs[1]));
assert.equal(gapped.flags & 2, 2);
assert.equal(gapped.samples[31 * 192].vr, undefined);

// Descarta otra generacion antes de consultar la placa; no requiere reloj ni almacenamiento del navegador.
async function testEpoch() {
    vm.runInContext(fs.readFileSync('data/capture_cache.js', 'utf8'), codec);
    let requests = 0;
    codec.fetchEventHistory = async path => {
        ++requests;
        assert.match(path, new RegExp('^/wave-events/refs\\?waveId=[0-9]+&epoch=' + 0xfedcba9876543210n + '$'));
        return {id: Number(new URL(path, 'http://meter.test').searchParams.get('waveId')), block: 2, page: 0, version: 2};
    };
    assert.equal((await codec.locateFastWaves(event.waveRefs, {waveEpoch:'0000000000000001'})).captures.length, 0);
    assert.equal(requests, 0);
    assert.equal((await codec.locateFastWaves(event.waveRefs.slice(0, 1), {waveEpoch:'fedcba9876543210'})).captures[0].block, 2);
    assert.equal(requests, 1);
    const {captures} = await codec.locateFastWaves(multiEvent.waveRefs, {waveEpoch:'fedcba9876543210'});
    assert.equal(requests, 5);
    assert.deepEqual(Array.from(captures, capture => capture.id), [99, 100, 101, 102]);
    const groups = codec.groupGridWaves(captures);
    assert.deepEqual(Array.from(groups.values(), group => Array.from(group, item => item.id)), [[99], [100, 101], [102]]);
    codec.fetchEventHistory = async path => {
        if (path.startsWith('/wave-events?')) return {captures:[{id:105}], eventTimestamp:lateEvent.timestamp};
        const id = Number(new URL(path, 'http://meter.test').searchParams.get('waveId'));
        if (id === 100) throw Object.assign(new Error('rotated'), {status:404});
        return {id};
    };
    const mixed = await codec.loadCachedWaveIndex(lateEvent, null, {aborted:false});
    assert.deepEqual(Array.from(mixed.captures, capture => capture.id), [99, 101, 102, 105]);
    assert.equal(mixed.unavailable, 1);
}
testEpoch().then(() => {
    console.log('PASS: FAST v4/v5, refs bajo CRC, cambio de generacion, Wave parcial, continuidad y hueco.');
}).catch(error => { console.error(error); process.exitCode = 1; });
