const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {gridFixture} = require('./grid_fixture.cjs');
const {waveFixture} = require('./wave_events.test.cjs');
const root = path.join(__dirname, '..');
const runtime = path.join(process.env.USERPROFILE, '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules');
const {chromium} = require(require.resolve('playwright', {paths: [root, runtime]}));
const fastEpoch = '0123456789abcdef', waveEpoch = 'fedcba9876543210', stamp = 1792414800000000;

// Verifica estadisticas, cruce FAST y visor huerfano en escritorio y movil.
async function run() {
    const browser = await chromium.launch({headless:true, channel:'msedge'});
    try {
        for (const width of [1280, 360]) {
            const page = await browser.newPage({viewport:{width, height:850}});
            const binary = [], errors = [], cursorCalls = new Map();
            let fullWaveRead = false;
            page.on('pageerror', error => errors.push(error.message));
            const orphan = waveFixture();
            orphan.fill(255, 16 * 4096);
            const catalog = [
                {id:8, slot:4, block:2, page:0, version:2, state:'closed', links:[[77, stamp]]},
                {id:7, slot:2, block:1, page:0, version:1, state:'partial', links:[]},
                {id:0, slot:1, block:0, page:32, version:0, state:'failed', links:[]},
                {id:9, slot:6, block:3, page:0, version:2, state:'partial', links:[]},
                ...Array.from({length:50}, (_, i) => ({id:20 + i, slot:10 + i, block:5 + i,
                    page:0, version:2, state:'closed', links:[[77, stamp]]}))
            ];
            await page.route('http://app.test/**', async route => {
                const {pathname, searchParams} = new URL(route.request().url());
                if (pathname === '/capture-cache') return route.fulfill({json:{schemaVersion:1, ready:true, deviceId:'c4c07612cfa4', fastEpoch, waveEpoch}});
                if (pathname === '/wave-events/catalog' || pathname === '/grid-events/wave-refs') {
                    const cursor = Number(searchParams.get('cursor')), key = pathname + cursor;
                    const count = cursorCalls.get(key) ?? 0;
                    cursorCalls.set(key, count + 1);
                    if (!count) return route.fulfill({status:202, json:{ready:false}});
                    const fast = pathname.startsWith('/grid-');
                    return route.fulfill({json:{fastEpoch, waveEpoch, next:cursor + 1, done:fast || (cursor + 1) * 12 >= catalog.length, uncertain:0,
                        rows:fast ? [{id:77, unixUs:stamp, waves:[9]}] : catalog.slice(cursor * 12, (cursor + 1) * 12)}});
                }
                if (pathname === '/wave-events/data') {
                    binary.push(Number(searchParams.get('waveId')));
                    assert.equal(searchParams.get('epoch'), String(BigInt('0x' + waveEpoch)));
                    return route.fulfill({body:Buffer.from(fullWaveRead ? waveFixture() : orphan), contentType:'application/octet-stream',
                        headers:{'X-Capture-Identity':'c4c07612cfa4:' + waveEpoch}});
                }
                if (pathname === '/grid-events/data') {
                    binary.push('fast:' + searchParams.get('eventId'));
                    return route.fulfill({body:Buffer.from(gridFixture()), contentType:'application/octet-stream'});
                }
                if (pathname === '/wave-events') return route.fulfill({json:{captures:[]}});
                if (pathname === '/status') return route.fulfill({json:{ssid:'test', ip:'192.0.2.1', heap:1, free:1}});
                const file = path.join(root, 'data', pathname === '/' ? 'index.html' : pathname.slice(1));
                if (!fs.existsSync(file)) return route.fulfill({status:404, body:''});
                return route.fulfill({body:fs.readFileSync(file), contentType:{'.html':'text/html', '.js':'application/javascript', '.css':'text/css'}[path.extname(file)] || 'application/octet-stream'});
            });
            await page.goto('http://app.test/#waveCatalog');
            await page.waitForFunction(() => waveCatalog.done);
            const stats = await page.locator('#waveCatalogStats').textContent();
            assert.match(stats, /54 totales.*51 con cierre.*2 incompletas.*1 fallidas.*1 huérfanas/);
            assert.equal(await page.locator('#waveCatalogRows button').count(), 54);
            assert.equal(await page.locator('#waveCatalogMore').count(), 0);
            assert.deepEqual(binary, [], 'El catálogo no descarga muestras');
            await page.locator('#waveCatalogFilter').selectOption('orphan');
            assert.equal(await page.locator('#waveCatalogRows button').count(), 1);
            await page.locator('#waveCatalogRows button').click();
            await page.locator('#waveCatalogChart canvas').first().waitFor({state:'visible'});
            assert.match(await page.locator('#waveCatalogDetailStatus').textContent(), /Wave #7.*Parcial/);
            assert.equal(await page.locator('#waveCatalogLinks a').count(), 0);
            assert.deepEqual(binary, [7]);
            assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
            fullWaveRead = true;
            await page.evaluate(async ({fastEpoch, waveEpoch, stamp, fixture}) => {
                const scope = {ready:true, deviceId:'c4c07612cfa4', fastEpoch, waveEpoch};
                const event = {id:77, timestamp:stamp / 1000};
                const capture = {id:7, block:1, page:0, version:1, triggerUs:1000000, endUs:2296000, epoch:waveEpoch};
                const signal = new AbortController().signal;
                const old = captureCacheKey(scope, "wave", [fastEpoch, 77, event.timestamp.toFixed(1), 1, 7, 1000000, 2296000, undefined]);
                const current = captureCacheKey(scope, "wave", ["binary", 1, 7]);
                await writeCaptureBuffer(old, Uint8Array.from(atob(fixture), ch => ch.charCodeAt(0)).buffer);
                const standalone = await loadStandaloneWave(capture, scope, signal);
                if (standalone.id !== 7 || !(await readCaptureBuffer(current)) || await readCaptureBuffer(old)) throw Error("No migró la Wave anterior");
                await loadCachedWave(event, capture, scope, signal);
                await removeCaptureBuffer(current);
                await loadStandaloneWave(capture, scope, signal);
                await loadCachedWave(event, capture, scope, signal);
            }, {fastEpoch, waveEpoch, stamp, fixture:Buffer.from(waveFixture()).toString('base64')});
            assert.deepEqual(binary, [7, 7], 'La copia antigua se migra y las lecturas completas se comparten entre vistas');
            await page.locator('#waveCatalogFilter').selectOption('all');
            await page.locator('#waveCatalogRows button').filter({hasText:'Wave #9'}).click();
            const link = page.getByRole('link', {name:'Ver evento #77', exact:true});
            await link.click();
            await page.waitForFunction(() => gridEventsViewer.selectedId === 77);
            assert.match(page.url(), /event=77.*#gridEvents$/);
            assert.deepEqual(errors, []);
            await page.close();
        }
    } finally { await browser.close(); }
}
run().then(() => console.log('PASS: catálogo paginado, cruces v4/v5, huérfana parcial y enlace FAST en escritorio y móvil.'))
    .catch(error => { console.error(error); process.exitCode = 1; });
