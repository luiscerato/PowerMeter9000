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
        const mobileFilters = await page.evaluate(() => {
            const toolbarElement = document.querySelector(".consumptionFilters"), toolbar = toolbarElement.getBoundingClientRect();
            const range = document.querySelector("#consumptionRangeControls").getBoundingClientRect();
            const energy = [...document.querySelectorAll(".consumptionEnergyFilters label")].map(item => item.getBoundingClientRect());
            const controls = [".consumptionEnergyFilters", "#consumptionPhase", ".consumptionSplit", "#consumptionGranularity"]
                .map(selector => document.querySelector(selector).getBoundingClientRect());
            return {startsAtEdge: Math.abs(energy[0].left - toolbar.left) < 1 && energy.at(-1).right < toolbar.right,
                widths: energy.map(item => item.width), toolbar: {width: toolbar.width, client: document.querySelector(".consumptionFilters").clientWidth,
                    scroll: document.querySelector(".consumptionFilters").scrollWidth},
                equalButtons: Math.max(...energy.map(item => item.width)) - Math.min(...energy.map(item => item.width)) < 1,
                oneFilterRow: controls.every(item => Math.abs(item.top + item.height / 2 - controls[0].top - controls[0].height / 2) < 3),
                twoToolbarRows: range.bottom <= toolbar.top + 1,
                noOverlap: controls.slice(0, -1).every((item, index) => item.right <= controls[index + 1].left),
                fits: toolbarElement.scrollWidth <= toolbarElement.clientWidth};
        });
        await page.screenshot({path: "tmp/consumption-mobile-toolbar.png", fullPage: true});
        assert.deepEqual(mobileFilters, {startsAtEdge: true, widths: mobileFilters.widths, toolbar: mobileFilters.toolbar,
            equalButtons: true, oneFilterRow: true, twoToolbarRows: true, noOverlap: true, fits: true});
        await page.locator('label[for="consumptionReactive"]').click();
        await page.locator('label[for="consumptionApparent"]').click();
        assert.deepEqual(await page.evaluate(() => consumptionView.chart.options.data.map(series =>
            [series.name, series.axisYType || "primary", series.dataPoints[0].y])), [
            ["Activa", "primary", 0.014], ["Reactiva", "primary", -0.02], ["Aparente", "primary", 0.06]
        ]);
        assert.match(await page.locator("#consumptionSummary").innerText(), /Inicial[\s\S]*Consumo[\s\S]*Cobertura/);
        assert.doesNotMatch(await page.locator("#consumptionSummary thead").innerText(), /Fecha máx\.|Fecha mín\./);
        assert.ok(await page.locator("#consumptionSummary tbody tr:first-child td:nth-child(6) small").textContent());
        assert.ok(await page.locator("#consumptionSummary tbody tr:first-child td:nth-child(7) small").textContent());
        assert.ok(await page.evaluate(() => Date.parse(consumptionView.report.series[0].initialAt) > Date.parse(consumptionView.report.range.from)));
        assert.equal(await page.evaluate(() => consumptionView.chart.options.axisY.title), "kWh / kvarh / kVAh");
        assert.equal(await page.locator("#consumptionRefresh").evaluate(el => el.closest(".eventHistoryPeriodNav") !== null), true);
        await page.locator("#consumptionPan").click();
        assert.equal(await page.evaluate(() => consumptionView.chart.options.panEnabled), true);
        await page.locator("#consumptionZoom").click();
        assert.equal(await page.evaluate(() => consumptionView.chart.options.zoomEnabled), true);
        await page.locator("#consumptionSplitPhases").check();
        assert.deepEqual(await page.evaluate(() => consumptionView.chart.options.data.slice(0, 3).map(item => item.name)),
            ["Activa R", "Activa S", "Activa T"]);
        assert.deepEqual(await page.evaluate(() => consumptionView.chart.options.data.slice(0, 3).map(item => item.color)),
            await page.evaluate(() => ["R", "S", "T"].map(phase => appPhaseColor(phase))));
        assert.equal(await page.evaluate(() => consumptionView.report.series.length), 5);
        await page.locator("#consumptionSplitPhases").uncheck();
        const downloadPromise = page.waitForEvent("download");
        await page.locator("#consumptionExport").click();
        assert.match((await downloadPromise).suggestedFilename(), /^consumo-\d{4}-\d{2}-\d{2}\.json$/);
        await page.evaluate(() => {
            const data = consumptionView.years.get(2026).data.hours;
            const times = [...data.keys()].sort((a, b) => a - b);
            const start = times.find(time => data.has(time + 3600) && time + 3600 === times[times.indexOf(time) + 1]);
            const finish = data.get(start + 3600);
            finish[0] = 1000;
            finish[4] = 230;
            renderConsumption();
        });
        await page.locator("#consumptionWarning").filter({hasText: "por debajo de la activa total"}).waitFor();
        await page.locator('label[for="consumptionActive"]').click();
        assert.equal(await page.locator("#consumptionPhase").isDisabled(), true);
        await page.locator("#consumptionPreset").selectOption("thisMonth");
        await page.locator("#consumptionGranularity").selectOption("hour");
        assert.deepEqual(errors, [], errors.join(" | "));
        assert.equal(await page.evaluate(() => consumptionView.chart.options.data[0].dataPoints.length), 96);
        assert.match(await page.evaluate(() => consumptionView.chart.options.axisX.labelFormatter({value: 0})),
            /^\d{2}\/\d{2} \d{2}:\d{2}$/);
        await page.locator("#consumptionGranularity").selectOption("auto");
        await page.locator("#consumptionPreset").selectOption("today");
        await page.locator("#consumptionEmpty").filter({hasText: "No hay horas completas"}).waitFor();
        assert.equal(await page.evaluate(() => consumptionView.chart.options.data[0].dataPoints
            .every(point => point.y === null) && consumptionView.chart.options.data[0].dataPoints.length === 24), true);
        assert.equal(await page.locator("#consumptionChart canvas").first().isVisible(), true);
        await page.setViewportSize({width: 1600, height: 900});
        const desktopToolbar = await page.evaluate(() => {
            const range = document.querySelector("#consumptionRangeControls").getBoundingClientRect();
            const filters = document.querySelector(".consumptionFilters").getBoundingClientRect();
            const toolbar = document.querySelector(".consumptionToolbar");
            return {sameRow: Math.abs(range.top - filters.top) < 8, fits: toolbar.scrollWidth <= toolbar.clientWidth,
                pageFits: document.documentElement.scrollHeight <= innerHeight + 1,
                chartFits: document.querySelector("#consumptionChart").getBoundingClientRect().bottom <= innerHeight - 35};
        });
        assert.deepEqual(desktopToolbar, {sameRow: true, fits: true, pageFits: true, chartFits: true});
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
