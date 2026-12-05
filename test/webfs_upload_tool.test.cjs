const assert = require("node:assert/strict");
const {test} = require("node:test");
const {buildImage, pageSize} = require("../data/webfs_image.js");
const {validateImage, uploadImage} = require("../tools/upload_webfs.cjs");

const image = Buffer.from(buildImage([{path: "index.html", data: Buffer.from("<title>Power Meter</title>")}]).image);

// Simula la publicacion A/B; failAt falla el transporte y rejectAt rechaza una pagina sin encolarla.
function fakeDevice(failAt = -1, rejectAt = -1) {
    let id = 0, received = 0, total = 0, result = "none", active = "a", sequence = 32;
    const calls = [];
    return {calls, async request(route, options = {}) {
        const url = new URL(route, "http://meter.test");
        calls.push([url.pathname, options.method || "GET"]);
        if (url.pathname === "/manager/status") return Response.json({storage: {available: true}, mqtt: {connected: true}});
        if (url.pathname === "/webfs") return Response.json({nand: {active, sequence, mounted: true,
            a: {valid: true, capacityBytes: image.length}, b: {valid: active === "b", capacityBytes: image.length, imageSize: image.length}}});
        if (url.pathname === "/index.html") return new Response("<title>Power Meter</title>");
        if (url.pathname === "/webfs/upload") {
            if (options.method === "POST" && Number(url.searchParams.get("id")) === id) result = "cancelled";
            return Response.json({id, result, receivedBytes: received, totalBytes: total});
        }
        assert.equal(url.pathname, "/webfs/image");
        const offset = Number(url.searchParams.get("offset"));
        if (!offset) {
            id = Number(url.searchParams.get("id"));
            total = Number(url.searchParams.get("total"));
            received = 0;
            result = "in_progress";
        }
        if (offset === failAt) throw Error("rechazado");
        if (offset === rejectAt) {
            rejectAt = -1;
            throw Object.assign(Error("ocupado"), {status: 409});
        }
        assert.equal(offset, received);
        assert.deepEqual(options.body, image.subarray(offset, offset + pageSize));
        received += pageSize;
        if (received === total) {
            result = "completed";
            active = "b";
            sequence++;
        }
        return Response.json({queued: true}, {status: 202});
    }};
}

test("validates image integrity before issuing a request", async () => {
    validateImage(image);
    const damaged = Buffer.from(image);
    damaged[damaged.length - 1] ^= 1;
    const device = fakeDevice();
    await assert.rejects(uploadImage(device.request, damaged), /CRC/);
    assert.deepEqual(device.calls, []);
});

test("publishes one page at a time and confirms the bank switch", async () => {
    assert.deepEqual(await uploadImage(fakeDevice().request, image), {cancelled: false, bank: "b", sequence: 33});
});

test("retries only an explicitly refused page whose offset has not advanced", async () => {
    const device = fakeDevice(-1, pageSize);
    assert.deepEqual(await uploadImage(device.request, image), {cancelled: false, bank: "b", sequence: 33});
    assert.equal(device.calls.filter(([route]) => route === "/webfs/image").length, image.length / pageSize + 1);
});

test("cancelled test keeps the prior bank, and a request failure cancels without retrying the page", async () => {
    const device = fakeDevice();
    assert.deepEqual(await uploadImage(device.request, image, {cancelAfter: 1}), {cancelled: true, bank: "a"});
    assert.ok(device.calls.some(([route]) => route === "/index.html"));
    const failure = fakeDevice(pageSize);
    await assert.rejects(uploadImage(failure.request, image), /rechazado/);
    assert.equal(failure.calls.filter(([route]) => route === "/webfs/image").length, 2);
    assert.deepEqual(failure.calls.at(-1), ["/webfs/upload", "POST"]);
});
