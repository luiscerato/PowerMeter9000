const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {codec, gridFixture} = require('./grid_fixture.cjs');
const {waveFixture} = require('./wave_events.test.cjs');
const vm = require('node:vm');
const waveCodec = vm.createContext({Uint8Array, DataView});
vm.runInContext(fs.readFileSync('data/wave_events_ui.js', 'utf8'), waveCodec);
const root = path.join(__dirname, '..');
const runtime = path.join(process.env.USERPROFILE, '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules');
const {chromium} = require(require.resolve('playwright', {paths: [root, runtime]}));
// Evita partir los 30 segundos del corte entre dos barras horarias.
const start = Math.floor(Date.now() / 3600000) * 3600000 - 1800000;

// Crea una captura real con CRC para id y at; previous/current y duration representan el estado de R.
function makeCapture(id, at, previous, current, duration) {
    const bytes = gridFixture(), view = new DataView(bytes.buffer);
    view.setUint32(1, id, true); view.setUint32(5, Math.floor(at / 1000), true);
    view.setUint8(13, 32); view.setUint16(11, previous << 3 | current << 6, true);
    view.setUint32(14, duration / 10, true);
    view.setUint16(28, codec.gridCrc16(bytes, 0, 28), true);
    for (const page of [1, 2]) {
        const at = page * 2048;
        view.setUint32(at, id, true); view.setUint8(at + 7, 0);
        view.setUint16(at + 8, codec.gridCrc16(bytes, at, 170, at + 8), true);
    }
    return Buffer.from(bytes);
}



// Crea una Wave compacta valida para eventId con cierre y CRC; usa muestras conocidas del fixture legado.
function makePreviewWave(eventId, waveId = 100 + eventId, offset = 0) {
    const old = waveFixture(), bytes = new Uint8Array(65536), view = new DataView(bytes.buffer);
    for (let packet = 0; packet < 31; ++packet) {
        const at = packet * 2048;
        view.setUint32(at, 0x32564157, true); view.setUint32(at + 4, waveId, true);
        view.setUint32(at + 8, 808000 + offset + packet * 24000, true);
        view.setUint16(at + 16, packet * 192, true);
        view.setUint8(at + 28, 2); view.setUint8(at + 29, packet); view.setUint16(at + 30, 192, true);
        bytes.set(old.subarray(packet * 4096 + 64, packet * 4096 + 64 + 2016), at + 32);
        view.setUint32(at + 20, waveCodec.waveCrc32(bytes, at + 32, 2016), true);
        view.setUint32(at + 24, waveCodec.waveCrc32(bytes, at, 32, at + 24), true);
    }
    const footer = 31 * 2048;
    bytes.set(old.subarray(31 * 4096, 31 * 4096 + 112), footer);
    view.setUint32(footer + 4, waveId, true); view.setUint8(footer + 24, 2); view.setUint32(footer + 28, eventId, true);
    view.setUint32(footer + 8, view.getUint32(footer + 8, true) + offset, true);
    view.setUint32(footer + 108, waveCodec.waveCrc32(bytes, footer, 108), true);
    return Buffer.from(bytes);
}

// Prueba carga progresiva, union, filtros, cancelacion y acceso a capturas en escritorio y movil; sin parametros.
async function run() {
    const browser = await chromium.launch({headless: true, channel: 'msedge'});
    try {
        for (const width of [1280, 390]) {
            const page = await browser.newPage({viewport: {width, height: 900}}), errors = [], order = [], diagnostics = [];
            let active = 0, peak = 0, transientListFailures = 1, listRequests = 0;
            const waveOrder = [];
            let stopPending;
            const fixtures = {1: makeCapture(1, start, 1, 4, 1000), 2: makeCapture(2, start + 30000, 4, 1, 30000)};
            page.on('pageerror', error => errors.push(error.message));
            page.on('console', message => { if (message.text().startsWith('[Historial #')) diagnostics.push(message.text()); });
            await page.context().route('http://app.test/**', async route => {
                const url = new URL(route.request().url());
                if (url.pathname === '/grid-events') return route.fulfill({json: {eventCount: 2, oldestId: 1, newestId: 2}});
                if (url.pathname === '/grid-events/stream') {
                    const full = url.searchParams.has('from');
                    if (!full) {
                        ++listRequests;
                        if (transientListFailures-- > 0) return route.fulfill({status:503});
                    }
                    if (stopPending) await stopPending;
                    else await new Promise(resolve => setTimeout(resolve, 350));
                    const parts = [2,1].map(id => full ? fixtures[id] : fixtures[id].subarray(0,30));
                    return route.fulfill({body:Buffer.concat([...parts, Buffer.of(0)]), contentType:'application/octet-stream'});
                }
                if (url.pathname === '/wave-events') {
                    const eventId = Number(url.searchParams.get('eventId'));
                    const ids = eventId === 1 ? [101, 201] : [101, 102];
                    return route.fulfill({json: {captures: ids.map(id => ({id, block: 1, page: 0, version: 2}))}});
                }
                if (url.pathname === '/wave-events/data') {
                    const id = Number(url.searchParams.get('waveId')); waveOrder.push(id);
                    ++active; peak = Math.max(peak, active);
                    await new Promise(resolve => setTimeout(resolve, 50)); --active;
                    return route.fulfill({body: id === 201 ? makePreviewWave(1, 201, 800000) : makePreviewWave(id - 100), contentType: 'application/octet-stream'}).catch(() => {});
                }
                if (url.pathname === '/grid-events/data') {
                    const id = Number(url.searchParams.get('eventId')); order.push(id);
                    ++active; peak = Math.max(peak, active);
                    await new Promise(resolve => setTimeout(resolve, 350));
                    --active;
                    return route.fulfill({body: fixtures[id], contentType: 'application/octet-stream'}).catch(() => {});
                }
                const file = path.join(root, 'data', url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
                if (!fs.existsSync(file)) return route.fulfill({status: 404, body: ''});
                return route.fulfill({body: fs.readFileSync(file), contentType: {'.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css'}[path.extname(file)] || 'application/octet-stream'});
            });
            await page.goto('http://app.test/');
            await page.locator('#appRoot').waitFor({state: 'visible'});
            if (!await page.locator('#eventHistory-tab').isVisible()) await page.locator('.navbar-toggler').click();
            await page.locator('#eventHistory-tab').click();
            await page.waitForFunction(() => !eventHistory.controller && eventHistory.captures.length === 2);
            assert.deepEqual(order, [], 'sin consultas individuales');
            assert.equal(listRequests, 2, 'reintenta el indice ocupado');
            assert.ok(await page.evaluate(() => captureCacheState.downloads === 2));
            assert.equal(await page.locator('#eventHistoryRows tr').count(), 1);
            assert.match(await page.locator('#eventHistoryRows').textContent(), /30 s/);
            await page.evaluate(() => {eventHistory.captures[0].startup=true;renderEventHistory();});
            assert.equal(await page.locator('.eventHistoryRestart').count(), 0);
            assert.equal(await page.evaluate(() => eventHistory.result.intervals.every(item => !item.ids.includes(eventHistory.captures[0].id))), true);
            await page.evaluate(() => {eventHistory.captures[0].startup=false;renderEventHistory();});
            await page.evaluate(() => {eventHistory.captures[0].partial=true;renderEventHistory();});
            await page.locator('#eventHistoryWarning').waitFor({state:'visible'});
            assert.ok(await page.evaluate(() => {
                const alert = document.querySelector('#eventHistoryWarning').getBoundingClientRect();
                const close = document.querySelector('#eventHistoryWarning .btn-close').getBoundingClientRect();
                return Math.abs(alert.top + alert.height / 2 - close.top - close.height / 2) < 1;
            }));
            await page.locator('#eventHistoryWarning .btn-close').click();
            assert.equal(await page.locator('#eventHistoryWarning').count(),1,'cerrar no elimina el aviso del DOM');
            await page.evaluate(() => renderEventHistory());
            assert.equal(await page.locator('#eventHistoryWarning').isVisible(),false,'filtrar no repite el mismo aviso');
            await page.evaluate(() => {eventHistory.failures.push(99);renderEventHistory();});
            assert.equal(await page.locator('#eventHistoryWarning').isVisible(),true,'un problema distinto muestra su aviso');
            await page.evaluate(() => {eventHistory.captures[0].partial=false;eventHistory.failures=[];eventHistory.dismissedWarning=null;renderEventHistory();});
            assert.equal(await page.evaluate(() => eventHistory.captures.every(item => !item.samples)), true);
            assert.equal(await page.locator('[data-stat-subjects="all"]').count(),0);
            assert.equal(await page.getAttribute('[data-stat-subject="red"]','aria-pressed'),'true');
            assert.equal(await page.locator('#lineStarts tbody tr').count(), 1);
            assert.match(await page.innerText('#lineStarts thead'),/Pérdida parcial/);
            await page.locator('#eventHistoryStats-tab').click();
            await page.click('#distributionScope');
            await page.locator('[data-stat-subject="0"]').click();
            assert.match(await page.innerText('#lineTimes tbody'), /30,00 s/);
            assert.match(await page.innerText('#eventStatisticsRows'), /30,00 s\s*1 evento/);
            assert.doesNotMatch(await page.innerText('#eventStatisticsRows'), /→/);
            assert.match(await page.locator('#eventStatisticsStatus').textContent(), /día/);
            const requestsBeforeStatistics = order.length;

            await page.waitForFunction(() => eventStatisticsCharts.length === 3);
            assert.ok(await page.locator('#eventStatisticsCountChart canvas').count() > 0);
            await page.locator('[data-stat-subject="1"]').click();
            assert.equal(await page.locator('#lineStarts tbody tr').count(),2);
            await page.locator('[data-stat-subject="1"]').click();
            await page.locator('[data-stat-subject="0"]').click();
            assert.equal(await page.getAttribute('[data-stat-subject="red"]','aria-pressed'),'true');
            await page.locator('[data-stat-subject="0"]').click();
            await page.selectOption('#eventStatisticsUnit', 'hour');
            const statistics = await page.evaluate(() => {
                const result = buildEventStatistics(eventHistory.result.intervals, eventHistory.range.from, Math.min(Date.now(),eventHistory.range.to), 'hour', 0);
                return {rows: result.rows.length, duration: result.rows.reduce((sum, row) => sum + row.values.outage.durationMs, 0),
                    starts: result.rows.reduce((sum, row) => sum + row.values.outage.starts, 0)};
            });
            assert.equal(await page.locator('#eventStatisticsRows tr').count(), statistics.rows);
            assert.equal(statistics.duration, 30000); assert.equal(statistics.starts, 1);
            const durationDisplay = await page.evaluate(() => {
                const axis = eventStatisticsCharts[1].options.axisY;
                return {title: axis.title, label: axis.labelFormatter({value: 90}),
                    point: eventStatisticsCharts[1].options.data[0].dataPoints.find(point => point.y > 0)};
            });
            assert.equal(durationDisplay.title, 'Tiempo');
            assert.equal(durationDisplay.label.replace("\u200b","").trim(), '1 min 30 s');
            assert.equal(durationDisplay.point.y, 30);
            assert.equal(durationDisplay.point.tooltipText, '30 s');
            assert.equal(order.length, requestsBeforeStatistics);
            await page.selectOption('#eventStatisticsUnit', 'auto');
            if (await page.isVisible('[data-stat-subject="red"]')) await page.click('#distributionScope');
            const positions=await page.evaluate(()=>eventStatisticsCharts.map(chart=>chart.axisX[0].convertValueToPixel(0)));
            assert.ok(Math.max(...positions)-Math.min(...positions)<2,JSON.stringify(positions));
            await page.screenshot({path: 'tmp/event-statistics-charts-' + width + '.png', fullPage: true});
            assert.equal(await page.locator('#eventStatisticsTables-tab').count(),0);
            assert.equal(await page.locator('#lineStarts').isVisible(), true);
            await page.locator('#eventHistoryEvents-tab').click();
            await page.locator('#eventHistoryRows td:nth-child(3) button').click();
            assert.equal(await page.locator('#eventHistoryDetail button').count(), 2);
            await page.locator('#eventHistoryRows td:first-child button').click();
            await page.waitForFunction(() => !eventHistoryPreview.loading && eventHistoryPreview.charts.length === 2);
            assert.deepEqual(await page.evaluate(()=>{
                const states = {subject:4,previous:1,current:3};
                const event = {id:42,timestamp:10000,states,transitions:[{offsetMs:2000,states:{subject:4,previous:3,current:1}}]};
                const normal = {subject:4,state:1,start:12000,end:90000,ids:[42]};
                const item = normalBoundaryItem(normal,[{...event,records:gridEventRecords(event)}]);
                return [boundaryWindow(item,event).min,reportTransition(event,item,0).at];
            }),[1000,2000]);
            assert.equal(await page.locator('#eventHistoryPreviewCapture').inputValue(), '1');
            assert.match(await page.locator('#eventHistoryPreviewWaveStatus').textContent(), /3 oscilografias.*17856 muestras Wave/);
            assert.match(await page.locator('#eventHistoryPreviewFastStatus').textContent(), /2 \/ 2 capturas FAST/);
            const beforeReport = order.length;
            assert.equal(await page.inputValue('#reportWindow'),'200 ms');
            assert.deepEqual(await page.evaluate(()=>{
                const samples = Array.from({length:601},(_,i)=>({relativeMs:i-300}));
                return [false,true].map(recovery=>{
                    const range = reportWaveWindow({samples},0,200,recovery);
                    return [range[0].relativeMs,range.at(-1).relativeMs];
                });
            }),[[-140,60],[-60,140]]);
            for (const [mode,group,sheets,images,neutral] of [['view','screen',1,2],['report','kind',10,12],['report','phase',10,18],['report','phase',13,24,true]]) {
                await page.click('[data-report='+mode+']');
                if (group==='screen' || group==='kind') assert.equal(await page.inputValue('#reportQuality'),'png');
                if (group==='kind') await page.selectOption('#reportQuality','98');
                if (group==='phase' && !neutral) {
                    assert.equal(await page.inputValue('#reportQuality'),'98');
                    await page.selectOption('#reportQuality','95');
                }
                if (neutral) assert.equal(await page.inputValue('#reportQuality'),'95');
                if (mode==='view') {
                    assert.ok(await page.isChecked('#reportSummary'));
                    await page.uncheck('#reportSummary');
                }
                if (group==='kind') assert.ok(await page.isChecked('#reportNeutral'));
                if (group==='phase' && !neutral) assert.equal(await page.inputValue('#reportTimeline'),'none');
                assert.equal(await page.isVisible('#reportExtras'),mode==='report');
                const annexes = group==='kind';
                if (mode==='report') {
                    for (const id of ['First','Last','Settings']) await page.locator('#report'+id).setChecked(annexes);
                    await page.selectOption('#reportTimeline',annexes?'none':neutral?'full':'compact');
                }
                await page.selectOption('#reportGroup',group);
                if (mode==='report') await page.locator('#reportNeutral').setChecked(!!neutral);
                const popup = page.waitForEvent('popup');
                await page.click('#reportOpen');
                const report = await popup;
                await report.waitForURL(/report\.html\?id=\d+/, {timeout:8000});
                await report.waitForFunction(()=>document.querySelector('article') || document.querySelector('#status')?.textContent);
                assert.equal(await report.innerText('#status'),'');
                assert.equal(await page.innerText('#reportMessage'),'');
                await report.waitForSelector('article footer');
                assert.equal(await report.locator('article').count(),sheets);
                const ink=await report.locator("h1.phaseMark").first().evaluate(el=>el.style.getPropertyValue("--report-ink").trim());
                assert.equal(ink,await page.evaluate(()=>reportPhaseInk(eventHistoryPreview.item.subject)));
                assert.doesNotMatch(await report.innerText('body'),/Extremos RMS/);
                if (mode==='report') {
                    assert.equal(await report.locator('.overview strong').count(),3);
                    assert.match(await report.innerText('.overview p'),/2 FAST · 3 WAVE/);
                    assert.equal(await report.locator('article:first-child dl').count(),0);
                    assert.equal(await report.locator('article:nth-of-type(2) dl').count(),1);
                }
                if (group==='phase' && !neutral) assert.ok(await report.locator('.chronoTimes b').count()>0);
                assert.equal(await report.locator('.annex').count(),annexes?3:0);
                if (annexes) {
                    assert.match(await report.innerText('body'),/Frecuencia:/);
                    assert.match(await report.innerText('body'),/Confirmación pérdida/);
                    assert.doesNotMatch(await report.innerText('body'),/Cronología de eventos/);
                }
                assert.equal(await report.locator('header .powerBrandMark').count(),sheets);
                assert.equal(await report.locator('footer a[href="https://meter.smartsensinglab.com.ar/"]').count(),sheets);
                assert.equal(await report.locator('footer span').last().innerText(),'Página '+sheets+' de '+sheets);
                assert.equal(await report.locator('img').count(),images);
                assert.ok((await report.locator('img').first().getAttribute('src')).startsWith(mode==='view'?'data:image/png':'data:image/webp'));
                if (mode==='report') {
                    const titles = await report.locator('h2').allTextContents();
                    assert.match(titles.join(' '),/Inicio del evento/);
                    assert.match(titles.join(' '),/Fin del evento · Retorno/);
                    assert.equal(titles.some(title=>title.startsWith('Neutro ·')),!!neutral);
                }
                assert.ok(await report.evaluate(async()=>{
                    await Promise.all([...document.images].map(image=>image.decode()));
                    return [...document.querySelectorAll('article')].every(p=>p.scrollHeight<=p.clientHeight+1);
                }));
                if (mode==='view') {
                    await report.reload();
                    await report.waitForSelector('article footer');
                    assert.equal(await report.locator('img').count(),images);
                    const download = report.waitForEvent('download');
                    await report.getByText('Exportar',{exact:true}).click();
                    const file = await (await download).path();
                    await report.locator('nav a').click();
                    await report.waitForSelector('.row');
                    await report.setInputFiles('#file',file);
                    await report.waitForSelector('.row:nth-child(2)');
                    assert.equal(await report.evaluate(async()=>{
                        const id=await reportTransaction(false,index=>index.getAllKeys());
                        const {html}=JSON.parse(await (await getReportBlob(id.at(-1))).text());
                        return readReportPages(html).querySelector("h1.phaseMark").style.getPropertyValue("--report-ink").trim();
                    }),ink);
                    const damaged = fs.readFileSync(file);
                    damaged[9] ^= 1;
                    await report.setInputFiles('#file',{name:'bad.pmreport',mimeType:'application/octet-stream',buffer:damaged});
                    await report.waitForSelector('#status:not(:empty)');
                    assert.match(await report.innerText('#status'),/CRC/);
                    report.once('dialog',dialog=>dialog.accept());
                    await report.locator('.danger').first().click();
                    await report.waitForFunction(()=>document.querySelectorAll('.row').length===1);
                }
                await report.close();
            }
            assert.equal(order.length,beforeReport);
            const recordTable = page.locator('#eventHistoryPreviewRecords');
            assert.ok(await page.locator('#previewMatrix .chronology').isVisible());
            await page.selectOption('#previewListMode','full');
            assert.equal(await recordTable.isVisible(), true);
            const fastTools = page.locator('#eventHistoryPreviewFast').locator('xpath=following-sibling::*[1]');
            assert.ok(await page.evaluate(() => {
                const chart = document.querySelector('#eventHistoryPreviewFast').getBoundingClientRect();
                const tools = document.querySelector('#eventHistoryPreviewFast + .eventHistoryChartTools').getBoundingClientRect();
                return tools.left >= chart.right;
            }));
            assert.equal(await page.evaluate(() => eventHistoryPreview.charts.every(chart =>
                Number.isFinite(chart.options.axisY.minimum) && Number.isFinite(chart.options.axisY.maximum) &&
                chart.options.axisY.minimum < chart.options.axisY.maximum)), true);
            assert.equal(await page.locator('#eventHistoryPreviewFast .canvasjs-chart-toolbar').isVisible(), false);
            await fastTools.getByRole('button', {name: 'Mover FAST'}).click();
            assert.equal(await page.evaluate(() => eventHistoryPreview.charts.every(chart => chart.panEnabled && !chart.zoomEnabled)), true);
            await fastTools.getByRole('button', {name: 'Mover FAST'}).click();
            assert.equal(await page.evaluate(() => eventHistoryPreview.charts.every(chart => chart.zoomEnabled && !chart.panEnabled)), true);
            await page.evaluate(() => setEventHistoryPreviewRange([100, 200]));
            await fastTools.getByRole('button', {name: 'Restablecer zoom de FAST'}).click();
            assert.equal(await page.evaluate(() => eventHistoryPreview.range), null);
            await fastTools.getByRole('button', {name: 'Ampliar FAST'}).click();
            assert.equal(await page.locator('#eventHistoryPreviewFast').evaluate(el => el.parentElement.classList.contains('eventHistoryChartExpanded')), true);
            assert.deepEqual(await page.evaluate(() => {
                const options = eventHistoryPreview.charts.find(chart => chart.options.signalTarget === 'eventHistoryPreviewFast').options;
                return [options.axisX.labelFontSize, options.axisY.labelFontSize, options.axisY2.labelFontSize];
            }), [11,11,11]);
            await fastTools.locator('summary').click();
            assert.notEqual(await fastTools.locator('[name=vmin]').inputValue(), '');
            await fastTools.getByRole('button', {name: 'Aplicar'}).click();
            assert.deepEqual(await page.evaluate(() => eventHistoryPreview.chartLimits.eventHistoryPreviewFast), {});
            await fastTools.locator('summary').click();
            await fastTools.locator('[name=vmin]').fill('100');
            await fastTools.locator('[name=vmax]').fill('250');
            await fastTools.getByRole('button', {name: 'Aplicar'}).click();
            assert.deepEqual(await page.evaluate(() => {
                const axis = eventHistoryPreview.charts.find(chart => chart.options.signalTarget === 'eventHistoryPreviewFast').options.axisY;
                return [axis.minimum, axis.maximum];
            }), [100, 250]);
            await fastTools.locator('summary').click();
            assert.equal(await fastTools.locator('[name=vmin]').inputValue(), '100');
            await fastTools.getByRole('button', {name: 'Automático'}).click();
            assert.deepEqual(await page.evaluate(() => eventHistoryPreview.chartLimits.eventHistoryPreviewFast), {});
            await fastTools.getByRole('button', {name: 'Calcular V mín'}).click();
            assert.notEqual(await fastTools.locator('[name=vmin]').inputValue(), '');
            await fastTools.getByRole('button', {name: 'Alternar S', exact:true}).click();
            assert.equal(await page.evaluate(() => eventHistoryPreview.chartSignals.eventHistoryPreviewFast.has('vs') && eventHistoryPreview.chartSignals.eventHistoryPreviewFast.has('is') &&
                !eventHistoryPreview.signals.has('vs') && !eventHistoryPreview.charts[1].options.data.find(series => series.signalKey === 'vs').visible), true);
            await fastTools.getByRole('button', {name: 'Alternar S', exact:true}).click();
            await fastTools.locator('summary').click();
            await fastTools.getByRole('button', {name: 'Ampliar FAST'}).click();
            await page.evaluate(() => renderEventHistoryPreviewRecords([-10001, -10000, 10000, 60000].map(at => ({at, durationMs: 0,
                state:{subject: 0, previous: 0, current: 1}})), eventHistoryPreview.item.start));
            const times = await recordTable.locator('tbody button').allTextContents();
            assert.deepEqual(times, ['−10,001 s', '−10,000 s', '0,000 s', '+10,000 s', '+1 min 0,000 s']);
            assert.equal(await recordTable.locator('thead th').count(), 3);
            assert.match(await recordTable.locator('tbody tr').nth(2).locator('td').nth(0).textContent(), /\d+\/\d+\/\d+.*\d+:\d+/);
            await recordTable.locator('tbody button').last().click();
            assert.deepEqual(await page.evaluate(() => eventHistoryPreview.range), [59950, 60050]);
            await page.evaluate(() => {eventHistoryPreview.viewMode = 'auto'; eventHistoryPreview.range = null; renderEventHistoryPreview();});
            assert.deepEqual(waveOrder, [101, 201, 102]);
            const merged = await page.evaluate(() => ({events:eventHistoryPreview.events.length, waves:eventHistoryPreview.waves.length,
                gaps:eventHistoryPreview.charts[1].options.data[0].dataPoints.filter(point => point.y === null).length,
                maximum:eventHistoryPreview.charts[0].options.axisX.viewportMaximum}));
            assert.equal(merged.events, 2); assert.equal(merged.waves, 3); assert.ok(merged.gaps > 0); assert.ok(merged.maximum < 15000);
            await page.evaluate(() => {
                window.testWaveSegments = eventHistoryPreview.waveSegments;
                eventHistoryPreview.waveSegments = [];
                renderEventHistoryPreview();
            });
            assert.equal(await page.locator('#eventHistoryPreviewFast').isVisible(), true);
            assert.equal(await page.locator('#eventHistoryPreviewWave').isVisible(), false);
            await page.evaluate(() => {
                eventHistoryPreview.waveSegments = window.testWaveSegments;
                delete window.testWaveSegments;
                renderEventHistoryPreview();
            });
            assert.deepEqual(await page.locator('#eventHistoryPreviewSections button').allTextContents(), ['Inicio','Fin']);
            assert.match(await page.locator('#eventHistoryPreviewSectionStatus').textContent(), /Tramo 1 de 2/);
            await page.evaluate(() => {
                eventHistoryPreview.fastSegments.push({timestamp:eventHistoryPreview.item.start+60000,samples:[{relativeMs:0,vr:220}]});
                renderEventHistoryPreview();
            });
            assert.deepEqual(await page.locator('#eventHistoryPreviewSections button').allTextContents(), ['Inicio','Tramo 2','Fin']);
            await page.evaluate(() => {eventHistoryPreview.fastSegments.pop();renderEventHistoryPreview();});
            await page.getByRole('button', {name:'Fin',exact:true}).click();
            const endRange = await page.evaluate(() => { const section = eventHistoryPreview.sections[1]; return [section.start-50,section.end+50]; });
            assert.deepEqual(await page.evaluate(() => eventHistoryPreview.charts.map(chart =>
                [chart.options.axisX.viewportMinimum,chart.options.axisX.viewportMaximum])), [endRange,endRange]);
            const linked = await page.evaluate(() => {
                const chart = eventHistoryPreview.charts[1];
                chart.options.rangeChanged({trigger:'zoom',axisX:[{viewportMinimum:123,viewportMaximum:456}]});
                return [eventHistoryPreview.charts[0].options.axisX.viewportMinimum,eventHistoryPreview.charts[0].options.axisX.viewportMaximum];
            });
            assert.deepEqual(linked, [123,456]);
            const requestsBeforeSignals = order.length + waveOrder.length;
            await page.locator('#eventHistoryPreviewSignals [aria-label="Fases R"]').click();
            assert.deepEqual(await page.evaluate(() => [...eventHistoryPreview.signals].sort()), ['ir','vr']);
            await page.locator('#eventHistoryPreviewSignals [aria-label="Fases S"]').click();
            assert.deepEqual(await page.evaluate(() => [...eventHistoryPreview.signals].sort()), ['is','vs']);
            await page.evaluate(() => {
                eventHistoryPreview.markers = [
                    {at:0,state:{subject:0,isCurrent:false,previous:0,current:1}},
                    {at:1000,state:{subject:1,isCurrent:false,previous:1,current:2}},
                    {at:2000,state:{subject:1,isCurrent:true,previous:1,current:5}}
                ];
                updateEventHistorySignals();
            });
            const selectedRows = await page.locator('#eventHistoryPreviewRecords tbody tr').allTextContents();
            assert.equal(selectedRows.length, 3);
            assert.ok(selectedRows.every(text => !text.includes('Fase R')));
            await page.locator('#eventHistoryPreviewSignals [aria-label="Fases S"]').click();
            assert.deepEqual(await page.evaluate(() => [...eventHistoryPreview.signals].sort()), ['is','vs']);
            await page.locator('#eventHistoryPreviewSignals [aria-label="Fases T"]').click();
            assert.deepEqual(await page.evaluate(() => [...eventHistoryPreview.signals].sort()), ['it','vt']);
            await page.locator('#eventHistoryPreviewSignals [aria-label="Fases N"]').click();
            assert.deepEqual(await page.evaluate(() => [...eventHistoryPreview.signals].sort()), ['inn','vn']);
            await page.locator('#eventHistoryPreviewSignals [aria-label="Fases R"]').click();
            await page.locator('#eventHistoryPreviewSignals [aria-label="Voltaje S"]').click();
            await page.locator('#eventHistoryPreviewSignals [aria-label="Corriente S"]').click();
            assert.deepEqual(await page.evaluate(() => [...eventHistoryPreview.signals].sort()), ['ir','is','vr','vs']);
            await page.locator('#eventHistoryPreviewSignals [aria-label="Corriente S"]').click();
            assert.deepEqual(await page.evaluate(() => eventHistoryPreview.charts.map(chart => chart.options.data.filter(series => series.visible).map(series => series.signalKey).sort())),
                [['ir','vr','vs'],['ir','vr','vs']]);
            assert.equal(await page.locator('#eventHistoryPreviewSignals [aria-label="Fases S"]').getAttribute('aria-pressed'),'mixed');
            assert.equal(await page.evaluate(() => eventHistoryPreview.charts.every(chart => chart.options.data.find(series => series.signalKey === 'ir').axisYType === 'secondary')), true);
            await page.locator('#eventHistoryPreviewSignals [aria-label="Todas las senales de voltaje"]').click();
            assert.deepEqual(await page.evaluate(() => [...eventHistoryPreview.signals].sort()), ['ir','vn','vr','vs','vt']);
            await page.locator('#eventHistoryPreviewSignals [aria-label="Todas las senales de voltaje"]').click();
            assert.deepEqual(await page.evaluate(() => [...eventHistoryPreview.signals]), ['ir']);
            await page.locator('#eventHistoryPreviewSignals [aria-label="Todas las senales de corriente"]').click();
            assert.deepEqual(await page.evaluate(() => [...eventHistoryPreview.signals].sort()), ['inn','ir','is','it']);
            assert.equal(await page.evaluate(() => eventHistoryPreview.charts.every(chart => chart.options.axisY.title === 'Corriente (A)')), true);
            await page.locator('#eventHistoryPreviewSignals [aria-label="Todas las senales de corriente"]').click();
            assert.equal(await page.evaluate(() => eventHistoryPreview.signals.size), 0);
            assert.match(await page.locator('#eventHistoryPreviewSignalStatus').textContent(), /Sin senales/);
            await page.locator('#eventHistoryPreviewSignals [aria-label="Fases N"]').click();
            assert.deepEqual(await page.evaluate(() => eventHistoryPreview.charts.map(chart => chart.options.data.filter(series => series.visible).map(series => series.signalKey).sort())),
                [['inn','vn'],['inn']]);
            assert.match(await page.locator('#eventHistoryPreviewSignalStatus').textContent(), /solo disponible en FAST/);
            assert.equal(await page.locator('#eventHistoryPreviewSignals [aria-label="Fases RST"]').count(), 0);
            await page.locator('#eventHistoryPreviewSignals [aria-label="Todas las senales de voltaje"]').click();
            await page.locator('#eventHistoryPreviewSignals [aria-label="Todas las senales de corriente"]').click();
            assert.equal(await page.evaluate(() => eventHistoryPreview.signals.size), 8);
            await page.evaluate(() => {
                const chart = eventHistoryPreview.charts[1]; chart.options.legend.itemclick({dataSeries:chart.options.data[0]});
            });
            assert.equal(await page.locator('#eventHistoryPreviewSignals [aria-label="Voltaje R"]').getAttribute('aria-pressed'), 'true');
            assert.equal(await page.evaluate(() => eventHistoryPreview.charts[0].options.data[0].visible && !eventHistoryPreview.charts[1].options.data[0].visible), true);
            await page.locator('#eventHistoryPreviewSignals [aria-label="Todas las senales de voltaje"]').click();
            assert.equal(await page.evaluate(() => Object.keys(eventHistoryPreview.chartSignals).length), 0);
            assert.deepEqual(await page.evaluate(() => [eventHistoryPreview.charts[0].options.axisX.viewportMinimum,eventHistoryPreview.charts[0].options.axisX.viewportMaximum]), [123,456]);
            assert.equal(order.length + waveOrder.length, requestsBeforeSignals);
            const signalLayout = await page.evaluate(() => {
                const bar = document.getElementById('eventHistoryPreviewSignals'), buttons = [...bar.querySelectorAll('button')];
                return {height:bar.getBoundingClientRect().height, rows:new Set(buttons.map(button => Math.round(button.getBoundingClientRect().top))).size,
                    overflow:document.documentElement.scrollWidth>innerWidth};
            });
            assert.ok(signalLayout.height <= 40); assert.equal(signalLayout.rows,1); assert.equal(signalLayout.overflow,false);
            await page.evaluate(() => {document.getElementById('eventHistoryPreviewSignals').scrollLeft=0;});
            await page.screenshot({path:'tmp/event-history-signals-'+width+'.png'});
            await page.locator('#eventHistoryPreviewPan').check();
            assert.equal(await page.evaluate(() => eventHistoryPreview.charts.every(chart => chart.options.panEnabled)), true);
            await page.locator('#eventHistoryPreviewPan').uncheck();
            await page.locator('#eventHistoryPreviewFull').click();
            assert.ok(await page.evaluate(() => eventHistoryPreview.charts[0].options.axisX.viewportMaximum >= 30000));
            const requestsBeforeExpand = order.length + waveOrder.length;
            await page.locator('#eventHistoryPreviewExpand').click();
            await page.waitForFunction(() => document.querySelector('#eventHistoryPreview .modal-fullscreen'));
            const expanded = await page.locator('#eventHistoryPreview .modal-dialog').boundingBox();
            assert.ok(Math.abs(expanded.width-width) <= 1); assert.ok(Math.abs(expanded.height-900) <= 1);
            assert.ok((await page.locator('#eventHistoryPreviewExpand').boundingBox()).x > width-120);
            assert.equal(await page.locator('#eventHistoryPreviewExpand').getAttribute('aria-pressed'),'true');
            await page.screenshot({path:'tmp/event-history-fullscreen-'+width+'.png'});
            await page.keyboard.press('Escape');
            assert.equal(await page.locator('#eventHistoryPreviewExpand').getAttribute('aria-pressed'),'false');
            assert.equal(await page.locator('#eventHistoryPreview').isVisible(),true);
            assert.equal(order.length + waveOrder.length,requestsBeforeExpand);
            assert.equal(await page.evaluate(() => showAppPage.current), 'eventHistory');
            await page.screenshot({path: 'tmp/event-history-preview-' + width + '.png', fullPage: true});
            await page.locator('#eventHistoryPreview .btn-close').click();
            await page.locator('#eventHistoryPreview').waitFor({state: 'hidden'});
            assert.equal(await page.evaluate(() => eventHistoryPreview.event), null);
            await page.locator('#eventHistoryRows td:nth-child(4) button').click();
            await page.waitForFunction(() => !eventHistoryPreview.loading && eventHistoryPreview.event?.id === 2 && eventHistoryPreview.charts.length === 2);
            assert.equal(await page.isVisible('#incidentScope'),false);
            await page.evaluate(()=>{
                const item = eventHistoryPreview.item, mid = item.start+15000;
                window.savedHistoryIntervals = eventHistory.result.intervals;
                eventHistory.result.intervals = [
                    {...item,key:'low',state:2,end:mid,ids:[1],endKnown:true},
                    {...item,key:'loss',previous:2,start:mid,ids:[2]},
                    {...item,key:'pulse',point:3,current:true,lane:'0:A',start:mid-500,end:mid-400,ids:[1]}
                ];
                openEventHistoryPreview('low');
            });
            await page.waitForFunction(()=>!eventHistoryPreview.loading && eventHistoryPreview.events.length===2);
            assert.ok(await page.isChecked('#scopeIncident'));
            await page.click('label[for=scopeState]');
            await page.waitForFunction(()=>!eventHistoryPreview.loading && eventHistoryPreview.events.length===1);
            assert.equal(await page.evaluate(()=>eventHistoryPreview.item.end-eventHistoryPreview.item.start),15000);
            await page.selectOption('#previewListMode','full');
            assert.match(await page.innerText('#eventHistoryPreviewRecords'),/Sobrecorriente/);
            await page.selectOption('#previewListMode','compact');
            assert.match(await page.innerText('#previewMatrix'),/Picos de corriente: 1/);
            await page.click('label[for=scopeIncident]');
            await page.waitForFunction(()=>!eventHistoryPreview.loading && eventHistoryPreview.events.length===2);
            await page.evaluate(()=>{eventHistory.result.intervals=window.savedHistoryIntervals;});
            await page.locator('#eventHistoryPreview .btn-close').click();
            await page.locator('#eventHistoryPreview').waitFor({state: 'hidden'});
            assert.equal(peak, 1);
            const periods = await page.evaluate(() => {
                const original = loadEventHistory; let calls = 0;
                loadEventHistory = () => { ++calls; };
                applyEventHistoryPreset('today');
                const today = document.getElementById('eventHistoryFrom').value, end = document.getElementById('eventHistoryTo').value;
                moveEventHistoryPeriod(-1); const previous = document.getElementById('eventHistoryFrom').value;
                moveEventHistoryPeriod(1); const next = document.getElementById('eventHistoryFrom').value;
                moveEventHistoryPeriod(-1); moveEventHistoryPeriod(0); const current = document.getElementById('eventHistoryFrom').value;
                applyEventHistoryPreset('thisWeek'); loadEventHistory = original;
                return {today, end, previous, next, current, calls};
            });
            assert.ok(periods.end.endsWith('23:59:59')); assert.ok(periods.today.endsWith('00:00'));
            assert.notEqual(periods.today, periods.previous); assert.equal(periods.today, periods.next); assert.equal(periods.today, periods.current);
            assert.equal(periods.calls, 6);
            await page.selectOption('#eventHistoryLane', '1:V');
            assert.match(await page.locator('#eventHistoryRows').textContent(), /No hay eventos/);
            await page.selectOption('#eventHistoryLane', 'all');
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
            await page.screenshot({path: 'tmp/event-history-' + width + '.png', fullPage: true});
            // Mantiene la respuesta pendiente hasta que se pulse Detener, incluso con animaciones en movil.
            let release;
            stopPending = new Promise(resolve => { release = resolve; });
            await page.locator('#eventHistoryLoad').click();
            await page.waitForFunction(() => eventHistory.controller !== null);
            await page.locator('#eventHistoryStop').click();
            stopPending = null;
            release();
            await page.waitForFunction(() => !eventHistory.controller);
            assert.match(await page.locator('#eventHistoryStatus').textContent(), /detenido/);
            await new Promise(resolve => setTimeout(resolve, 400));
            await page.locator('#eventHistoryLoad').click();
            await page.waitForFunction(() => !eventHistory.controller && eventHistory.captures.length === 2);
            assert.ok(diagnostics.some(message => message.includes('FAST pendientes')));
            assert.ok(diagnostics.some(message => message.includes('HTTP del medidor')), 'la consola registra los estados y tiempos HTTP');
            assert.ok(diagnostics.some(message => message.includes('Fin')), 'la consola resume la carga');
            await page.locator('#lineSummary-tab').click();
            await page.locator('#lineDetails table').first().waitFor();
            assert.equal(await page.locator('#lineSummary details').count(),0);
            assert.ok(await page.locator('#lineTotals .lineBarsWeb').count()>=2);
            const reportRequests=[];
            // Ignora solo el sondeo periodico del pie de la pagina principal.
            const trackReport=request=>{
                if (request.url()!=="http://app.test/status" || request.frame()!==page.mainFrame()) reportRequests.push(request.url());
            };
            page.context().on('request',trackReport);
            await page.click('#phaseAnalysis-tab');
            // Comprueba las referencias de las cuatro entradas, incluso con colores personalizados.
            assert.ok(await page.evaluate(()=>{
                const current=appAppearance;
                const matches=()=>[..."RSTN"].every(phase=>{
                    const heading=document.querySelector('#phasePlots h3[data-line-phase="'+phase+'"]');
                    const label=document.querySelector('#phaseSelection label[data-line-phase="'+phase+'"]');
                    return heading && label && [heading,label].every(el=>
                        getComputedStyle(el).getPropertyValue("--entry").trim()===appAppearance[phase]);
                });
                const initial=matches();
                appAppearance={R:"#b12f76",S:"#247e35",T:"#ab5c46",N:"#ffffff",opacity:10};
                refreshAppAppearance();
                const custom=matches();
                appAppearance=current;
                refreshAppAppearance();
                return initial && custom;
            }));
            await page.uncheck('#phaseSelection [value="3"]');
            assert.equal(await page.locator('#phasePlots h3').count(),3);
            assert.ok(await page.evaluate(()=>{
                const [a,b]=document.querySelectorAll("#phasePlots .linePair section");
                return a.offsetTop===b.offsetTop && a.offsetLeft<b.offsetLeft && document.documentElement.scrollWidth<=innerWidth;
            }));
            await page.screenshot({path:'tmp/phase-web-'+width+'.png',fullPage:true});
            await page.click('#lineSummary-tab');
            assert.ok(await page.evaluate(()=>{
                const tabs=[...document.querySelectorAll("#eventHistory .eventHistoryViewer > .nav-tabs button")];
                return tabs.length===4 && tabs.every(t=>t.offsetTop===tabs[0].offsetTop);
            }));
            assert.equal(await page.locator(".linePdf svg").count(),5);
            for (const section of ["summary","distribution","phases","records"]) {
                await page.evaluate(key=>document.querySelector('[data-line-section="'+key+'"]').click(),section);
                for (const key of ["summary","distribution","phases","records"])
                    assert.equal(await page.isChecked('#lineOptions [name='+key+']'),key===section);
                await page.click('#lineReport [type=button]');
            }
            const balancePopup = page.waitForEvent('popup');
            await page.locator('#lineReportOpen').click();
            assert.equal(await page.inputValue('#lineReport [name=unit]'),'auto');
            const neutral='#lineOptions [name=ids][value="3"]';
            assert.ok(await page.isDisabled(neutral));
            assert.equal(await page.isChecked(neutral),false);
            await page.check('#lineReport [value=custom]');
            await page.check(neutral);
            await page.check('#lineReport [value=view]');
            assert.equal(await page.isChecked(neutral),false);
            await page.locator('#lineReport [type=submit]').click();
            const balance = await balancePopup;
            await balance.waitForURL(/report\.html\?id=\d+/);
            await balance.waitForSelector('article footer');
            page.context().off('request',trackReport);
            assert.deepEqual(reportRequests.filter(url=>url.startsWith("http://app.test/")),[]);
            const sheetCount=await balance.locator('article').count();
            const phaseInk=await page.evaluate(()=>appAppearance.R);
            await page.evaluate(()=>{appAppearance.R="#fac300";refreshAppAppearance();});
            await balance.reload();
            await balance.waitForSelector('article footer');
            assert.equal(await balance.locator('article').count(),sheetCount);
            assert.equal(await balance.locator("h2.phaseHeading").first().evaluate(el=>el.style.getPropertyValue("--report-ink").trim()),phaseInk);
            await page.evaluate(ink=>{appAppearance.R=ink;refreshAppAppearance();},phaseInk);
            assert.match(await balance.innerText('body'),/Análisis por fase/);
            assert.ok(await balance.locator('.linePair img').count()>=2);
            assert.equal(await balance.locator('img.lineTimeline').count(),1);
            assert.ok(await balance.locator('img.lineBars').count()>0);
            await balance.evaluate(()=>Promise.all([...document.images].map(img=>img.decode())));
            await balance.locator('#zoom').selectOption('1');
            await balance.locator('article').first().screenshot({path:'tmp/line-balance-'+width+'.png'});
            assert.ok(await balance.evaluate(()=>[...document.querySelectorAll('article')].every(p=>p.scrollHeight<=p.clientHeight+1)));
            await balance.close();
            await page.locator('#lineReportOpen').click();
            assert.ok(await page.isChecked('#lineReport [name=timeline]'));
            await page.locator('#lineReport [type=button]').click();
            if (width===1280) {
                await page.evaluate(()=>{
                    const from=new Date(2025,0,1).getTime(),to=new Date(2026,0,1).getTime();
                    const items=Array.from({length:65},(_,i)=>({subject:4,lane:"4:V",state:3,start:from+i*86400000,
                        end:from+i*86400000+5000,startKnown:true,endKnown:true,ids:[i]}));
                    renderLineBalance(items,from,to);
                });
                await page.locator('#lineReportOpen').click();
                assert.match(await page.innerText('#lineReportInfo'),/12 intervalos por mes/);
                assert.ok(await page.isDisabled('#lineReport [name=unit]'));
                await page.check('#lineReport [value=custom]');
                await page.selectOption('#lineReport [name=unit]','hour');
                assert.ok(await page.isDisabled('#lineReport [type=submit]'));
                await page.selectOption('#lineReport [name=unit]','week');
                await page.uncheck('#lineReport [name=phases]');
                await page.check('#lineReport [name=types][value=outage]');
                await page.check('#lineReport [name=subjects][value="4"]');
                await page.check('#lineReport [name=entries][value="4"]');
                const annualPopup=page.waitForEvent('popup');
                await page.locator('#lineReport [type=submit]').click();
                const annual=await annualPopup;
                await annual.waitForURL(/report\.html\?id=\d+/);
                await annual.waitForSelector('article footer');
                assert.equal(await annual.locator('.lineBars').count(),6);
                assert.equal(await annual.locator('.linePair').count(),1);
                assert.equal(await annual.locator('.lineRecords td:first-child').count(),65);
                await annual.emulateMedia({media:'print'});
                assert.deepEqual(await annual.evaluate(()=>[...document.querySelectorAll('article')].filter(p=>p.scrollHeight>p.clientHeight+1)
                    .map(p=>[p.querySelector('header span').textContent,p.scrollHeight,p.clientHeight,p.querySelector('table')?.className])),[]);
                await annual.close();
                await page.locator('#lineReportOpen').click();
                await page.check('#lineReport [value=custom]');
                assert.equal(await page.isChecked('#lineReport [name=phases]'),false);
                await page.locator('#lineReport [type=button]').click();
            }
            await page.locator('#eventHistoryEvents-tab').click();
            await page.locator('#eventHistoryRows td:nth-child(4) button').click();
            await page.waitForFunction(() => eventHistoryPreview.event?.id === 2);
            await page.locator('#eventHistoryPreviewDetails').click();
            await page.waitForFunction(() => gridEventsViewer.selectedId === 2);
            assert.equal(await page.locator('#pageTitle').textContent(), 'Eventos');
            await page.evaluate(()=>showAppPage('reports'));
            const library = page.frameLocator('#reports iframe');
            await library.locator('.row a').filter({hasText:'Informe de eventos'}).first().click();
            const sheet = library.locator('article').first();
            await sheet.waitFor();
            const bounds = await sheet.evaluate(el=>{
                const rect = el.getBoundingClientRect();
                return [rect.width,rect.height,rect.bottom,innerWidth,innerHeight];
            });
            assert.ok(bounds[0]>180 && bounds[2]<=bounds[4]+1 && bounds[0]<=bounds[3],JSON.stringify(bounds));
            await library.locator('#zoom').selectOption('1');
            assert.ok(Math.abs((await sheet.boundingBox()).width-794)<2);
            await library.locator('#zoom').selectOption('fit');
            await page.emulateMedia({media:'print'});
            assert.ok(Math.abs((await sheet.boundingBox()).height-1123)<2);
            await page.emulateMedia({media:'screen'});
            await page.screenshot({path:'tmp/reports-'+width+'.png'});
            const plot = library.locator('img[src^="data:image/webp"]').first();
            await plot.waitFor();
            assert.equal(await plot.evaluate(img=>img.naturalWidth),1200);
            if (width===1280) {
                await library.locator('#zoom').selectOption('1.5');
                await plot.screenshot({path:'tmp/report-plot.png'});
            }
            assert.deepEqual(errors, []);
            await page.close();
            console.log('PASS Historial web ' + width + ': progresivo, secuencial, cancelable y estadisticas sin nuevas descargas.');
        }
    } finally { await browser.close(); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
