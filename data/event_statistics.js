const eventStatisticsTypes = [
    {key: "outage", name: "Sin tensión", timed: true}, {key: "low", name: "Baja tensión", timed: true},
    {key: "phaseLoss", name: "Pérdida parcial", timed: true},
    {key: "high", name: "Alta tensión", timed: true}, {key: "current", name: "Corriente alta", timed: true},
    {key: "neutral", name: "Anomalía de neutro", timed: true},
    {key: "abnormal", name: "Red anormal", timed: true}, {key: "dip", name: "Dips"},
    {key: "swell", name: "Swells"}, {key: "pulse", name: "Picos de corriente"}
];
const eventStatisticsCharts = [];
let eventStatisticsSubjects = new Set([4]);

// Expresa durationMs en unidades de reloj, sin minutos decimales.
function formatEventStatisticsDuration(durationMs) {
    const milliseconds = Math.max(0, Math.round(Number(durationMs) || 0));
    if (milliseconds < 1000) return milliseconds + " ms";
    if (milliseconds < 60000) return (milliseconds / 1000).toFixed(2).replace(/\.?0+$/, "").replace(".", ",") + " s";
    const seconds = Math.floor(milliseconds / 1000), minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60);
    return (hours ? hours + " h " : "") + minutes % 60 + " min " + seconds % 60 + " s";
}

// Elige divisiones legibles; maximum es la mayor duracion graficada en segundos.
function eventStatisticsTimeInterval(maximum) {
    return [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400, 21600, 43200, 86400]
        .find(value => value >= maximum / 5) || Math.ceil(maximum / 432000) * 86400;
}

// Clasifica un tramo reconstruido; item conserva separados red, tension, corriente y puntuales.
function eventStatisticsType(item) {
    if (item.phaseLoss) return "phaseLoss";
    if (item.point) return ({1: "dip", 2: "swell", 3: "pulse"})[item.point];
    if (item.current) return item.state === 5 ? "current" : null;
    if (item.subject === 3 && item.state === 3) return "neutral";
    if (item.subject === 4) return ({2: "abnormal", 3: "outage"})[item.state];
    return ({2: "low", 3: "high", 4: "outage"})[item.state];
}

// Elige hora/dia/semana; from/to son ms Unix y requested permite anular la seleccion automatica.
function eventStatisticsGranularity(from, to, requested) {
    if (["hour", "day", "week", "month"].includes(requested)) return requested;
    const days = (to - from) / 86400000;
    return days <= 2 ? "hour" : days <= 31.1 ? "day" : days <= 180 ? "week" : "month";
}

// Redondea at al inicio local de unit; la semana comienza el lunes.
function eventStatisticsFloor(at, unit) {
    const date = new Date(at);
    if (unit === "hour") date.setMinutes(0, 0, 0);
    else {
        date.setHours(0, 0, 0, 0);
        if (unit === "month") date.setDate(1);
        if (unit === "week") date.setDate(date.getDate() - (date.getDay() + 6) % 7);
    }
    return date.getTime();
}

// Avanza un intervalo local; at es su inicio y unit indica hora/dia/semana.
function eventStatisticsNext(at, unit) {
    if (unit === "hour") return at + 3600000;
    const date = new Date(at);
    if (unit === "month") date.setMonth(date.getMonth()+1);
    else date.setDate(date.getDate() + (unit === "week" ? 7 : 1));
    return date.getTime();
}

// Crea acumuladores independientes por magnitud; no recibe parametros.
function emptyEventStatistics() {
    return Object.fromEntries(eventStatisticsTypes.map(type => [type.key, {durationMs: 0, starts: 0, partial: 0}]));
}

// Suma la union temporal sin duplicar solapamientos; ranges contiene pares inicio/final.
function eventStatisticsDuration(ranges) {
    ranges.sort((a, b) => a[0] - b[0]);
    let total = 0, end = -Infinity;
    for (const [start, stop] of ranges) { total += Math.max(0, stop - Math.max(start, end)); end = Math.max(end, stop); }
    return total;
}

// Calcula una fila; items son tramos de una entrada, from/to son limites exclusivos al final.
function calculateEventStatistics(items, from, to) {
    const values = emptyEventStatistics(), starts = new Set(), partials = new Set();
    const ranges = Object.fromEntries(eventStatisticsTypes.map(type => [type.key, []]));
    for (const item of items) {
        const type = eventStatisticsType(item);
        if (!type || item.start >= to || item.end < from) continue;
        const metric = values[type], key = item.subject + ":" + type + ":" + Math.round(item.start * 10);
        if (!item.sharedStart && item.startKnown && item.start >= from && !starts.has(key)) { ++metric.starts; starts.add(key); }
        if (item.point) continue;
        if (item.uncertain || !item.sequence && (!item.startKnown || !item.endKnown)) {
            if (item.end > from && !partials.has(key)) { ++metric.partial; partials.add(key); }
            continue;
        }
        const start = Math.max(from, item.start), end = Math.min(to, item.end);
        if (end > start) ranges[type].push([start, end]);
    }
    for (const type of eventStatisticsTypes) values[type.key].durationMs = eventStatisticsDuration(ranges[type.key]);
    return values;
}

// Agrupa inicios de RST antes de dividir items por hora/dia. Los intervalos no se alargan.
function groupPhaseStarts(items) {
    const groups = new Map(), seen = new Set();
    return [...items].sort((a,b)=>a.start-b.start).map(item=>{
        const type = eventStatisticsType(item);
        if (!type || item.subject >= 3 || !item.startKnown) return item;
        const key = type+":"+item.subject+":"+Math.round(item.start*10);
        if (seen.has(key)) return {...item,sharedStart:true};
        seen.add(key);
        const group = groups.get(type);
        const end = item.uncertain || !(item.sequence || item.endKnown) ? item.start : item.end;
        const overlaps = group && !item.point && item.start < group.end;
        const near = group && item.start-group.first <= (item.point ? 1000 : 5000);
        // Una repeticion en la misma fase solo continua si otra fase sigue afectada.
        if (group && ((!group.phases.has(item.subject) && (near || overlaps)) ||
            (overlaps && group.phases.size > 1))) {
            group.phases.add(item.subject);
            group.end = Math.max(group.end,end);
            return {...item,sharedStart:true};
        }
        groups.set(type,{first:item.start,end,phases:new Set([item.subject])});
        return item;
    });
}

// Recorre los cambios de RST y Red en intervals para separar perdidas parciales de cortes generales.
function partialPhaseLosses(intervals) {
    const edges = [], active = new Set(), segments = [];
    for (const item of intervals) {
        if (item.subject === 3 || eventStatisticsType(item) !== "outage" || item.end <= item.start) continue;
        if (item.subject !== 4 && (item.uncertain || !item.sequence && !(item.startKnown && item.endKnown))) continue;
        edges.push({at:item.start,item,enter:true},{at:item.end,item,enter:false});
    }
    edges.sort((a,b)=>a.at-b.at);
    let previousGeneral = false, pending;
    for (let i=0;i<edges.length;) {
        const at = edges[i].at;
        while (i<edges.length && edges[i].at===at) {
            const {item,enter} = edges[i++];
            if (enter) active.add(item);
            else active.delete(item);
        }
        const phases = new Set([...active].map(item=>item.subject));
        const general = phases.has(4) || phases.size===3;
        if (general || !phases.size) {
            // Una diferencia breve al caer o volver las fases pertenece al corte, no a otra averia.
            if (pending && (!(general || pending.afterGeneral) || at-pending.start>5000)) {
                pending.end = at;
                segments.push(pending);
            }
            pending = null;
        } else if (!pending) {
            const first = active.values().next().value;
            pending = {subject:first.subject,phaseLoss:true,start:at,startKnown:previousGeneral || first.startKnown,
                sequence:true,afterGeneral:previousGeneral};
        }
        previousGeneral = general;
    }
    return groupPhaseStarts(segments);
}

// Resume entradas seleccionadas y las agrupa por periodo; subject acepta un numero o una lista de entradas.
function buildEventStatistics(intervals, from, to, requested = "auto", subject = 4) {
    const unit = eventStatisticsGranularity(from, to, requested), groups = new Map();
    for (const item of intervals) {
        if (!eventStatisticsType(item) || item.subject < 0 || item.subject > 4) continue;
        if (!groups.has(item.subject)) groups.set(item.subject, []);
        groups.get(item.subject).push(item);
    }
    // Un corte general requiere el registro de Red. Baja, alta y puntuales proceden de RST.
    const rst = [0,1,2].flatMap(id=>groups.get(id) || []);
    groups.set(4, [...(groups.get(4) || []), ...partialPhaseLosses(intervals), ...groupPhaseStarts(rst.filter(item =>
        item.point || !item.current && (item.state === 2 || item.state === 3)))]);
    const selected = [...new Set((Array.isArray(subject) ? subject : [subject]).filter(value => Number.isInteger(value) && value >= 0 && value <= 4))];
    const summarySubjects = Array.isArray(subject) ? selected : [4, 0, 1, 2, 3];
    const summary = summarySubjects.map(subject => ({subject, values: calculateEventStatistics(groups.get(subject) || [], from, to)}));
    const rows = [], entries = selected.flatMap(value=>groups.get(value) || []);
    const combined = selected.length > 1 ? groupPhaseStarts(entries) : entries;
    for (let at = eventStatisticsFloor(from, unit); at < to;) {
        const next = eventStatisticsNext(at, unit);
        if (next <= at) break;
        if (next > from) {
            if (rows.length >= 1000) return {unit, summary, rows: [], limited: true};
            const start = Math.max(from, at), end = Math.min(to, next);
            rows.push({start, end, values: calculateEventStatistics(combined,start,end)});
        }
        at = next;
    }
    return {unit, summary, rows, limited: false};
}

// Conecta los selectores sin volver a consultar al ESP; no recibe parametros.
function initEventStatistics() {
    initLineAnalysis();
    $(".linePdf").append($('[data-report="report"] svg').first().clone());
    $("#eventStatisticsUnit").on("change", () => renderEventStatistics());
    $("[data-stat-subject]").on("click", function () { selectEventStatisticsSubject(this.dataset.statSubject); });
    updateEventStatisticsSubjectControls();
    $("#eventHistoryStats-tab").on("shown.bs.tab", () => renderEventStatistics());
}

// Cambia el alcance de las estadisticas; subject es Red o el indice de fase.
function selectEventStatisticsSubject(subject) {
    if (subject === "red") eventStatisticsSubjects = new Set([4]);
    else {
        const phase = Number(subject);
        if (eventStatisticsSubjects.has(4)) eventStatisticsSubjects.clear();
        if (eventStatisticsSubjects.has(phase)) eventStatisticsSubjects.delete(phase);
        else if (Number.isInteger(phase) && phase >= 0 && phase <= 3) eventStatisticsSubjects.add(phase);
        if (!eventStatisticsSubjects.size) eventStatisticsSubjects.add(4);
    }
    updateEventStatisticsSubjectControls();
    renderEventStatistics();
}

// Actualiza Red y las fases sin alterar el filtro de la linea temporal.
function updateEventStatisticsSubjectControls() {
    const red = eventStatisticsSubjects.size === 1 && eventStatisticsSubjects.has(4);
    const phases=[...eventStatisticsSubjects].sort().map(id=>"RSTN"[id] || "grid");
    $("#distributionScope").attr("data-line-phase",phases.length===1?phases[0]:null)
        .text(red?"Red completa":phases.join(" + "));
    $("[data-stat-subject='red']").attr("aria-pressed", String(red));
    $("[data-stat-subject]").not("[data-stat-subject='red']").each(function () {
        $(this).attr("aria-pressed", String(eventStatisticsSubjects.has(Number(this.dataset.statSubject))));
    });
}

// Clasifica los tipos estadisticos activos; types contiene las claves seleccionadas.
function eventStatisticsKind(types) {
    const timed = eventStatisticsTypes.some(type => type.timed && types.has(type.key));
    const points = eventStatisticsTypes.some(type => !type.timed && types.has(type.key));
    return timed ? points ? "all" : "states" : points ? "points" : "none";
}

// Devuelve tipos válidos para Red o para fases; subjects es el alcance estadístico elegido.
function eventStatisticsAvailableTypes(subjects) {
    return eventStatisticsTypes.filter(({key})=>{
        if (key === "neutral") return subjects.includes(3);
        if (subjects.includes(4)) return key !== "current";
        if (subjects.length === 1 && subjects[0] === 3) return !["outage","low","high","abnormal","phaseLoss"].includes(key);
        return !["abnormal","phaseLoss"].includes(key);
    });
}

// Construye columnas; result es el desglose, duration elige tiempo en segundos, kind y types filtran series.
function eventStatisticsChartData(result, duration, kind = "all", types = null) {
    const colors = typeof eventHistoryColors !== "undefined" ? eventHistoryColors : {};
    return eventStatisticsTypes.filter(type => (!types || types.has(type.key)) && (!duration || type.timed) && (kind === "points" ? !type.timed : kind === "states" ? type.timed : true)).map(type => ({type: "column", name: type.name,
        color: colors[type.key], showInLegend: true,
        yValueFormatString: duration ? "#,##0.## s" : "#,##0",
        dataPoints: result.rows.map((row, index) => ({x: index, label: (result.unit === "week" ? "Semana " + (index + 1) + " · " : "") +
            new Date(row.start).toLocaleDateString("es-AR", {day: "2-digit", month: "2-digit"}) +
            (result.unit === "hour" ? " " + new Date(row.start).toLocaleTimeString("es-AR", {hour: "2-digit", minute: "2-digit", hour12: false}) : ""),
            y: duration ? row.values[type.key].durationMs / 1000 : row.values[type.key].starts,
            ...(duration ? {tooltipText: formatEventStatisticsDuration(row.values[type.key].durationMs)} : {})}))}));
}

// Alterna una serie desde la leyenda; event contiene la serie y su grafica CanvasJS.
function toggleEventStatisticsSeries(event) {
    event.dataSeries.visible = event.dataSeries.visible === false;
    event.chart.render();
}

// Actualiza graficas visibles; result tiene filas, types limita series y hasScope indica entradas seleccionadas.
function renderEventStatisticsCharts(result, types, hasScope, kind) {
    if (!$("#eventHistoryStatsPane").hasClass("active")) return;
    if (!hasScope) {
        $(".eventStatisticsChartGrid").addClass("d-none");
        $("#eventStatisticsChartNotice").text("Seleccione Red o una o mas fases para ver estadisticas.");
        return;
    }
    $(".eventStatisticsChartGrid").removeClass("d-none");
    const targets = ["eventStatisticsCountChart", "eventStatisticsDurationChart","eventStatisticsPointChart"];
    for (let index = 0; index < targets.length; ++index) {
        const duration = index === 1, data = eventStatisticsChartData(result, duration, index===2?"points":"states", types);
        $("#"+targets[index]).parent().toggleClass("d-none",!data.length);
        if (!data.length) continue;
        if (eventStatisticsSubjects.has(4)) {
            const outage = data.find(series=>series.name==="Sin tensión");
            if (outage) outage.name = "Corte general";
        }
        const active = data.filter(series=>series.dataPoints.some(p=>p.y>0));
        if (active.length) data.splice(0,data.length,...active);
        const width = document.getElementById(targets[index]).clientWidth;
        if (data.length * result.rows.length * (duration ? 90 : 34) < width) {
            for (const series of data) for (const point of series.dataPoints)
                if (point.y > 0) point.indexLabel = duration ? point.tooltipText : String(point.y);
        }
        const maximum = data.reduce((max, series) => series.dataPoints.reduce((value, point) => Math.max(value, point.y), max), 0);
        if (!eventStatisticsCharts[index]) eventStatisticsCharts[index] = new CanvasJS.Chart(targets[index], {
            animationEnabled: false, zoomEnabled: true,
            axisX: {labelFontSize: 10, labelAngle: -30}, axisY: {minimum: 0, title: duration ? "Tiempo" : "Cantidad", includeZero: true,
                ...(duration ? {labelFormatter: event => formatEventStatisticsDuration(event.value * 1000)} : {})},
            toolTip: chartTooltip.options({title: duration ? "Tiempo por estado" : "Eventos", mode: "category", unit: duration ? "s" : "eventos", valueDigits: duration ? 2 : 0}), legend: {fontSize: 11, cursor: "pointer", itemclick: toggleEventStatisticsSeries}, data});
        else eventStatisticsCharts[index].options.data = data;
        const axis=eventStatisticsCharts[index].options.axisY;
        axis.labelFontSize=11;
        axis.labelFontFamily="monospace";
        // Reserva el mismo ancho para los tiempos y las cantidades en todos los ejes.
        axis.labelFormatter=event=>"\u200b"+(duration?formatEventStatisticsDuration(event.value*1000):String(event.value)).padStart(9,"\u00a0");
        eventStatisticsCharts[index].options.axisY.interval = duration ? eventStatisticsTimeInterval(maximum) : Math.max(1, Math.ceil(maximum / 5));
        const interval = eventStatisticsCharts[index].options.axisY.interval;
        eventStatisticsCharts[index].options.axisY.maximum = Math.max(interval, Math.ceil(maximum / interval) * interval,maximum*1.15);
        eventStatisticsCharts[index].render();
    }
    $("#eventStatisticsChartNotice").text(kind === "none" ? "Seleccione los tipos de registro que desea ver." : result.limited ? "Seleccione una agrupacion mayor para graficar este periodo." : "");
}

// Describe los episodios de metric que comenzaron dentro del intervalo, sin repetir los anteriores.
function eventEpisodeCount(metric) {
    if (!metric.starts && metric.durationMs) return "Sin comienzo registrado en el intervalo";
    return metric.starts === 1 ? "1 episodio nuevo" : metric.starts+" episodios nuevos";
}

// Formatea el tiempo confirmado de metric con la precision de la cronologia.
function lineMetricTime(metric) {
    if (metric.partial && !metric.durationMs) return "No verificable";
    return chronologyOffset(metric.durationMs,false)+(metric.partial?" *":"");
}

// Desglosa result por entrada bajo cada grafica y por intervalo para los tipos types de subjects.
function drawDistributionTables(result,types,subjects) {
    const name=type=>subjects.includes(4) && type.key==="outage"?"Corte general":type.name;
    for (const id of ["lineStarts","linePoints","lineTimes"]) {
        const columns=types.filter(t=>!!t.timed===(id!=="linePoints"));
        const host=$("#"+id).empty();
        if (!columns.length) continue;
        const table=$("<table class='table table-sm eventStatisticsTable'>").appendTo(host);
        const header=$("<tr>").append($("<th>").text("Total por entrada"));
        for (const type of columns) header.append($("<th scope='col'>").text(name(type)));
        table.append($("<thead>").append(header));
        const body=$("<tbody>").appendTo(table);
        for (const row of result.summary) {
            const tr=$("<tr>").append($("<th scope='row'>").attr("data-line-phase","RSTN"[row.subject] || "grid").text(gridSubjectName(row.subject))).appendTo(body);
            for (const type of columns) {
                const metric=row.values[type.key];
                tr.append($("<td>").text(id==="lineTimes"?lineMetricTime(metric):metric.starts));
            }
        }
    }
    const header=$("#eventStatisticsRowsHeader").empty().append($("<th>").text("Intervalo"));
    for (const type of types) header.append($("<th scope='col'>").text(name(type)));
    const rows=$("#eventStatisticsRows").empty(), hour=result.unit==="hour";
    const date=new Intl.DateTimeFormat("es-AR",{day:"2-digit",month:"2-digit",year:"2-digit"});
    const clock=new Intl.DateTimeFormat("es-AR",{hour:"2-digit",minute:"2-digit",hourCycle:"h23"});
    let lastDay="";
    if (types.length) for (const row of result.rows) {
        const day=date.format(row.start);
        const label=$("<th scope='row'>");
        if (hour) {
            if (day!==lastDay) label.append($("<small>").text(day));
            label.append(clock.format(row.start));
            lastDay=day;
        } else label.text(day);
        const tr=$("<tr>").append(label).appendTo(rows);
        for (const type of types) {
            const metric=row.values[type.key], td=$("<td>").appendTo(tr);
            const count=metric.starts+(metric.starts===1?" evento":" eventos");
            if (type.timed) td.text(lineMetricTime(metric)).append($("<small>").text(count));
            else td.text(count);
        }
    }
    if (!types.length) rows.append($("<tr>").append($("<td>").text("Sin tipos seleccionados.")));
}

// Resume intervals entre from y to (exclusivo); la red no se deduce sumando fases.
function buildLineBalance(intervals, from, to) {
    const states = intervals.filter(item => !item.point && !item.current && item.state > 0 &&
        item.start < to && item.end > from && item.end > item.start);
    const grid = states.filter(item => item.subject === 4);
    const phases = states.filter(item => item.subject >= 0 && item.subject < 3);
    const gridMetrics = calculateEventStatistics([...grid,...partialPhaseLosses(intervals)],from,to);
    const phaseMetrics = calculateEventStatistics(groupPhaseStarts(intervals.filter(item=>item.subject < 3 &&
        (item.point || !item.current))),from,to);
    const coverage = [], abnormal = [], cuts = new Map();
    for (const item of grid) {
        const valid = !item.uncertain && (item.sequence || item.startKnown && item.endKnown);
        const start = Math.max(from,item.start), end = Math.min(to,item.end);
        if (valid) {
            coverage.push([start,end]);
            if (item.state !== 1) abnormal.push([start,end]);
        }
        if (item.state !== 3) continue;
        const key = Math.round(item.start*10);
        const complete = valid && item.startKnown && item.endKnown && !item.endAtStartup && item.start >= from && item.end <= to;
        if (!cuts.has(key) || complete) cuts.set(key,{start,end,complete,valid,
            carried:item.start < from, startKnown:item.startKnown, endKnown:item.endKnown && item.end <= to, estimated:item.endAtStartup,
            duration:end-start});
    }
    const outages = [...cuts.values()].sort((a,b)=>a.start-b.start);
    const closed = outages.filter(item=>item.complete).sort((a,b)=>a.duration-b.duration);
    const neutral = calculateEventStatistics(states.filter(item=>item.subject===3),from,to).neutral;
    return {outages,shortest:closed[0],longest:closed[closed.length-1],gridMetrics,phaseMetrics,neutral,
        coverage:eventStatisticsDuration(coverage),abnormal:eventStatisticsDuration(abnormal),
        phases:[0,1,2].map(subject=>{
            const entries = phases.filter(item=>item.subject===subject);
            return entries.length ? calculateEventStatistics(entries,from,to) : null;
        })};
}

// Describe un mes calendario completo o el rango local from/to con limite final exclusivo.
function lineBalancePeriod(from,to) {
    const date = new Date(from), year = date.getFullYear(), month = date.getMonth();
    if (from === new Date(year,month,1).getTime() && to === new Date(year,month+1,1).getTime())
        return date.toLocaleDateString("es-AR",{month:"long",year:"numeric"});
    return formatEventHistoryTime(from)+" al "+formatEventHistoryTime(to-1);
}

// Presenta el balance del periodo cargado; intervals incluye todas las entradas, sin filtros de grafico.
function renderLineBalance(intervals,from,to) {
    const host = $("#lineBalance"), details=$("#lineDetails").empty();
    host.empty();
    const until = Math.min(to,Date.now());
    const result = buildLineBalance(intervals,from,until);
    const {gridMetrics,phaseMetrics,outages,coverage} = result;
    const duration = formatEventStatisticsDuration;
    const count = gridMetrics.outage.starts;
    const note = eventHistory.controller ? "Cálculo provisional" : !eventHistory.analysisComplete ? "Análisis incompleto" : "";
    const title = lineBalancePeriod(from,to);
    const heading = $("<div>").addClass("d-flex align-items-center justify-content-between flex-wrap gap-1").appendTo(host);
    heading.append($("<h3>").text("Balance de red · "+title));
    heading.append($("#lineReportOpen").clone().removeAttr("id").attr({"data-line-section":"summary",title:"Exportar resumen","aria-label":"Exportar resumen"}));
    const points = phaseMetrics.dip.starts+phaseMetrics.swell.starts+phaseMetrics.pulse.starts;
    const hasNeutral = result.neutral.starts || result.neutral.durationMs || result.neutral.partial;
    $(".linePdf").prop("disabled",!!eventHistory.controller || until<=from || !intervals.length)
        .off("click").on("click",function(){configureLineReport(result,intervals,from,until,title,this.dataset.lineSection);});
    renderLineTotals(result,intervals,from,until);
    if (note) host.append($("<small>").text(note));
    if (until < to && until > from) host.append($("<small>").text("Hasta "+formatEventHistoryTime(until)));
    const headline = $("<p>").appendTo(host);
    if (!coverage && !count) headline.text("Sin datos suficientes para reconstruir el estado de la red.");
    else {
        const text = count === 1 ? "Se registró 1 corte" : count ? "Se registraron "+count+" cortes" : "No se registraron nuevos cortes";
        headline.append($("<strong>").text(text));
        if (coverage) headline.append(" · ",$("<strong>").text(duration(gridMetrics.outage.durationMs))," sin tensión");
        if (outages.some(item=>item.carried)) headline.append(" · Un corte venía del período anterior");
    }
    const metrics = $("<div>").addClass("lineMetrics").appendTo(host);
    // Agrega al resumen la magnitud label, el tiempo value y su contexto detail.
    function metric(label,value,detail) {
        metrics.append($("<div>").append($("<span>").text(label),$("<b>").text(value),$("<small>").text(detail)));
    }
    if (coverage) {
        metric("Disponibilidad",((coverage-gridMetrics.outage.durationMs)*100/coverage).toLocaleString("es-AR",{maximumFractionDigits:4})+" %","Tiempo registrado sin corte general");
        metric("Estado normal",duration(coverage-result.abnormal),"Sobre el tiempo reconstruido");
        metric("Fuera de normal",duration(result.abnormal),"Incluye cortes y otras anomalías");
        metric("Otras anomalías",duration(gridMetrics.abnormal.durationMs),"Sin contar cortes");
        for (const [name,cut] of [["Corte más corto",result.shortest],["Corte más largo",result.longest]])
            metric(name,cut ? duration(cut.duration) : "—",cut ? formatEventHistoryTime(cut.start) : "Sin cortes completos");
    }
    if (result.phases.some(Boolean)) {
        const loss = gridMetrics.phaseLoss;
        metric("Pérdida parcial",duration(loss.durationMs),eventEpisodeCount(loss));
        for (const [label,key] of [["Baja tensión","low"],["Alta tensión","high"]])
            metric(label,duration(phaseMetrics[key].durationMs),eventEpisodeCount(phaseMetrics[key]));
    }
    if (hasNeutral) metric("Anomalía de neutro",result.neutral.partial && !result.neutral.durationMs ?
        "No verificable" : duration(result.neutral.durationMs),eventEpisodeCount(result.neutral));
    const missing = until-from-coverage;
    if (points || result.phases.some(Boolean)) {
        host.append($("<p>").addClass("linePoints").text("Eventos RST · "+phaseMetrics.dip.starts+" DIP · "+
            phaseMetrics.swell.starts+" SWELL · "+phaseMetrics.pulse.starts+" picos de corriente"));
    }
    if (missing >= 1 && coverage) host.append($("<small>").text("Sin estado de red verificable: "+duration(missing)+"."));
    if (outages.some(item=>!item.complete)) host.append($("<small>").text("Los extremos solo comparan cortes con inicio y fin confirmados dentro del período."));
    if (outages.some(item=>item.estimated)) host.append($("<small>").text("El tiempo sin tensión incluye cierres estimados al arrancar el medidor."));
    if (!outages.length && !result.phases.some(Boolean)) return;
    drawBalanceTables(details,result);
}

// Muestra en details los tiempos y cortes del balance result.
function drawBalanceTables(details,result) {
    const {outages} = result, duration = formatEventStatisticsDuration;
    // Crea una tabla con los titulos labels en el detalle del periodo.
    function table(labels) {
        const table = $("<table>").addClass("table table-sm mb-2");
        const row = $("<tr>").appendTo($("<thead>").appendTo(table));
        for (const label of labels) row.append($("<th>").text(label));
        details.append($("<div>").addClass("table-responsive").append(table));
        return $("<tbody>").appendTo(table);
    }
    if (result.phases.some(Boolean)) {
        details.append($("<h3>").text("Tiempo acumulado por fase"));
        const rows = table(["Fase","Sin tensión","Baja tensión","Alta tensión"]);
        result.phases.forEach((values,i)=>{
            const row = $("<tr>").append($("<th>").attr("data-line-phase","RST"[i]).text("RST"[i])).appendTo(rows);
            for (const key of ["outage","low","high"]) row.append($("<td>").text(values ?
                duration(values[key].durationMs)+(values[key].partial ? " (parcial)" : "") : "Sin datos"));
        });
    }
    if (outages.length) {
        details.append($("<h3>").text("Cortes de red en el período"));
        const rows = table(["Corte de red","Fin","Tiempo en el período"]);
        for (const cut of outages) {
            const row = $("<tr>").appendTo(rows);
            for (const value of lineCutCells(cut)) row.append($("<td>").text(value));
        }
    }
}

// Describe el tramo cut sin atribuirle transiciones fuera de los limites consultados.
function lineCutCells(cut) {
    return [cut.carried ? "Desde antes del período" : (cut.startKnown ? "" : "Observado desde ")+formatEventHistoryTime(cut.start),
        cut.endKnown ? formatEventHistoryTime(cut.end)+(cut.estimated ? " (estimado)" : "") : "Sin cierre en el período",
        cut.valid ? formatEventStatisticsDuration(cut.duration) : "No verificable"];
}

// Dibuja las duraciones de phases en una escala comun; los rotulos conservan los valores breves.
function phaseTimePlot(phases) {
    const canvas = document.createElement("canvas");
    canvas.width = 1400;
    canvas.height = 400;
    const ctx = canvas.getContext("2d");
    const types = [["outage","Sin tensión"],["low","Baja tensión"],["high","Alta tensión"]];
    const max = Math.max(1,...phases.flatMap(values=>types.map(([key])=>values?.[key].durationMs || 0)));
    ctx.fillStyle = "#fff";
    ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.textBaseline = "middle";
    types.forEach(([key,label],i)=>{
        const x = 10+i*466;
        ctx.fillStyle = "#135e65";
        ctx.font = "bold 27px Arial";
        ctx.fillText(label,x,30);
        phases.forEach((values,j)=>{
            const y = 85+j*109, phase = "RST"[j], metric = values?.[key];
            ctx.fillStyle = "#243b44";
            ctx.font = "bold 25px Arial";
            ctx.fillText(phase,x,y);
            ctx.font = "25px Arial";
            ctx.fillText(metric ? formatEventStatisticsDuration(metric.durationMs)+(metric.partial?" *":"") : "Sin datos",x+42,y);
            if (!metric) return;
            ctx.fillStyle = "#edf2f4";
            ctx.fillRect(x,y+25,418,17);
            ctx.fillStyle = appPhaseColor(phase);
            ctx.fillRect(x,y+25,418*metric.durationMs/max,17);
        });
    });
    return canvas.toDataURL();
}


// Pinta tablas y graficas usando las entradas seleccionadas en Estadisticas; no recibe parametros.
function renderEventStatistics() {
    if (!eventHistory.range || !eventHistory.result) return;
    const {from, to} = eventHistory.range;
    renderLineBalance(eventHistory.result.intervals,from,to);
    const subjects = [...eventStatisticsSubjects];
    const {result,types} = lineDistribution(eventHistory.result.intervals,from,Math.min(Date.now(),to),subjects,$("#eventStatisticsUnit").val(),eventHistory.types);
    const kind = eventStatisticsKind(new Set(types.map(type=>type.key)));
    const unitName = {hour:"hora",day:"día",week:"semana",month:"mes"}[result.unit];
    const allPhases = [0, 1, 2, 3].every(subject => subjects.includes(subject));
    const scope = subjects.length === 1 ? subjects[0] === 4 ? "Red" : ["Fase R", "Fase S", "Fase T", "Neutro"][subjects[0]] :
        allPhases ? "RSTN · tiempo sin duplicar solapamientos" : subjects.length ? subjects.map(gridSubjectName).join(" + ") + " · tiempo sin duplicar solapamientos" : "Sin entradas";
    $("#eventStatisticsStatus").text(scope + " · " + (eventHistory.controller ? "provisional" : "registros recibidos") + " · por " + unitName);
    const partial = result.summary.reduce((total, row) => total + Object.values(row.values).reduce((sum, metric) => sum + metric.partial, 0), 0);
    $("#eventStatisticsNote").text("Cada episodio se cuenta una vez, en el intervalo en que empezó. Su duración se reparte entre los intervalos afectados. RST agrupa coincidencias del mismo tipo (5 s para estados, 1 s para puntuales). El neutro se cuenta por separado." +
        (partial ? " * "+partial+" tramos incompletos no suman duración; se cuentan si se conoce cuándo comenzaron." : ""));
    drawDistributionTables(result,types,subjects);
    const rows=$("#eventStatisticsRows");
    if (result.limited) rows.append($("<tr>").append($("<td>").attr("colspan", types.length + 1).addClass("text-danger").text("El rango supera 1000 intervalos. Seleccione una agrupacion mayor.")));
    renderEventStatisticsCharts(result, new Set(types.map(type => type.key)), subjects.length > 0, kind);
}

if (typeof module !== "undefined") module.exports = {buildLineBalance, buildEventStatistics, calculateEventStatistics, eventStatisticsGranularity, eventStatisticsChartData, formatEventStatisticsDuration, eventStatisticsTimeInterval};
