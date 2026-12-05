const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {test} = require('node:test');
const source = fs.readFileSync('data/device_data_reads.js', 'utf8');

test('serializa hasta consumir la respuesta y no envia pedidos cancelados en cola', async () => {
    const context = vm.createContext({AbortController});
    vm.runInContext(source, context);
    const calls = [];
    let finish;
    const first = context.queueDeviceRead(null, () => {
        calls.push('history');
        return new Promise(resolve => { finish = resolve; });
    });
    const controller = new AbortController();
    const canceled = context.queueDeviceRead(controller.signal, () => { calls.push('stale'); });
    const checked = assert.rejects(canceled, {name:'AbortError'});
    const next = context.queueDeviceRead(null, () => { calls.push('wave'); return 42; });
    controller.abort();
    await checked;
    assert.deepEqual(calls, ['history']);
    finish();
    await first;
    assert.equal(await next,42);
    assert.deepEqual(calls, ['history','wave']);
});

test('reintenta solamente ocupado con Retry-After, liberando el cuerpo anterior', async () => {
    let calls = 0, drained = 0;
    const context = vm.createContext({
        setTimeout:callback => setTimeout(callback, 0), clearTimeout,
        fetch:async () => ++calls === 1 ?
            {status:503,headers:new Headers({'Retry-After':'1'}),text:async () => { ++drained; }} :
            {status:200,headers:new Headers()}
    });
    vm.runInContext(source, context);
    assert.equal((await context.fetchDeviceData('/history/data', {})).status,200);
    assert.equal(drained,1);
    assert.equal(calls,2);
});
