const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { test } = require("node:test");

const http = fs.readFileSync("src/web/webfs_http.cpp", "utf8");
const store = fs.readFileSync("src/storage/webfs_store.cpp", "utf8");
const script = http.match(/<script>([\s\S]*?)<\/script>/)[1];

// Ejecuta el cliente de Recovery con un servidor simulado; fail indica la pagina que se rechaza.
async function runRecovery(fail = -1) {
    const calls = [], result = {};
    let received = 0, polls = 0;
    const fakeFile = { size: 4096, slice: (from, to) => ({ from, to }) };
    const context = vm.createContext({
        crypto: { getRandomValues: values => (values[0] = 17, values) },
        document: { querySelector: id => id === "#file" ? { files: [fakeFile] } : id === "#result" ? result : {} },
        setTimeout: callback => callback(),
        fetch: async (url, options = {}) => {
            calls.push(url);
            if (url.startsWith("/webfs/image?")) {
                assert.equal(options.body.from, received);
                assert.equal(options.body.to - options.body.from, 2048);
                if (received === fail) return { ok: false, text: async () => "nand busy" };
                received += 2048;
                polls = 0;
                return { ok: true };
            }
            if (url === "/webfs/upload") {
                const completed = received === 4096 && ++polls > 1;
                return { json: async () => ({ id: 17, receivedBytes: received, result: completed ? "completed" : "in_progress" }) };
            }
            return { json: async () => ({}) };
        }
    });
    await vm.runInContext(script + "\nupload()", context);
    return { calls, message: result.textContent };
}

test("Recovery sends one page at a time and waits for verification before reporting success", async () => {
    const { calls, message } = await runRecovery();
    assert.equal(message, "WebFS installed");
    assert.equal(calls.filter(path => path.startsWith("/webfs/image?")).length, 2);
    assert.equal(calls.filter(path => path === "/webfs/upload").length, 3);
});

test("Recovery cancels its own session if a page is rejected", async () => {
    const { calls, message } = await runRecovery(2048);
    assert.match(message, /Upload failed: nand busy/);
    assert.ok(calls.includes("/webfs/upload?id=17"));
});

test("WebFS keeps NAND buffers alive after an HTTP timeout and only publishes a verified bank", () => {
    assert.match(store, /submitReadPage\(block, page, column, lookupBuffer[^]*?lookupPending = true;\s*if \(!waitReadResult/);
    assert.match(store, /verifyUploadImage\(uploadBank[^]*?writeCommit\(uploadBank[^]*?mountedBank = upload.targetBank/);
    assert.match(http, /webFsUploadTask\(void\*\)[^]*?store\.appendUploadPage\(\)[^]*?clearUploadSession\(result\)/);
    assert.match(http, /onDisconnect\(\[request\]\(\)[^]*?uploadSession.cancel = true/);
});

test("Diagnostic timeouts preserve the pending buffer and allocation failures do not rescan the heap inline", () => {
    const diagnostic = fs.readFileSync("src/storage/diagnostic_store.cpp", "utf8");
    assert.match(diagnostic, /viewerReadPending = true;\s*if \(xQueueReceive\(viewerQueue, &result, pdMS_TO_TICKS\(20\)\)[^]*?return false;\s*\}\s*viewerReadPending = false/);
    const memory = fs.readFileSync("src/memory_diagnostics.cpp", "utf8");
    const callback = memory.slice(memory.indexOf("static void memoryAllocationFailed"), memory.indexOf("void memoryDiagnosticsBegin"));
    assert.doesNotMatch(callback, /heap_caps_|diagnosticLogger|ets_printf/);
    assert.doesNotMatch(memory, /heap_caps_check_integrity_all/);
});
