const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {test} = require('node:test');
const vm = require('node:vm');
const historyUi = fs.readFileSync('data/history_ui.js', 'utf8');
const historyResponse = historyUi.slice(historyUi.indexOf('async function fetchHistoryResponse('),
    historyUi.indexOf('// Ejecuta la consulta url;'));

test('un pedido cancelado no adquiere el buffer y no afecta a la siguiente generacion', () => {
    const ticket = fs.readFileSync('src/storage/nand_read_ticket.h', 'utf8')
        .replace('#pragma once', '').replace('#include <atomic>', '')
        .replace('std::atomic<uint32_t>', 'simulatedAtomic')
        .replace('uint32_t arm()', 'constexpr uint32_t arm()')
        .replace('bool claim(', 'constexpr bool claim(');
    const source = `
        #include <stdint.h>
        // Modela la operacion atomica para comprobar ambos ordenes de ejecucion en constexpr.
        struct simulatedAtomic {
            uint32_t value;
            constexpr uint32_t load() const { return value; }
            constexpr void operator=(uint32_t next) { value = next; }
            constexpr bool compare_exchange_strong(uint32_t& expected, uint32_t desired) {
                if (value != expected) { expected = value; return false; }
                value = desired;
                return true;
            }
        };
        ${ticket}
        // Simula cancelacion, reuso, y NAND ganando el derecho al buffer; sin parametros.
        constexpr bool verify() {
            nandReadTicket ticket;
            const auto old = ticket.arm();
            if (!ticket.claim(old) || ticket.claim(old)) return false;
            const auto current = ticket.arm();
            if (ticket.claim(old) || !ticket.claim(current)) return false;
            return !ticket.claim(current);
        }
        static_assert(verify(), "la generacion anterior no puede acceder al buffer");
    `;
    const compiler = path.join(process.env.USERPROFILE, '.platformio/packages/toolchain-xtensa-esp32/bin/xtensa-esp32-elf-g++.exe');
    execFileSync(compiler, ['-std=c++14', '-fsyntax-only', '-x', 'c++', '-'], {input:source});
    const service = fs.readFileSync('src/storage/nand_io_service.cpp', 'utf8');
    assert.match(service, /!request\.readTicket->claim\(request\.requestId\)[^]*?completeRequest\(\);\s*return;[^]*?nand\.readPage/);
    assert.match(service, /if \(request\.readTicket\) xQueueOverwrite\(request\.completionQueue, &result\)/);
});

test('salir de Historico aborta el stream de la consulta interactiva', async () => {
    let onReading;
    const reading = new Promise(resolve => { onReading = resolve; });
    const context = vm.createContext({AbortController, setTimeout, clearTimeout, performance,
        historyViewer:{controller:new AbortController()},
        fetch:async (_url, {signal}) => ({
            ok:true,
            body:{getReader:() => ({read:() => new Promise((_, reject) => {
                onReading();
                if (signal.aborted) return reject(signal.reason);
                signal.addEventListener('abort', () => reject(signal.reason), {once:true});
            })})}
        })
    });
    vm.runInContext(historyResponse + historyUi.slice(historyUi.indexOf('async function fetchHistoryDownload('),
        historyUi.indexOf('// Descarga y decodifica el intervalo seleccionado;')), context);
    const download = vm.runInContext('fetchHistoryDownload("/history/data", 1000, 65536, historyViewer.controller.signal)', context);
    await reading;
    vm.runInContext('setHistoryViewerActive(false)', context);
    await assert.rejects(download, {name:'AbortError'});
});

test('Historico espera el plan sin interpretar el 202 como un archivo vacio', async () => {
    let calls = 0;
    const context = vm.createContext({AbortController, clearTimeout,
        setTimeout:callback => setTimeout(callback, 0),
        fetch:async () => ++calls === 1 ?
            {status:202,json:async () => ({reason:'history_plan_pending'})} : {status:200}
    });
    vm.runInContext(historyResponse, context);
    assert.equal((await context.fetchHistoryResponse('/history/data', {})).status,200);
    assert.equal(calls,2);
    const server = fs.readFileSync('src/webserver.cpp','utf8');
    assert.equal((server.match(/\.buildReadPlan\(/g) || []).length,1);
    assert.match(server, /static void runHttpHistoryPlan\([^]*?\.buildReadPlan\(/);
});
