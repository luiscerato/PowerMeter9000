const eventHistory = {captures: [], failures: [], controller: null, run: 0, loaded: false, selected: null, range: null, result: null, periodUnit: "week", readQueue: Promise.resolve(), lane: "all"};
const eventHistoryTypes = [
    {key: "dip", label: "DIP", group: "points"}, {key: "swell", label: "Swell", group: "points"},
    {key: "pulse", label: "Pico I", group: "points"}, {key: "outage", label: "Corte", group: "states"},
    {key: "low", label: "Baja V", group: "states"}, {key: "high", label: "Alta V / N", group: "states"},
    {key: "current", label: "Alta I", group: "states"}, {key: "abnormal", label: "Red anormal", group: "states"}
];
const eventHistoryColors = {normal: "#6abf91", dip: "#b67c00", swell: "#bb4f91", pulse: "#148b9d",
    outage: "#d64b5b", low: "#e3aa2b", high: "#7d5ac7", current: "#2878c7", abnormal: "#f07836", unknown: "#68777d"};
eventHistory.types = new Set(eventHistoryTypes.map(type => type.key));

// Identifica el tipo de item reconstruido; normalidad y estados desconocidos devuelven null.
function eventHistoryType(item) {
    if (item.point) return ({1: "dip", 2: "swell", 3: "pulse"})[item.point];
    if (item.current) return item.state === 5 ? "current" : null;
    return (item.subject === 4 ? {2: "abnormal", 3: "outage"} : {2: "low", 3: "high", 4: "outage"})[item.state];
}

// Devuelve los tipos compatibles con la entrada de la linea temporal; no recibe parametros.
function eventHistoryAvailableTypes() {
    if (eventHistory.lane === "all") return eventHistoryTypes;
    const subject = Number(eventHistory.lane.split(":")[0]);
    return eventHistoryTypes.filter(type => subject === 4 ?
        ["outage", "abnormal"].includes(type.key) : type.key !== "abnormal");
}

// Cambia la entrada de la linea temporal; lane es una fase, Red o "all".
function selectEventHistoryLane(lane) {
    eventHistory.lane = lane;
    $("#eventHistoryLane").val(lane);
    updateEventHistoryTypeControls();
    renderEventHistory();
}

// Resume los grupos visibles a partir de los tipos seleccionados; no recibe parametros.
function eventHistoryKind() {
    const available = eventHistoryAvailableTypes();
    const states = available.some(type => type.group === "states" && eventHistory.types.has(type.key));
    const points = available.some(type => type.group === "points" && eventHistory.types.has(type.key));
    return states ? points ? "all" : "states" : points ? "points" : "none";
}

// Sincroniza botones de tipos y grupos con la entrada seleccionada; no recibe parametros.
function updateEventHistoryTypeControls() {
    const available = eventHistoryAvailableTypes(), availableKeys = new Set(available.map(type => type.key));
    $("[data-history-type]").each(function () {
        const key = this.dataset.historyType;
        $(this).toggle(availableKeys.has(key)).attr("aria-pressed", String(eventHistory.types.has(key)));
    });
    for (const group of ["points", "states"]) {
        const keys = available.filter(type => type.group === group).map(type => type.key);
        const target = $("#eventHistoryFilter" + (group === "points" ? "Points" : "States"));
        target.toggle(!!keys.length);
        target.find("[data-history-group]").toggle(!!keys.length).attr("aria-pressed", String(keys.length > 0 && keys.every(key => eventHistory.types.has(key))));
    }
    const all = available.map(type => type.key), selected = all.filter(key => eventHistory.types.has(key));
    $("[data-history-group='all']").attr("aria-pressed", String(all.length > 0 && selected.length === all.length));
    $("[data-history-group='none']").attr("aria-pressed", String(selected.length === 0));
}

// Cambia filtros; states/points son grupos exclusivos y key alterna un tipo individual.
function selectEventHistoryTypes(group, key) {
    const available = eventHistoryAvailableTypes();
    if (key && available.some(type => type.key === key)) {
        if (eventHistory.types.has(key)) eventHistory.types.delete(key);
        else eventHistory.types.add(key);
    } else {
        const keys = available.filter(type => group === "all" || group === "none" || type.group === group).map(type => type.key);
        if (group === "states" || group === "points") for (const type of available) eventHistory.types.delete(type.key);
        for (const type of keys) {
            if (group === "none") eventHistory.types.delete(type);
            else eventHistory.types.add(type);
        }
    }
    updateEventHistoryTypeControls();
    renderEventHistory();
}

// Reduce una captura a sus registros; event es el resultado del decodificador Grid con CRC.
function summarizeEventHistory(event) {
    return {id: event.id, timestamp: event.timestamp, estimated: event.estimatedTime, startup: event.startup,
        partial: event.partial, dropped: !!(event.timeStatus & 64), synthetic: !!(event.timeStatus & 128),
        records: gridEventRecords(event).map(record => ({...record, states: {...record.states}}))};
}

// Reconstruye tramos por entrada; captures son resumenes, from/to delimitan fechas Unix en ms.
function buildEventHistory(captures, from, to) {
    const lanes = new Map(), seen = new Map(), intervals = [];
    let excluded = 0;
    for (const capture of captures) {
        if (capture.estimated || !Number.isFinite(capture.timestamp) || capture.timestamp < 946684800000 || capture.synthetic) { ++excluded; continue; }
        for (const record of capture.records) {
            const state = record.states, at = capture.timestamp + record.offsetMs;
            if (state.subject > 4 || !Number.isFinite(at)) continue;
            const current = state.isCurrent || state.isPoint && state.pointType === 3;
            const lane = state.subject + (current ? ":A" : ":V");
            const key = [lane, Math.round(at * 10), state.isPoint ? state.pointType : 0, state.previous, state.current, record.previousDurationMs].join(":");
            const existing = seen.get(key);
            if (existing) { existing.ids.add(capture.id); continue; }
            const observation = {...record, at, lane, ids: new Set([capture.id]), startup: !!(capture.startup && !state.isPoint && state.previous === 0),
                uncertain: !!(capture.partial || capture.dropped)};
            seen.set(key, observation);
            if (!lanes.has(lane)) lanes.set(lane, []);
            lanes.get(lane).push(observation);
        }
    }
    for (const [lane, observations] of lanes) {
        observations.sort((a, b) => a.at - b.at);
        // Los offsets secundarios pierden fracciones de ms; la secuencia resuelve ese empate.
        for (let first = 0; first < observations.length;) {
            let end = first + 1;
            const at = observations[first].at;
            while (end < observations.length && observations[end].at - at < 1) ++end;
            const group = observations.slice(first, end).sort((a, b) => Math.min(...a.ids) - Math.min(...b.ids) || a.at - b.at);
            for (let index = 0; index < group.length; ++index) observations[first + index] = {...group[index], at};
            first = end;
        }
        let pending = null;
        for (const observation of observations) {
            const state = observation.states, duration = observation.previousDurationMs;
            if (state.isPoint) {
                intervals.push({lane, subject: state.subject, current: state.pointType === 3, point: state.pointType, state: 0,
                    start: observation.at, end: observation.at + duration, startKnown: true, endKnown: !state.limited,
                    uncertain: observation.uncertain || state.limited, ids: [...observation.ids]});
                continue;
            }
            // Un arranque observa el estado, no inicia otra averia si sigue siendo el mismo.
            if (pending && (observation.startup || state.previous === pending.state) && state.current === pending.state) {
                pending.ids = [...new Set([...pending.ids, ...observation.ids])];
                pending.uncertain ||= observation.uncertain;
                continue;
            }
            let previous = null;
            if (state.previous > 0 && duration > 0 && !observation.startup) {
                previous = {lane, subject: state.subject, current: !!state.isCurrent, state: state.previous, point: 0,
                    start: observation.at - duration, end: observation.at, startKnown: true, endKnown: true,
                    uncertain: observation.uncertain, ids: [...observation.ids]};
            }
            if (pending) {
                const continuous = observation.startup || state.previous === pending.state;
                if (continuous) {
                    if (previous && pending.start >= observation.at) pending.start = previous.start;
                    pending.end = observation.at;
                    pending.endKnown = true;
                    pending.uncertain ||= observation.uncertain;
                    pending.ids = [...new Set([...pending.ids, ...observation.ids])];
                    intervals.push(pending);
                    previous = null;
                } else {
                    pending.end = Math.max(pending.start, Math.min(observation.at, previous ? previous.start : observation.at));
                    pending.uncertain = true;
                    pending.continuityLost = true;
                    intervals.push(pending);
                }
                pending = null;
            }
            if (previous) intervals.push(previous);
            if (state.current > 0) pending = {lane, subject: state.subject, current: !!state.isCurrent, state: state.current, point: 0,
                start: observation.at, end: Math.min(to, Date.now()), startKnown: !observation.startup, endKnown: false,
                sequence: true, uncertain: observation.uncertain, ids: [...observation.ids]};
        }
        if (pending) intervals.push({...pending, lastObserved: true});
    }
    const visible = intervals.filter(item => item.end >= from && item.start <= to).map(item => ({...item,
        key: [item.lane, item.point, item.state, Math.round(item.start * 10)].join(":"),
        ids: item.ids.sort((a, b) => b - a)}));
    visible.sort((a, b) => b.start - a.start || a.lane.localeCompare(b.lane));
    return {intervals: visible, excluded, records: seen.size};
}

// Raya item solo si los registros de estado no permiten reconstruir su continuidad.
function hatchEventHistoryInterval(item) {
    return !!item.continuityLost;
}

// Inicializa controles y periodo por defecto de siete dias; no recibe parametros.
function initEventHistory() {
    initEventStatistics();
    initEventHistoryPreview();
    $("#eventHistoryWarning").on("close.bs.alert", function (event) {
        event.preventDefault();
        eventHistory.dismissedWarning = eventHistory.warningKey;
        $(this).addClass("d-none");
    });
    setEventHistoryPeriod(eventHistoryCalendarRange("thisWeek"));
    $("#eventHistoryPreset").val("thisWeek").on("change", function () { applyEventHistoryPreset(this.value); });
    $("#eventHistoryPrevious").on("click", () => moveEventHistoryPeriod(-1));
    $("#eventHistoryNext").on("click", () => moveEventHistoryPeriod(1));
    $("#eventHistoryCurrent").on("click", () => moveEventHistoryPeriod(0));
    $("#eventHistoryFrom, #eventHistoryTo").on("input change", () => { eventHistory.periodUnit = "custom"; $("#eventHistoryPreset").val(""); syncEventHistoryDates(); })
        .on("click", function () { if (this.showPicker) { try { this.showPicker(); } catch (_) { /* El control nativo sigue editable. */ } } });
    $("#eventHistoryLoad").on("click", loadEventHistory);
    $("#eventHistoryStop").on("click", () => stopEventHistory());
    for (const group of ["points", "states"]) {
        const target = $("#eventHistoryFilter" + (group === "points" ? "Points" : "States"));
        for (const type of eventHistoryTypes.filter(type => type.group === group)) target.append($("<button>")
            .attr({type: "button", "data-history-type": type.key, "aria-pressed": "true", title: "Mostrar / ocultar: " + type.label})
            .addClass("btn btn-outline-secondary").text(type.label).on("click", () => selectEventHistoryTypes(null, type.key)));
    }
    $("[data-history-group]").on("click", function () { selectEventHistoryTypes(this.dataset.historyGroup); });
    $("#eventHistoryLane").on("change", function () { selectEventHistoryLane(this.value); });
    updateEventHistoryTypeControls();
    initEventHistoryTimelineLayout();
    restoreEventHistoryPreferences();
    $("#eventHistory").on("change input click", "input, select, button", saveEventHistoryPreferences);
}

// Formatea date como fecha local para el control datetime-local.
function eventHistoryInputTime(date) {
    return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
}

// Muestra fecha y hora local sin ambiguedad AM/PM; at es tiempo Unix en milisegundos.
function formatEventHistoryTime(at) {
    return new Date(at).toLocaleString("es-AR", {hour12: false});
}

// Detiene solicitudes pendientes conservando lo recibido; no recibe parametros.
function stopEventHistory() {
    if (eventHistory.controller) eventHistory.controller.abort();
}

// Activa o pausa el analisis al cambiar de seccion; active indica si Historial esta visible.
function setEventHistoryActive(active) {
    if (!active) { stopEventHistory(); closeEventHistoryPreview(); return; }
    if (!eventHistory.controller || eventHistory.controller.signal.aborted) loadEventHistory();
}

// Lee JSON o binario con plazo y cancelacion; path es la ruta, signal cancela y binary elige bytes.
async function fetchEventHistory(path, signal, binary = false) {
    for (let attempt = 0; ; ++attempt) {
        try {
            if (path === "/capture-cache" || path === "/grid-events")
                return await readEventHistoryResponse(path, signal, binary);
            if (typeof pauseHistoryCacheRequest === "function") pauseHistoryCacheRequest();
            if (typeof queueDeviceRead === "function")
                return await queueDeviceRead(signal, () => readEventHistoryResponse(path, signal, binary));
            const previous = eventHistory.readQueue;
            let release;
            eventHistory.readQueue = new Promise(resolve => { release = resolve; });
            await previous;
            try { return await readEventHistoryResponse(path, signal, binary); }
            finally { release(); }
        } catch (error) {
            if (signal.aborted) throw error;
            const transient = [429, 502, 503, 504].includes(error.status) ||
                error.name === "TypeError" || error.name === "AbortError";
            if (!transient) throw error;
            const delayMs = Math.min(5000, error.retryAfterMs || 250 * 2 ** Math.min(attempt, 4));
            if (eventHistory.controller?.signal === signal)
                $("#eventHistoryStatus").text("Esperando respuesta del medidor; reintento en " + (delayMs / 1000).toFixed(1) + " s. Detener para cancelar.");
            await waitEventHistoryRetry(signal, delayMs);
        }
    }
}

// Espera el siguiente intento y permite cancelar sin dejar temporizadores; signal pertenece al analisis.
function waitEventHistoryRetry(signal, delayMs) {
    return new Promise((resolve, reject) => {
        signal.throwIfAborted();
        const finish = callback => { clearTimeout(timer); signal.removeEventListener("abort", cancel); callback(); };
        const cancel = () => finish(() => reject(signal.reason || new DOMException("Cancelado", "AbortError")));
        const timer = setTimeout(() => finish(resolve), delayMs + Math.floor(Math.random() * 200));
        signal.addEventListener("abort", cancel, {once: true});
    });
}

// Ejecuta una lectura ya serializada; path es la ruta, signal cancela y binary elige bytes.
async function readEventHistoryResponse(path, signal, binary) {
    if (signal.aborted) throw new DOMException("Cancelado", "AbortError");
    const controller = new AbortController(), cancel = () => controller.abort();
    const timer = setTimeout(cancel, 20000);
    signal.addEventListener("abort", cancel, {once: true});
    if (signal.aborted) cancel();
    try {
        const isFastList = path === "/grid-events" || path.startsWith("/grid-events/list?");
        const response = isFastList && typeof fetchFastList === "function"
            ? await fetchFastList(path, controller.signal)
            : await (typeof fetchDeviceData === "function" ? fetchDeviceData : fetch)(board.IP + path, {cache: "no-store", signal: controller.signal});
        if (!response.ok) {
            const error = new Error(response.status === 503 && response.headers?.get("Retry-After") ?
                "Medidor ocupado con otra descarga. Volvé a intentar." : "HTTP " + response.status);
            error.status = response.status;
            error.retryAfterMs = Math.min(5000, Math.max(250, Number(response.headers?.get("Retry-After")) * 1000 || 0));
            try { error.reason = (await response.json()).reason; } catch (_) {}
            throw error;
        }
        if (binary === "capture") return {buffer: await response.arrayBuffer(), identity: response.headers.get("X-Capture-Identity")};
        return await (binary ? response.arrayBuffer() : response.json());
    } finally { clearTimeout(timer); signal.removeEventListener("abort", cancel); }
}

// Agrega un resumen sin conservar las muestras; entry es el indice, signal cancela y run evita respuestas antiguas.
async function appendEventHistoryCapture(entry, signal, run) {
    $("#eventHistoryStatus").text("Leyendo captura #" + entry.i + "...");
    try {
        const decoded = await loadCachedFast(entry.i, entry.t, eventHistory.cacheScope, signal);
        if (run !== eventHistory.run) return;
        if (decoded.id !== entry.i) throw new Error("Identificador de captura incorrecto");
        eventHistory.captures.push(summarizeEventHistory(decoded));
    } catch (error) {
        if (signal.aborted) throw error;
        if (run === eventHistory.run) eventHistory.failures.push(entry.i);
    }
    if (run === eventHistory.run && Date.now() - (eventHistory.renderAt || 0) >= 350) renderEventHistory();
}

// Lee las capturas de una en una, desde la mas reciente, y actualiza la vista por tandas; sin parametros.
async function loadEventHistory() {
    stopEventHistory();
    closeEventHistoryPreview();
    const from = new Date($("#eventHistoryFrom").val()).getTime(), to = new Date($("#eventHistoryTo").val()).getTime() + 1000;
    if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) return $("#eventHistoryStatus").text("Seleccione un intervalo valido.");
    const run = ++eventHistory.run, controller = new AbortController();
    eventHistory.controller = controller; eventHistory.loaded = true; eventHistory.range = {from, to};
    eventHistory.captures = []; eventHistory.failures = []; eventHistory.selected = null;
    eventHistory.dismissedWarning = null;
    $("#eventHistoryLoad").prop("disabled", true); $("#eventHistoryStop").prop("disabled", false);
    $("#eventHistoryStatus").text("Consultando indice..."); $("#eventHistoryProgress").prop("value", 0).removeAttr("max");
    renderEventHistory();
    let examined = 0, followingBoundary = null;
    const contextLanes = new Set();
    try {
        const cacheScope = await refreshCaptureCacheScope(controller.signal);
        if (run !== eventHistory.run) return;
        eventHistory.cacheScope = cacheScope;
        const info = await fetchEventHistory("/grid-events", controller.signal);
        if (run !== eventHistory.run) return;
        $("#eventHistoryProgress").attr("max", Math.max(1, info.eventCount));
        for (let last = info.newestId; info.eventCount && last >= info.oldestId && last > 0;) {
            const first = Math.max(info.oldestId, last - 63);
            const list = await fetchEventHistory("/grid-events/list?from=" + first + "&to=" + last, controller.signal);
            if (run !== eventHistory.run) return;
            const entries = (list.events || []).sort((a, b) => b.i - a.i);
            for (const entry of entries) {
                if (controller.signal.aborted) throw new DOMException("Cancelado", "AbortError");
                ++examined;
                if (!entry.e && entry.t > to + 32768 && (!followingBoundary || entry.t < followingBoundary.t)) followingBoundary = entry;
                // Un DIP previo no define el estado de red: buscar contexto por entrada.
                const boundary = !entry.e && entry.t < from - 32768 &&
                    ["0:V", "1:V", "2:V", "3:V", "4:V"].some(lane => !contextLanes.has(lane));
                if (boundary || entry.e || entry.t >= from - 32768 && entry.t <= to + 32768) {
                    await appendEventHistoryCapture(entry, controller.signal, run);
                    if (boundary) for (const item of eventHistory.captures.find(item => item.id === entry.i)?.records || []) {
                        if (!item.states.isPoint) contextLanes.add(item.states.subject + (item.states.isCurrent ? ":A" : ":V"));
                    }
                    if (run !== eventHistory.run) return;
                }
                $("#eventHistoryProgress").val(examined);
                $("#eventHistoryStatus").text(eventHistory.captures.length + " capturas analizadas · " + examined + " / " + info.eventCount + " revisadas");
            }
            last = first - 1;
        }
        // El primer registro posterior puede fechar un retorno que cruza el final del periodo.
        if (followingBoundary) await appendEventHistoryCapture(followingBoundary, controller.signal, run);
        if (run !== eventHistory.run) return;
        $("#eventHistoryProgress").attr("max", 1).val(1);
        $("#eventHistoryStatus").text((eventHistory.failures.length ? "Analisis finalizado con lecturas pendientes" : "Analisis completo") + " · " + eventHistory.captures.length + " capturas analizadas");
    } catch (error) {
        if (run === eventHistory.run) $("#eventHistoryStatus").text(controller.signal.aborted ? "Analisis detenido; se conserva lo recibido." : "No se pudo completar el analisis: " + error.message);
    } finally {
        if (run === eventHistory.run) {
            eventHistory.controller = null;
            $("#eventHistoryLoad").prop("disabled", false); $("#eventHistoryStop").prop("disabled", true);
            renderEventHistory();
        }
    }
}

// Devuelve un nombre por estado o puntual; item es un tramo reconstruido.
function eventHistoryName(item) {
    if (item.restart) return "Reinicio";
    return item.point ? gridPointName(item.point) : item.subject === 3 && !item.current && item.state === 3 ? "Neutro alto" : gridStateName(item.state, item.subject);
}

// Nombra una entrada sin mezclar corriente y tension; lane identifica sujeto y magnitud.
function eventHistoryLaneName(lane) {
    const [subject, unit] = lane.split(":"), name = unit === "A" && subject === "3" ? "Neutro" : gridSubjectName(Number(subject));
    return name + (unit === "A" ? " · corriente" : "");
}

// Asigna color segun estado, sin depender de la fase; item identifica el tramo.
function eventHistoryColor(item) {
    const type = eventHistoryType(item);
    return eventHistoryColors[type || (item.state === 1 ? "normal" : "unknown")];
}

// Agrupa marcas cercanas en una sola fila; items son puntuales, from/to el periodo y width el ancho disponible en px.
function layoutEventHistoryPoints(items, from, to, width) {
    const markers = [];
    for (const item of [...items].sort((a, b) => a.start - b.start || a.ids[0] - b.ids[0])) {
        const anchor = Math.max(0, Math.min(width, (item.start - from) / (to - from) * width));
        const previous = markers[markers.length - 1];
        if (previous && anchor - previous.anchor < 18) { previous.items.push(item); continue; }
        const size = Math.min(width, 18);
        const left = Math.max(0, Math.min(width - size, anchor - size / 2));
        markers.push({items: [item], left, size, anchor});
    }
    return markers;
}

// Recoloca flechas al cambiar el ancho sin consultar al ESP; no recibe parametros.
function initEventHistoryTimelineLayout() {
    if (typeof ResizeObserver === "undefined") return;
    let lastWidth = 0;
    const observer = new ResizeObserver(entries => {
        const width = Math.round(entries[0].contentRect.width);
        if (width > 0 && width !== lastWidth) {
            lastWidth = width;
            if (eventHistory.range) renderEventHistory();
        }
    });
    observer.observe(document.getElementById("eventHistoryTimeline"));
}

// Filtra intervalos sin mutarlos; kind elige estados/eventos, lanes son entradas y types son tipos visibles.
function filterEventHistoryIntervals(intervals, kind = "all", lanes = "all", types = null) {
    const subjects = lanes instanceof Set ? new Set([...lanes].map(lane => Number(lane.split(":")[0]))) :
        lanes === "all" ? null : new Set([Number(lanes.split(":")[0])]);
    const states = types && eventHistoryTypes.some(type => type.group === "states" && types.has(type.key));
    return intervals.filter(item => (!subjects || subjects.has(item.subject)) &&
        (kind === "none" ? false : kind === "states" ? !item.point : kind === "points" ? !!item.point : true) &&
        (!types || types.has(eventHistoryType(item)) || states && !item.point && item.state === 1));
}

// Pinta cronologia y lista con los resumenes actuales; no recibe parametros.
function renderEventHistory() {
    if (!eventHistory.range) return;
    disposeEventHistoryTooltips();
    const {from, to} = eventHistory.range;
    const result = eventHistory.result = buildEventHistory(eventHistory.captures, from, to);
    const kind = eventHistoryKind();
    const availableTypes = eventHistoryAvailableTypes(), selectedTypes = new Set(availableTypes.filter(type => eventHistory.types.has(type.key)).map(type => type.key));
    const entries = filterEventHistoryIntervals(result.intervals, kind, eventHistory.lane, selectedTypes);
    if (!entries.some(item => item.key === eventHistory.selected)) eventHistory.selected = null;
    const episodes = entries.filter(item => item.point || item.state > 1);
    const incomplete = eventHistory.captures.filter(item => item.partial || item.dropped);
    const startups = eventHistory.captures.filter(item => item.startup).length;
    const description = kind === "states" ? " estados" : kind === "points" ? " eventos puntuales" : " tramos / eventos";
    $("#eventHistorySummary").text(episodes.length + description + " · " + result.records + " registros leidos" + (startups ? " · " + startups + " arranques registrados" : ""));
    $("#eventHistoryNote").text(result.excluded ? result.excluded + " capturas de prueba o sin hora fiable excluidas del calendario." : "");
    const warnings = [];
    if (eventHistory.failures.length) warnings.push("No se pudieron leer: #" + eventHistory.failures.join(", #"));
    if (incomplete.length) warnings.push(incomplete.length + " capturas con datos parciales (páginas FAST incompletas o registros omitidos): #" +
        incomplete.slice(0, 5).map(item => item.id).join(", #") + (incomplete.length > 5 ? "…" : ""));
    eventHistory.warningKey = JSON.stringify([eventHistory.failures, eventHistory.captures.filter(item => item.partial || item.dropped).map(item => item.id).sort((a,b) => a-b)]);
    $("#eventHistoryWarningText").text(warnings.join(" · "));
    $("#eventHistoryWarning").toggleClass("d-none", !warnings.length || eventHistory.dismissedWarning === eventHistory.warningKey);
    const timeline = $("#eventHistoryTimeline").empty();
    timeline.toggleClass("pointsOnly", kind === "points" || kind === "none");
    $("#eventHistory .eventHistoryLegend").attr("data-kind", kind);
    $("#eventHistory .eventHistoryLegend [data-history-legend]").each(function () {
        const key = this.dataset.historyLegend, visible = key === "normal" ? availableTypes.some(type => type.group === "states" && selectedTypes.has(type.key)) : selectedTypes.has(key);
        $(this).toggleClass("d-none", !visible);
    });
    $("#eventHistory .eventHistoryLegendUnknown").text(eventHistoryTypes.some(type => type.group === "states" && !eventHistory.types.has(type.key)) ? "Sin datos / estados ocultos" : "Sin datos reconstruidos");
    const laneNames = ["4:V", "0:V", "1:V", "2:V", "3:V"].filter(lane => (eventHistory.lane === "all" || eventHistory.lane === lane) && kind !== "none" &&
        (kind !== "points" || entries.some(item => item.subject === Number(lane[0]))));
    for (const lane of laneNames) {
        const row = $("<div>").addClass("eventHistoryLane"), track = $("<div>").addClass("eventHistoryTrack");
        const plot = $("<div>").addClass("eventHistoryLanePlot"), points = $("<div>").addClass("eventHistoryPoints");
        row.append($("<span>").addClass("eventHistoryLaneLabel").text(lane === "3:V" ? "Neutro" : eventHistoryLaneName(lane)), plot.append(points, track)); timeline.append(row);
        for (const item of entries.filter(item => item.subject === Number(lane[0]) && !item.point && (!item.current || item.state > 1)).reverse()) {
            const left = Math.max(from, item.start), right = Math.min(to, item.end);
            const label = eventHistoryTooltip(item);
            const button = $("<button>").attr({type: "button", title: label, "aria-label": label, "aria-pressed": item.key === eventHistory.selected ? "true" : "false"})
                .css({left: "min(" + (left - from) / (to - from) * 100 + "%, calc(100% - 4px))", width: "max(" + Math.max(0, right - left) / (to - from) * 100 + "%, " + (item.state > 1 ? 4 : 0) + "px)", backgroundColor: eventHistoryColor(item), zIndex: item.state > 1 ? 1 : 0})
                .toggleClass("uncertain", hatchEventHistoryInterval(item))
                .toggleClass("eventHistoryCurrentState", !!item.current)
                .attr("data-history-tooltip", "true").on("click", () => openEventHistoryPreview(item.key));
            track.append(button);
        }
        const markers = layoutEventHistoryPoints(entries.filter(item => item.subject === Number(lane[0]) && item.point), from, to, Math.max(1, track[0].clientWidth));
        const restarts = kind === "points" ? [] : eventHistory.captures.filter(item => item.startup && !item.estimated && !item.synthetic && item.timestamp >= from && item.timestamp <= to);
        const restartMarkers = layoutEventHistoryPoints(restarts.map(item => ({start: item.timestamp, ids: [item.id]})), from, to, Math.max(1, track[0].clientWidth));
        points.css("height", markers.length ? 14 : 0);
        for (const marker of restartMarkers) {
            const ids = marker.items.flatMap(item => item.ids), id = ids[ids.length - 1];
            const label = "Reinicio · " + formatEventHistoryTime(marker.items[0].start) + " · " + ids.map(id => "#" + id).join(", ");
            track.append($("<button>").addClass("eventHistoryRestart").attr({type: "button", title: label, "aria-label": label,
                "data-history-tooltip": "true", "data-event-ids": ids.join(" ")}).css({left: marker.left + marker.size / 2 - 5})
                .on("click", () => {
                    const at = restarts.find(item => item.id === id).timestamp;
                    const item = {key: "restart:" + id + ":" + lane, restart: true, lane, subject: Number(lane[0]),
                        start: at, end: at, startKnown: true, endKnown: true, ids, state: 1, point: 0, current: false};
                    openEventHistoryPreview(item.key, "start", item);
                }));
        }
        for (const marker of markers) {
            const ids = [...new Set(marker.items.flatMap(item => item.ids))], colors = [...new Set(marker.items.map(eventHistoryColor))];
            const label = marker.items.length === 1 ? eventHistoryTooltip(marker.items[0]) :
                marker.items.length + " eventos · " + ids.map(id => "#" + id).join(", ") + "\nClic para elegir un evento";
            const group = $("<div>").addClass("eventHistoryPointGroup").css({left: marker.left, width: marker.size});
            const button = $("<button>").addClass("eventHistoryPoint").attr({type: "button", title: label, "aria-label": label,
                "aria-pressed": marker.items.some(item => item.key === eventHistory.selected) ? "true" : "false",
                "data-history-tooltip": "true", "data-event-ids": ids.join(" ")})
                .css({"--event-arrow-x": (marker.anchor - marker.left) + "px", "--event-marker-fill":
                    colors.length === 1 ? colors[0] : "linear-gradient(90deg," + colors.join(",") + ")"});
            group.append(button); points.append(group);
            if (marker.items.length === 1) button.on("click", () => openEventHistoryPreview(marker.items[0].key));
            else {
                button.attr({"data-bs-toggle": "dropdown", "aria-expanded": "false"});
                const menu = $("<ul>").addClass("dropdown-menu eventHistoryPointMenu");
                for (const item of marker.items) menu.append($("<li>").append($("<button type='button' class='dropdown-item'>")
                    .text(item.ids.map(id => "#" + id).join(", ") + " · " + eventHistoryName(item) + " · " + formatEventHistoryTime(item.start))
                    .on("click", () => openEventHistoryPreview(item.key))));
                group.append(menu);
            }
        }
    }
    $("#eventHistoryAxis").empty().append(...[from, from + (to - from) / 2, to - 1].map(at => $("<span>").text(new Date(at).toLocaleDateString())));
    const table = $("#eventHistoryRows").empty();
    for (const item of episodes) {
        const row = $("<tr>").attr("data-history-key", item.key).toggleClass("table-active", item.key === eventHistory.selected);
        const button = $("<button>").addClass("btn btn-link btn-sm p-0 text-start").attr("type", "button").text(eventHistoryName(item)).on("click", () => selectEventHistory(item.key));
        const start = $("<button>").attr({type: "button", title: eventHistoryTooltip(item), "data-history-tooltip": "true"}).addClass("btn btn-link btn-sm p-0 text-start").text(formatEventHistoryTime(item.start) + (item.startKnown ? "" : " · inicio desconocido")).on("click", () => openEventHistoryPreview(item.key, "start"));
        const end = item.endKnown ? $("<button>").attr({type: "button", title: eventHistoryTooltip(item), "data-history-tooltip": "true"}).addClass("btn btn-link btn-sm p-0 text-start").text(formatEventHistoryTime(item.end)).on("click", () => openEventHistoryPreview(item.key, "end")) :
            item.lastObserved && item.state === 1 ? "Último estado registrado" : "Sin retorno registrado";
        row.append($("<td>").append(start), $("<td>").text(eventHistoryLaneName(item.lane)), $("<td>").append(button),
            $("<td>").append(end),
            $("<td>").text(item.startKnown && item.endKnown || item.sequence && !item.uncertain ?
                formatGridDuration(item.end - item.start) + (item.endKnown ? "" : " · hasta limite consultado") : "Sin cierre completo"));
        table.append(row);
    }
    if (!episodes.length) table.append($("<tr>").append($("<td>").attr("colspan", 5).addClass("text-muted").text(kind === "none" ? "Seleccione los tipos de registro que desea ver." : eventHistory.controller ? "Analizando registros..." : "No hay eventos para los filtros seleccionados.")));
    renderEventHistoryDetail();
    renderEventStatistics();
    eventHistory.renderAt = Date.now();
    initEventHistoryTooltips();
}

// Selecciona un tramo desde la linea o la lista; key es su identificador local.
function selectEventHistory(key) {
    eventHistory.selected = key; renderEventHistory();
    document.getElementById("eventHistoryDetail").scrollIntoView({behavior: "smooth", block: "nearest"});
}

// Muestra las capturas fuente del tramo seleccionado; no recibe parametros.
function renderEventHistoryDetail() {
    const item = eventHistory.result.intervals.find(item => item.key === eventHistory.selected), target = $("#eventHistoryDetail").empty();
    if (!item) { target.addClass("d-none"); return; }
    target.removeClass("d-none").append($("<strong>").text(eventHistoryLaneName(item.lane) + " · " + eventHistoryName(item)),
        $("<div>").addClass("small text-muted").text(item.uncertain ? "Tramo parcial: registros incompletos o contradictorios." :
            item.sequence ? "Tiempo reconstruido entre cambios de estado. Los reinicios no interrumpen el ultimo estado registrado." :
            "Inicio reconstruido con la duracion previa: no se dispone de su transicion inicial."));
    const links = $("<div>").addClass("d-flex flex-wrap gap-2 mt-2");
    for (const id of item.ids) links.append($("<button>").addClass("btn btn-sm btn-outline-secondary").attr("type", "button").text("Ver captura #" + id).on("click", () => {
        const capture = eventHistory.captures.find(capture => capture.id === id);
        showAppPage("gridEvents"); loadGridEvent({i: id, t: capture.timestamp});
    }));
    target.append(links);
}

if (typeof module !== "undefined") module.exports = {buildEventHistory, layoutEventHistoryPoints, filterEventHistoryIntervals, hatchEventHistoryInterval, eventHistoryColor};
