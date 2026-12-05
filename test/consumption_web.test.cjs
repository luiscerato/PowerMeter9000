const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {test} = require("node:test");
const {crc32} = require("node:zlib");
const codec = require("../data/consumption_data.js");

const epoch = 42, hour = 3600, halfDay = 43200, size = 512, host = "http://consumption.test";

// Genera un sector con dos fronteras y un reset; start es UTC y first fija Wh de la fase R.
function sector(start, first = 100) {
    const bytes = Buffer.alloc(size);
    bytes.write("CNS1");
    bytes[4] = bytes[5] = 1;
    bytes.writeUInt16LE(0b11000, 6);
    bytes.writeUInt32LE(start, 8);
    bytes.writeUInt32LE(start + 4 * hour, 12);
    bytes.writeUInt32LE(epoch, 24);
    bytes.writeInt32LE(first, 32 + 120);
    bytes.writeInt32LE(first + 7, 32 + 160);
    bytes.writeInt32LE(150, 32 + 120 + 12);
    bytes.writeInt32LE(140, 32 + 160 + 12);
    bytes.writeInt32LE(200, 32 + 120 + 16);
    bytes.writeInt32LE(230, 32 + 160 + 16);
    bytes.writeUInt32LE(crc32(bytes), 28);
    return bytes;
}

// Arma una descarga anual con un sector valido, periodo provisional y el resto de los huecos.
function fixture(year, current) {
    const first = Date.UTC(year, 0, 1) / 1000;
    const from = first + 3 * hour, to = Date.UTC(year + 1, 0, 1) / 1000 + 3 * hour;
    const live = current ? first + halfDay : 0;
    const closed = current ? 1 : Math.ceil((to - first) / halfDay);
    const bytes = Buffer.alloc((closed + Number(current)) * size, 0xff);
    if (live) sector(live).copy(bytes);
    sector(first).copy(bytes, live ? size : 0);
    return {range: [from, to, first, live, closed, Number(!current)].join(","), bytes, first};
}

test("binary layout, provisional order, CRC and unknown consumption across gaps", () => {
    const {bytes, range, first} = fixture(2026, true);
    const metadata = codec.readRange(range);
    const buffer = Uint8Array.from(bytes).buffer;
    const decoded = codec.decode(buffer, metadata, epoch);
    assert.deepEqual(decoded.resets[0], [first + 4 * hour, first + halfDay + 4 * hour]);
    const rows = codec.aggregate(decoded, first + 3 * hour, first + 6 * hour, "hour", -3 * hour);
    assert.deepEqual(rows.map(row => row.valid), [0, 1, 0]);
    assert.equal(rows[1].values[0], 7);
    assert.deepEqual(rows[1].values.slice(3), [-10, 30]);
    assert.throws(() => codec.decode(buffer.slice(0, -1), metadata, epoch), /incompleta/);
    assert.throws(() => codec.decode(buffer, metadata, epoch + 1), /inválido/);
    new Uint8Array(buffer)[75] ^= 1;
    assert.throws(() => codec.decode(buffer, metadata, epoch), /inválido/);
});

test("Consumo renders on mobile and only a completed past year is persistently cached", async () => {
    const root = path.join(__dirname, "..");
    const runtime = path.join(process.env.USERPROFILE, ".cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules");
    const {chromium} = require(require.resolve("playwright", {paths: [root, runtime]}));
    const browser = await chromium.launch({headless: true, channel: "msedge"});
    try {
        const page = await browser.newPage({viewport: {width: 390, height: 760}, timezoneId: "America/Argentina/Buenos_Aires"});
        const downloads = [], errors = [];
        let enabled = true;
        page.on("pageerror", error => errors.push(error.message));
        await page.route(host + "/**", async route => {
            const url = new URL(route.request().url());
            if (url.pathname === "/consumption/status") return route.fulfill({json: {
                version: 1, ready: enabled, device: "medidor", epoch, firstYear: 2025, year: 2026,
                now: Date.UTC(2026, 0, 4, 20) / 1000
            }});
            if (url.pathname === "/consumption/data") {
                const year = Number(url.searchParams.get("year"));
                downloads.push(year);
                const {range, bytes} = fixture(year, year === 2026);
                return route.fulfill({contentType: "application/octet-stream", body: bytes, headers: {
                    "X-Consumption-Range": range, "X-Consumption-Epoch": String(epoch)
                }});
            }
            const file = path.join(root, "data", url.pathname === "/" ? "index.html" : url.pathname.slice(1));
            if (fs.existsSync(file) && fs.statSync(file).isFile()) return route.fulfill({path: file});
            return route.fulfill({json: {}});
        });
        await page.goto(host + "/#consumption");
        await page.locator("#consumptionChart canvas").first().waitFor({state: "visible"});
        await page.waitForFunction(() => consumptionView.years.has(2026) ||
            !document.querySelector("#consumptionStatus").textContent.includes("Cargando"));
        assert.equal(await page.evaluate(() => consumptionView.years.has(2026)), true,
            await page.locator("#consumptionStatus").textContent());
        assert.deepEqual(downloads, [2026]);
        assert.equal(await page.evaluate(() => consumptionView.chart.options.data[0].dataPoints.length), 4);
        await page.locator('label[for="consumptionReactive"]').click();
        await page.locator('label[for="consumptionApparent"]').click();
        assert.deepEqual(await page.evaluate(() => consumptionView.chart.options.data.map(series =>
            [series.name, series.axisYType || "primary", series.dataPoints[0].y])), [
            ["Activa", "primary", 0.014], ["Reactiva", "secondary", -0.02], ["Aparente", "secondary", 0.06]
        ]);
        assert.equal(await page.evaluate(() => consumptionView.chart.options.axisY2.title), "kvarh / kVAh");
        await page.locator('label[for="consumptionActive"]').click();
        assert.equal(await page.locator("#consumptionPhase").isDisabled(), true);
        await page.locator("#consumptionPreset").selectOption("today");
        await page.locator("#consumptionEmpty").filter({hasText: "No hay horas completas"}).waitFor();
        assert.equal(await page.evaluate(() => consumptionView.chart.options.data[0].dataPoints
            .every(point => point.y === null) && consumptionView.chart.options.data[0].dataPoints.length === 24), true);
        assert.equal(await page.locator("#consumptionChart canvas").first().isVisible(), true);
        await page.locator("#consumptionPrevious").click();
        assert.match(await page.locator("#consumptionFrom").inputValue(), /^2026-01-03/);
        await page.locator("#consumptionNext").click();
        assert.match(await page.locator("#consumptionFrom").inputValue(), /^2026-01-04/);
        await page.locator("#consumptionPreset").selectOption("lastYear");
        await page.waitForFunction(() => consumptionView.years.has(2025));
        assert.deepEqual(downloads, [2026, 2025]);
        await page.reload();
        await page.waitForFunction(() => consumptionView.years.has(2026));
        await page.locator("#consumptionPreset").selectOption("lastYear");
        await page.locator("#consumptionStatus").filter({hasText: "Copia local"}).waitFor();
        assert.deepEqual(downloads, [2026, 2025, 2026]);
        assert.equal(await page.locator("#consumption").evaluate(el => el.scrollWidth <= el.clientWidth), true);
        enabled = false;
        await page.reload();
        await page.locator("#consumptionStatus").filter({hasText: "aún no habilitado"}).waitFor();
        assert.equal(await page.locator("#consumptionControls").isVisible(), false);
        assert.deepEqual(errors, []);
    } finally {
        await browser.close();
    }
});
