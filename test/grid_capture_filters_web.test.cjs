const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {codec, gridFixture} = require('./grid_fixture.cjs');
const runtime = path.join(process.env.USERPROFILE,'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules');
const {chromium} = require(require.resolve('playwright',{paths:[process.cwd(),runtime]}));
const now = Math.floor(Date.now()/1000)*1000;

// Adapta el fixture a id/time y conserva sus transiciones secundarias con CRC valido.
function fixture(id,time) {
    const bytes=gridFixture(), view=new DataView(bytes.buffer);
    view.setUint32(1,id,true); view.setUint32(5,time/1000,true); view.setUint16(9,0,true);
    view.setUint8(13,32); view.setUint16(28,codec.gridCrc16(bytes,0,28),true);
    for (const page of [1,2]) { const at=page*2048;view.setUint32(at,id,true);view.setUint16(at+8,codec.gridCrc16(bytes,at,170,at+8),true); }
    return Buffer.from(bytes);
}

// Extiende el fixture v4 a v5 con dos WaveRefs por página y CRC actualizados.
function fixtureV5(id,time) {
    const bytes=fixture(id,time), view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength), epoch=1n;
    view.setUint8(0,5); view.setUint16(28,codec.gridCrc16(bytes,0,28),true);
    for(const [page,at] of [[0,266],[1,2048+170],[2,4096+170]]) {
        view.setBigUint64(at,epoch,true);
        view.setUint32(at+8,300+page*2,true); view.setUint16(at+12,2048,true);
        view.setUint32(at+14,301+page*2,true); view.setUint16(at+18,0x8000|2050,true);
        if(page)view.setUint16(page*2048+8,codec.gridCrc16(bytes,page*2048,190,page*2048+8),true);
    }
    view.setUint16(286,codec.gridCrc16(bytes,30,256),true);
    return bytes;
}

// Corrompe únicamente el CRC raíz para asegurar que el inspector aún muestre los bytes.
function fixtureBadHeader(id,time) {
    const bytes=fixture(id,time); bytes[28]^=1; return bytes;
}

// Verifica controles, fechas, transiciones secundarias y persistencia sin consultar la placa; sin parametros.
async function run() {
    const browser=await chromium.launch({headless:true,channel:'msedge'});
    try {
        for (const width of [1280,390,320]) {
            const page=await browser.newPage({viewport:{width,height:900}}), errors=[];
            let downloads=0,active=0,peak=0;
            page.on('pageerror',error=>errors.push(error.message));
            await page.route('http://captures.test/**',async route=>{
                const url=new URL(route.request().url());
                if(url.pathname==='/capture-cache')return route.fulfill({json:{ready:true,deviceId:'001122334455',fastEpoch:'0000000000000001',waveEpoch:'0000000000000001'}});
                if(url.pathname==='/grid-events')return route.fulfill({json:{eventCount:2,oldestId:1,newestId:2}});
                if(url.pathname==='/grid-events/list')return route.fulfill({json:{events:[{i:2,t:now,y:'R',k:3},{i:1,t:now-86400000,y:'R',k:3}]}});
                if(url.pathname==='/grid-events/data') {
                    const id=Number(url.searchParams.get('eventId')); ++downloads; ++active;peak=Math.max(peak,active);
                    await new Promise(resolve=>setTimeout(resolve,70));--active;
                    const body=id===77?fixtureV5(id,now):id===78?fixtureBadHeader(id,now):fixture(id,now-(id===1?86400000:0));
                    return route.fulfill({body,contentType:'application/octet-stream',headers:{'X-Capture-Identity':'001122334455:0000000000000001'}});
                }
                const file=path.join(process.cwd(),'data',url.pathname==='/'?'index.html':url.pathname.slice(1));
                if(!fs.existsSync(file))return route.fulfill({status:404,body:''});
                return route.fulfill({body:fs.readFileSync(file),contentType:{'.html':'text/html','.js':'application/javascript','.css':'text/css'}[path.extname(file)]||'application/octet-stream'});
            });
            await page.goto('http://captures.test/#gridEvents');
            await page.waitForFunction(()=>!gridEventsViewer.loading && gridEventsViewer.events.length===2);
            assert.equal(await page.evaluate(()=>document.getElementById('materialIconSprite').parentElement===document.body),true,'sprite Material fuera de paneles ocultables');
            assert.deepEqual(await page.locator('[aria-label="Opciones de las gráficas"] svg').evaluate(icon=>({width:icon.getBoundingClientRect().width,height:icon.getBoundingClientRect().height,hasPath:document.querySelector(icon.querySelector('use').getAttribute('href')+' path')!==null})),{width:24,height:24,hasPath:true},'iconos Material visibles y con tamaño normal');
            assert.deepEqual(await page.evaluate(()=>{
                const types=gridCaptureFilters.types, phases=gridCaptureFilters.phases;
                gridCaptureFilters.types=new Set(['dip']); gridCaptureFilters.phases=new Set([0]);
                const matching=gridCaptureIndexMatches({y:'R',p:'?',s:'?',k:1,t:1000},0,2000);
                const wrongPhase=gridCaptureIndexMatches({y:'S',p:'?',s:'?',k:1,t:1000},0,2000);
                const wrongType=gridCaptureIndexMatches({y:'R',p:'?',s:'?',k:3,t:1000},0,2000);
                const reboot=gridCaptureIndexMatches({y:'G',p:'?',s:'N',t:1000,b:1},0,2000);
                gridCaptureFilters.types=types; gridCaptureFilters.phases=phases;
                return {matching,wrongPhase,wrongType,reboot};
            }),{matching:true,wrongPhase:false,wrongType:false,reboot:false});
            assert.equal(await page.locator('#gridEventsList button').count(),2);
            assert.equal(await page.locator('#gridCapturePreset option[value="all"]').textContent(),'Todo');
            await page.selectOption('#gridCapturePreset','today');
            await page.waitForFunction(()=>document.querySelectorAll('#gridEventsList button').length===1);
            if (width < 1100) await page.locator('[data-grid-filter="gridCaptureTypes"]').click();
            await page.locator('#gridCaptureTypes [data-capture-key=all]').click();
            await page.locator('#gridCaptureTypes [data-capture-key=outage]').click();
            if (width >= 768 && width < 1100) await page.locator('[data-grid-filter="gridCapturePhases"]').click();
            await page.locator('#gridCapturePhases [data-capture-key=all]').click();
            await page.locator('#gridCapturePhases [data-capture-key="1"]').click();
            await page.waitForFunction(()=>document.querySelector('#gridCaptureFilterStatus').textContent.startsWith('1 de 2'));
            assert.equal(await page.locator('#gridEventsList button').count(),1,'corte secundario de S, no disparador de R');
            assert.match(await page.locator('#gridEventsList button strong').textContent(), /Fase S.*Corte/);
            assert.equal(await page.evaluate(()=>document.querySelector('.gridEventSide').contains(document.getElementById('gridEventContextDetails'))),true);
            await page.locator('[aria-label="Opciones de las gráficas"]').click();
            if (width < 1100) await page.locator('.gridChartOptionsFloating').waitFor({state:'visible'});
            if (width < 1100) {
                const menuBounds=await page.evaluate(()=>{
                const menu=document.querySelector('.gridChartOptions'), box=menu.getBoundingClientRect();
                    return {inside:menu.parentElement===document.body && box.left>=0 && box.right<=innerWidth && box.top>=0 && box.bottom<=innerHeight,rect:{left:box.left,right:box.right,top:box.top,bottom:box.bottom},viewport:{width:innerWidth,height:innerHeight},parent:menu.parentElement.tagName,position:getComputedStyle(menu).position};
                });
                assert.equal(menuBounds.inside,true,'menú de gráficas visible y sin recortes en móvil: '+JSON.stringify(menuBounds));
            }
            await page.locator('#gridEventDebugEnabled').check();
            await page.locator('#gridEventsList .gridCaptureInspectButton').click();
            await page.locator('#gridEventDebugPageContent').getByText('Snapshot de medición').waitFor();
            assert.match(await page.locator('#gridEventDebugSummary').textContent(),/Formato v4.*3 páginas/);
            assert.match(await page.locator('#gridEventDebugPageContent').textContent(),/Umbral de baja tensión R.*1900.*6C 07/);
            assert.match(await page.locator('#gridEventDebugPageContent').textContent(),/Frecuencia/);
            assert.equal(await page.locator('#gridEventDebugPageContent details').count(),2,'muestras y volcado completo quedan desplegables');
            const downloadsAfterInspector=downloads;
            await page.locator('#gridEventDebugModal [data-bs-dismiss="modal"]').click();
            await page.locator('#gridEventDebugModal').waitFor({state:'hidden'});
            await page.locator('#gridEventsList .gridCaptureInspectButton').click();
            await page.locator('#gridEventDebugPageContent').getByText('Snapshot de medición').waitFor();
            assert.equal(downloads,downloadsAfterInspector,'el inspector reutiliza la captura en caché al reabrirla');
            assert.equal(await page.locator('#gridEventDebugModal').isVisible(),true);
            assert.notEqual(await page.locator('#gridEventDebugModal .modal-content').evaluate(el=>getComputedStyle(el).backgroundColor),'rgba(0, 0, 0, 0)');
            if(width===390) { await page.waitForTimeout(250); await page.screenshot({path:'tmp/grid-debug-modal-390.png'}); }
            await page.locator('#gridEventDebugModal [data-bs-dismiss="modal"]').click();
            await page.locator('#gridEventDebugModal').waitFor({state:'hidden'});
            await page.locator('[aria-label="Opciones de las gráficas"]').click();
            await page.locator('#gridEventDebugEnabled').uncheck();
            await page.locator('[aria-label="Opciones de las gráficas"]').click();
            if (width >= 1100) {
                assert.equal(await page.locator('.gridPanelDivider').count(),2);
                assert.equal(await page.evaluate(()=>getComputedStyle(document.querySelector('.gridEventSide')).overflowY),'auto');
                const divider = await page.locator('[data-panel="captures"]').boundingBox();
                const oldWidth = (await page.locator('.gridEventsCaptures').boundingBox()).width;
                await page.mouse.move(divider.x+divider.width/2,divider.y+30); await page.mouse.down();
                await page.mouse.move(divider.x+divider.width/2+40,divider.y+30,{steps:5}); await page.mouse.up();
                assert.ok((await page.locator('.gridEventsCaptures').boundingBox()).width>oldWidth+20,'se puede ajustar el ancho');
                await page.locator('[data-panel="captures"] button').click();
                assert.equal(await page.locator('.gridEventsCaptures').isVisible(),false);
                await page.locator('[data-panel="captures"] button').click();
                await page.locator('[data-panel="details"] button').click();
                assert.equal(await page.evaluate(()=>document.documentElement.scrollHeight<=innerHeight),true,'sin scroll general en escritorio');
                assert.equal(await page.locator('.gridEventSide').isVisible(),false);
                await page.locator('[data-panel="details"] button').click();
            } else {
                assert.equal(await page.evaluate(()=>getComputedStyle(document.querySelector('.gridCapturePeriod')).flexWrap),'nowrap');
                assert.equal(await page.evaluate(()=>document.getElementById('gridEventChartPanel').contains(document.getElementById('gridChartViewTools'))),true);
                if (width < 768) {
                    assert.equal(await page.evaluate(()=>{const bar=document.querySelector('.gridCapturePeriod'); return bar.scrollWidth<=bar.clientWidth;}),true,'fechas sin desplazamiento');
                    assert.equal(await page.evaluate(()=>{const bar=document.querySelector('.gridCapturePeriod'), elements=[...bar.querySelectorAll('select,label,.btn-group')].map(e=>e.getBoundingClientRect()); return elements.every((box,i)=>!i || box.left>=elements[i-1].right-1);}),true,'fechas sin superposiciones');
                    assert.equal(await page.evaluate(()=>{const phases=document.querySelector('#gridCapturePhases').getBoundingClientRect(), types=document.querySelector('[data-grid-filter="gridCaptureTypes"]').getBoundingClientRect(); return Math.abs(phases.top-types.top)<2 && phases.right<=types.left+1;}),true,'filtros de fase y tipo en una fila');
                    assert.equal(await page.evaluate(()=>document.querySelector('#gridEventVoltageChart').getBoundingClientRect().height<100),true,'estado vacio compacto');
                    assert.equal(await page.evaluate(()=>{const bar=document.getElementById('gridChartViewTools'); return bar.scrollWidth<=bar.clientWidth;}),true,'controles sin desplazamiento');
                    await page.locator('[data-grid-filter="gridCaptureTypes"]').click();
                    assert.equal(await page.evaluate(()=>{const menu=document.querySelector('#gridCaptureTypes'), box=menu.getBoundingClientRect(); return box.left>=0 && box.right<=innerWidth;}),true,'menu de eventos dentro de pantalla');
                    await page.locator('[data-grid-filter="gridCaptureTypes"]').click();
                }
            }
            await page.locator('#gridEventsList button').first().click();
            await page.waitForFunction(()=>gridEventsViewer.voltageChart && gridEventsViewer.voltageChart.options.data.length >= 7);
            const heading = page.locator('#gridEventHeading');
            assert.match(await heading.textContent(), /#2 .*\d+:\d+/);
            assert.equal(await page.evaluate(() => {
                const item = document.querySelector('#gridEventsList .active');
                const header = document.querySelector('#gridEventHeading').getBoundingClientRect();
                const button = document.querySelector('#gridEventVoltageToggle').getBoundingClientRect();
                return getComputedStyle(item).color === getComputedStyle(item.querySelector('.gridEventListMeta')).color && header.bottom <= button.top;
            }), true, 'texto activo legible y fecha arriba de los controles');
            assert.deepEqual(await page.evaluate(()=>gridRecordFocusRange({offsetMs:1000,previousDurationMs:3600000},0,5000)),{minimum:875,maximum:1125});
            assert.deepEqual(await page.evaluate(()=>gridRecordFocusRange({offsetMs:20},0,5000)),{minimum:0,maximum:250});
            assert.equal(await page.evaluate(()=>gridEventsViewer.voltageChart.options.data.filter(s=>s.signalUnit==='A').every(s=>s.axisYType==='secondary' && s.visible===true)),true);
            await page.locator('#gridEventCurrentToggle').click();
            assert.equal(await page.evaluate(()=>gridEventsViewer.voltageChart.options.data.filter(s=>s.signalUnit==='A').every(s=>s.visible===false)),true);
            assert.equal(await page.evaluate(()=>gridEventsViewer.voltageChart.options.data.filter(s=>s.signalUnit==='V').every(s=>s.visible===true)),true);
            if (width < 768) assert.equal(await page.evaluate(()=>gridEventsViewer.voltageChart.options.axisX.title==='Tiempo (ms)' && gridEventsViewer.voltageChart.options.axisY.title==='' && gridEventsViewer.voltageChart.options.legend.fontSize===10),true,'ejes y leyenda compactos');
            await page.locator('#gridEventCurrentToggle').click();
            await page.locator('#gridEventVoltageToggle').click();
            await page.locator('[aria-label="Opciones de las gráficas"]').click();
            if (width < 1100) await page.locator('.gridChartOptionsFloating').waitFor({state:'visible'});
            await page.locator('#gridEventMarkers').waitFor({state:'visible'});
            if (width < 1100) assert.equal(await page.evaluate(()=>{
                const menu=document.querySelector('.gridChartOptions'), box=menu.getBoundingClientRect(), style=getComputedStyle(menu);
                return {inside:box.left>=0 && box.right<=innerWidth && box.top>=0 && box.bottom<=innerHeight,rect:{left:box.left,right:box.right,top:box.top,bottom:box.bottom},position:style.position};
            }).then(info=>info.inside),true,'menú se mantiene visible al abrirse junto a la gráfica');
            await page.locator('#gridEventMarkers').uncheck();
            assert.equal(await page.evaluate(()=>gridEventsViewer.showMarkers),false);
            await page.locator('[aria-label="Opciones de las gráficas"]').click();
            await page.locator('#gridEventExpand').click();
            assert.equal(await page.locator('#gridEventExpand').getAttribute('aria-pressed'),'true');
            await page.locator('[aria-label="Opciones de las gráficas"]').click();
            await page.locator('#gridEventLinkViews').waitFor({state:'visible'});
            await page.locator('[aria-label="Opciones de las gráficas"]').click();
            await page.keyboard.press('Escape');
            assert.equal(await page.locator('#gridEventExpand').getAttribute('aria-pressed'),'false');
            assert.equal(peak,1);
            const before=downloads;
            await page.reload();
            await page.waitForFunction(()=>!gridEventsViewer.loading && document.querySelector('#gridCaptureFilterStatus').textContent.startsWith('1 de 2'));
            assert.equal(await page.locator('#gridCapturePreset').inputValue(),'today');
            assert.equal(await page.locator('#gridCapturePhases [data-capture-key="1"]').getAttribute('aria-pressed'),'true');
            assert.equal(await page.locator('#gridEventVoltageToggle').getAttribute('aria-pressed'),'false');
            assert.equal(downloads,before,'reutiliza captura persistida');
            assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
            await page.screenshot({path:'tmp/capture-filters-'+width+'.png',fullPage:true});
            if(width===1280) {
                await page.evaluate(timestamp=>openGridEventInspector({i:77,t:timestamp}),now);
                await page.waitForFunction(()=>document.querySelector('#gridEventDebugStatus').textContent!=='Leyendo captura…');
                assert.match(await page.locator('#gridEventDebugStatus').textContent(),/CRC verificados/,await page.locator('#gridEventDebugStatus').textContent());
                await page.getByRole('button',{name:'Página 1'}).click();
                await page.locator('#gridEventDebugPageContent').getByText('Referencias Wave v5').waitFor();
                assert.match(await page.locator('#gridEventDebugSummary').textContent(),/Formato v5.*6 referencias Wave/);
                assert.match(await page.locator('#gridEventDebugPageContent').textContent(),/continuación/);
                await page.locator('#gridEventDebugModal [data-bs-dismiss="modal"]').click();
                await page.locator('#gridEventDebugModal').waitFor({state:'hidden'});
                await page.evaluate(timestamp=>openGridEventInspector({i:78,t:timestamp}),now);
                await page.waitForFunction(()=>document.querySelector('#gridEventDebugStatus').textContent!=='Leyendo captura…');
                assert.match(await page.locator('#gridEventDebugStatus').textContent(),/Captura parcial/,await page.locator('#gridEventDebugStatus').textContent());
                assert.match(await page.locator('#gridEventDebugPageContent').textContent(),/CRC cabecera: inválido/);
                assert.match(await page.locator('#gridEventDebugPageContent').textContent(),/Configuración capturada/);
                await page.locator('#gridEventDebugModal [data-bs-dismiss="modal"]').click();
                await page.locator('#gridEventDebugModal').waitFor({state:'hidden'});
            }
            assert.deepEqual(errors,[]); await page.close();
            console.log('PASS filtros de capturas '+width+': fechas, secundarios, cache, secuencia y persistencia');
        }
    } finally { await browser.close(); }
}
run().catch(error=>{console.error(error);process.exitCode=1;});
