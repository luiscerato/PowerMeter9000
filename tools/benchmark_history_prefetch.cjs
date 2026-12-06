const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');

const origin = process.env.METER_URL || 'http://192.168.1.90';
const rounds = Number(process.env.BENCH_ROUNDS || 3);
const pages = Number(process.env.BENCH_PAGES || 256);

// Lee una respuesta JSON; path identifica una consulta de solo lectura.
async function readJson(path) {
    const response = await fetch(origin + path, {cache:'no-store',signal:AbortSignal.timeout(10000)});
    assert.equal(response.status,200,path);
    return response.json();
}

// Reintenta la descarga cuando el ESP informa que aun calcula el plan.
async function fetchHistory(path) {
    const deadline = performance.now() + 15000;
    while (true) {
        const response = await fetch(origin + path, {cache:'no-store',signal:AbortSignal.timeout(120000)});
        if (response.status !== 202) return response;
        if (performance.now() >= deadline) throw new Error('El plan historico no estuvo listo en 15 s');
        await new Promise(resolve => setTimeout(resolve,100));
    }
}

// Obtiene el plan del rango; from/to fijan exactamente las muestras comparadas.
async function readHistoryPlan(from, to) {
    const path = '/history?' + new URLSearchParams({from:String(from),to:String(to)});
    const deadline = performance.now() + 15000;
    while (true) {
        const response = await fetch(origin + path, {cache:'no-store',signal:AbortSignal.timeout(10000)});
        if (response.status === 200) return response.json();
        if (response.status !== 202 || performance.now() >= deadline) throw new Error('No se pudo obtener el plan historico');
        await new Promise(resolve => setTimeout(resolve,100));
    }
}

// Descarga repetidamente las mismas paginas y valida longitud, secuencias y hash.
async function run() {
    assert.ok(Number.isInteger(rounds) && rounds >= 2 && rounds <= 10);
    assert.ok(Number.isInteger(pages) && pages >= 1 && pages <= 256);
    const scope = await readJson('/history');
    const before = await readJson('/storage?detail=1');
    const fullRange = process.env.BENCH_FROM !== undefined && process.env.BENCH_TO !== undefined;
    const from = Number(process.env.BENCH_FROM), to = Number(process.env.BENCH_TO);
    const plan = fullRange ? await readHistoryPlan(from,to) : null;
    const cursor = process.env.BENCH_CURSOR === undefined ? (scope.latestSequence - 100) & 0xFFFFFF : Number(process.env.BENCH_CURSOR);
    assert.ok(Number.isInteger(cursor) && cursor >= 0 && cursor <= 0xFFFFFF);
    const query = fullRange ? new URLSearchParams({from:String(from),to:String(to)}) :
        new URLSearchParams({from:String(scope.oldestTimestamp),to:String(scope.committedTo),pages:String(pages),before:String(cursor)});
    const expectedBytes = fullRange ? plan.downloadBytes : pages * 2048;
    const decoder = vm.createContext({ArrayBuffer,DataView,Uint8Array,Map,Set,Date,URLSearchParams});
    vm.runInContext(fs.readFileSync('data/history_ui.js','utf8')+'\n'+fs.readFileSync('data/history_cache.js','utf8'),decoder);
    const samples = [];
    for (let round = 1; round <= rounds; ++round) {
        const started = performance.now();
        const response = await fetchHistory('/history/data?' + query);
        assert.equal(response.status,200);
        const bytes = new Uint8Array(await response.arrayBuffer());
        const elapsedMs = performance.now() - started;
        assert.equal(bytes.length,expectedBytes);
        if (!fullRange) {
            assert.equal(Number(response.headers.get('X-History-First-Sequence')) + pages - 1 & 0xFFFFFF,cursor);
            decoder.input = bytes.buffer;
            const parsed = vm.runInContext('inspectHistoryCacheChunk(input)',decoder);
            assert.equal(parsed.length,pages);
        }
        const row = {round,bytes:bytes.length,elapsedMs:Number(elapsedMs.toFixed(1)),KiBs:Number((bytes.length / elapsedMs).toFixed(1)),
            sha256:crypto.createHash('sha256').update(bytes).digest('hex')};
        samples.push(row);
        console.log(JSON.stringify(row));
        await new Promise(resolve => setTimeout(resolve,1500));
    }
    assert.ok(samples.every(row => row.sha256 === samples[0].sha256),'Las repeticiones no devolvieron las mismas paginas');
    const after = await readJson('/storage?detail=1');
    assert.ok(after.system.uptimeMs > before.system.uptimeMs,'La placa se reinicio durante la prueba');
    console.log(JSON.stringify({summary:{rounds,pages:fullRange ? plan.physicalPages : pages,bytes:expectedBytes,
        range:fullRange ? {from,to} : undefined,meanKiBs:Number((samples.reduce((sum,row)=>sum+row.KiBs,0)/rounds).toFixed(1)),
        hashesMatch:true,uptimeMs:after.system.uptimeMs,free8:after.system.free8,largest8:after.system.largest8,
        historyRead:after.historyRead},identity:scope.identity,cursor:fullRange ? undefined : cursor}));
}

run().catch(error => {console.error(error);process.exitCode = 1;});
