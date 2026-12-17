const consumptionView = {status: null, years: new Map(), range: null, chart: null, controller: null, report: null, pan: false};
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
    $("#consumptionFrom").val(eventHistoryInputTime(new Date(range.from)).slice(0, 16));
    $("#consumptionTo").val(eventHistoryInputTime(new Date(range.to)).slice(0, 16));
    syncPeriodDateLabels("consumption");
}

// Provee la hora de referencia de la placa, o la del navegador mientras no se consulto el estado.
function consumptionNow() {
    return new Date(consumptionView.status?.now ? consumptionView.status.now * 1000 : Date.now());
}

// Formatea Wh, varh o VAh como kWh, kvarh o kVAh; value es el total en unidades base.
function formatConsumptionEnergy(value, unit) {
    return Number.isFinite(value) ? (value / 1000).toLocaleString("es-AR", {maximumFractionDigits: 3}) + " " + unit : "—";
}

// Convierte la clave de una barra en fecha legible; key es su período y period su granularidad.
function formatConsumptionBucketDate(key, period) {
    const date = new Date(period === "month" ? key + "-01T12:00:00" : period === "day" ? key + "T12:00:00" : key + ":00");
    return date.toLocaleString("es-AR", period === "month" ? {month: "short", year: "numeric"} :
        period === "day" ? {day: "2-digit", month: "2-digit", year: "numeric"} :
            {day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit"});
}

// Encuentra el primer y último par horario válido para un contador; samples son marcas de tiempo y valores.
function findConsumptionBounds(samples, index) {
    let first = null, last = null;
    for (let i = 0; i + 1 < samples.length; i++) {
        const [startTime, start] = samples[i], [endTime, end] = samples[i + 1];
        if (endTime - startTime !== 3600) continue;
        const valid = index < 0 ? [0, 1, 2].every(channel => end[channel] >= start[channel]) :
            index === 3 || end[index] >= start[index];
        if (!valid) continue;
        first ||= samples[i];
        last = samples[i + 1];
    }
    return {first, last};
}

// Muestra extremos y estadísticas; series, rows y hours contienen la vista agregada y el período consultado.
function renderConsumptionSummary(series, rows, hours, from, to, period) {
    const container = document.querySelector("#consumptionSummary");
    const warning = document.querySelector("#consumptionWarning");
    container.replaceChildren();
    warning.textContent = "";
    consumptionView.report = null;
    if (!series.length) return;

    const samples = Array.from(hours.entries()).filter(([time]) => time >= from && time <= to)
        .sort((a, b) => a[0] - b[0]);
    const table = document.createElement("table");
    table.className = "table table-sm table-bordered align-middle";
    const head = table.createTHead().insertRow();
    ["Energía", "Inicial", "Final", "Consumo", "Prom./barra", "Máx./barra", "Mín./barra", "Cobertura"]
        .forEach(label => { const cell = document.createElement("th"); cell.textContent = label; head.append(cell); });
    const body = table.createTBody();
    const reportSeries = [];
    for (const item of series) {
        const index = item.id === "Active" ? item.channel : item.id === "Reactive" ? 3 : 4;
        const buckets = rows.map(row => {
            const valid = index < 0 ? row.valid : row.validByChannel[index];
            return {key: row.key, value: valid ? (index < 0 ? row.total : row.values[index]) : null, valid, expected: row.expected};
        });
        const validBuckets = buckets.filter(bucket => bucket.valid);
        const values = validBuckets.map(bucket => bucket.value);
        const total = values.length ? values.reduce((sum, value) => sum + value, 0) : NaN;
        const read = sample => index < 0 ? sample.slice(0, 3).reduce((sum, value) => sum + value, 0) : sample[index];
        const bounds = findConsumptionBounds(samples, index);
        const initial = bounds.first ? read(bounds.first[1]) : NaN;
        const final = bounds.last ? read(bounds.last[1]) : NaN;
        const maximum = validBuckets.length ? validBuckets.reduce((best, bucket) => bucket.value > best.value ? bucket : best) : null;
        const minimum = validBuckets.length ? validBuckets.reduce((best, bucket) => bucket.value < best.value ? bucket : best) : null;
        const validHours = validBuckets.reduce((sum, bucket) => sum + bucket.valid, 0);
        const expectedHours = rows.reduce((sum, row) => sum + row.expected, 0);
        const valuesToShow = [item.name,
            formatConsumptionEnergy(initial, item.unit), formatConsumptionEnergy(final, item.unit),
            formatConsumptionEnergy(total, item.unit),
            formatConsumptionEnergy(values.length ? total / values.length : NaN, item.unit),
            formatConsumptionEnergy(maximum?.value ?? NaN, item.unit),
            formatConsumptionEnergy(minimum?.value ?? NaN, item.unit),
            validHours + "/" + expectedHours + " h"];
        const details = {1: bounds.first ? new Date(bounds.first[0] * 1000).toLocaleString("es-AR", {hour12: false}) : "—",
            2: bounds.last ? new Date(bounds.last[0] * 1000).toLocaleString("es-AR", {hour12: false}) : "—",
            5: maximum ? formatConsumptionBucketDate(maximum.key, period) : "—",
            6: minimum ? formatConsumptionBucketDate(minimum.key, period) : "—"};
        const row = body.insertRow();
        valuesToShow.forEach((value, column) => {
            const cell = column ? row.insertCell() : document.createElement("th");
            cell.textContent = value;
            if (details[column]) {
                const stamp = document.createElement("small");
                stamp.className = "d-block text-muted";
                stamp.textContent = details[column];
                cell.append(stamp);
            }
            if (!column) { cell.scope = "row"; row.append(cell); }
        });
        reportSeries.push({name: item.name, unit: item.unit, initial, initialAt: bounds.first ? new Date(bounds.first[0] * 1000).toISOString() : null,
            final, finalAt: bounds.last ? new Date(bounds.last[0] * 1000).toISOString() : null,
            consumption: Number.isFinite(total) ? total : null,
            averagePerBar: values.length ? total / values.length : null,
            maximum: maximum ? {value: maximum.value, period: maximum.key} : null,
            minimum: minimum ? {value: minimum.value, period: minimum.key} : null,
            coverage: {validHours, expectedHours}, bars: buckets.map(bucket => ({period: bucket.key, value: bucket.value,
                validHours: bucket.valid, expectedHours: bucket.expected}))});
    }
    container.append(table);
    consumptionView.report = {version: 1, device: consumptionView.status?.device || "", generatedAt: new Date().toISOString(),
        range: {from: new Date(from * 1000).toISOString(), to: new Date(to * 1000).toISOString(), granularity: period}, series: reportSeries};

    if ($("#consumptionActive").prop("checked") && Number($("#consumptionPhase").val()) === -1 &&
        $("#consumptionApparent").prop("checked")) {
        let violations = 0, firstViolation = 0;
        for (let time = from; time + 3600 <= to; time += 3600) {
            const start = hours.get(time), end = hours.get(time + 3600);
            if (!start || !end) continue;
            const phaseDeltas = [0, 1, 2].map(index => end[index] - start[index]);
            const active = phaseDeltas.reduce((sum, value) => sum + value, 0);
            const apparent = end[4] - start[4];
            if (phaseDeltas.some(value => value < 0) || apparent < 0) continue;
            if (apparent + 5 < active) { violations++; if (!firstViolation) firstViolation = time; }
        }
        if (violations) warning.textContent = "Atención: la energía aparente quedó por debajo de la activa total en " +
            violations + " hora(s), desde " + new Date(firstViolation * 1000).toLocaleString("es-AR") +
            ". Revisá la escala o los datos del medidor; no se corrigieron automáticamente.";
    }
}

// Descarga el resumen y las barras visibles como un reporte JSON; no consulta nuevamente al medidor.
function exportConsumptionReport() {
    if (!consumptionView.report) return;
    const blob = new Blob([JSON.stringify(consumptionView.report, null, 2)], {type: "application/json"});
    const url = URL.createObjectURL(blob), link = document.createElement("a");
    link.href = url;
    link.download = "consumo-" + new Date(consumptionView.report.range.from).toISOString().slice(0, 10) + ".json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Cambia entre zoom por selección y desplazamiento; pan indica el modo solicitado.
function setConsumptionChartMode(pan) {
    const view = consumptionView;
    view.pan = pan;
    $("#consumptionPan").toggleClass("active", pan).attr("aria-pressed", String(pan));
    $("#consumptionZoom").toggleClass("active", !pan).attr("aria-pressed", String(!pan));
    if (view.chart) {
        view.chart.options.zoomEnabled = !pan;
        view.chart.options.panEnabled = pan;
        view.chart.render();
    }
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
                $("#consumptionSummary, #consumptionWarning").empty();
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
    const automaticPeriod = view.range.unit === "year" || span > 90 * 86400 ? "month" :
        view.range.unit === "day" || (view.range.unit === "custom" && span <= 86400) ? "hour" : "day";
    const granularity = $("#consumptionGranularity");
    granularity.find('option[value="hour"]').prop("disabled", span > 45 * 86400);
    granularity.find('option[value="day"]').prop("disabled", span > 2 * 366 * 86400);
    if (granularity.find("option:selected").prop("disabled")) granularity.val("auto");
    const selectedPeriod = granularity.val();
    const period = selectedPeriod === "auto" ? automaticPeriod : selectedPeriod;
    const offset = -new Date(from * 1000).getTimezoneOffset() * 60;
    const hours = new Map();
    for (const {data} of view.years.values()) {
        for (const [time, values] of data.hours)
            if (time >= from && time <= to) hours.set(time, values);
    }
    const rows = consumptionData.aggregate({hours}, from, to, period, offset);
    const firstDate = new Date(from * 1000), lastDate = new Date(Math.max(from, to - 1) * 1000);
    const chartTitle = period === "day" && firstDate.getMonth() === lastDate.getMonth() && firstDate.getFullYear() === lastDate.getFullYear() ?
        firstDate.toLocaleDateString("es-AR", {month: "long", year: "numeric"}) :
        period === "hour" ? "Consumo por hora" : period === "day" ? "Consumo diario" : "Consumo mensual";
    $("#consumptionChartTitle").text(chartTitle);
    const channel = Number($("#consumptionPhase").val());
    const active = $("#consumptionActive").prop("checked");
    $("#consumptionPhase").prop("disabled", !active);
    const splitPhases = active && channel < 0 && $("#consumptionSplitPhases").prop("checked");
    $("#consumptionSplitPhases").prop("disabled", !active || channel >= 0);
    const series = [];
    if (active) {
        if (splitPhases) ["R", "S", "T"].forEach((phase, index) => series.push({id: "Active", name: "Activa " + phase,
            channel: index, unit: "kWh", color: typeof appPhaseColor === "function" ? appPhaseColor(phase) : ["#d9534f", "#5cb85c", "#337ab7"][index]}));
        else series.push({id: "Active", name: "Activa", channel, unit: "kWh", color: "#16776e"});
    }
    if ($("#consumptionReactive").prop("checked")) series.push({id: "Reactive", name: "Reactiva", channel: 3, unit: "kvarh", color: "#546bbb"});
    if ($("#consumptionApparent").prop("checked")) series.push({id: "Apparent", name: "Aparente", channel: 4, unit: "kVAh", color: "#a55b23"});
    const points = series.map(({name, channel: index, unit, color}) => ({
        type: "column", name, color, axisYType: "primary", showInLegend: series.length > 1,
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
    renderConsumptionSummary(series, rows, hours, from, to, period);
    const populated = points.filter(item => item.dataPoints.some(point => point.y !== null));
    $("#consumptionEmpty").text(!series.length ? "Sin series visibles." : populated.length ? "" :
        "No hay horas completas en este período.");
    view.chart?.destroy();
    $("#consumptionChart").empty();
    const axisX = {labelFontSize: 10, minimum: -.5, maximum: Math.max(.5, rows.length - .5), labelFormatter: event => {
        const key = Number.isInteger(event.value) ? rows[event.value]?.key : null;
        if (!key) return "";
        return period === "month" ? key.slice(5) + "/" + key.slice(2, 4) :
            period === "day" ? key.slice(8) + "/" + key.slice(5, 7) :
                key.slice(8, 10) + "/" + key.slice(5, 7) + " " + key.slice(11) + ":00";
    }};
    if (period !== "hour") axisX.interval = Math.max(1, Math.ceil(rows.length / 12));
    view.chart = new CanvasJS.Chart("consumptionChart", {
        axisX,
        axisY: {title: series.map(item => item.unit).filter((unit, index, all) => all.indexOf(unit) === index).join(" / "),
            includeZero: true, ...(populated.length ? {} : {minimum: 0, maximum: 1})},
        zoomEnabled: !view.pan, panEnabled: view.pan, zoomType: "x",
        data: points.length ? points : [{type: "column", dataPoints: rows.map((row, x) => ({x, y: null}))}]
    });
    view.chart.render();
}

// Conecta los controles de la vista de Consumo; sin parametros.
function initConsumptionUI() {
    const controls = document.querySelector("#eventHistory .eventHistoryControls").cloneNode(true);
    controls.querySelectorAll("[id]").forEach(node => { node.id = node.id.replace("eventHistory", "consumption"); });
    controls.querySelectorAll('input[type="datetime-local"]').forEach(input => { input.step = "60"; });
    document.querySelector("#consumptionRangeControls").append(controls);
    controls.querySelector(".eventHistoryPeriodNav").append(document.querySelector("#consumptionRefresh"));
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
    $("#consumptionPhase, #consumptionGranularity, #consumptionActive, #consumptionReactive, #consumptionApparent, #consumptionSplitPhases")
        .on("change", renderConsumption);
    $("#consumptionZoom").on("click", () => setConsumptionChartMode(false));
    $("#consumptionPan").on("click", () => setConsumptionChartMode(true));
    $("#consumptionResetZoom").on("click", () => {
        if (!consumptionView.chart) return;
        consumptionView.chart.options.axisX.viewportMinimum = null;
        consumptionView.chart.options.axisX.viewportMaximum = null;
        consumptionView.chart.render();
    });
    $("#consumptionExport").on("click", exportConsumptionReport);
}
