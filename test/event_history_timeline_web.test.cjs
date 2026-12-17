const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {codec,gridFixture} = require('./grid_fixture.cjs');
const runtime = path.join(process.env.USERPROFILE,'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules');
const {chromium} = require(require.resolve('playwright',{paths:[process.cwd(),runtime]}));
const start = Math.floor(Date.now()/1000)*1000-60000;

// Construye un DIP binario con CRC; id/at fijan captura y fecha, conservando muestras validas del fixture.
function dipFixture(id,at) {
    const bytes = gridFixture(), view = new DataView(bytes.buffer);
    view.setUint32(1,id,true);view.setUint32(5,at/1000,true);view.setUint16(9,0,true);
    view.setUint16(11,512|1<<10,true);view.setUint8(13,32);view.setUint32(14,7,true);
    view.setUint16(28,codec.gridCrc16(bytes,0,28),true);
    for(const page of [1,2]){const offset=page*2048;view.setUint32(offset,id,true);view.setUint8(offset+7,0);view.setUint16(offset+8,codec.gridCrc16(bytes,offset,170,offset+8),true);}
    return Buffer.from(bytes);
}



// Comprueba flechas cercanas, resize y apertura desde ID; no recibe parametros ni consulta el medidor.
async function run() {
    const browser = await chromium.launch({headless:true,channel:'msedge'});
    try {
        const page = await browser.newPage({viewport:{width:1280,height:900}}), errors=[];
        let downloads = 0, batches = 0;
        page.on('pageerror',error=>errors.push(error.message));
        await page.route('http://timeline.test/**',route=>{
            const url=new URL(route.request().url());
            if(url.pathname==='/grid-events')return route.fulfill({json:{eventCount:3,oldestId:43,newestId:45}});
            if(url.pathname==='/grid-events/list')return route.fulfill({json:{events:[43,44,45].map(id=>({i:id,t:start+(id-43)*1000,a:start+(id-43)*1000-70,y:'R',p:'N',s:'N',v:[23000,22000],k:1,l:false}))}});
            if(url.pathname==='/capture-cache')return route.fulfill({json:{ready:true,deviceId:'001122334455',fastEpoch:'0000000000000001',waveEpoch:'0000000000000002'}});
            if(url.pathname==='/grid-events/stream'){
                const full=url.searchParams.has('from');
                const parts=[45,44,43].map(id=>dipFixture(id,start+(id-43)*1000).subarray(0,full?6144:30));
                if(full) ++batches;
                return route.fulfill({headers:{'X-Capture-Identity':'001122334455:0000000000000001'},body:Buffer.concat([...parts,Buffer.of(0)]),contentType:'application/octet-stream'});
            }
            if(url.pathname==='/grid-events/data'){++downloads;const id=Number(url.searchParams.get('eventId'));return route.fulfill({body:dipFixture(id,start+(id-43)*1000),contentType:'application/octet-stream'});}
            if(url.pathname==='/wave-events')return route.fulfill({json:{captures:[]}});
            const file=path.join(process.cwd(),'data',url.pathname==='/'?'index.html':url.pathname.slice(1));
            if(!fs.existsSync(file))return route.fulfill({status:404,body:''});
            return route.fulfill({body:fs.readFileSync(file),contentType:{'.html':'text/html','.js':'application/javascript','.css':'text/css'}[path.extname(file)]||'application/octet-stream'});
        });
        await page.goto('http://timeline.test/#eventHistory');
        await page.waitForFunction(()=>eventHistory.loaded&&!eventHistory.controller&&eventHistory.captures.length===3);
        assert.equal(batches,1);
        await page.evaluate(()=>loadEventHistory());
        assert.equal(batches,1,'segunda consulta reutiliza FAST de IndexedDB');
        await page.click('#historyNoCache');
        await page.evaluate(()=>loadEventHistory());
        assert.equal(batches,2);
        assert.match(await page.innerText('#historyTimes'),/Catálogo: .*FAST: .*Total:/);
        await page.click('[data-bs-target="#historyLog"]');
        await page.waitForSelector('#historyLog.show');
        assert.match(await page.innerText('#historyLogText'),/FAST #43 a #45 · Fin/);
        await page.click('#historyLog .btn-close');
        await page.waitForSelector('#historyLog',{state:'hidden'});
        await page.click('#historyNoCache');
        await page.evaluate(()=>loadEventHistory());
        assert.equal(batches,2);
        assert.equal(await page.locator('#lineSummary-tab').getAttribute('aria-selected'), 'true');
        assert.equal(await page.locator('#eventHistoryLane').inputValue(), 'all');
        assert.equal(await page.locator('#eventHistoryLane option').count(), 6);
        for(const width of [1280,390]){
            await page.setViewportSize({width,height:900});
            const rail = page.locator('#historyRail');
            await rail.scrollIntoViewIfNeeded();
            const step = (await rail.boundingBox()).width / 5;
            for (const [edge, dx] of [['from',step],['to',-step],['pan',step/2]]) {
                const handle = rail.locator('[data-edge='+edge+']');
                await handle.hover();
                const box = await handle.boundingBox();
                const x = box.x + box.width/2, y = box.y + box.height/2;
                await page.mouse.move(x,y);
                await page.mouse.down();
                await page.mouse.move(x+dx,y);
                await page.mouse.up();
            }
            assert.ok(await page.evaluate(()=> {
                const {zoom,range} = eventHistory, span = range.to-range.from;
                return zoom && Math.abs((zoom.from-range.from)/span-.3)<.02 && Math.abs((zoom.to-zoom.from)/span-.6)<.02;
            }));
            await page.click('.historyBounds button');
            await page.waitForFunction(()=>document.querySelector('#historyRail').style.getPropertyValue('--start')==='0%');
            assert.equal(batches,2);
            await page.waitForTimeout(150);
            assert.deepEqual(await page.locator('.eventHistoryPoint').allTextContents(),['']);
            assert.equal(await page.locator('.eventHistoryPoint').getAttribute('data-count'),'3');
            assert.equal(await page.locator('.eventHistoryPoint').getAttribute('data-event-ids'),'43 44 45');
            assert.equal(await page.locator('.eventHistoryTrack button').count(),0);
            const bounds=await page.evaluate(()=>[...document.querySelectorAll('.eventHistoryPoint')].map(button=>{
                const rect=button.getBoundingClientRect(),track=button.closest('.eventHistoryLanePlot').querySelector('.eventHistoryTrack').getBoundingClientRect();
                return {left:rect.left,right:rect.right,top:rect.top,bottom:rect.bottom,trackLeft:track.left,trackRight:track.right,trackTop:track.top};
            }));
            for(const rect of bounds){assert.ok(rect.left>=rect.trackLeft-1);assert.ok(rect.right<=rect.trackRight+1);assert.ok(rect.bottom<=rect.trackTop);assert.ok(rect.bottom-rect.top<=14);}
            assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
            const controlsLayout=await page.evaluate(()=>{
                const dates=[...document.querySelector('#eventHistory .eventHistoryControls').children].map(node=>node.getBoundingClientRect());
                const actions=document.querySelector('.eventHistoryActions').getBoundingClientRect(),filters=document.querySelector('#historyTypeMenu').getBoundingClientRect();
                return {dateRows:new Set(dates.map(rect=>Math.round(rect.top))).size,dates,actions,filters};
            });
            assert.equal(controlsLayout.dateRows,1);
            const {actions,filters,dates}=controlsLayout;
            assert.ok(filters.left>=actions.right-1);
            if(width>=992) assert.ok(Math.abs(filters.top-dates[0].top)<5,JSON.stringify(controlsLayout));
            else assert.ok(filters.top>=dates[0].bottom-1);
            await page.screenshot({path:'tmp/event-timeline-points-'+width+'.png'});
            await page.locator('.eventHistoryPoint').click();
            await page.locator('.eventHistoryPointMenu').waitFor({state:'visible'});
            assert.equal(await page.locator('.eventHistoryPointMenu button').count(),3);
            await page.locator('.eventHistoryPointMenu button').filter({hasText:'#45'}).click();
            await page.waitForFunction(()=>!eventHistoryPreview.loading&&eventHistoryPreview.event?.id===45);
            const prev = page.locator('[data-history-step="-1"]'), next = page.locator('[data-history-step="1"]');
            assert.ok(await next.isDisabled());
            await prev.click();
            await page.waitForFunction(()=>!eventHistoryPreview.loading&&eventHistoryPreview.event?.id===44);
            await prev.click();
            await page.waitForFunction(()=>!eventHistoryPreview.loading&&eventHistoryPreview.event?.id===43);
            assert.ok(await prev.isDisabled());
            await next.click();
            await page.waitForFunction(()=>!eventHistoryPreview.loading&&eventHistoryPreview.event?.id===44);
            await page.locator('#eventHistoryPreview .btn-close').click();
            await page.locator('#eventHistoryPreview').waitFor({state:'hidden'});
        }
        const previousDownloads = downloads;
        await page.evaluate(() => {
            const original = eventHistory.captures[0];
            eventHistory.captures.push({...original, id: 46, records: original.records.map(record => ({...record,
                states: {...record.states, isCurrent: true, pointType: 3}}))});
        });
        await page.click('#historyTypeMenu');
        await page.click('[data-history-group="points"]');
        assert.equal(await page.locator('#eventHistoryRows tr').count(), 4);
        assert.deepEqual(await page.locator('.eventHistoryLaneLabel').allTextContents(), ['Fase R']);
        assert.equal(await page.locator('#eventStatisticsDurationChart').isVisible(), false);
        assert.equal(await page.locator('#eventStatisticsRowsHeader th').count(), 4);
        assert.match(await page.locator('#eventHistoryRows').textContent(), /corriente/i);
        await page.click('[data-history-type="dip"]');
        assert.equal(await page.locator('#eventHistoryRows tr').count(), 1);
        assert.match(await page.locator('#eventHistoryRows').textContent(), /corriente/i);
        assert.equal(await page.locator('[data-history-type="dip"]').getAttribute('aria-pressed'), 'false');
        assert.equal(await page.locator('#eventStatisticsRowsHeader th').count(), 3);
        await page.selectOption('#eventHistoryLane', '1:V');
        assert.match(await page.locator('#eventHistoryRows').textContent(), /No hay eventos/);
        await page.selectOption('#eventHistoryLane', 'all');
        if (!await page.isVisible('[data-history-group="none"]')) await page.click('#historyTypeMenu');
        await page.click('[data-history-group="none"]');
        assert.equal(await page.locator('.eventHistoryLane').count(), 0);
        assert.equal(await page.locator('#eventStatisticsRowsHeader th').count(), 1);
        assert.match(await page.locator('#eventHistoryRows').textContent(), /Seleccione los tipos/);
        await page.click('[data-history-type="pulse"]');
        assert.equal(await page.locator('#eventHistoryRows tr').count(), 1);
        assert.equal(await page.locator('#eventStatisticsRowsHeader th').count(), 2);
        await page.click('[data-history-group="states"]');
        assert.equal(await page.locator('.eventHistoryPoint').count(), 0);
        assert.equal(await page.locator('#eventStatisticsRowsHeader th').count(), 6);
        await page.click('[data-history-group="all"]');
        assert.match(await page.locator('#eventHistoryFromLabel').textContent(), /\d{2}\/\d{2} \d{2}:\d{2}/);
        assert.match(await page.locator('#eventHistoryToLabel').textContent(), /\d{2}\/\d{2} \d{2}:\d{2}/);
        await page.selectOption('#eventHistoryLane', '4:V');
        assert.equal(await page.evaluate(() => eventHistory.lane), '4:V');
        assert.equal(await page.locator('#eventHistoryFilterPoints').isVisible(), false);
        assert.deepEqual(await page.evaluate(() => [...eventStatisticsSubjects]), [4]);
        await page.click('#eventHistoryStats-tab');
        await page.click('#distributionScope');
        await page.locator('[data-stat-subject="red"]').click();
        assert.deepEqual(await page.evaluate(() => eventStatisticsCharts[2].options.data.map(series => series.name)), ['Dips','Picos de corriente']);
        await page.selectOption('#eventHistoryLane', 'all');
        assert.equal(await page.evaluate(() => eventHistory.lane), 'all');
        assert.deepEqual(await page.evaluate(() => [...eventStatisticsSubjects]), [4]);
        if (!await page.isVisible('[data-stat-subject="0"]')) await page.click('#distributionScope');
        for (const id of [0,1,2,3]) await page.locator('[data-stat-subject="'+id+'"]').click();
        assert.deepEqual(await page.evaluate(() => [...eventStatisticsSubjects]), [0, 1, 2, 3]);
        await page.locator('[data-stat-subject="1"]').click();
        assert.deepEqual(await page.evaluate(() => [...eventStatisticsSubjects]), [0, 2, 3]);
        assert.match(await page.locator('#eventStatisticsStatus').textContent(), /Fase R \+ Fase T \+ Neutro-tierra/);
        await page.locator('[data-stat-subject="red"]').click();
        assert.equal(downloads, previousDownloads, 'los filtros no vuelven a descargar capturas');
        const layout = await page.evaluate(() => {
            const dates = [...document.querySelector('#eventHistory .eventHistoryControls').children].map(node => node.getBoundingClientRect());
            const actions = [...document.querySelector('.eventHistoryActions').children].map(node => node.getBoundingClientRect());
            return {dateRows: new Set(dates.map(rect => Math.round(rect.top))).size,
                actionCenters: actions.map(rect => rect.top + rect.height / 2),
                overflow:[...document.querySelectorAll('#eventHistory *')].filter(node=>node.getBoundingClientRect().right>innerWidth+1 && !node.closest('.table-responsive')).slice(0,6).map(node=>[node.id,node.className,node.getBoundingClientRect().right]),
                width:document.documentElement.scrollWidth-innerWidth};
        });
        assert.equal(layout.dateRows, 1); assert.equal(layout.width, 0,JSON.stringify(layout));
        assert.ok(Math.max(...layout.actionCenters) - Math.min(...layout.actionCenters) < 2);
        await page.screenshot({path: 'tmp/event-history-compact-mobile.png', fullPage: true});
        await page.evaluate(() => {
            const at = eventHistory.range.from + 1000;
            eventHistory.captures.push({id: 46, timestamp: at, startup: true, records: [
                {offsetMs: 0, previousDurationMs: 0, root: true, states: {subject: 4, previous: 0, current: 1}}]});
            selectEventHistoryTypes('all'); renderEventHistory();
        });
        assert.equal(await page.locator('.eventHistoryRestart').count(), 0);
        assert.equal(await page.evaluate(() => eventHistory.result.intervals.every(item => !item.ids.includes(46))), true);
        assert.equal(await page.locator('#pageTitle').textContent(), 'Historial');
        assert.deepEqual(errors,[]);
        console.log('PASS triangulos compactos, agrupacion de cercanos, resize PC/movil y apertura de captura');
    }finally{await browser.close();}
}

run().catch(error=>{console.error(error);process.exitCode=1;});
