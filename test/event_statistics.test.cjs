const assert = require('node:assert/strict');
const test = require('node:test');
const {execFileSync} = require('node:child_process');
const {buildEventStatistics, eventStatisticsGranularity, eventStatisticsChartData, formatEventStatisticsDuration, eventStatisticsTimeInterval} = require('../data/event_statistics.js');
const hour = 3600000, day = hour * 24;
const base = new Date(2026, 9, 19).getTime();
const {buildLineBalance} = require('../data/event_statistics.js');

test('balance: separa cortes globales, fases simultaneas y otras anomalias', () => {
    const items = [interval(0,4*hour),interval(5*hour,5*hour+15000),interval(6*hour,7*hour,{state:2}),
        ...[0,1,2].map(subject=>interval(0,4*hour,{subject,state:4})),
        interval(6*hour,7*hour,{subject:0,state:2}),interval(6*hour,7*hour,{subject:1,state:2})];
    const result = buildLineBalance(items,base,base+day);
    assert.equal(result.gridMetrics.outage.starts,2);
    assert.equal(result.shortest.duration,15000);
    assert.equal(result.longest.duration,4*hour);
    assert.equal(result.phaseMetrics.low.durationMs,hour);
    assert.equal(result.abnormal,5*hour+15000);
});

test('balance: limita al periodo, sin extremos estimados ni cortes inventados en huecos', () => {
    const items = [interval(-hour,hour),interval(2*hour,3*hour,{endAtStartup:true}),
        interval(4*hour,6*hour,{uncertain:true}),interval(7*hour,10*hour)];
    const result = buildLineBalance(items,base,base+8*hour);
    assert.equal(result.gridMetrics.outage.starts,3);
    assert.equal(result.coverage,3*hour);
    assert.equal(result.shortest,undefined);
    assert.equal(result.longest,undefined);
    assert.equal(buildLineBalance([],base,base+day).coverage,0);
});

// Crea un tramo de prueba; start/end son ms relativos, extra redefine entrada, calidad o tipo.
function interval(start, end, extra = {}) {
    return {subject: 4, state: 3, point: 0, current: false, start: base + start, end: base + end,
        startKnown: true, endKnown: true, uncertain: false, ...extra};
}

test('un corte de cinco horas reparte su duracion y cuenta un solo inicio', () => {
    const result = buildEventStatistics([interval(hour / 2, hour * 5.5)], base, base + hour * 7, 'hour');
    assert.deepEqual(result.rows.map(row => row.values.outage.durationMs), [hour / 2, hour, hour, hour, hour, hour / 2, 0]);
    assert.deepEqual(result.rows.map(row => row.values.outage.starts), [1, 0, 0, 0, 0, 0, 0]);
    assert.equal(result.summary[0].values.outage.durationMs, 5 * hour);
});

test('graficas conservan cantidades enteras y expresan duraciones como tiempo', () => {
    const result = buildEventStatistics([interval(0, hour)], base, base + hour, 'hour');
    const counts = eventStatisticsChartData(result, false), durations = eventStatisticsChartData(result, true);
    assert.equal(counts.length, 10); assert.equal(durations.length, 7);
    assert.equal(counts[0].dataPoints[0].y, 1); assert.equal(durations[0].dataPoints[0].y, 3600);
    assert.equal(durations[0].dataPoints[0].tooltipText, '1 h 0 min 0 s');
    assert.equal(eventStatisticsChartData(result, false, 'points').length, 3);
    assert.equal(eventStatisticsChartData(result, true, 'points').length, 0);
    assert.equal(eventStatisticsChartData(result, false, 'states').length, 7);
});

test('Red: separa la perdida parcial previa y posterior al corte sin sumar las fases',()=>{
    const items = [interval(0,90000,{subject:0,state:4}),interval(10000,80000,{subject:1,state:4}),
        interval(30000,60000,{subject:2,state:4}),interval(30000,60000)];
    const result = buildEventStatistics(items,base,base+hour,'hour',[4]).rows[0].values;
    assert.equal(result.outage.starts,1);
    assert.equal(result.outage.durationMs,30000);
    assert.equal(result.phaseLoss.starts,2);
    assert.equal(result.phaseLoss.durationMs,60000);
    assert.deepEqual(buildLineBalance(items,base,base+hour).gridMetrics.phaseLoss,result.phaseLoss);
});

test('Red: el desfase de conmutacion no agrega perdidas parciales al corte',()=>{
    const items=[interval(15,2000),... [0,1,2].map(subject=>interval(subject*7,2000+subject*8,{subject,state:4}))];
    const result=buildLineBalance(items,base,base+hour);
    assert.equal(result.gridMetrics.phaseLoss.starts,0);
    assert.equal(result.gridMetrics.phaseLoss.durationMs,0);
    assert.equal(result.gridMetrics.outage.starts,1);
});

test('Red: una sola fase sin tension no implica corte general',()=>{
    const result=buildLineBalance([interval(0,2000,{subject:0,state:4})],base,base+hour);
    assert.equal(result.gridMetrics.phaseLoss.starts,1);
    assert.equal(result.gridMetrics.phaseLoss.durationMs,2000);
    assert.equal(result.gridMetrics.outage.starts,0);
});

test('corte de 2010 ms se muestra en segundos y no como 0.034 minutos', () => {
    const result = buildEventStatistics([interval(0, 2010)], base, base + hour, 'hour');
    const point = eventStatisticsChartData(result, true)[0].dataPoints[0];
    assert.equal(point.y, 2.01);
    assert.equal(point.tooltipText, '2,01 s');
    assert.equal(formatEventStatisticsDuration(90000), '1 min 30 s');
    assert.equal(formatEventStatisticsDuration(3661000), '1 h 1 min 1 s');
    assert.equal(formatEventStatisticsDuration(10000), '10 s');
    assert.equal(formatEventStatisticsDuration(250), '250 ms');
    assert.equal(eventStatisticsTimeInterval(2.01), 0.5);
    assert.equal(eventStatisticsTimeInterval(3600), 900);
});

test('recorta al periodo y no cuenta el inicio de un corte que empezo antes', () => {
    const result = buildEventStatistics([interval(-hour, hour * 3)], base, base + hour * 2, 'hour');
    assert.equal(result.summary[0].values.outage.durationMs, 2 * hour);
    assert.equal(result.summary[0].values.outage.starts, 0);
});

test('reparte baja tension entre dias y alta tension entre semanas', () => {
    const daily = buildEventStatistics([interval(23 * hour, 25 * hour, {subject: 0, state: 2})], base, base + 2 * day, 'day', 0);
    assert.deepEqual(daily.rows.map(row => row.values.low.durationMs), [hour, hour]);
    const weekly = buildEventStatistics([interval(6 * day + 23 * hour, 7 * day + hour, {subject: 0, state: 3})], base, base + 14 * day, 'week', 0);
    assert.deepEqual(weekly.rows.map(row => row.values.high.durationMs), [hour, hour]);
    assert.deepEqual(weekly.rows.map(row => row.values.high.starts), [1, 0]);
});

test('inicios en el limite pertenecen al intervalo siguiente y el final del periodo es exclusivo', () => {
    const result = buildEventStatistics([interval(hour, hour * 1.5), interval(hour * 2, hour * 3)], base, base + hour * 2, 'hour');
    assert.deepEqual(result.rows.map(row => row.values.outage.starts), [0, 1]);
    assert.equal(result.summary[0].values.outage.starts, 1);
});

test('union de duraciones evita duplicados y nunca supera el tiempo de una hora', () => {
    const result = buildEventStatistics([interval(0, hour), interval(0, hour), interval(hour / 2, hour)], base, base + hour, 'hour');
    assert.equal(result.rows[0].values.outage.durationMs, hour);
    assert.equal(result.rows[0].values.outage.starts, 2);
});

test('red y fases no se suman entre si y corriente pertenece a su fase', () => {
    const result = buildEventStatistics([interval(0, hour), interval(0, hour, {subject: 0, state: 4}),
        interval(0, hour / 2, {subject: 0, state: 5, current: true})], base, base + hour, 'hour', 0);
    assert.equal(result.summary[0].values.outage.durationMs, hour);
    assert.equal(result.summary[1].values.outage.durationMs, hour);
    assert.equal(result.rows[0].values.outage.durationMs, hour);
    assert.equal(result.rows[0].values.current.durationMs, hour / 2);
});

test('todas las fases suma sus metricas sin incorporar los estados globales de red', () => {
    const result = buildEventStatistics([
        interval(0, hour, {subject: 0, state: 2}),
        interval(0, hour / 2, {subject: 1, state: 4}),
        interval(0, hour, {subject: 4, state: 3})
    ], base, base + hour, 'hour', [0, 1, 2, 3]);
    assert.deepEqual(result.summary.map(row => row.subject), [0, 1, 2, 3]);
    assert.equal(result.rows[0].values.low.durationMs, hour);
    assert.equal(result.rows[0].values.low.starts, 1);
    assert.equal(result.rows[0].values.outage.durationMs, hour / 2);
    assert.equal(result.rows[0].values.outage.starts, 1);
    assert.equal(result.summary.some(row => row.subject === 4), false);
});

test('tres fases cortadas nueve minutos cuentan nueve minutos combinados', () => {
    const items = [0, 1, 2].map(subject => interval(0, 9 * 60000, {subject, state: 4}));
    const result = buildEventStatistics(items, base, base + hour, 'hour', [0, 1, 2, 3]);
    assert.equal(result.rows[0].values.outage.durationMs, 9 * 60000);
    assert.equal(result.rows[0].values.outage.starts, 1);
    for (const row of result.summary.slice(0,3)) assert.equal(row.values.outage.starts,1);
    for (const row of result.summary.slice(0, 3)) assert.equal(row.values.outage.durationMs, 9 * 60000);
});

test('union entre fases conserva cortes separados y une los parcialmente solapados', () => {
    const items = [interval(0, 60000, {subject: 0, state: 4}),
        interval(30000, 90000, {subject: 1, state: 4}), interval(120000, 180000, {subject: 2, state: 4})];
    const result = buildEventStatistics(items, base, base + hour, 'hour', [0, 1, 2]);
    assert.equal(result.rows[0].values.outage.durationMs, 150000);
});

test('Red agrupa puntuales sin sumar los cortes de fase al corte global', () => {
    const items = [interval(0, 60000, {subject: 4, state: 3}), interval(0, hour, {subject: 0, state: 4}),
        ...[0, 1, 2].map(subject => interval(1000, 1100, {subject, point: 1}))];
    const result = buildEventStatistics(items, base, base + hour, 'hour', [4]);
    assert.equal(result.rows[0].values.outage.durationMs, 60000);
    assert.equal(result.rows[0].values.outage.starts, 1);
    assert.equal(result.rows[0].values.dip.starts, 1);
    assert.equal(result.summary[0].values.dip.starts, 1);
});

test('Red y Todas: OR de bajas solapadas y ventanas sin sumar huecos',()=>{
    const items = [interval(0,30000,{subject:0,state:2}),interval(20000,40000,{subject:1,state:2}),
        interval(60000,61000,{subject:0,state:2}),interval(65000,66000,{subject:2,state:2})];
    for (const scope of [[4],[0,1,2,3]]) {
        const value=buildEventStatistics(items,base,base+hour,'hour',scope).rows[0].values.low;
        assert.equal(value.durationMs,42000);
        assert.equal(value.starts,2);
    }
    assert.equal(buildLineBalance(items,base,base+hour).phaseMetrics.low.starts,2);
});

test('DIP no encadena ventanas, no mezcla SWELL y no absorbe una repeticion de R',()=>{
    const items = [[0,0],[1,900],[2,1500],[1,15000],[0,20000],[0,20200]]
        .map(([subject,t])=>interval(t,t+80,{subject,point:1}));
    items.push(interval(20,70,{subject:1,point:2}));
    const values=buildLineBalance(items,base,base+hour).phaseMetrics;
    assert.equal(values.dip.starts,5);
    assert.equal(values.swell.starts,1);
});

test('la misma coincidencia no se vuelve a contar al pasar de hora',()=>{
    const items = [interval(hour-500,hour-400,{subject:0,point:1}),interval(hour+500,hour+600,{subject:1,point:1})];
    const result=buildEventStatistics(items,base,base+2*hour,'hour',[4]);
    assert.deepEqual(result.rows.map(row=>row.values.dip.starts),[1,0]);
});

test('cuenta dips, swells y picos solo en la hora de inicio aunque crucen al siguiente intervalo', () => {
    const items = [1, 2, 3].map(point => interval(hour - 10, hour + 20, {subject: 0, point}));
    const result = buildEventStatistics([...items, items[0]], base, base + 2 * hour, 'hour', 0);
    for (const type of ['dip', 'swell', 'pulse']) {
        assert.equal(result.rows[0].values[type].starts, 1);
        assert.equal(result.rows[1].values[type].starts, 0);
    }
});

test('tramos abiertos o inciertos no inventan duraciones; conservan inicios conocidos', () => {
    const result = buildEventStatistics([interval(0, 5 * hour, {endKnown: false}), interval(hour, 3 * hour, {startKnown: false})], base, base + 6 * hour, 'hour');
    assert.equal(result.summary[0].values.outage.durationMs, 0);
    assert.equal(result.summary[0].values.outage.starts, 1);
    assert.equal(result.summary[0].values.outage.partial, 2);
});

test('distingue neutro alto y red anormal de baja tension de fase', () => {
    const result = buildEventStatistics([interval(0, hour, {state: 2}), interval(0, hour, {subject: 3, state: 3})], base, base + hour);
    assert.equal(result.summary[0].values.abnormal.durationMs, hour);
    assert.equal(result.summary[0].values.low.durationMs, 0);
    assert.equal(result.summary[4].values.high.durationMs, 0);
    assert.equal(result.summary[4].values.neutral.durationMs, hour);
});

test('R y N simultaneos no mezclan alta tension con anomalia de neutro al cruzar medianoche',()=>{
    const items = [interval(day-hour,day+hour,{subject:3,state:3}),interval(day-hour,day,{subject:0,state:3})];
    const result = buildEventStatistics(items,base,base+2*day,'day',[0,3]);
    assert.deepEqual(result.rows.map(row=>row.values.neutral.starts),[1,0]);
    assert.deepEqual(result.rows.map(row=>row.values.neutral.durationMs),[hour,hour]);
    const balance = buildLineBalance(items,base,base+2*day);
    assert.equal(balance.phaseMetrics.high.durationMs,hour);
    assert.equal(balance.neutral.durationMs,2*hour);
    assert.equal(balance.neutral.starts,1);
});

test('automatico usa dias para mes y meses para año; permite eleccion manual', () => {
    assert.equal(eventStatisticsGranularity(base, base + day, 'auto'), 'hour');
    assert.equal(eventStatisticsGranularity(base, base + day * 7, 'auto'), 'day');
    assert.equal(eventStatisticsGranularity(base, base + day * 31, 'auto'), 'day');
    assert.equal(eventStatisticsGranularity(base, base + day * 365, 'auto'), 'month');
    assert.equal(eventStatisticsGranularity(base, base + day * 31, 'hour'), 'hour');
    const month = buildEventStatistics([], new Date(2026, 9, 1).getTime(), new Date(2026, 10, 1).getTime());
    assert.equal(month.rows.length, 31);
    const weeks = buildEventStatistics([], month.rows[0].start, month.rows.at(-1).end, 'week');
    assert.equal(weeks.rows.length, 5);
    assert.equal(new Date(weeks.rows[1].start).getDay(), 1);
});

test('incluye horas vacias y limita tablas excesivas sin perder el resumen', () => {
    assert.equal(buildEventStatistics([], base, base + day, 'hour').rows.length, 24);
    const result = buildEventStatistics([interval(0, hour)], base, base + day * 100, 'hour');
    assert.equal(result.limited, true);
    assert.deepEqual(result.rows, []);
    assert.equal(result.summary[0].values.outage.durationMs, hour);
});

test('respeta dias locales de 23 y 25 horas por cambios de horario', () => {
    const script = `const {buildEventStatistics:b}=require('./data/event_statistics.js');
        const a=new Date(2026,2,8).getTime(), c=new Date(2026,2,9).getTime();
        const d=new Date(2026,10,1).getTime(), e=new Date(2026,10,2).getTime();
        console.log(JSON.stringify([b([],a,c,'hour').rows.length,b([],d,e,'hour').rows.length,b([],a,c,'day').rows[0].end-a]));`;
    const result = JSON.parse(execFileSync(process.execPath, ['-e', script], {cwd: process.cwd(), env: {...process.env, TZ: 'America/New_York'}, encoding: 'utf8'}));
    assert.deepEqual(result, [23, 25, 23 * hour]);
});
