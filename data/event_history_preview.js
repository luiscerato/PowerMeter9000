const eventHistoryPreview = {controller: null, token: 0, event: null, item: null, edge: "start", charts: [], waves: [],
    events: [], fastSegments: [], waveSegments: [], markers: [], range: null, loading: false, pan: false, syncing: false,
    sections: [], viewMode: "auto", sectionAt: 0, signals: new Set(), chartLimits: {}, chartSignals: {}};

// Describe un tramo para hover y foco; item contiene entrada, limites y capturas fuente.
function eventHistoryTooltip(item) {
    const normalTail = item.lastObserved && item.state === 1 && !item.point;
    return eventHistoryLaneName(item.lane) + " · " + eventHistoryName(item) + (item.startKnown ? "\nInicio: " : "\nObservado desde (inicio desconocido): ") + formatEventHistoryTime(item.start) +
        "\nFinal: " + (item.endKnown ? formatEventHistoryTime(item.end) : normalTail ? "Último estado registrado" :
            item.uncertain ? "Sin cierre verificable" : "Ultimo estado hasta " + formatEventHistoryTime(item.end)) +
        "\nDuracion: " + (item.startKnown && item.endKnown || item.sequence && !item.uncertain ?
            formatGridDuration(item.end - item.start) + (item.endKnown ? "" : " hasta limite consultado") :
            normalTail ? "No verificable con los FAST disponibles" : "Tramo parcial") +
        "\nCapturas: " + item.ids.map(id => "#" + id).join(", ") + "\nClic para ver informacion y graficas";
}

// Libera tooltips antes de reconstruir los botones del selector scope.
function disposeEventHistoryTooltips(scope = "#eventHistory") {
    document.querySelectorAll(scope + " [data-history-tooltip]").forEach(element => bootstrap.Tooltip.getInstance(element)?.dispose());
    document.querySelectorAll(scope + " [data-bs-toggle='dropdown']").forEach(element => bootstrap.Dropdown.getInstance(element)?.dispose());
}

// Agrega tooltips accesibles a los botones del selector scope.
function initEventHistoryTooltips(scope = "#eventHistory") {
    document.querySelectorAll(scope + " [data-history-tooltip]").forEach(element => {
        new bootstrap.Tooltip(element, {container: "body", customClass: "eventHistoryTooltip", delay: {show: 250, hide: 50}});
    });
}

// Selecciona la captura mas cercana al borde pedido; item es el tramo, captures sus resumenes y edge inicio/final.
function eventHistoryPreviewSource(item, captures, edge) {
    const at = edge === "end" ? item.end : item.start;
    const ids = eventHistoryPreviewCaptureIds(item, captures);
    let best = ids[0], distance = Infinity;
    for (const capture of captures.filter(capture => ids.includes(capture.id))) {
        for (const record of capture.records) {
            if (!eventHistoryPreviewMatchesItem(record.states, item)) continue;
            const delta = Math.abs(capture.timestamp + record.offsetMs - at);
            if (delta < distance) { distance = delta; best = capture.id; }
        }
    }
    return best;
}

// Comprueba si un estado corresponde a la fase, magnitud y tipo puntual del tramo; states son los datos decodificados.
function eventHistoryPreviewMatchesItem(states, item) {
    if (states.subject !== item.subject) return false;
    if (item.point) return !!states.isPoint && states.pointType === item.point;
    return !states.isPoint && !!states.isCurrent === !!item.current;
}

// Devuelve capturas con ocurrencias del mismo tramo; item es el tramo y captures las capturas resumidas.
function eventHistoryPreviewCaptureIds(item, captures) {
    const matches = captures.filter(capture => item.ids.includes(capture.id) &&
        capture.records.some(record => eventHistoryPreviewMatchesItem(record.states, item))).map(capture => capture.id);
    return matches.length ? matches : item.ids;
}

// Limita las marcas visibles a la fase, magnitud y tipo seleccionados; markers son las marcas FAST.
function eventHistoryPreviewLaneMarkers(markers, item) {
    return markers.filter(marker => marker.state && eventHistoryPreviewMatchesItem(marker.state, item));
}

// Filtra ocurrencias con las fases y magnitudes visibles; signals contiene claves como vr e is.
function eventHistoryPreviewVisibleMarkers(markers, item, signals) {
    return markers.filter(marker => {
        const state = marker.state;
        if (!state) return false;
        if (state.subject === 4) return item.subject === 4;
        const phase = ["r", "s", "t", "n"][state.subject];
        if (!phase) return false;
        const current = !!(state.isCurrent || state.isPoint && state.pointType === 3);
        return signals.has((current ? "i" : "v") + phase);
    });
}

// Inicializa la ventana independiente del visor original; no recibe parametros.
function initEventHistoryPreview() {
    initEventReport();
    $("#incidentScope input").on("change",function () {
        openEventHistoryPreview(eventHistory.selected,eventHistoryPreview.edge,null,this.value);
    });
    $("#previewListMode").on("change",renderPreviewMatrix);
    const modal = document.getElementById("eventHistoryPreview");
    document.body.appendChild(modal);
    $(modal).on("shown.bs.modal", () => loadEventHistoryPreviewCapture());
    $(modal).on("hide.bs.modal", () => { cancelEventHistoryPreview(); setEventHistoryPreviewFullscreen(false); });
    $("#eventHistoryPreviewExpand").on("click", () => setEventHistoryPreviewFullscreen(!modal.querySelector(".modal-dialog").classList.contains("modal-fullscreen")));
    modal.addEventListener("keydown", event => {
        if (event.key === "Escape" && modal.querySelector(".modal-fullscreen")) {
            event.preventDefault(); event.stopImmediatePropagation(); setEventHistoryPreviewFullscreen(false);
        }
    }, true);
    $("#eventHistoryPreviewCapture").on("change", () => {
        eventHistoryPreview.event = eventHistoryPreview.events.find(event => event.id === Number($("#eventHistoryPreviewCapture").val())) || null;
        $("#eventHistoryPreviewDetails").prop("disabled", !eventHistoryPreview.event);
    });
    $("#eventHistoryPreviewFull").on("click", () => {
        eventHistoryPreview.viewMode = "all"; setEventHistoryPreviewRange(null); renderEventHistoryPreviewSections();
    });
    $("#eventHistoryPreviewPan").on("change", function () {
        eventHistoryPreview.pan = this.checked;
        for (const chart of eventHistoryPreview.charts) {
            chart.options.zoomEnabled = chart.zoomEnabled = !this.checked;
            chart.options.panEnabled = chart.panEnabled = this.checked; chart.render();
        }
        $("#eventHistoryPreview .eventHistoryPanButton").toggleClass("active", this.checked).attr("aria-pressed", String(this.checked));
    });
    $("#eventHistoryPreviewLink").on("change", function () {
        if (this.checked) setEventHistoryPreviewRange(eventHistoryPreview.range);
    });
    $("#eventHistoryPreviewTall").on("change", function () {
        $("#eventHistoryPreview").toggleClass("eventHistoryTallCharts", this.checked);
        requestAnimationFrame(() => eventHistoryPreview.charts.forEach(chart => chart.render()));
    });
    initEventHistorySignalControls();
    initEventHistoryChartTools();
    $("#eventHistoryPreviewDetails").on("click", () => {
        const event = eventHistoryPreview.event;
        if (!event) return;
        closeEventHistoryPreview(); showAppPage("gridEvents"); loadGridEvent({i: event.id, t: event.timestamp});
    });
}

// Instala controles independientes en FAST y Wave; no recibe parametros.
function initEventHistoryChartTools() {
    for (const [target, title] of [["eventHistoryPreviewFast", "FAST"], ["eventHistoryPreviewWave", "oscilografía"]]) {
        const chart = $("#" + target), tools = $("<div class='eventHistoryChartTools d-none'>");
        chart.wrap("<div class='eventHistoryChartFrame'></div>");
        const button = (icon, label) => $("<button type='button' class='btn btn-sm btn-outline-secondary materialIconButton'>")
            .attr({title: label + " " + title, "aria-label": label + " " + title}).html(materialIconSvg(icon, "controlIcon"));
        const expand = button("fullscreen", "Ampliar").on("click", () => {
            chart.parent().toggleClass("eventHistoryChartExpanded");
            expand.attr("aria-pressed", String(chart.parent().hasClass("eventHistoryChartExpanded")));
            eventHistoryPreview.charts.find(item => item.options.signalTarget === target)?.render();
        });
        const pan = button("open_with", "Mover").addClass("eventHistoryPanButton").attr("aria-pressed", "false").on("click", () => {
            $("#eventHistoryPreviewPan").prop("checked", !eventHistoryPreview.pan).trigger("change");
        });
        const reset = button("autorenew", "Restablecer zoom de").on("click", () => {
            const current = eventHistoryPreview.charts.find(item => item.options.signalTarget === target);
            if (!current) return;
            if ($("#eventHistoryPreviewLink").prop("checked")) {
                eventHistoryPreview.viewMode = "all"; setEventHistoryPreviewRange(null); renderEventHistoryPreviewSections();
            } else {
                const limits = eventHistoryPreviewBounds();
                current.options.axisX.viewportMinimum = limits[0]; current.options.axisX.viewportMaximum = limits[1]; updateEventHistorySignals();
            }
        });
        const settings = $("<details class='eventHistoryChartSettings'><summary title='Escalas' aria-label='Escalas'>" + materialIconSvg("settings", "controlIcon") + "</summary></details>");
        const form = $("<form class='eventHistoryChartScale'>");
        for (const [key, label] of [["vmin", "V mín"], ["vmax", "V máx"], ["imin", "I mín"], ["imax", "I máx"]]) {
            const input = $("<input type='number' step='any' class='form-control form-control-sm'>").attr({name: key, "aria-label": label});
            const calculate = $("<button type='button' class='btn btn-sm btn-outline-secondary'>").attr({title: "Calcular " + label, "aria-label": "Calcular " + label})
                .html(materialIconSvg("autorenew", "controlIcon")).on("click", () => {
                    const current = eventHistoryPreview.charts.find(item => item.options.signalTarget === target);
                    if (!current) return;
                    const axis = eventHistoryPreviewAxis(current.options.data, key[0] === "v" ? "voltage" : "current", eventHistoryChartSignals(current), undefined, undefined, eventHistoryChartRange(current));
                    input.val(Number(axis[key.endsWith("min") ? "minimum" : "maximum"].toPrecision(8))).data("manual", true);
                });
            form.append($("<label>").text(label).append(input, calculate));
        }
        const shortcuts = $("<div class='eventHistoryChartShortcuts' role='group' aria-label='Señales visibles'>");
        for (const [label, keys] of [["V", ["vr","vs","vt","vn"]], ["I", ["ir","is","it","inn"]],
            ...["R","S","T","N"].map((phase, index) => [phase, eventHistorySignalDefinitions().filter(signal => signal[4] === index).map(signal => signal[1])])]) {
            const toggle = $("<button type='button' class='btn btn-sm btn-outline-secondary'>").text(label).attr("aria-label", "Alternar " + label).on("click", () => {
                const current = eventHistoryPreview.charts.find(item => item.options.signalTarget === target);
                if (!current) return;
                const available = new Set(current.options.data.map(series => series.signalKey));
                eventHistoryPreview.chartSignals[target] = toggleEventHistorySignals(eventHistoryChartSignals(current), keys.filter(key => available.has(key)));
                updateEventHistorySignals(); syncEventHistoryChartSettings(form, target);
            });
            if ("RSTN".includes(label)) toggle.attr("data-line-phase",label);
            toggle.data("signals", keys); shortcuts.append(toggle);
        }
        form.append(shortcuts, $("<button type='submit' class='btn btn-sm btn-primary me-1'>").text("Aplicar"),
            $("<button type='button' class='btn btn-sm btn-outline-secondary'>").text("Automático").on("click", () => {
                eventHistoryPreview.chartLimits[target] = {}; updateEventHistorySignals(); syncEventHistoryChartSettings(form, target);
            }));
        settings.find("summary").on("click", () => { if (!settings.prop("open")) syncEventHistoryChartSettings(form, target); });
        form.on("submit", event => {
            event.preventDefault();
            const limits = {};
            form.find("input").each(function () { if ($(this).data("manual") && this.value !== "") limits[this.name] = Number(this.value); });
            if ((limits.vmin != null && limits.vmax != null && limits.vmin >= limits.vmax) ||
                (limits.imin != null && limits.imax != null && limits.imin >= limits.imax)) {
                form.find("input").get(0).setCustomValidity("El mínimo debe ser menor al máximo."); form.find("input").get(0).reportValidity(); return;
            }
            form.find("input").get(0).setCustomValidity("");
            eventHistoryPreview.chartLimits[target] = limits; settings.removeAttr("open"); updateEventHistorySignals();
        });
        form.on("input", "input", function () { $(this).data("manual", this.value !== ""); form.find("input").get(0).setCustomValidity(""); });
        settings.append(form);
        const save = button("save", "Guardar imagen de").on("click", () => {
            eventHistoryPreview.charts.find(item => item.options.signalTarget === target)?.exportChart({format: "png"});
        });
        tools.append(expand, pan, reset, settings, save); chart.after(tools);
    }
}

// Actualiza limites y accesos del panel; form es el formulario y target identifica la grafica.
function syncEventHistoryChartSettings(form, target) {
    const chart = eventHistoryPreview.charts.find(item => item.options.signalTarget === target);
    if (!chart) return;
    const limits = eventHistoryPreview.chartLimits[target] || {};
    for (const [prefix, kind] of [["v", "voltage"], ["i", "current"]]) {
        const axis = eventHistoryPreviewAxis(chart.options.data, kind, eventHistoryChartSignals(chart), limits[prefix + "min"], limits[prefix + "max"], eventHistoryChartRange(chart));
        for (const [suffix, property] of [["min", "minimum"], ["max", "maximum"]]) {
            const key = prefix + suffix, input = form.find("[name=" + key + "]");
            input.val(Number(axis[property].toPrecision(8))).data("manual", limits[key] != null)
                .attr("title", limits[key] != null ? "Límite manual" : "Límite automático");
        }
    }
    form.find(".eventHistoryChartShortcuts button").each(function () {
        const available = new Set(chart.options.data.map(series => series.signalKey));
        const keys = $(this).data("signals").filter(key => available.has(key)), selected = keys.filter(key => eventHistoryChartSignals(chart).has(key)).length;
        $(this).prop("disabled", !keys.length).toggleClass("active", keys.length > 0 && selected === keys.length).toggleClass("signalPartial", selected > 0 && selected < keys.length)
            .attr("aria-pressed", keys.length > 0 && selected === keys.length ? "true" : selected ? "mixed" : "false");
    });
}

// Destruye graficas y cancela respuestas pendientes al cerrar/cambiar; no recibe parametros.
function cancelEventHistoryPreview() {
    ++eventHistoryPreview.token;
    eventHistoryPreview.controller?.abort(); eventHistoryPreview.controller = null;
    for (const chart of eventHistoryPreview.charts) chart.destroy();
    $("#eventHistoryPreviewFast, #eventHistoryPreviewWave").addClass("d-none");
    $("#eventHistoryPreview .eventHistoryChartTools").addClass("d-none");
    $("#eventHistoryPreview .eventHistoryChartFrame").removeClass("eventHistoryChartExpanded");
    eventHistoryPreview.charts = []; eventHistoryPreview.event = null; eventHistoryPreview.waves = [];
    eventHistoryPreview.events = []; eventHistoryPreview.fastSegments = []; eventHistoryPreview.waveSegments = [];
    eventHistoryPreview.markers = []; eventHistoryPreview.range = null; eventHistoryPreview.loading = false;
    eventHistoryPreview.sections = []; eventHistoryPreview.viewMode = "auto";
    $("#eventHistoryPreviewSections, #eventHistoryPreviewSectionStatus").empty();
    $("#eventHistoryPreviewRecords").addClass("d-none").find("tbody").empty();
    $("#eventHistoryPreviewWarnings").empty();
    $("#eventHistoryPreviewDetails").prop("disabled", true);
}

// Cierra una vista previa si esta abierta; no recibe parametros.
function closeEventHistoryPreview() {
    const modal = document.getElementById("eventHistoryPreview");
    if (modal) bootstrap.Modal.getInstance(modal)?.hide();
    cancelEventHistoryPreview();
}

// Busca los vecinos de item en la misma pista filtrada, separando puntos de estados.
function historyNeighbors(item) {
    const items = (eventHistory.plot?.items || []).filter(other => other.subject === item.subject &&
        !!other.point === !!item.point && (other.point || !other.current || other.state > 1))
        .sort((a,b) => a.start - b.start);
    const index = items.findIndex(other => other.key === item.key);
    return index < 0 ? {} : {"-1":items[index - 1], "1":items[index + 1]};
}

// Agrupa estados consecutivos de la pista elegida (item) en intervals; stableMs confirma el retorno.
function historyIncident(item, intervals, stableMs = 60000) {
    if (item.point || item.current || !item.state) return null;
    const lane = intervals.filter(r => !r.point && r.lane === item.lane && r.end >= r.start)
        .sort((a,b) => a.start - b.start);
    const index = lane.findIndex(r => r.key === item.key);
    if (index < 0) return null;
    // Solo atraviesa un retorno corto si hay otra anomalia registrada a continuacion.
    const connected = i => lane[i].endKnown && !lane[i].continuityLost && lane[i+1].startKnown &&
        lane[i].end === lane[i+1].start;
    const included = i => lane[i].state > 1 || (i > 0 && i+1 < lane.length && lane[i].state === 1 &&
        !lane[i].uncertain && lane[i].end-lane[i].start < stableMs && connected(i-1) && connected(i) &&
        lane[i-1].state > 1 && lane[i+1].state > 1);
    if (!included(index)) return null;
    let first = index, last = index;
    while (first && connected(first-1) && included(first-1)) first--;
    while (last+1 < lane.length && connected(last) && included(last+1)) last++;
    const parts = lane.slice(first,last+1), start = lane[first].start, end = lane[last].end;
    const next = lane[last+1];
    const restored = next && connected(last) && next.state === 1;
    const confirmed = !!restored && !next.uncertain && next.end-end >= stableMs;
    const ids = new Set(parts.flatMap(part => part.ids));
    const rows = [...parts];
    for (const other of intervals) {
        if (other.subject !== item.subject && !(item.subject === 4 && other.subject < 3)) continue;
        if (other.point || other.current) {
            if (other.start >= start && other.start < end) other.ids.forEach(id => ids.add(id));
            continue;
        }
        if (other.subject === item.subject || other.end <= start || other.start >= end) continue;
        rows.push({...other, start:Math.max(start,other.start), end:Math.min(end,other.end)});
        if (other.state > 1) other.ids.forEach(id => ids.add(id));
    }
    return {...item, start, end, startKnown:lane[first].startKnown, endKnown:confirmed,
        uncertain:parts.some(p => p.uncertain || p.continuityLost), ids:[...ids], parts, rows,
        pendingReturn:!!restored && !confirmed};
}

// Formatea ms sin perder segundos en incidentes de varias horas.
function incidentDuration(ms) {
    const seconds = Math.floor(ms/1000);
    return seconds < 60 ? (ms/1000).toFixed(3).replace(/\.?0+$/, "") + " s" :
        [Math.floor(seconds/3600), Math.floor(seconds/60)%60, seconds%60].map(n => String(n).padStart(2,"0")).join(":");
}

// Describe los tiempos de incident por pista, sin sumar fases que ocurren en paralelo.
function incidentBreakdown(incident) {
    const totals = new Map(), rows = [];
    for (const part of incident.rows) {
        const name = eventHistoryLaneName(part.lane) + " · " + (part.state === 1 && part.lane === incident.lane ?
            "Retorno transitorio" : eventHistoryName(part));
        const ms = part.end-part.start;
        totals.set(name,(totals.get(name) || 0)+ms);
        rows.push([name + (part.uncertain ? " (parcial)" : ""), reportTime(part.start), reportTime(part.end), incidentDuration(ms)]);
    }
    return {rows, totals:[...totals].map(([name,ms]) => name + ": " + incidentDuration(ms))};
}

// Selecciona en captures los dos bordes reales de item normal, sin confundir el inicio de un corte con su retorno.
function normalBoundaryItem(item, captures) {
    const edges = [], ids = new Set(item.ids);
    for (const capture of captures) {
        if (!ids.has(capture.id)) continue;
        for (const record of capture.records) {
            if (!eventHistoryPreviewMatchesItem(record.states,item)) continue;
            const at = capture.timestamp + record.offsetMs;
            if ((record.states.current === 1 && Math.abs(at-item.start)<1) ||
                (item.endKnown && record.states.previous === 1 && Math.abs(at-item.end)<1))
                edges.push({id:capture.id,at});
        }
    }
    return {...item, edges, ids:[...new Set(edges.map(e=>e.id))]};
}

// Acota el contexto de event al punto medio entre cada borde elegido en item y el cambio vecino.
function boundaryWindow(item,event) {
    if (item.scope) {
        const start = item.start-event.timestamp, end = item.end-event.timestamp;
        let min = -Infinity, max = Infinity;
        for (const record of gridEventRecords(event)) {
            if (record.states.subject !== item.subject) continue;
            if (record.offsetMs < start-1) min = Math.max(min,(start+record.offsetMs)/2);
            if (record.offsetMs > end+1) max = Math.min(max,(end+record.offsetMs)/2);
        }
        return {min,max};
    }
    if (!item.edges) return null;
    const offsets = item.edges.filter(e=>e.id===event.id).map(e=>e.at-event.timestamp);
    const first = Math.min(...offsets), last = Math.max(...offsets);
    let min = -Infinity, max = Infinity;
    for (const record of gridEventRecords(event)) {
        if (!eventHistoryPreviewMatchesItem(record.states,item)) continue;
        if (record.offsetMs < first-1) min = Math.max(min,(first+record.offsetMs)/2);
        if (record.offsetMs > last+1) max = Math.min(max,(last+record.offsetMs)/2);
    }
    return {min,max,offsets};
}

// Arma los pares etiqueta/valor de item para la cabecera del visor y del informe.
function eventTimeFields(item) {
    const exact = item.startKnown && item.endKnown;
    return [[item.startKnown ? "Inicio" : "Observado desde",reportTime(item.start)],
        ["Fin",item.endKnown ? reportTime(item.end) : item.pendingReturn ? "Retorno por confirmar" :
            item.lastObserved && !item.uncertain && eventHistory.range.to >= Date.now()-60000 ? "Aún activo" : "Sin cierre registrado"],
        [exact ? "Duración" : "Tiempo observado",incidentDuration(Math.max(0,item.end-item.start))]];
}

// Limita el analisis al estado selected e incluye las capturas de esa entrada en intervals sin extender su duracion.
function selectedStateScope(selected, intervals) {
    const ids = new Set(selected.ids);
    for (const entry of intervals) {
        if (entry.subject === selected.subject && (entry.point || entry.current) &&
            entry.start >= selected.start && entry.start < selected.end)
            entry.ids.forEach(id => ids.add(id));
    }
    return {...selected,ids:[...ids],parts:[selected],rows:[selected],scope:"Estado seleccionado"};
}

// Resume la duracion de las condiciones anormales y de las recuperaciones breves de item.
function incidentScopeText(item) {
    const normal = item.parts.reduce((sum,r)=>sum+(r.state===1 ? r.end-r.start : 0),0);
    const abnormal = item.end-item.start-normal;
    return "Fuera de condiciones normales: " + incidentDuration(abnormal) +
        (normal ? " · Retorno transitorio: " + incidentDuration(normal) : "");
}

// Abre key en el borde edge. source identifica un reinicio independiente y scope el alcance de fase.
function openEventHistoryPreview(key, edge = "start", source = null, scope = "incident") {
    const selected = source || eventHistory.result?.intervals.find(item => item.key === key);
    if (!selected) return;
    const incident = !source && historyIncident(selected,eventHistory.result.intervals);
    const canChoose = selected.subject < 4 && incident?.parts?.length > 1;
    let item = incident || (!source && selected.state === 1 && !selected.point ?
        normalBoundaryItem(selected,eventHistory.captures) : selected);
    $("#incidentScope").prop("hidden",!canChoose);
    if (canChoose) {
        item = scope === "state" ? selectedStateScope(selected,eventHistory.result.intervals) :
            {...incident,scope:"Incidente completo"};
        $("#scopeState").prop("checked",scope === "state");
        $("#scopeIncident").prop("checked",scope !== "state");
        $("#incidentScopeInfo").text(incidentScopeText(item));
    }
    cancelEventHistoryPreview(); disposeEventHistoryTooltips();
    eventHistoryPreview.chartSignals = {}; eventHistoryPreview.chartLimits = {};
    eventHistory.selected = key; eventHistoryPreview.item = item; eventHistoryPreview.edge = edge;
    eventHistoryPreview.focusAt = (edge === "end" && selected.endKnown ? selected.end : selected.start) - item.start;
    const neighbors = source ? {} : historyNeighbors(selected);
    for (const button of document.querySelectorAll("[data-history-step]")) {
        const target = neighbors[button.dataset.historyStep];
        button.disabled = !target;
        button.onclick = target ? () => openEventHistoryPreview(target.key,"start",null,scope) : null;
    }
    eventHistoryPreview.signals = new Set(eventHistorySignalDefinitions().filter(signal =>
        signal[3] === (item.current ? "current" : "voltage") && (item.subject < 4 ? signal[4] === item.subject : signal[4] < 3)).map(signal => signal[1]));
    updateEventHistorySignals();
    const name = incident && item.parts.length > 1 ? "Incidente de suministro" : eventHistoryName(item);
    $("#eventHistoryPreviewTitle").text(eventHistoryLaneName(item.lane) + " · " + (name === "Normal" ? "Estado normal" : name));
    renderPreviewMatrix();
    const info = $("#eventHistoryPreviewInfo").empty();
    for (const [label,value] of eventTimeFields(item)) info.append($("<span>").text(label), $("<b>").text(value));
    const select = $("#eventHistoryPreviewCapture").empty();
    for (const id of incident ? item.ids : eventHistoryPreviewCaptureIds(item, eventHistory.captures)) select.append($("<option>").val(id).text("Captura #" + id));
    select.val(eventHistoryPreviewSource(item.edges ? item : selected, eventHistory.captures, edge));
    $("#eventHistoryPreviewFastStatus").text("Preparando vista previa...");
    $("#eventHistoryPreviewWaveStatus").text("");
    const modal = document.getElementById("eventHistoryPreview");
    if (modal.classList.contains("show")) loadEventHistoryPreviewCapture();
    else bootstrap.Modal.getOrCreateInstance(modal).show();
}

// Define nombre/clave/color/magnitud/fase de las senales; wave excluye el voltaje N que no se captura.
function eventHistorySignalDefinitions(wave = false) {
    return [["V R", "vr", "#d9534f", "voltage", 0], ["V S", "vs", "#278447", "voltage", 1],
        ["V T", "vt", "#337ab7", "voltage", 2], ["V N", "vn", "#c94d83", "voltage", 3],
        ["I R", "ir", "#d9534f", "current", 0], ["I S", "is", "#278447", "current", 1],
        ["I T", "it", "#337ab7", "current", 2], ["I N", "inn", "#6c757d", "current", 3]]
        .filter(signal => !wave || signal[1] !== "vn")
        .map(signal => typeof appPhaseColor === 'function' ? [signal[0],signal[1],appPhaseColor(['R','S','T','N'][signal[4]],signal[3] === 'current' ? .22 : 0),signal[3],signal[4]] : signal);
}

// Cambia senales: selection es el conjunto actual, keys las afectadas y replace selecciona solo esas claves.
function toggleEventHistorySignals(selection, keys, replace = false) {
    if (replace) return new Set(keys);
    const next = new Set(selection), enabled = !keys.every(key => next.has(key));
    for (const key of keys) { if (enabled) next.add(key); else next.delete(key); }
    return next;
}

// Crea la barra compacta por fases y magnitudes; no recibe parametros.
function initEventHistorySignalControls() {
    const definitions = eventHistorySignalDefinitions(), host = $("#eventHistoryPreviewSignals").empty();
    for (const [label, kind] of [["Fases", "phase"], ["Voltaje", "voltage"], ["Corriente", "current"]]) {
        const group = $("<div class='btn-group btn-group-sm' role='group'>").attr("aria-label", label);
        if (kind === "phase") group.append($("<span class='eventHistorySignalLabel'>").text(label));
        else group.append($("<button type='button' class='btn btn-outline-secondary'>").text(kind === "voltage" ? "V" : "I")
            .attr({"data-signals": definitions.filter(signal => signal[3] === kind).map(signal => signal[1]).join(","), "data-select-only": "false", "aria-label": "Todas las senales de " + label.toLowerCase()}));
        for (const [phase, index] of ["R", "S", "T", "N"].map((phase, index) => [phase, index])) {
            const keys = definitions.filter(signal => signal[4] === index && (kind === "phase" || signal[3] === kind)).map(signal => signal[1]);
            group.append($("<button type='button' class='btn btn-outline-secondary'>").text(phase)
                .attr({"data-line-phase":phase, "data-signals": keys.join(","), "data-select-only": String(kind === "phase"), "aria-label": label + " " + phase}));
        }
        host.append(group);
    }
    host.on("click", "button[data-signals]", function () {
        eventHistoryPreview.signals = toggleEventHistorySignals(eventHistoryPreview.signals, this.dataset.signals.split(","), this.dataset.selectOnly === "true");
        eventHistoryPreview.chartSignals = {};
        updateEventHistorySignals();
    });
}

// Sincroniza botones, leyendas y ejes con la seleccion, sin cambiar muestras ni zoom; no recibe parametros.
function updateEventHistorySignals() {
    const selection = eventHistoryPreview.signals;
    $("#eventHistoryPreviewSignals button[data-signals]").each(function () {
        const keys = this.dataset.signals.split(","), count = keys.filter(key => selection.has(key)).length;
        const shortcut = this.dataset.selectOnly === "true", active = count === keys.length && (!shortcut || selection.size === keys.length);
        $(this).toggleClass("active", active).toggleClass("signalPartial", count > 0 && !active)
            .attr({"aria-pressed": active ? "true" : count ? "mixed" : "false", title: (shortcut ? "Mostrar solo esta seleccion. " : "") + count + " de " + keys.length + " senales visibles"});
    });
    $("#eventHistoryPreviewSignalStatus").text(!selection.size ? "Sin senales seleccionadas" :
        selection.has("vn") ? "Voltaje N (neutro-tierra): solo disponible en FAST." : "");
    for (const chart of eventHistoryPreview.charts) {
        const chartSelection = eventHistoryChartSignals(chart);
        const range = $("#eventHistoryPreviewLink").prop("checked") ? eventHistoryPreview.range : null;
        const minimum = range?.[0] ?? chart.axisX?.[0]?.get("viewportMinimum"), maximum = range?.[1] ?? chart.axisX?.[0]?.get("viewportMaximum");
        if (Number.isFinite(minimum) && Number.isFinite(maximum)) {
            chart.options.axisX.viewportMinimum = minimum; chart.options.axisX.viewportMaximum = maximum;
        }
        const data = chart.options.data, voltage = data.some(series => series.signalKind === "voltage" && chartSelection.has(series.signalKey));
        const current = data.some(series => series.signalKind === "current" && chartSelection.has(series.signalKey));
        chart.options.legend.maxWidth = Math.max(120, document.getElementById(chart.options.signalTarget).clientWidth - 100);
        const limits = eventHistoryPreview.chartLimits[chart.options.signalTarget] || {};
        const voltageAxis = eventHistoryPreviewAxis(data, "voltage", chartSelection, limits.vmin, limits.vmax, eventHistoryChartRange(chart));
        const currentAxis = eventHistoryPreviewAxis(data, "current", chartSelection, limits.imin, limits.imax, eventHistoryChartRange(chart));
        chart.options.axisY = {...(voltage ? voltageAxis : currentAxis), title: voltage ? "Tension (V)" : current ? "Corriente (A)" : "", labelFontSize: 11, titleFontSize: 12};
        chart.options.axisY2 = {...currentAxis, title: "Corriente (A)", labelFontSize: 11, titleFontSize: 12};
        for (const series of data) {
            series.visible = chartSelection.has(series.signalKey);
            series.axisYType = series.signalKind === "current" && voltage ? "secondary" : "primary";
            series.lineDashType = series.axisYType === "secondary" ? "dash" : "solid";
        }
        chart.render();
    }
    renderDetailedMarkers(eventHistoryPreview);
}

// Devuelve la seleccion local de chart o la global, limitada a las series disponibles.
function eventHistoryChartSignals(chart) {
    const selected = eventHistoryPreview.chartSignals[chart.options.signalTarget] || eventHistoryPreview.signals;
    return new Set(chart.options.data.map(series => series.signalKey).filter(key => selected.has(key)));
}

// Obtiene el intervalo visible de chart en milisegundos relativos.
function eventHistoryChartRange(chart) {
    const axis = chart.options.axisX;
    return Number.isFinite(axis.viewportMinimum) && Number.isFinite(axis.viewportMaximum) ? [axis.viewportMinimum, axis.viewportMaximum] : null;
}

// Calcula limites con margen; data y selection son series visibles, kind la magnitud, minimum/maximum limites manuales y range el zoom.
function eventHistoryPreviewAxis(data, kind, selection, minimum, maximum, range = null) {
    let low = Infinity, high = -Infinity;
    for (const series of data) {
        if (series.signalKind !== kind || !selection.has(series.signalKey)) continue;
        for (const point of series.dataPoints) if ((!range || point.x >= range[0] && point.x <= range[1]) && typeof point.y === "number" && Number.isFinite(point.y)) {
            low = Math.min(low, point.y); high = Math.max(high, point.y);
        }
    }
    if (!Number.isFinite(low)) { low = 0; high = 1; }
    const margin = (high - low || Math.abs(high) || 1) * 0.05;
    let lower = minimum ?? (low === 0 ? 0 : low - margin), upper = maximum ?? high + margin;
    if (lower >= upper) {
        if (minimum == null) lower = upper - Math.max(Math.abs(upper) * .1, 1);
        else if (maximum == null) upper = lower + Math.max(Math.abs(lower) * .1, 1);
    }
    return {minimum: lower, maximum: upper};
}

// Amplia la ventana sin cambiar datos ni zoom; expanded indica si ocupa toda el area disponible.
function setEventHistoryPreviewFullscreen(expanded) {
    const modal = document.getElementById("eventHistoryPreview"), dialog = modal.querySelector(".modal-dialog");
    dialog.classList.toggle("modal-fullscreen", expanded);
    const label = expanded ? "Restaurar ventana" : "Pantalla completa";
    $("#eventHistoryPreviewExpand").attr({"aria-pressed": String(expanded), "aria-label": label, title: label}).html(materialIconSvg(expanded ? "fullscreen_exit" : "fullscreen", "controlIcon"));
    requestAnimationFrame(updateEventHistorySignals);
}

// Agrupa ventanas de muestras; segments usa timestamp/samples, origin es Unix ms y maxGap separa grupos en ms.
function groupEventHistoryPreviewSections(segments, origin, maxGap = 15000) {
    const windows = segments.map(segment => {
        const times = segment.samples.filter(sample => Number.isFinite(sample.relativeMs) &&
            ["vr", "vs", "vt", "vn", "ir", "is", "it", "inn"].some(key => Number.isFinite(sample[key])))
            .map(sample => segment.timestamp - origin + sample.relativeMs);
        return times.length ? {start: Math.min(...times), end: Math.max(...times)} : null;
    }).filter(Boolean).sort((a, b) => a.start - b.start);
    const sections = [];
    for (const window of windows) {
        const previous = sections[sections.length - 1];
        if (previous && window.start - previous.end <= maxGap) previous.end = Math.max(previous.end, window.end);
        else sections.push({...window});
    }
    return sections;
}

// Actualiza botones por grupos y seleccion automatica; no recibe parametros ni descarga informacion.
function renderEventHistoryPreviewSections() {
    const state = eventHistoryPreview;
    state.sections = groupEventHistoryPreviewSections([...state.fastSegments, ...state.waveSegments], state.item.start);
    const target = state.viewMode === "section" ? state.sectionAt : state.focusAt;
    let selected = -1, distance = Infinity;
    state.sections.forEach((section, index) => {
        const delta = Math.max(section.start - target, target - section.end, 0);
        if (delta < distance) { distance = delta; selected = index; }
    });
    if (selected >= 0 && (state.viewMode === "auto" || state.viewMode === "section")) {
        const section = state.sections[selected]; state.range = [section.start - 50, section.end + 50];
    }
    const buttons = $("#eventHistoryPreviewSections").empty();
    state.sections.forEach((section, index) => {
        const label = state.sections.length === 1 ? "Tramo 1" : index === 0 ? "Inicio" : index === state.sections.length - 1 ? "Fin" : "Tramo " + (index + 1);
        const active = (state.viewMode === "auto" || state.viewMode === "section") && index === selected;
        buttons.append($("<button type='button' class='btn btn-sm btn-outline-secondary'>").text(label)
            .toggleClass("active", active).attr({"aria-pressed": String(active), title: (section.start / 1000).toFixed(3) + " a " + (section.end / 1000).toFixed(3) + " s"})
            .on("click", () => {
                state.viewMode = "section"; state.sectionAt = (section.start + section.end) / 2;
                setEventHistoryPreviewRange([section.start - 50, section.end + 50]); renderEventHistoryPreviewSections();
            }));
    });
    $("#eventHistoryPreviewFull").toggleClass("active", state.viewMode === "all").attr("aria-pressed", String(state.viewMode === "all"));
    const count = state.sections.length;
    const sectionText = !count ? "" : state.viewMode === "all" ? "Todos los tramos · " + count :
        state.viewMode === "custom" ? "Zoom personalizado · " + count + " tramos disponibles" : "Tramo " + (selected + 1) + " de " + count;
    const start = state.range?.[0] ?? (selected >= 0 ? state.sections[selected].start : 0);
    $("#eventHistoryPreviewSectionStatus").text(sectionText + (count ? " · Desde " + new Date(state.item.start + start).toLocaleString("es-AR") : ""));
}

// Une segmentos timestamp/samples respecto de origin en ms; maxGap corta huecos sin interpolar ni duplicar muestras.
function mergeEventHistorySamples(segments, origin, maxGap) {
    const points = new Map();
    for (const segment of segments) for (const sample of segment.samples) {
        const at = Math.round((segment.timestamp - origin + sample.relativeMs) * 1000);
        if (!Number.isFinite(at)) continue;
        const previous = points.get(at), point = previous || {relativeMs: at / 1000};
        for (const key of ["vr", "vs", "vt", "vn", "ir", "is", "it", "inn"])
            if (!previous || Number.isFinite(sample[key])) point[key] = Number.isFinite(sample[key]) ? sample[key] : null;
        points.set(at, point);
    }
    const samples = [], ordered = [...points.values()].sort((a, b) => a.relativeMs - b.relativeMs);
    let previous = null;
    for (const point of ordered) {
        if (previous && point.relativeMs - previous.relativeMs > maxGap)
            samples.push({relativeMs: (previous.relativeMs + point.relativeMs) / 2});
        samples.push(point); previous = point;
    }
    return samples;
}

// Reune registros de capturas decodificadas; events conserva tiempos Unix y origin es el inicio del tramo en ms.
function collectEventHistoryMarkers(events, origin) {
    const markers = new Map();
    for (const event of events) for (const record of gridEventRecords(event)) {
        const state = record.states, at = event.timestamp - origin + record.offsetMs;
        const key = [Math.round(at * 10), state.subject, state.isCurrent, state.isPoint, state.pointType, state.previous, state.current].join(":");
        if (!markers.has(key)) markers.set(key, {at, state, startup: event.startup && !state.isPoint && state.previous === 0,
            durationMs: state.isPoint ? record.previousDurationMs : 0});
    }
    return [...markers.values()].sort((a, b) => a.at - b.at);
}

// Describe una marca decodificada; marker contiene sujeto, estados y tipo puntual.
function eventHistoryMarkerName(marker) {
    const state = marker.state;
    const next = state.current ? gridStateName(state.current, state.subject) : "Sin estado registrado";
    const previous = marker.startup ? "Arranque" : state.previous ? gridStateName(state.previous, state.subject) : "Sin estado previo";
    return gridRecordSubject(state.subject, state.pointType) + " · " + (state.isPoint ? gridPointName(state.pointType) : previous + " → " + next);
}

// Arma la tabla compacta en orden temporal, con origin como fecha Unix del cero.
function renderEventHistoryPreviewRecords(markers, origin) {
    const body = $("#eventHistoryPreviewRecords").toggleClass("d-none",$("#previewListMode").val()==="compact").find("tbody").empty();
    const rows = markers.some(marker => Math.abs(marker.at) < 0.05) ? markers :
        [...markers, {at: 0, durationMs: 0}].sort((a, b) => a.at - b.at);
    for (const marker of rows) {
        const date = new Date(origin + marker.at).toLocaleString("es-AR");
        const time = $("<th scope='row'>").append($("<button type='button' class='btn btn-link btn-sm'>").text(eventHistoryPreviewRelativeTime(marker.at))
            .attr("title", date).on("click", () => {
                if (marker.entry && !eventHistoryPreview.sections.some(s=>s.start<=marker.at && marker.at<=s.end))
                    return openEventHistoryPreview(marker.entry.key);
                eventHistoryPreview.viewMode = "custom";
                setEventHistoryPreviewRange([marker.at - 50, marker.at + Math.max(0, marker.durationMs) + 50]);
                renderEventHistoryPreviewSections();
            }));
        const dateCell = $("<td class='text-nowrap'>").text(date);
        const occurrence = $("<td>").text(marker.state ? eventHistoryMarkerName(marker) : "Inicio del tramo");
        if (marker.durationMs > 0) occurrence.append($("<small class='ms-1 text-muted'>").text(formatGridDuration(marker.durationMs)));
        body.append($("<tr>").append(time, dateCell, occurrence));
    }
}

// Formatea un instante relativo con unidades legibles; milliseconds es el offset respecto del evento.
function eventHistoryPreviewRelativeTime(milliseconds) {
    const sign = milliseconds < -0.05 ? "−" : milliseconds > 0.05 ? "+" : "";
    const value = Math.abs(milliseconds), seconds = value / 1000;
    if (value < 60000) return sign + seconds.toFixed(3).replace(".", ",") + " s";
    const hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds % 3600 / 60);
    const remainder = (seconds % 60).toFixed(3).replace(".", ",");
    return sign + (hours ? hours + " h " : "") + minutes + " min " + remainder + " s";
}

// Calcula el rango completo de muestras y bordes conocidos; no recibe parametros.
function eventHistoryPreviewBounds() {
    const state = eventHistoryPreview, ranges = [...state.fastSegments, ...state.waveSegments].filter(segment => segment.samples.length);
    let first = -50, last = state.item.endKnown ? state.item.end - state.item.start + 50 : 200;
    for (const segment of ranges) {
        first = Math.min(first, segment.timestamp - state.item.start + segment.samples[0].relativeMs);
        last = Math.max(last, segment.timestamp - state.item.start + segment.samples[segment.samples.length - 1].relativeMs);
    }
    return [first, Math.max(first + 1, last)];
}

// Aplica zoom a ambos graficos; range contiene limites en ms o null para ver todo, source evita realimentacion.
function setEventHistoryPreviewRange(range, source = null) {
    const state = eventHistoryPreview;
    if (state.syncing) return;
    state.range = range;
    const limits = range || eventHistoryPreviewBounds();
    state.syncing = true;
    try {
        for (const chart of state.charts) {
            chart.options.axisX.viewportMinimum = limits[0]; chart.options.axisX.viewportMaximum = limits[1];
            if (chart !== source || !range) chart.render();
        }
    } finally { state.syncing = false; }
    updateEventHistorySignals();
}

// Dibuja todas las capturas cargadas y sus marcas en el mismo tiempo; no recibe parametros.
function renderEventHistoryPreview() {
    const state = eventHistoryPreview, origin = state.item.start;
    renderEventHistoryPreviewSections();
    const limits = state.range || eventHistoryPreviewBounds();
    for (const chart of state.charts) chart.destroy();
    state.charts = [];
    state.markers = collectEventHistoryMarkers(state.events, origin);
    if (state.item.scope) state.markers = incidentChronology(state.item).map(entry=>chronologyMarker(entry,origin));
    else if (state.item.edges) state.markers = state.markers.filter(marker =>
        marker.at >= -0.999 && marker.at <= state.item.end - origin + 0.999);
    const definitions = [[state.fastSegments, "eventHistoryPreviewFast", 30, false], [state.waveSegments, "eventHistoryPreviewWave", 0.25, true]];
    for (const [segments, target, gap, wave] of definitions) {
        const samples = mergeEventHistorySamples(segments, origin, gap);
        $("#" + target).toggleClass("d-none", !samples.length);
        $("#" + target).siblings(".eventHistoryChartTools").toggleClass("d-none", !samples.length);
        if (!samples.length) continue;
        const stripLines = [{value: 0, label: "Inicio", color: "#555", labelFontSize: 10}];
        if (state.item.endKnown) stripLines.push({value: state.item.end - origin, label: "Retorno", color: "#278447", labelFontSize: 10});
        for (const marker of state.markers) stripLines.push({value: marker.at, color: "#999", lineDashType: "dash", thickness: 1});
        const chart = new CanvasJS.Chart(target, {signalTarget: target, animationEnabled: false, zoomEnabled: !state.pan, panEnabled: state.pan,
            axisX: {title: "Hora local / tiempo relativo (ms)", labelFontSize: 11, titleFontSize: 12, viewportMinimum: limits[0], viewportMaximum: limits[1], stripLines,
                labelFormatter: event => {
                    const range = state.range || limits;
                    return range[1] - range[0] > 1000 ? new Date(origin + event.value).toLocaleTimeString("es-AR") : event.value.toFixed(0) + " ms";
                }},
            axisY: {title: state.item.current ? "Corriente (A)" : "Tension (V)"},
            toolTip: chartTooltip.options({title: wave ? "Oscilografía" : "FAST RMS", digits: wave ? 3 : 2, origin,
                markers: () => state.markers.map(marker => ({...marker, label: eventHistoryMarkerName(marker), priority: marker.state.subject === 4 ? 0 : 1}))}),
            legend: {fontSize: 10, verticalAlign: "top", horizontalAlign: "left", cursor: "pointer", itemclick: event => {
                state.chartSignals[target] = toggleEventHistorySignals(eventHistoryChartSignals(chart), [event.dataSeries.signalKey]); updateEventHistorySignals();
            }}, rangeChanged: event => {
                if (state.syncing) return;
                const axis = event.axisX?.[0], range = event.trigger === "reset" ? null :
                    axis && [axis.viewportMinimum, axis.viewportMaximum];
                if (range && !range.every(Number.isFinite)) return;
                state.range = range;
                state.viewMode = range ? "custom" : "all";
                const selectedRange = range || eventHistoryPreviewBounds();
                chart.options.axisX.viewportMinimum = selectedRange[0]; chart.options.axisX.viewportMaximum = selectedRange[1];
                renderEventHistoryPreviewSections();
                if ($("#eventHistoryPreviewLink").prop("checked")) setEventHistoryPreviewRange(range, chart);
                else updateEventHistorySignals();
            }, data: eventHistorySignalDefinitions(wave).map(([name, key, color, kind]) => ({type: "line", name, color,
                signalKey: key, signalKind: kind, signalUnit: kind === "current" ? "A" : "V",
                shortName: (kind === "current" ? "I " : "V ") + (key === "inn" ? "N" : key.slice(1).toUpperCase()),
                visible: state.signals.has(key), lineDashType: kind === "current" ? "dash" : "solid",
                showInLegend: true, markerSize: 0, connectNullData: false,
                dataPoints: samples.map(point => ({x: point.relativeMs, y: point[key] ?? null}))}))});
        state.charts.push(chart);
    }
    updateEventHistorySignals();
}

// Carga todos los FAST y Wave del tramo secuencialmente mediante cache; no recibe parametros.
async function loadEventHistoryPreviewCapture() {
    cancelEventHistoryPreview();
    const state = eventHistoryPreview, controller = state.controller = new AbortController(), token = state.token;
    const selected = Number($("#eventHistoryPreviewCapture").val()), failures = [], seenWaves = new Set();
    const ids = [...state.item.ids].sort((a, b) => a - b);
    state.loading = true;
    $("#eventHistoryPreviewFastStatus").text("Cargando capturas FAST...");
    $("#reportOpen").prop("disabled", true);
    if (!ids.length) {
        state.loading = false;
        $("#eventHistoryPreviewFastStatus,#reportMessage").text("No hay capturas de los extremos en este período.");
        $("#eventHistoryPreviewWaveStatus").empty();
        return;
    }
    $("#reportMessage").text("Cargando capturas…");
    $("#eventHistoryPreviewWaveStatus").text("Consultando oscilografias...");
    try {
        const scope = await refreshCaptureCacheScope(controller.signal), original = eventHistory.cacheScope;
        if (original && scope && (original.deviceId !== scope.deviceId || original.fastEpoch !== scope.fastEpoch))
            throw new Error("El almacenamiento cambio. Actualice el historial.");
        state.cacheScope = scope;
        for (const id of ids) {
            try {
                const stamp = eventHistory.captures.find(capture => capture.id === id)?.timestamp;
                const event = await loadCachedFast(id, stamp, scope, controller.signal);
                if (token !== state.token) return;
                const bounds = boundaryWindow(state.item,event);
                const samples = gridFastDisplaySamples(event);
                state.events.push(event);
                state.fastSegments.push({timestamp:event.timestamp, bounds, samples:bounds ?
                    samples.filter(s=>s.relativeMs>=bounds.min && s.relativeMs<=bounds.max) : samples});
                state.event = state.events.find(event => event.id === selected) || state.events[0];
                $("#eventHistoryPreviewDetails").prop("disabled", false);
                renderEventHistoryPreview();
            } catch (error) {
                if (controller.signal.aborted) throw error;
                failures.push("FAST #" + id + ": " + error.message);
            }
            $("#eventHistoryPreviewFastStatus").text(state.events.length + " / " + ids.length + " capturas FAST" +
                (state.events.some(event => event.partial) ? " · hay capturas parciales" : ""));
        }
        for (const event of state.events) {
            try {
                const bounds = boundaryWindow(state.item,event);
                const info = await loadCachedWaveIndex(event, scope, controller.signal);
                if (token !== state.token) return;
                if (info.pending || info.unavailable || event.lateWaveLookup && !info.captures?.length)
                    failures.push("FAST #" + event.id + ": hay oscilografías pendientes o no disponibles.");
                for (const capture of info.captures || []) {
                    const key = [capture.id, capture.version, capture.triggerUs, capture.endUs].join(":");
                    if (seenWaves.has(key)) continue;
                    seenWaves.add(key);
                    try {
                        $("#eventHistoryPreviewWaveStatus").text("Leyendo oscilografia #" + capture.id + "...");
                        const wave = await loadCachedWave(event, capture, scope, controller.signal);
                        if (token !== state.token) return;
                        if (bounds && Number.isFinite(wave.triggerMs) && (wave.triggerMs<bounds.min || wave.triggerMs>bounds.max)) continue;
                        const samples = gridRegularSamples(wave.samples, 0.125);
                        const visible = bounds ? samples.filter(s=>s.relativeMs>=bounds.min && s.relativeMs<=bounds.max) : samples;
                        if (!visible.length) continue;
                        state.waves.push(wave); state.waveSegments.push({timestamp: event.timestamp, fastId:event.id, waveId:capture.id,
                            triggerMs:wave.triggerMs, samples:visible});
                        renderEventHistoryPreview();
                    } catch (error) {
                        if (controller.signal.aborted) throw error;
                        failures.push("Wave #" + capture.id + ": " + error.message);
                    }
                }
            } catch (error) {
                if (controller.signal.aborted) throw error;
                failures.push("Indice Wave #" + event.id + ": " + error.message);
            }
        }
        const samples = state.waves.reduce((sum, wave) => sum + wave.samples.filter(sample => Number.isFinite(sample.vr)).length, 0);
        $("#eventHistoryPreviewWaveStatus").text(state.waves.length ? state.waves.length + " oscilografias · " + samples + " muestras Wave" +
            (state.waves.some(wave => wave.partial || wave.invalidPackets) ? " · hay oscilografías parciales" : "") :
            failures.length ? "No se pudo verificar la disponibilidad de todas las oscilografías." :
                "Las capturas de este tramo no tienen oscilografías asociadas.");
        $("#eventHistoryPreviewWarnings").text(failures.length ? "Lecturas pendientes: " + failures.join("; ") : "");
    } catch (error) {
        if (token === state.token && !controller.signal.aborted) $("#eventHistoryPreviewWarnings").text(error.message);
    } finally {
        if (token === state.token) {
            state.loading = false;
            $("#reportOpen").prop("disabled", !state.events.length);
            $("#reportMessage").text(state.events.length ? "" : "No hay capturas disponibles.");
        }
    }
}

if (typeof module !== "undefined") module.exports = {selectedStateScope,normalBoundaryItem, historyIncident, incidentDuration, eventHistoryPreviewSource, eventHistoryPreviewMatchesItem, eventHistoryPreviewCaptureIds,
    eventHistoryPreviewLaneMarkers, eventHistoryPreviewVisibleMarkers, eventHistoryPreviewRelativeTime, mergeEventHistorySamples, collectEventHistoryMarkers, groupEventHistoryPreviewSections,
    eventHistorySignalDefinitions, toggleEventHistorySignals, eventHistoryPreviewAxis};
