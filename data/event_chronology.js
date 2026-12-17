// Agrupa entradas ordenadas por instante; describe identifica la transicion sin confundir los codigos de Red y fase.
function chronologyGroups(items, describe) {
    const groups = [];
    let row;
    for (const item of [...items].sort((a,b)=>a.start-b.start)) {
        const name = describe(item);
        if (!row || row.name !== name || row.current !== item.current || item.start-row.start >= 60000 ||
            row.cells[item.subject] || !item.startKnown || !row.known || (!item.point && !item.previous)) {
            row = {name, start:item.start, known:item.startKnown, current:item.current, cells:{}};
            groups.push(row);
        }
        row.cells[item.subject] = item;
    }
    return groups;
}

// Formatea ms; offset antepone el signo a los desfases no nulos.
function chronologyOffset(ms, offset = true) {
    const sign = offset && ms > 0 ? "+" : "";
    if (ms < 10000) return sign + String(Math.round(ms*10)/10).replace(".", ",") + " ms";
    const step = ms >= 3600000 ? 100 : 10;
    const delta = Math.round(ms/step)*step;
    const hours = Math.floor(delta/3600000), minutes = Math.floor(delta/60000)%60, seconds = delta%60000/1000;
    const parts = [];
    if (hours) parts.push(hours + " h");
    if (minutes) parts.push(minutes + " min");
    if (seconds) parts.push(seconds.toFixed(hours ? 1 : 2).replace(".", ",") + " s");
    return sign + parts.join(" ");
}

// Devuelve el cambio de estado o puntual de item con nombres equivalentes para cortes.
function chronologyName(item) {
    if (item.point) return ["","DIP","Swell","Pico de corriente"][item.point] || eventHistoryName(item);
    const name = state => eventHistoryName({...item,state}).replace("Sin tensión","Corte");
    return (item.current ? "I · " : "") + (item.previous ? name(item.previous) + " → " : "") + name(item.state);
}

// Agrupa antes de recortar: la marca de Red puede quedar entre las de R, S y T.
// item delimita el tramo, intervals aporta los cambios y describe identifica transiciones iguales.
function chronologyRange(item, intervals, describe) {
    if (item.point) return [item];
    const network = item.subject === 4, margin = network ? 60000 : 0;
    const candidates = intervals.filter(r => (network || r.subject === item.subject) &&
        r.start >= item.start-margin && r.start <= item.end+margin && (r.point || r.previous || r.key === item.key));
    const result = [];
    for (const group of chronologyGroups(candidates,describe)) {
        const anchor = group.cells[item.subject];
        const edge = anchor && !anchor.point && anchor.lane === item.lane &&
            (anchor.start === item.start || (item.endKnown || item.parts) && anchor.start === item.end);
        for (const entry of Object.values(group.cells)) {
            if (edge || entry.start >= item.start && entry.start < item.end) result.push(entry);
        }
    }
    return result.sort((a,b)=>a.start-b.start);
}

// Selecciona estados y puntuales del intervalo item sin pedir nuevas capturas.
function incidentChronology(item) {
    return chronologyRange(item,eventHistory.result.intervals,chronologyName);
}

// Traduce el intervalo entry a una marca relativa al instante origin para la lista detallada.
function chronologyMarker(entry,origin) {
    return {entry,at:entry.start-origin,durationMs:entry.point && entry.endKnown ? entry.end-entry.start : 0,
        state:{subject:entry.subject,isPoint:!!entry.point,pointType:entry.point,isCurrent:entry.current,
            previous:entry.previous,current:entry.state}};
}

// Cuenta los puntuales de items antes de agrupar las transiciones por fase.
function chronologyCounts(items) {
    return ["DIP","Swell","Picos de corriente"].map((name,index) =>
        [name,items.filter(item=>item.point===index+1).length]);
}

// Construye la matriz de items en host. El callback opcional select abre la celda y nextPage pagina el informe.
function drawChronology(host, items, select, nextPage, neutral = false) {
    const columns = neutral || items.some(item=>item.subject===3) ? [4,0,1,2,3] : [4,0,1,2];
    if (!nextPage) reportNode(host,"p",chronologyCounts(items).map(([name,n])=>name+": "+n).join(" · "));
    let table;
    for (const group of chronologyGroups(items,chronologyName)) {
        if (nextPage && host.lastElementChild.getBoundingClientRect().bottom > host.getBoundingClientRect().bottom - (table ? 155 : 205)) {
            host = nextPage();
            table = null;
        }
        if (!table) {
            table = reportNode(host,"table");
            table.className = "chronology";
            const cols = reportNode(table,"colgroup");
            for (const width of [20,22,...columns.map(()=>58/columns.length)]) reportNode(cols,"col").style.width = width+"%";
            const header = reportNode(table,"tr");
            for (const label of ["Fecha y hora","Transición",...columns.map(id=>["R","S","T","N","Red"][id])])
                reportNode(header,"th",label);
            columns.forEach((id,i)=>{
                const cell=header.cells[i+2];
                if (select) cell.dataset.linePhase="RSTN"[id] || "grid";
                else markReport(cell,reportPhaseInk(id));
            });
        }
        const row = reportNode(table,"tr");
        row.style.backgroundColor = eventHistoryColor(Object.values(group.cells)[0])+"22";
        const time = reportTime(group.start).split(", ");
        const stamp = reportNode(row,"td",time.pop());
        reportNode(stamp,"small",time.join("") + (group.known ? "" : " · estimado"));
        reportNode(row,"td",group.name);
        for (const id of columns) {
            const cell = reportNode(row,"td"), item = group.cells[id];
            if (!item) continue;
            const offset = chronologyOffset(item.start-group.start);
            const target = reportNode(cell,select ? "button" : "div");
            target.className = "chronoTimes";
            reportNode(target,"span","→ " + offset);
            if (select) {
                target.type = "button";
                target.title = eventHistoryLaneName(item.lane)+" · "+reportTime(item.start);
                target.onclick = () => select(item);
            }
            if (item.startKnown && item.endKnown) reportNode(target,"b","Dur: "+chronologyOffset(item.end-item.start,false)+(item.uncertain?" *":""));
        }
    }
}

// Alterna lista y matriz del historial con los filtros activos; sin parametros.
function renderHistoryMatrix() {
    const compact = $("#historyListMode").val()==="matrix";
    $("#eventHistoryRows").closest(".table-responsive").toggle(!compact);
    const host = $("#historyMatrix").empty();
    if (compact && eventHistory.plot) {
        const items = currentLineRecords().filter(r=>r.start>=eventHistory.range.from && r.start<eventHistory.range.to && (r.point || r.previous || r.state>1));
        drawChronology(host[0],items,r=>openEventHistoryPreview(r.key),null,eventHistory.lane==="all" || eventHistory.lane==="3:V");
    }
}

// Conserva las marcas de las curvas visibles y suma puntuales del periodo normal que no estan en las capturas de borde.
function renderDetailedMarkers(state) {
    if (!state.item || $("#previewListMode").val() !== "full") return;
    const markers = [...state.markers];
    if (!state.item.point && state.item.state === 1 && !state.item.parts) {
        const key = m => [m.state.subject,m.state.pointType,Math.round(m.at*10)].join(":");
        const seen = new Set(markers.filter(m=>m.state?.isPoint).map(key));
        for (const entry of incidentChronology(state.item)) {
            if (!entry.point) continue;
            const marker = chronologyMarker(entry,state.item.start);
            if (!seen.has(key(marker))) markers.push(marker);
        }
        markers.sort((a,b)=>a.at-b.at);
    }
    renderEventHistoryPreviewRecords(state.item.scope ? markers :
        eventHistoryPreviewVisibleMarkers(markers,state.item,state.signals),state.item.start);
}

// Alterna la lista original y la cronologia de la ventana seleccionada; sin parametros.
function renderPreviewMatrix() {
    const state = eventHistoryPreview, compact = $("#previewListMode").val()==="compact";
    $("#eventHistoryPreviewRecords").toggleClass("d-none",compact);
    const host = $("#previewMatrix").empty();
    if (!state.item) return;
    if (!compact) {
        renderDetailedMarkers(state);
        return;
    }
    drawChronology(host[0],incidentChronology(state.item),item=>{
        const at = item.start-state.item.start;
        if (!state.sections.some(s=>s.start<=at && s.end>=at)) return openEventHistoryPreview(item.key);
        state.viewMode = "section";
        state.sectionAt = at;
        renderEventHistoryPreviewSections();
        setEventHistoryPreviewRange(state.range);
    },null,state.signals.has("vn") || state.signals.has("inn"));
}

if (typeof module !== "undefined") module.exports = {chronologyGroups, chronologyOffset, chronologyRange};
