const eventHistory = {captures: [], failures: [], controller: null, run: 0, loaded: false, selected: null, range: null, result: null, periodUnit: "week", readQueue: Promise.resolve(), lane: "all"};

// Anota message en la carga vigente de trace, con hora local y reloj monotono del navegador.
function historyDownloadLog(trace, message) {
    if (!trace || trace.id !== eventHistory.run) return;
    const now = new Date();
    const stamp = now.toTimeString().slice(0,8) + "." + String(now.getMilliseconds()).padStart(3,"0");
    document.getElementById("historyLogText").append(stamp + "  " + message + "\n");
    const parts = [];
    if (trace.catalogMs != null) parts.push("Catálogo: " + trace.catalogMs + " ms");
    if (trace.batches) parts.push("FAST: " + trace.fastMs + " ms");
    parts.push("Total: " + Math.round(performance.now() - trace.startedAt) + " ms");
    $("#historyTimes").text(parts.join(" · "));
}

// Escribe pasos de diagnóstico ligados a esta carga; signal contiene su traza y los datos no incluyen payloads.
function traceEventHistory(signal, step, details = {}) {
    const trace = signal?.eventHistoryTrace;
    if (trace) console.info(`[Historial #${trace.id}] ${step}`, {...details, elapsedMs: Math.round(performance.now() - trace.startedAt)});
}



const eventHistoryTypes = [
    {key: "dip", label: "DIP", group: "points"}, {key: "swell", label: "Swell", group: "points"},
    {key: "pulse", label: "Pico I", group: "points"}, {key: "outage", label: "Corte", group: "states"},
    {key: "low", label: "Baja V", group: "states"}, {key: "high", label: "Alta V", group: "states"},
    {key: "neutral", label: "Anomalía de neutro", group: "states"},
    {key: "current", label: "Alta I", group: "states"}, {key: "abnormal", label: "Red anormal", group: "states"}
];
const eventHistoryColors = {phaseLoss:"#ab425f", noData:"#edf1f3", normal: "#6abf91", dip: "#b67c00", swell: "#bb4f91", pulse: "#148b9d",
    outage: "#d64b5b", low: "#e3aa2b", high: "#7d5ac7", neutral: "#147c9e", current: "#2878c7", abnormal: "#f07836", unknown: "#68777d"};
eventHistory.types = new Set(eventHistoryTypes.map(type => type.key));

// Identifica el tipo de item reconstruido; normalidad y estados desconocidos devuelven null.
function eventHistoryType(item) {
    if (item.point) return ({1: "dip", 2: "swell", 3: "pulse"})[item.point];
    if (item.current) return item.state === 5 ? "current" : null;
    if (item.subject === 3 && item.state === 3) return "neutral";
    return (item.subject === 4 ? {2: "abnormal", 3: "outage"} : {2: "low", 3: "high", 4: "outage"})[item.state];
}

// Devuelve los tipos compatibles con la entrada de la linea temporal; no recibe parametros.
function eventHistoryAvailableTypes() {
    if (eventHistory.lane === "all") return eventHistoryTypes;
    const subject = Number(eventHistory.lane.split(":")[0]);
    return eventHistoryTypes.filter(type => subject === 4 ?
        ["outage", "abnormal"].includes(type.key) : type.key !== "abnormal" &&
        (subject === 3 ? !["outage","low","high"].includes(type.key) : type.key !== "neutral"));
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
    $("#eventHistoryLane").attr("data-line-phase","RSTN"[Number(eventHistory.lane[0])] || null);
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
    $("#historyTypeMenu").text(selected.length===all.length ? (eventHistory.lane==="4:V"?"Estados":"Eventos y estados") : "Filtros: "+selected.length+" de "+all.length);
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

// Procesa registros partidos; full selecciona FAST, accept recibe binarios y stats cuenta bytes del cuerpo.
async function readFastStream(response, full, accept, stats = null) {
    const reader = response.body.getReader();
    const bytes = new Uint8Array(full ? 10240 : 30);
    let used = 0, size = 30;
    try {
        for (;;) {
            const {done, value} = await reader.read();
            if (done) break;
            if (stats) stats.bytes += value.byteLength;
            for (let offset = 0; offset < value.length;) {
                const count = Math.min(size - used, value.length - offset);
                bytes.set(value.subarray(offset, offset + count), used);
                used += count;
                offset += count;
                if (used !== size) continue;
                if (size === 30) {
                    const header = new DataView(bytes.buffer);
                    if (![4,5].includes(bytes[0]) || bytes[27] < 3 || bytes[27] > 5 ||
                        gridCrc16(bytes, 0, 28) !== header.getUint16(28, true)) throw Error("Cabecera FAST incorrecta");
                    if (full) { size = 2048 * bytes[27]; continue; }
                }
                await accept(bytes.buffer.slice(0, size));
                size = 30;
                used = 0;
            }
        }
        if (used !== 1 || bytes[0] !== 0) throw Error("Transferencia FAST incompleta");
    } finally { await reader.cancel().catch(() => {}); }
}

// Convierte la raiz NAND en una captura provisional; buffer contiene los 30 bytes validados.
function fastIndexRoot(buffer) {
    const view = new DataView(buffer), flags = view.getUint8(13);
    return {id:view.getUint32(1,true), timestamp:view.getUint32(5,true)*1000 + view.getUint16(9,true)/10,
        startup:!!(flags & 14), synthetic:!!(flags & 128), estimated:!!(flags & 1), dropped:!!(flags & 64),
        records:[{offsetMs:0, root:true, previousDurationMs:view.getUint32(14,true)*10,
            states:decodeGridStates(view.getUint16(11,true)), previousVoltage:decodeGridVoltage(view.getUint16(18,true)),
            currentVoltage:decodeGridVoltage(view.getUint16(20,true))}]};
}

// Completa las raices del periodo; scope identifica la cache y signal cancela al cambiar de vista.
async function completeFastRange(roots, scope, signal) {
    const pending = new Map(), identity = scope && scope.deviceId + ":" + scope.fastEpoch;
    // Incorpora una captura validada; root es el disparador y buffer conserva las paginas originales.
    function merge(root, buffer) {
        const event = decodeGridEvent(buffer);
        if (event.id !== root.id || event.timestamp !== root.timestamp) throw Error("Cambio el indice FAST");
        root.records = gridEventRecords(event);
        root.partial = event.partial;
        root.dropped = !!(event.timeStatus & 64);
        return !event.partial;
    }
    for (const root of roots) {
        signal.throwIfAborted();
        const key = signal.eventHistoryTrace.noCache ? null : captureCacheKey(scope, "fast", [4, root.id, root.timestamp.toFixed(1)]);
        const cached = key && await readCaptureBuffer(key);
        if (cached) {
            try {
                if (merge(root, cached)) { ++captureCacheState.hits; continue; }
            } catch (_) { /* Releer la captura si no coincide con el indice. */ }
            await removeCaptureBuffer(key);
        }
        pending.set(root.id, {root, key});
    }
    signal.throwIfAborted();
    renderCaptureCacheStatus();
    const ids = [...pending.keys()];
    if (ids.length && ids.length < roots.length) renderEventHistory();
    historyDownloadLog(signal.eventHistoryTrace, "Caché: " + (roots.length - ids.length) + " reutilizadas. FAST pendientes: " + ids.length);
    const progress = $("#eventHistoryProgress").attr("max", Math.max(1, roots.length));
    progress.val(roots.length - pending.size);
    traceEventHistory(signal, "FAST pendientes", {total:roots.length, faltantes:ids.length});
    for (let start = 0; start < ids.length;) {
        let end = start;
        while (end + 1 < ids.length && ids[start] - ids[end+1] < 64 && ids[end+1] === ids[end]-1) ++end;
        const from = ids[end], to = ids[start];
        await fetchEventHistory("/grid-events/stream?from=" + from + "&to=" + to, signal, async (response, stats) => {
            const origin = response.headers.get("X-Capture-Identity");
            if (identity && origin !== identity) throw Error("Cambio la particion FAST");
            await readFastStream(response, true, async buffer => {
                signal.throwIfAborted();
                const id = new DataView(buffer).getUint32(1,true), item = pending.get(id);
                if (id < from || id > to) throw Error("Captura fuera del rango FAST");
                if (!item) return;
                const complete = merge(item.root, buffer);
                pending.delete(id);
                ++captureCacheState.downloads;
                progress.val(roots.length - pending.size);
                if (Date.now() - (eventHistory.renderAt || 0) >= (roots.length > 128 ? 2000 : 350)) {
                    renderEventHistory();
                    renderCaptureCacheStatus();
                }
                if (complete && item.key) await writeCaptureBuffer(item.key, buffer);
            }, stats);
        });
        signal.throwIfAborted();
        start = end + 1;
    }
    signal.throwIfAborted();
    renderCaptureCacheStatus();
    eventHistory.failures = [...pending.keys()];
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
            if (existing) { if (!capture.startup) existing.ids.add(capture.id); continue; }
            const observation = {...record, at, lane, ids: new Set(capture.startup ? [] : [capture.id]), startup: !!(capture.startup && !state.isPoint && state.previous === 0),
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
                if (!observation.startup) pending.ids = [...new Set([...pending.ids, ...observation.ids])];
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
                    if (observation.startup) pending.endAtStartup = true;
                    pending.uncertain ||= observation.uncertain;
                    if (!observation.startup) pending.ids = [...new Set([...pending.ids, ...observation.ids])];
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
                previous:state.previous, start: observation.at, end: Math.min(to, Date.now()), startKnown: !observation.startup, endKnown: false,
                sequence: true, uncertain: observation.uncertain, ids: observation.startup ? [] : [...observation.ids]};
        }
        if (pending) intervals.push({...pending, lastObserved: true});
    }
    const startupIds = new Set(captures.filter(capture => capture.startup).map(capture => capture.id));
    const visible = intervals.filter(item => item.end >= from && item.start <= to).map(item => ({...item,
        key: [item.lane, item.point, item.state, Math.round(item.start * 10)].join(":"),
        ids: item.ids.filter(id => !startupIds.has(id)).sort((a, b) => b - a)}));
    visible.sort((a, b) => b.start - a.start || a.lane.localeCompare(b.lane));
    return {intervals: visible, excluded, records: seen.size};
}

// Raya item solo si los registros de estado no permiten reconstruir su continuidad.
function hatchEventHistoryInterval(item) {
    return !!item.continuityLost;
}

// Inicializa controles y periodo por defecto de siete dias; no recibe parametros.
function initEventHistory() {
    document.documentElement.style.setProperty("--history-no-data",eventHistoryColors.noData);
    $("[data-history-legend]").each(function(){
        this.style.setProperty("--history-color",eventHistoryColors[this.dataset.historyLegend]);
    });
    initHistoryZoom();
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
            .css("--filter-ink",eventHistoryColors[type.key])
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

const historyDateFormat = new Intl.DateTimeFormat("es-AR", {
    year:"numeric", month:"numeric", day:"numeric", hour:"2-digit", minute:"2-digit", second:"2-digit", hour12:false
});

// Muestra fecha y hora local sin ambiguedad AM/PM; at es tiempo Unix en milisegundos.
function formatEventHistoryTime(at) {
    return Number.isFinite(at) ? historyDateFormat.format(at) : "Sin fecha";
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
        const startedAt = performance.now();
        if (signal?.eventHistoryTrace) ++signal.eventHistoryTrace.requestCount;
        traceEventHistory(signal, "Solicitud en cola", {path, attempt: attempt + 1, serialized: path !== "/capture-cache" && path !== "/grid-events"});
        try {
            let result;
            const queuedAt = performance.now();
            const read = () => {
                traceEventHistory(signal, "Turno de lectura adquirido", {path, queueWaitMs: Math.round(performance.now() - queuedAt)});
                return readEventHistoryResponse(path, signal, binary);
            };
            if (path === "/capture-cache" || path === "/grid-events") result = await read();
            else {
                if (typeof pauseHistoryCacheRequest === "function") pauseHistoryCacheRequest();
                if (typeof queueDeviceRead === "function") result = await queueDeviceRead(signal, read);
                else {
                    const previous = eventHistory.readQueue;
                    let release;
                    eventHistory.readQueue = new Promise(resolve => { release = resolve; });
                    await previous;
                    try { result = await read(); }
                    finally { release(); }
                }
            }
            traceEventHistory(signal, "Respuesta procesada", {path, totalMs: Math.round(performance.now() - startedAt),
                items: result?.events?.length, eventCount: result?.eventCount});
            return result;
        } catch (error) {
            if (signal.aborted) throw error;
            const retryInvalidJson = error.name === "InvalidJsonResponseError" && attempt < 2;
            const transient = [429, 502, 503, 504].includes(error.status) ||
                error.name === "TypeError" || error.name === "AbortError" || retryInvalidJson;
            if (!transient) throw error;
            const delayMs = Math.min(5000, error.retryAfterMs || 250 * 2 ** Math.min(attempt, 4));
            traceEventHistory(signal, "Solicitud fallida; reintento", {path, attempt: attempt + 1, error: error.message, waitMs: delayMs});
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
    controller.signal.eventHistoryTrace = signal.eventHistoryTrace;
    const timer = setTimeout(cancel, 20000);
    signal.addEventListener("abort", cancel, {once: true});
    if (signal.aborted) cancel();
    try {
        const isFastList = path === "/grid-events" || path.startsWith("/grid-events/list?");
        const trace = signal.eventHistoryTrace;
        const catalog = path === "/grid-events/stream";
        const label = catalog ? "Catálogo" : path.replace("/grid-events/stream?from=", "FAST #").replace("&to=", " a #");
        historyDownloadLog(trace, "Solicitud: " + label);
        const transportAt = performance.now();
        const response = isFastList && typeof fetchFastList === "function"
            ? await fetchFastList(path, controller.signal)
            : await (typeof fetchDeviceData === "function" ? fetchDeviceData : fetch)(board.IP + path, {cache: "no-store", signal: controller.signal});
        traceEventHistory(signal, "HTTP recibido", {path, status: response.status, waitMs: Math.round(performance.now() - transportAt),
            contentLength: response.headers.get("Content-Length")});
        const received = performance.now();
        historyDownloadLog(trace, label + " · HTTP " + response.status + " en " + Math.round(received - transportAt) + " ms");
        if (!response.ok) {
            const error = new Error(response.status === 503 && response.headers?.get("Retry-After") ?
                "Medidor ocupado con otra descarga. Volvé a intentar." : "HTTP " + response.status);
            error.status = response.status;
            error.retryAfterMs = Math.min(5000, Math.max(250, Number(response.headers?.get("Retry-After")) * 1000 || 0));
            try { error.reason = (await response.json()).reason; } catch (_) {}
            throw error;
        }
        if (typeof binary === "function") {
            const stats = {bytes:0};
            const result = await binary(response, stats);
            const end = performance.now(), elapsed = Math.round(end - transportAt);
            if (trace) {
                if (catalog) trace.catalogMs = elapsed;
                else { trace.fastMs += elapsed; ++trace.batches; }
                trace.bytes += stats.bytes;
                const rate = Math.round(stats.bytes * 1000 / 1024 / Math.max(1, elapsed));
                historyDownloadLog(trace, label + " · Fin: " + elapsed + " ms (lectura y procesamiento: " + Math.round(end - received) + " ms) · " + stats.bytes + " B · " + rate + " KiB/s");
            }
            return result;
        }
        if (binary === "capture") {
            const buffer = await response.arrayBuffer();
            traceEventHistory(signal, "Binario recibido", {path, bytes: buffer.byteLength});
            return {buffer, identity: response.headers.get("X-Capture-Identity")};
        }
        if (binary) {
            const buffer = await response.arrayBuffer();
            traceEventHistory(signal, "Binario recibido", {path, bytes: buffer.byteLength});
            return buffer;
        }
        const body = await response.text();
        try {
            const result = JSON.parse(body);
            traceEventHistory(signal, "JSON leído", {path, chars: body.length});
            return result;
        }
        catch (_) {
            const prefix = Array.from(body.slice(0, 8), char => char.codePointAt(0).toString(16)).join(" ");
            const error = new Error("JSON invalido en " + path + " (HTTP " + response.status +
                ", " + body.length + " caracteres, inicio " + (prefix || "vacio") + ")");
            error.name = "InvalidJsonResponseError";
            throw error;
        }
    } finally { clearTimeout(timer); signal.removeEventListener("abort", cancel); }
}

// Carga el catalogo completo y solo las paginas del periodo visible; sin parametros.
async function loadEventHistory() {
    stopEventHistory();
    closeEventHistoryPreview();
    const from = new Date($("#eventHistoryFrom").val()).getTime(), to = new Date($("#eventHistoryTo").val()).getTime() + 1000;
    if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) return $("#eventHistoryStatus").text("Seleccione un intervalo valido.");
    const run = ++eventHistory.run, controller = new AbortController();
    const trace = {id: run, startedAt: performance.now(), requestCount: 0, pageCount: 0, indexCacheHits: 0,
        cacheHitsBefore: captureCacheState.hits, cacheDownloadsBefore: captureCacheState.downloads};
    controller.signal.eventHistoryTrace = trace;
    trace.noCache = $("#historyNoCache").attr("aria-pressed") === "true";
    trace.fastMs = trace.batches = trace.bytes = trace.renderMs = 0;
    $("#historyNoCache").prop("disabled", true);
    $("#historyLogText").empty();
    historyDownloadLog(trace, "Inicio " + $("#eventHistoryFrom").val() + " / " + $("#eventHistoryTo").val() + (trace.noCache ? " · Sin caché" : " · Con caché"));
    eventHistory.controller = controller; eventHistory.loaded = true; eventHistory.range = {from, to};
    recordPage=0;
    eventHistory.zoom = eventHistory.plot = null;
    $("#historyZoom").prop("hidden", true);
    eventHistory.captures = []; eventHistory.failures = []; eventHistory.selected = null;
    eventHistory.analysisComplete = false;
    eventHistory.dismissedWarning = null;
    $("#eventHistoryLoad").prop("disabled", true); $("#eventHistoryStop").prop("disabled", false);
    $("#eventHistoryStatus").text("Consultando indice..."); $("#eventHistoryProgress").prop("value", 0).removeAttr("max");
    renderEventHistory();
    traceEventHistory(controller.signal, "Inicio", {from: new Date(from).toISOString(), to: new Date(to).toISOString(),
        fastCacheAvailable: typeof indexedDB !== "undefined", indexCacheAvailable: typeof sessionStorage !== "undefined",
        cacheHitsBefore: captureCacheState.hits, cacheDownloadsBefore: captureCacheState.downloads});
    const signal = controller.signal;
    try {
        const scope = await refreshCaptureCacheScope(signal);
        signal.throwIfAborted();
        eventHistory.cacheScope = scope;
        const index = await fetchEventHistory("/grid-events/stream", signal, async (response, stats) => {
            if (scope && response.headers.get("X-Capture-Identity") !== scope.deviceId + ":" + scope.fastEpoch)
                throw Error("Cambio la particion FAST");
            const entries = [];
            await readFastStream(response, false, buffer => entries.push(fastIndexRoot(buffer)), stats);
            return entries.sort((a,b) => b.id - a.id);
        });
        signal.throwIfAborted();
        // Una captura puede cruzar el limite por sus offsets de 16 bits. Conservar contexto a ambos lados.
        const roots = index.filter(item => item.timestamp >= from - 32768 && item.timestamp <= to + 32768);
        const before = index.find(item => !item.estimated && item.timestamp < from - 32768);
        const after = index.findLast(item => !item.estimated && item.timestamp > to + 32768);
        if (after) roots.unshift(after);
        if (before) roots.push(before);
        eventHistory.captures = roots;
        traceEventHistory(signal, "Indice recibido", {total:index.length, seleccionadas:roots.length});
        $("#eventHistoryStatus").text("Completando transiciones FAST...");
        renderEventHistory();
        await completeFastRange(roots, scope, signal);
        signal.throwIfAborted();
        eventHistory.analysisComplete = !eventHistory.failures.length;
        $("#eventHistoryStatus").text((eventHistory.failures.length ? "Analisis con lecturas pendientes" : "Analisis completo") + " · " + roots.length + " capturas");
        traceEventHistory(signal, "Fin", {durationMs: Math.round(performance.now() - trace.startedAt),
            apiCalls: trace.requestCount, captures: roots.length, failures: eventHistory.failures,
            cacheHits: captureCacheState.hits - trace.cacheHitsBefore, cacheDownloads: captureCacheState.downloads - trace.cacheDownloadsBefore});
    } catch (error) {
        if (run === eventHistory.run) $("#eventHistoryStatus").text(controller.signal.aborted ? "Analisis detenido; se conserva lo recibido." : "No se pudo completar el analisis: " + error.message);
        traceEventHistory(controller.signal, controller.signal.aborted ? "Cancelada" : "Carga fallida", {error: error.message,
            durationMs: Math.round(performance.now() - trace.startedAt), apiCalls: trace.requestCount, failures: eventHistory.failures});
    } finally {
        if (run === eventHistory.run) {
            $("#historyNoCache").prop("disabled", false);
            $("#eventHistoryLoad").prop("disabled", false); $("#eventHistoryStop").prop("disabled", true);
            eventHistory.controller = null;
            const started = performance.now();
            renderEventHistory();
            trace.renderMs += performance.now() - started;
            historyDownloadLog(trace, $("#eventHistoryStatus").text() + " · Binarios: " + trace.bytes + " B · Redibujado: " + Math.round(trace.renderMs) + " ms · Total: " + Math.round(performance.now() - trace.startedAt) + " ms");
        }
    }
}

// Devuelve un nombre por estado o puntual; item es un tramo reconstruido.
function eventHistoryName(item) {
    return item.point ? gridPointName(item.point) : gridStateName(item.state, item.subject);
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

// Dibuja solo las pistas con los intervalos filtrados, sin recalcular estadisticas.
function drawHistoryWindow() {
    const range = eventHistory.range;
    const {from, to} = eventHistory.zoom || range;
    const {items, kind} = eventHistory.plot;
    const entries = items.filter(item => item.point ? item.start >= from && item.start < to : item.start < to && item.end > from);
    const timeline = $("#eventHistoryTimeline").empty();
    const laneNames = ["4:V", "0:V", "1:V", "2:V", "3:V"].filter(lane => (eventHistory.lane === "all" || eventHistory.lane === lane) && kind !== "none" &&
        (kind !== "points" || items.some(item => item.subject === Number(lane[0]))));
    for (const lane of laneNames) {
        const row = $("<div>").addClass("eventHistoryLane"), track = $("<div>").addClass("eventHistoryTrack");
        const plot = $("<div>").addClass("eventHistoryLanePlot"), points = $("<div>").addClass("eventHistoryPoints");
        row.append($("<span>").addClass("eventHistoryLaneLabel").attr("data-line-phase","RSTN"[Number(lane[0])] || "grid").text(lane === "3:V" ? "Neutro" : eventHistoryLaneName(lane)), plot.append(points, track)); timeline.append(row);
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
        points.css("height", markers.length ? 14 : 0);
        if (markers.some(marker=>marker.items.length>1)) points.css("margin-top",8);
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
                button.attr({"data-bs-toggle": "dropdown", "aria-expanded": "false", "data-count":marker.items.length});
                const menu = $("<ul>").addClass("dropdown-menu eventHistoryPointMenu");
                for (const item of marker.items) menu.append($("<li>").append($("<button type='button' class='dropdown-item'>")
                    .text(item.ids.map(id => "#" + id).join(", ") + " · " + eventHistoryName(item) + " · " + formatEventHistoryTime(item.start))
                    .on("click", () => openEventHistoryPreview(item.key))));
                group.append(menu);
            }
        }
    }
    $("#eventHistoryAxis").empty().append(...[from, from + (to - from) / 2, to - 1].map(at => $("<span>").text(to - from <= 86400000 ? new Date(at).toLocaleTimeString() : new Date(at).toLocaleDateString())));
    const rail = document.getElementById("historyRail");
    const scale = 100 / (range.to - range.from);
    rail.style.setProperty("--start", (from - range.from) * scale + "%");
    rail.style.setProperty("--end", (to - range.from) * scale + "%");
    rail.style.setProperty("--right", (range.to - to) * scale + "%");
    $("#historyZoom").prop("hidden", false);
    $(".historyBounds span").first().text(formatEventHistoryTime(from).replace(", ", "\n"));
    $(".historyBounds span").last().text(formatEventHistoryTime(to - 1).replace(", ", "\n"));
    const days = Math.floor((to - from) / 86400000), rest = (to - from) % 86400000;
    const duration = days ? days + " d" + (rest ? " " + formatGridDuration(rest) : "") : formatGridDuration(rest);
    $(".historyBounds button").text(duration + " ↺");
}

// Conecta los dos extremos y el desplazamiento central; sin parametros.
function initHistoryZoom() {
    const rail = document.getElementById("historyRail");
    let drag, frame;
    // Actualiza la ventana local una vez por cuadro; zoom nulo muestra el rango completo.
    function show(zoom) {
        eventHistory.zoom = zoom;
        if (frame) return;
        frame = requestAnimationFrame(() => {
            frame = null;
            if (!eventHistory.plot) return;
            disposeEventHistoryTooltips("#eventHistoryTimeline");
            drawHistoryWindow();
            initEventHistoryTooltips("#eventHistoryTimeline");
        });
    }
    // Mueve el extremo o centro indicado por edge desde base, delta en milisegundos.
    function move(edge, base, delta) {
        const range = eventHistory.range;
        let {from, to} = base;
        const min = Math.min(1000, range.to - range.from);
        if (edge === "from") from = Math.max(range.from, Math.min(to - min, from + delta));
        else if (edge === "to") to = Math.min(range.to, Math.max(from + min, to + delta));
        else {
            delta = Math.max(range.from - from, Math.min(range.to - to, delta));
            from += delta;
            to += delta;
        }
        show({from, to});
    }
    rail.onpointerdown = e => {
        if (!e.isPrimary || e.button !== 0) return;
        const range = eventHistory.range;
        drag = {range, base:eventHistory.zoom || range, edge:e.target.dataset.edge || "pan", x:e.clientX};
        rail.setPointerCapture(e.pointerId);
    };
    rail.onpointermove = e => {
        if (!drag || drag.range !== eventHistory.range || !rail.hasPointerCapture(e.pointerId)) return;
        const seconds = (drag.range.to - drag.range.from) / 1000;
        move(drag.edge, drag.base, Math.round((e.clientX - drag.x) * seconds / rail.clientWidth) * 1000);
    };
    rail.onlostpointercapture = () => { drag = null; };
    rail.onkeydown = e => {
        if (!["ArrowLeft", "ArrowRight"].includes(e.key)) return;
        e.preventDefault();
        const base = eventHistory.zoom || eventHistory.range;
        const step = Math.max(1, Math.round((base.to - base.from) / 100000)) * 1000;
        move(e.target.dataset.edge, base, e.key === "ArrowLeft" ? -step : step);
    };
    $(".historyBounds button").on("click", () => show(null));
}

// Pinta cronologia y lista con los resumenes actuales; no recibe parametros.
function renderEventHistory() {
    if (!eventHistory.range) return;
    const started = performance.now();
    disposeEventHistoryTooltips();
    const {from, to} = eventHistory.range;
    const result = eventHistory.result = buildEventHistory(eventHistory.captures, from, to);
    const kind = eventHistoryKind();
    const availableTypes = eventHistoryAvailableTypes(), selectedTypes = new Set(availableTypes.filter(type => eventHistory.types.has(type.key)).map(type => type.key));
    const entries = filterEventHistoryIntervals(result.intervals, kind, eventHistory.lane, selectedTypes);
    if (!entries.some(item => item.key === eventHistory.selected)) eventHistory.selected = null;
    const episodes = entries.filter(item => item.point || item.state > 1);
    const incomplete = eventHistory.captures.filter(item => item.partial || item.dropped);
    const description = kind === "states" ? " estados" : kind === "points" ? " eventos puntuales" : " tramos / eventos";
    $("#eventHistorySummary").text(episodes.length + description + " · " + result.records + " registros leidos");
    $("#eventHistoryNote").text(result.excluded ? result.excluded + " capturas de prueba o sin hora fiable excluidas del calendario." : "");
    const warnings = [];
    if (eventHistory.failures.length) warnings.push("No se pudieron leer: #" + eventHistory.failures.join(", #"));
    if (incomplete.length) warnings.push(incomplete.length + " capturas con datos parciales (páginas FAST incompletas o registros omitidos): #" +
        incomplete.slice(0, 5).map(item => item.id).join(", #") + (incomplete.length > 5 ? "…" : ""));
    eventHistory.warningKey = JSON.stringify([eventHistory.failures, eventHistory.captures.filter(item => item.partial || item.dropped).map(item => item.id).sort((a,b) => a-b)]);
    $("#eventHistoryWarningText").text(warnings.join(" · "));
    $("#eventHistoryWarning").toggleClass("d-none", !warnings.length || eventHistory.dismissedWarning === eventHistory.warningKey);
    $("#eventHistoryTimeline").toggleClass("pointsOnly", kind === "points" || kind === "none");
    $("#eventHistory .eventHistoryLegend").attr("data-kind", kind);
    $("#eventHistory .eventHistoryLegend [data-history-legend]").each(function () {
        const key = this.dataset.historyLegend, visible = key === "normal" ? availableTypes.some(type => type.group === "states" && selectedTypes.has(type.key)) : selectedTypes.has(key);
        $(this).toggleClass("d-none", !visible);
    });
    $("#eventHistory .eventHistoryLegendUnknown").text(eventHistoryTypes.some(type => type.group === "states" && !eventHistory.types.has(type.key)) ? "Sin datos / estados ocultos" : "Sin datos reconstruidos");
    eventHistory.plot = {items:entries, kind};
    renderHistoryMatrix();
    drawHistoryWindow();
    const table = $("#eventHistoryRows").empty();
    const visibleRows=lineRecordPage(currentLineRecords());
    for (const item of visibleRows) {
        const cells=lineRecordCells(item,from,to);
        const row = $("<tr>").attr("data-history-key", item.key).toggleClass("table-active", item.key === eventHistory.selected);
        const button = $("<button>").addClass("btn btn-link btn-sm p-0 text-start").attr("type", "button").text(eventHistoryName(item)).on("click", () => selectEventHistory(item.key));
        const start = $("<button>").attr({type: "button", title: eventHistoryTooltip(item), "data-history-tooltip": "true"}).addClass("btn btn-link btn-sm p-0 text-start").text(cells[0]).on("click", () => openEventHistoryPreview(item.key, "start"));
        const end = item.endKnown ? $("<button>").attr({type: "button", title: eventHistoryTooltip(item), "data-history-tooltip": "true"}).addClass("btn btn-link btn-sm p-0 text-start").text(cells[3]).on("click", () => openEventHistoryPreview(item.key, "end")) :
            cells[3];
        row.append($("<td>").append(start), $("<td>").attr("data-line-phase","RSTN"[item.subject] || "grid").text(eventHistoryLaneName(item.lane)), $("<td>").append(button),
            $("<td>").append(end),
            $("<td>").text(cells[4]));
        table.append(row);
    }
    if (!visibleRows.length) table.append($("<tr>").append($("<td>").attr("colspan", 5).addClass("text-muted").text(kind === "none" ? "Seleccione los tipos de registro que desea ver." : eventHistory.controller ? "Analizando registros..." : "No hay eventos para los filtros seleccionados.")));
    renderEventHistoryDetail();
    renderEventStatistics();
    eventHistory.renderAt = Date.now();
    const trace = eventHistory.controller?.signal.eventHistoryTrace;
    if (trace) trace.renderMs += performance.now() - started;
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

if (typeof module !== "undefined") module.exports = {buildEventHistory, layoutEventHistoryPoints, filterEventHistoryIntervals,
    hatchEventHistoryInterval, eventHistoryColor, readFastStream};
