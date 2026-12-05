const consumptionView = {status: null, years: new Map(), range: null, chart: null, controller: null};
const consumptionPresets = {day: "today", week: "thisWeek", month: "thisMonth", year: "thisYear"};

// Lee o guarda un anio cerrado; key identifica medidor, generacion y anio, entry es el binario validado.
function consumptionCache(key, entry) {
    return new Promise(resolve => {
        if (!globalThis.indexedDB) { resolve(null); return; }
        let request;
        try { request = indexedDB.open("powerMeterConsumption", 1); } catch { resolve(null); return; }
        request.onblocked = request.onerror = () => resolve(null);
        request.onupgradeneeded = () => request.result.createObjectStore("years");
        request.onsuccess = () => {
            const db = request.result;
            try {
                const transaction = db.transaction("years", entry ? "readwrite" : "readonly");
                const store = transaction.objectStore("years");
                const operation = entry ? store.put(entry, key) : store.get(key);
                transaction.oncomplete = () => { db.close(); resolve(operation.result ?? null); };
                transaction.onerror = transaction.onabort = () => { db.close(); resolve(null); };
            } catch { db.close(); resolve(null); }
        };
    });
}

// Selecciona year; signal cancela la consulta al salir o al cambiar de anio.
async function fetchConsumptionYear(status, year, signal) {
    const key = JSON.stringify([status.device, status.epoch, year]);
    if (year < status.year) {
        const cached = await consumptionCache(key);
        if (cached?.bytes) {
            try { return {data: consumptionData.decode(cached.bytes, consumptionData.readRange(cached.range), status.epoch), local: true}; }
            catch { /* Una copia local invalida no impide volver a descargar. */ }
        }
    }
    const read = async () => {
        const response = await (typeof fetchDeviceData === "function" ? fetchDeviceData : fetch)(
            board.IP + "/consumption/data?year=" + year, {cache: "no-store", signal});
        if (!response.ok) throw Error(response.status === 429 || response.headers.get("Retry-After") ?
            "Ya hay una descarga en curso." : "No se pudo leer el archivo de consumo.");
        if (Number(response.headers.get("X-Consumption-Epoch")) !== status.epoch) {
            await response.body?.cancel();
            throw Error("Cambió el archivo de consumo. Actualizá la vista.");
        }
        return {header:response.headers.get("X-Consumption-Range"),bytes:await response.arrayBuffer()};
    };
    if (typeof pauseHistoryCacheRequest === "function") pauseHistoryCacheRequest();
    const {header, bytes} = await (typeof queueDeviceRead === "function" ? queueDeviceRead(signal, read) : read());
    const range = consumptionData.readRange(header);
    const data = consumptionData.decode(bytes, range, status.epoch);
    if (year < status.year && range.cacheable) await consumptionCache(key, {bytes, range: header});
    return {data, local: false};
}

// Abre la vista si active, o cancela la descarga propia al navegar.
function setConsumptionActive(active) {
    consumptionView.controller?.abort();
    if (active) loadConsumptionView(true);
}

// Escribe range en los mismos controles de calendario que Historial; preset muestra el atajo elegido.
function setConsumptionPeriod(range, preset = "") {
    consumptionView.range = range;
    $("#consumptionPreset").val(preset);
    $("#consumptionFrom").val(eventHistoryInputTime(new Date(range.from)));
    $("#consumptionTo").val(eventHistoryInputTime(new Date(range.to)));
    syncPeriodDateLabels("consumption");
}

// Provee la hora de referencia de la placa, o la del navegador mientras no se consulto el estado.
function consumptionNow() {
    return new Date(consumptionView.status?.now ? consumptionView.status.now * 1000 : Date.now());
}

// Actualiza el estado si refresh es true y descarga solo los anios que faltan para el rango.
async function loadConsumptionView(refresh = false) {
    const view = consumptionView;
    view.controller?.abort();
    const controller = new AbortController();
    const signal = controller.signal;
    view.controller = controller;
    $("#consumptionStatus").text("Cargando consumo…");
    try {
        if (refresh || !view.status) {
            const res = await fetch(board.IP + "/consumption/status", {cache: "no-store", signal});
            if (!res.ok) throw Error("No se pudo consultar el registro de consumo.");
            const status = await res.json();
            if (signal.aborted) return;
            if (!status.ready) {
                view.status = null;
                view.years.clear();
                view.chart?.destroy();
                view.chart = null;
                $("#consumptionChart, #consumptionEmpty").empty();
                $("#consumptionControls").prop("hidden", true);
                $("#consumptionStatus").text("Registro de consumo aún no habilitado.");
                return;
            }
            if (status.version !== 1 || !status.device || !Number.isInteger(status.epoch) ||
                !Number.isInteger(status.year) || !Number.isInteger(status.firstYear) || status.firstYear > status.year)
                throw Error("Estado de consumo incompatible.");
            if (status.epoch !== view.status?.epoch || status.device !== view.status?.device) view.years.clear();
            view.status = status;
            view.years.delete(status.year);
            $("#consumptionCheckpoint").text(status.lastCheckpoint ? "Último guardado: " +
                new Date(1000 * status.lastCheckpoint).toLocaleTimeString("es-AR", {hour12: false}) : "");
            const preset = $("#consumptionPreset").val();
            if (preset) setConsumptionPeriod(eventHistoryCalendarRange(preset, consumptionNow()), preset);
        }
        const {status, range} = view;
        $("#consumptionControls").prop("hidden", false);
        renderConsumption();
        const first = Math.max(status.firstYear, new Date(range.from).getFullYear());
        const last = Math.min(status.year, new Date(range.to).getFullYear());
        let local = first <= last;
        for (let year = first; year <= last; year++) {
            if (!view.years.has(year)) {
                const result = await fetchConsumptionYear(status, year, signal);
                if (signal.aborted) return;
                view.years.set(year, result);
            }
            local &&= view.years.get(year).local;
        }
        $("#consumptionStatus").text(local ? "Copia local" : "");
        renderConsumption();
    } catch (error) {
        if (!signal.aborted) $("#consumptionStatus").text(error.message);
    }
}

// Renderiza los consumos activos por periodo; la navegacion reutiliza las horas ya descargadas.
function renderConsumption() {
    const view = consumptionView;
    if (!view.range) return;
    const from = Math.floor(view.range.from / 3600000) * 3600;
    let to = Math.ceil((view.range.to + 1000) / 3600000) * 3600;
    const now = consumptionNow(), todayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime() / 1000;
    if (from < todayEnd && to > todayEnd) to = todayEnd;
    const span = to - from;
    const period = view.range.unit === "year" || span > 90 * 86400 ? "month" :
        view.range.unit === "day" || (view.range.unit === "custom" && span <= 86400) ? "hour" : "day";
    const offset = -new Date(from * 1000).getTimezoneOffset() * 60;
    const hours = new Map();
    for (const {data} of view.years.values()) {
        for (const [time, values] of data.hours)
            if (time >= from && time <= to) hours.set(time, values);
    }
    const rows = consumptionData.aggregate({hours}, from, to, period, offset);
    const channel = Number($("#consumptionPhase").val());
    const active = $("#consumptionActive").prop("checked");
    $("#consumptionPhase").prop("disabled", !active);
    const series = [
        {id: "Active", name: "Activa", channel, unit: "kWh", color: "#16776e", axisYType: "primary"},
        {id: "Reactive", name: "Reactiva", channel: 3, unit: "kvarh", color: "#546bbb", axisYType: "secondary"},
        {id: "Apparent", name: "Aparente", channel: 4, unit: "kVAh", color: "#a55b23", axisYType: "secondary"}
    ].filter(({id}) => $("#consumption" + id).prop("checked"));
    const points = series.map(({name, channel: index, unit, color, axisYType}) => ({
        type: "column", name, color, axisYType, showInLegend: series.length > 1,
        dataPoints: rows.map((row, x) => {
            const valid = index < 0 ? row.valid : row.validByChannel[index];
            return {x, key: row.key, y: valid ? (index < 0 ? row.total : row.values[index]) / 1000 : null,
                toolTipContent: row.key.replace("T", " ") + "<br>" + name + ": {y} " + unit +
                    " · " + valid + "/" + row.expected + " horas"};
        }),
        click: event => {
            if (period === "hour") return;
            const date = new Date(event.dataPoint.key + (period === "month" ? "-01" : "") + "T00:00");
            setConsumptionPeriod(eventHistoryCalendarRange(period === "month" ? "thisMonth" : "today", date));
            loadConsumptionView();
        }
    }));
    const populated = points.filter(item => item.dataPoints.some(point => point.y !== null));
    $("#consumptionEmpty").text(!series.length ? "Sin series visibles." : populated.length ? "" :
        "No hay horas completas en este período.");
    view.chart?.destroy();
    $("#consumptionChart").empty();
    const secondary = series.filter(item => item.axisYType === "secondary");
    view.chart = new CanvasJS.Chart("consumptionChart", {
        axisX: {labelFontSize: 11, minimum: -.5, maximum: Math.max(.5, rows.length - .5),
            interval: Math.max(1, Math.ceil(rows.length / 12)), labelFormatter: event => {
                const key = Number.isInteger(event.value) ? rows[event.value]?.key : null;
                if (!key) return "";
                return period === "month" ? key.slice(5) + "/" + key.slice(2, 4) :
                    period === "day" ? key.slice(8) + "/" + key.slice(5, 7) : key.slice(11) + ":00";
            }},
        axisY: {title: active ? "kWh" : "", includeZero: true,
            ...(populated.some(item => item.axisYType === "primary") ? {} : {minimum: 0, maximum: 1})},
        axisY2: {title: secondary.map(item => item.unit).join(" / "), includeZero: true,
            ...(populated.some(item => item.axisYType) ? {} : {minimum: 0, maximum: 1})},
        data: points.length ? points : [{type: "column", dataPoints: rows.map((row, x) => ({x, y: null}))}]
    });
    view.chart.render();
}

// Conecta los controles de la vista de Consumo; sin parametros.
function initConsumptionUI() {
    const controls = document.querySelector("#eventHistory .eventHistoryControls").cloneNode(true);
    controls.querySelectorAll("[id]").forEach(node => { node.id = node.id.replace("eventHistory", "consumption"); });
    document.querySelector("#consumptionRangeControls").append(controls);
    const preset = document.querySelector("#consumptionPreset");
    preset.setAttribute("aria-label", "Periodo de consumo");
    preset.add(new Option("Anteayer", "dayBeforeYesterday"), preset.options[3]);
    preset.add(new Option("El año pasado", "lastYear"));
    setConsumptionPeriod(eventHistoryCalendarRange("thisMonth"), "thisMonth");
    $("#consumptionPreset").on("change", event => {
        if (!event.target.value) return;
        setConsumptionPeriod(eventHistoryCalendarRange(event.target.value, consumptionNow()), event.target.value);
        loadConsumptionView();
    });
    $("#consumptionFrom, #consumptionTo").on("change", () => {
        const from = Date.parse($("#consumptionFrom").val()), to = Date.parse($("#consumptionTo").val());
        if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > 2010 * 86400000) {
            $("#consumptionStatus").text("Seleccioná un período válido de hasta cinco años.");
            return;
        }
        setConsumptionPeriod({from, to, unit: "custom"});
        loadConsumptionView();
    });
    $("#consumptionPrevious, #consumptionNext").on("click", event => {
        setConsumptionPeriod(shiftEventHistoryPeriod(consumptionView.range, event.currentTarget.id === "consumptionPrevious" ? -1 : 1));
        loadConsumptionView();
    });
    $("#consumptionCurrent").on("click", () => {
        const shortcut = consumptionPresets[consumptionView.range.unit] || "today";
        setConsumptionPeriod(eventHistoryCalendarRange(shortcut, consumptionNow()), shortcut);
        loadConsumptionView();
    });
    $("#consumptionRefresh").on("click", () => loadConsumptionView(true));
    $("#consumptionPhase, #consumptionActive, #consumptionReactive, #consumptionApparent").on("change", renderConsumption);
}
