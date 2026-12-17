const assert = require('node:assert/strict');
const test = require('node:test');
const {readFastStream} = require('../data/event_history.js');
const {codec, gridFixture} = require('./grid_fixture.cjs');
global.gridCrc16 = codec.gridCrc16;

// Divide los bytes en partes de distinto largo; full selecciona el tipo de registro.
async function parse(bytes, full) {
    const chunks = [bytes.slice(0, 7), bytes.slice(7, 31), bytes.slice(31)];
    const response = new Response(new ReadableStream({start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
    }}));
    const records = [];
    await readFastStream(response, full, buffer => records.push(Buffer.from(buffer)));
    return records;
}

test('rearma registros fragmentados y detecta cortes y CRC incorrecto', async () => {
    for (const full of [true,false]) {
        const record = Buffer.from(gridFixture()).subarray(0,full ? 6144 : 30);
        const bytes = Buffer.concat([record,record,Buffer.of(0)]);
        assert.deepEqual(await parse(bytes,full), [record,record]);
        await assert.rejects(parse(bytes.slice(0,-1),full), /incompleta/);
        bytes[10] ^= 1;
        await assert.rejects(parse(bytes,full), /incorrecta/);
    }
});
