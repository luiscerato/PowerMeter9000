const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const {test} = require("node:test");

// Loads the production helper with a fake clock; statuses are the HTTP responses in order.
function loadClient(statuses) {
    let now = 0;
    const calls = [];
    const context = vm.createContext({
        board: {IP: "http://meter"},
        Date: {now: () => now},
        setTimeout: (fn, ms) => { now += ms; fn(); },
        fetch: async (url, options) => {
            if (options.signal?.aborted) throw options.signal.reason;
            calls.push(url);
            return {status: statuses.shift() ?? 202, text: async () => ""};
        }
    });
    vm.runInContext(fs.readFileSync("data/grid_events_ui.js", "utf8"), context);
    return {fetchFastList: context.fetchFastList, calls};
}

test("FAST list waits for 202 and returns the final response", async () => {
    const client = loadClient([202, 202, 200]);
    assert.equal((await client.fetchFastList("/grid-events/list?last=1")).status, 200);
    assert.deepEqual(client.calls, Array(3).fill("http://meter/grid-events/list?last=1"));
});

test("FAST list stops on server error, timeout or cancellation", async () => {
    const client = loadClient([202, 503]);
    assert.equal((await client.fetchFastList("/grid-events")).status, 503);
    await assert.rejects(loadClient([]).fetchFastList("/grid-events"), /a tiempo/);
    const controller = new AbortController();
    const pending = loadClient([]);
    const response = pending.fetchFastList("/grid-events", controller.signal);
    controller.abort();
    await assert.rejects(response, {name: "AbortError"});
    assert.equal(pending.calls.length, 1);
});
