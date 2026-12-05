let gridWaveViewer = {event: null, captures: [], request: 0, chart: null};

// Descarta resultados de otro evento; event es el FAST y scope identifica su almacenamiento.
function resetGridWaves(event, scope = null) {
    ++gridWaveViewer.request;
    gridWaveViewer.event = event; gridWaveViewer.captures = [];
    gridWaveViewer.selectedId = null; gridWaveViewer.rootUs = null; gridWaveViewer.pendingTime = null;
    gridWaveViewer.requestedId = null;
    gridWaveViewer.cacheScope = scope;
    gridWaveViewer.controller?.abort();
    if (gridWaveViewer.chart) { gridWaveViewer.chart.destroy(); gridWaveViewer.chart = null; }
    $('#gridWaveChart').addClass('d-none');
    $("#gridWaveSelect").empty(); $("#gridWaveStatus").text("Sin oscilografia cargada.");
}

// Consulta las Wave confirmadas del FAST seleccionado; sin parametros y sin descargar bloques todavia.
async function loadGridWaves() {
    const event = gridWaveViewer.event;
    if (!event) return;
    const token = ++gridWaveViewer.request;
    gridWaveViewer.controller?.abort();
    const controller = new AbortController(); gridWaveViewer.controller = controller;
    $("#gridWaveStatus").text("Consultando oscilografias...");
    try {
        const scope = await refreshCaptureCacheScope(controller.signal);
        if (event.cacheIdentity && (!scope || event.cacheIdentity !== scope.deviceId + ":" + scope.fastEpoch))
            throw Error("El registro cambio. Vuelva a seleccionar la captura.");
        const result = await loadCachedWaveIndex(event, scope, controller.signal);
        if (token !== gridWaveViewer.request) return;
        gridWaveViewer.cacheScope = scope;
        gridWaveViewer.captures = result.captures || [];
        gridWaveViewer.indexNotice = [result.pending ? "Hay oscilografías pendientes de verificar." : "",
            result.unavailable ? "Hay oscilografías vinculadas que ya no están disponibles." : ""].filter(Boolean).join(" ");
        const select = $("#gridWaveSelect").empty();
        for (const captures of groupGridWaves(gridWaveViewer.captures).values()) {
            const label = captures.map(item => "#" + item.id).join(" + ");
            select.append($("<button>").attr({type:'button', 'data-wave-id':captures[0].id, 'aria-pressed':'false'}).addClass('btn btn-sm btn-outline-secondary').text(label));
        }
        if (!gridWaveViewer.captures.length) return $("#gridWaveStatus").text(gridWaveViewer.indexNotice ||
            (event.lateWaveLookup ? "El evento tiene vínculos Wave pendientes, pero no se encontró una oscilografía recuperable." : "El evento no tiene ninguna oscilografía asociada."));
        const requested = gridWaveViewer.captures.find(item => item.id === gridWaveViewer.requestedId);
        const group = requested && groupGridWaves(gridWaveViewer.captures).get(requested.group ?? requested.id);
        gridWaveViewer.selectedId = group ? group[0].id : gridWaveViewer.captures[0].id;
        gridWaveViewer.requestedId = null;
        await loadSelectedGridWave();
    } catch (error) { if (token === gridWaveViewer.request) $("#gridWaveStatus").text(error.message); }
}

// Agrupa captures para el visor; una Wave sin marca o de formato anterior forma su propio grupo.
function groupGridWaves(captures) {
    const groups = new Map();
    for (const capture of captures) {
        const key = capture.group ?? capture.id;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(capture);
    }
    return groups;
}

// Descarga un bloque fisico completo del selector actual; los cambios de seleccion invalidan respuestas viejas.
async function loadSelectedGridWave() {
    const capture = gridWaveViewer.captures.find(item => item.id === gridWaveViewer.selectedId);
    if (!capture) return;
    const token = ++gridWaveViewer.request, event = gridWaveViewer.event;
    gridWaveViewer.controller?.abort();
    const controller = new AbortController(); gridWaveViewer.controller = controller;
    $("#gridWaveStatus").text("Descargando Wave #" + capture.id + "...");
    try {
        const wave = await loadCachedWave(event, capture, gridWaveViewer.cacheScope, controller.signal);
        const group = groupGridWaves(gridWaveViewer.captures).get(capture.group ?? capture.id);
        for (const next of group.slice(1)) {
            let tail = null;
            try { tail = await loadCachedWave(event, next, gridWaveViewer.cacheScope, controller.signal); }
            catch (error) { if (controller.signal.aborted) throw error; wave.partial = true; }
            if (tail) appendWaveContinuation(wave, tail);
        }
        if (token !== gridWaveViewer.request) return;
        gridWaveViewer.rootUs = wave.rootUs;
        $('#gridWaveSelect button').each(function () { $(this).toggleClass('active', Number(this.dataset.waveId) === wave.id).attr('aria-pressed', Number(this.dataset.waveId) === wave.id); });
        renderGridWave(wave, event);
        if (gridWaveViewer.indexNotice) $("#gridWaveStatus").append(" · " + gridWaveViewer.indexNotice);
        if (gridWaveViewer.pendingTime != null) { const time = gridWaveViewer.pendingTime; gridWaveViewer.pendingTime = null; selectGridWaveForTime(time); }
    } catch (error) { if (token === gridWaveViewer.request) $("#gridWaveStatus").text(error.message); }
}

// Selecciona la oscilografia id de la lista actual y carga sus muestras.
function selectGridWave(id) {
    if (id === gridWaveViewer.selectedId && gridWaveViewer.chart) return;
    gridWaveViewer.selectedId = id;
    loadSelectedGridWave();
}

// Busca la oscilografia mas cercana a time en milisegundos respecto al FAST, cuando existe referencia comun.
function selectGridWaveForTime(time) {
    if (!Number.isFinite(time)) return;
    if (!$('#gridEventWaveDetails').prop('open')) { gridWaveViewer.pendingTime = time; $('#gridEventWaveDetails').prop('open', true); return; }
    if (!Number.isFinite(gridWaveViewer.rootUs)) { gridWaveViewer.pendingTime = time; return; }
    if (gridWaveViewer.event?.format === 5) {
        const captures = gridWaveViewer.captures;
        const index = captures.findIndex(item => time >= item.offsetUs / 1000 && time < item.offsetUs / 1000 + 744);
        if (index >= 0) {
            const capture = captures[index];
            selectGridWave(groupGridWaves(captures).get(capture.group ?? capture.id)[0].id);
        }
        return;
    }
    const target = gridWaveViewer.rootUs + time * 1000;
    const captures = gridWaveViewer.captures.filter(item => Number.isFinite(item.triggerUs) && Number.isFinite(item.endUs) &&
        target >= item.endUs - (item.version === 2 ? 744000 : 1488000) && target <= item.endUs);
    if (!captures.length) return;
    const nearest = captures.reduce((best, item) => Math.abs(item.triggerUs - target) < Math.abs(best.triggerUs - target) ? item : best);
    selectGridWave(nearest.id);
}

// Calcula CRC32 IEEE de bytes; start/length delimitan el rango y zeroOffset anula cuatro bytes de CRC.
function waveCrc32(bytes, start, length, zeroOffset = -1) {
    let crc = -1;
    for (let at = start; at < start + length; ++at) {
        crc ^= zeroOffset >= 0 && at >= zeroOffset && at < zeroOffset + 4 ? 0 : bytes[at];
        for (let bit = 0; bit < 8; ++bit) crc = crc >>> 1 ^ (crc & 1 ? 0xedb88320 : 0);
    }
    return (~crc) >>> 0;
}

// Selecciona el lector por tamaño; buffer contiene la Wave y capture la referencia FAST opcional.
function decodeWaveEvent(buffer, eventId, capture) {
    if (buffer.byteLength === 65536) return decodeCompactWaveEvent(buffer, eventId, capture);
    if (buffer.byteLength === 131072) return decodeLegacyWaveEvent(buffer, eventId, capture);
    throw Error("Longitud Wave incorrecta.");
}

// Decodifica Wave v1 de buffer; eventId identifica FAST o capture identifica la lectura suelta.
function decodeLegacyWaveEvent(buffer, eventId, capture) {
    const bytes = new Uint8Array(buffer), view = new DataView(buffer);
    if (bytes.length !== 131072) throw Error("Longitud Wave incorrecta.");
    const footer = 31 * 4096;
    // uint64 en microsegundos cabe exactamente en Number durante mas de 285 anos de uptime.
    const uint64 = at => view.getUint32(at, true) + view.getUint32(at + 4, true) * 4294967296;
    let closed = !(view.getUint32(footer, true) !== 0x31435657 || view.getUint8(footer + 24) !== 1 ||
        view.getUint8(footer + 25) !== 31 || view.getUint8(footer + 26) < 1 || view.getUint8(footer + 26) > 4 ||
        waveCrc32(bytes, footer, 108) !== view.getUint32(footer + 108, true));
    const standalone = capture?.standalone;
    if (!closed && !standalone) throw Error("Wave sin cierre valido.");
    for (let at = 0; closed && at < 112; ++at) if (bytes[footer + at] !== bytes[footer + 2048 + at]) {
        if (!standalone) throw Error("Cierre Wave incompleto.");
        closed = false;
    }
    const waveId = standalone ? capture.id : view.getUint32(footer + 4, true);
    if (standalone && view.getUint32(footer + 4, true) !== waveId) closed = false;
    let rootUs = null;
    for (let index = 0; closed && index < view.getUint8(footer + 26); ++index) {
        const at = footer + 28 + index * 20;
        if (view.getUint32(at, true) === eventId) rootUs = uint64(at + 4);
    }
    if (standalone) rootUs = closed ? uint64(footer + 8) : null;
    else if (rootUs === null) throw Error("La Wave no pertenece a este evento.");
    const keys = ["ir", "vr", "is", "vs", "it", "vt", "inn"];
    const wave = {id: waveId, rootUs, samples: [], invalidPackets: 0, flags: 0, partial: !closed,
        triggerMs: closed ? (uint64(footer + 8) - rootUs) / 1000 : null};
    let lastUs = null;
    for (let packet = 0; packet < 31; ++packet) {
        const at = packet * 4096;
        if (view.getUint32(at, true) !== 0x31564157 || view.getUint32(at + 4, true) !== waveId || view.getUint8(at + 56) !== 1 ||
            view.getUint8(at + 57) !== packet || view.getUint8(at + 58) !== 7 || view.getUint8(at + 59) !== 127 ||
            view.getUint16(at + 52, true) !== 8000 || view.getUint16(at + 54, true) !== 384 ||
            waveCrc32(bytes, at, 64, at + 48) !== view.getUint32(at + 48, true) ||
            waveCrc32(bytes, at + 64, 4032) !== view.getUint32(at + 44, true)) { ++wave.invalidPackets; continue; }
        wave.flags |= view.getUint16(at + 60, true);
        const scales = [view.getFloat32(at + 40, true), view.getFloat32(at + 36, true)];
        if (!(scales[0] > 0) || !(scales[1] > 0) || !scales.every(Number.isFinite)) { ++wave.invalidPackets; continue; }
        for (let slice = 0; slice < 3; ++slice) {
            const firstUs = uint64(at + 8) + (slice ? view.getInt32(at + 16 + (slice - 1) * 4, true) : 0);
            if (rootUs === null) rootUs = wave.rootUs = firstUs;
            if (lastUs !== null && firstUs <= lastUs) { wave.flags |= 2; continue; }
            if (lastUs !== null && firstUs - lastUs > 250) {
                wave.samples.push({relativeMs: (lastUs + 125 - rootUs) / 1000, ir: null, vr: null, is: null, vs: null, it: null, vt: null, inn: null});
            }
            for (let sample = 0; sample < 128; ++sample) {
                const point = {relativeMs: (firstUs + sample * 125 - rootUs) / 1000};
                for (let channel = 0; channel < 7; ++channel) {
                    const rawIndex = sample * 7 + channel, offset = at + 64 + slice * 1344 + Math.floor(rawIndex / 2) * 3;
                    let raw = rawIndex % 2 ? bytes[offset + 1] >> 4 | bytes[offset + 2] << 4 : bytes[offset] | (bytes[offset + 1] & 15) << 8;
                    if (raw & 2048) raw -= 4096;
                    point[keys[channel]] = raw * scales[channel % 2];
                }
                wave.samples.push(point);
            }
            lastUs = firstUs + 127 * 125;
        }
    }
    wave.partial ||= wave.invalidPackets > 0;
    if (standalone && !wave.samples.length) throw Error("La oscilografía no conserva muestras válidas.");
    return wave;
}

// Decodifica paginas v2 de buffer; capture permite recuperar un cierre ausente para eventId.
function decodeCompactWaveEvent(buffer, eventId, capture) {
    const bytes = new Uint8Array(buffer), view = new DataView(buffer), footer = 31 * 2048;
    const uint64 = at => view.getUint32(at, true) + view.getUint32(at + 4, true) * 4294967296;
    const linked = !!capture?.epoch;
    const standalone = capture?.standalone;
    const count = view.getUint8(footer + 25);
    const closed = view.getUint32(footer, true) === 0x31435657 && view.getUint8(footer + 24) === 2 &&
        count >= 1 && count <= 31 && view.getUint8(footer + 26) >= 1 && view.getUint8(footer + 26) <= 4 &&
        waveCrc32(bytes, footer, 108) === view.getUint32(footer + 108, true) &&
        (!(linked || standalone) || view.getUint32(footer + 4, true) === capture.id);
    if (!closed && !linked && !standalone) throw Error("Wave sin cierre valido.");
    const waveId = linked || standalone ? capture.id : view.getUint32(footer + 4, true);
    let rootUs = null;
    for (let index = 0; closed && index < view.getUint8(footer + 26); ++index) {
        const at = footer + 28 + index * 20;
        if (view.getUint32(at, true) === eventId) rootUs = uint64(at + 4);
    }
    if (standalone) rootUs = closed ? uint64(footer + 8) : null;
    else if (rootUs === null && linked && view.getUint32(0, true) === 0x32564157 && view.getUint32(4, true) === waveId &&
        view.getUint8(28) === 2 && !view.getUint8(29) && waveCrc32(bytes, 0, 32, 24) === view.getUint32(24, true))
        rootUs = uint64(8) - capture.offsetUs;
    if (rootUs === null && !standalone) throw Error("No hay una referencia temporal válida para esta Wave.");
    const keys = ["ir", "vr", "is", "vs", "it", "vt", "inn"];
    const wave = {id: waveId, rootUs, samples: [], invalidPackets: 0, flags: 0, partial: !closed || count < 31,
        triggerMs: closed ? (uint64(footer + 8) - rootUs) / 1000 : null};
    let lastUs = null;
    for (let packet = 0; packet < (closed ? count : 31); ++packet) {
        const at = packet * 2048;
        if (view.getUint32(at, true) !== 0x32564157 || view.getUint32(at + 4, true) !== waveId ||
            view.getUint8(at + 28) !== 2 || view.getUint8(at + 29) !== packet || view.getUint16(at + 30, true) !== 192 ||
            waveCrc32(bytes, at, 32, at + 24) !== view.getUint32(at + 24, true) ||
            waveCrc32(bytes, at + 32, 2016) !== view.getUint32(at + 20, true)) {
            ++wave.invalidPackets; continue;
        }
        wave.flags |= view.getUint16(at + 18, true);
        const firstUs = uint64(at + 8);
        if (rootUs === null) rootUs = wave.rootUs = firstUs;
        if (lastUs !== null && firstUs <= lastUs) { wave.flags |= 2; continue; }
        const sequence = view.getUint16(at + 16, true);
        if (wave.firstUs === undefined) { wave.firstUs = firstUs; wave.firstSequence = sequence; }
        if (lastUs !== null && (firstUs - lastUs > 250 || ((wave.lastSequence + 1) & 0xffff) !== sequence)) {
            wave.flags |= 2;
            wave.samples.push({relativeMs: ((lastUs + firstUs) / 2 - rootUs) / 1000});
        }
        for (let sample = 0; sample < 192; ++sample) {
            const point = {relativeMs: (firstUs + sample * 125 - rootUs) / 1000};
            for (let channel = 0; channel < 7; ++channel) {
                const rawIndex = sample * 7 + channel, offset = at + 32 + Math.floor(rawIndex / 2) * 3;
                let raw = rawIndex % 2 ? bytes[offset + 1] >> 4 | bytes[offset + 2] << 4 : bytes[offset] | (bytes[offset + 1] & 15) << 8;
                if (raw & 2048) raw -= 4096;
                point[keys[channel]] = raw * (channel % 2 ? 0.25 : 0.1);
            }
            wave.samples.push(point);
        }
        lastUs = firstUs + 191 * 125;
        wave.lastUs = lastUs; wave.lastSequence = (sequence + 191) & 0xffff;
    }
    if ((linked || standalone) && !wave.samples.length) throw Error("La oscilografía no conserva muestras válidas.");
    wave.partial ||= wave.invalidPackets > 0;
    return wave;
}

// Une tail a wave conservando un reloj comun y separando secuencias con huecos.
function appendWaveContinuation(wave, tail) {
    const deltaUs = tail.firstUs - wave.lastUs;
    const continuous = ((wave.lastSequence + 1) & 0xffff) === tail.firstSequence && deltaUs > 0 && deltaUs <= 250;
    if (!continuous) {
        wave.flags |= 2;
        wave.samples.push({relativeMs: (wave.lastUs + Math.max(0, Math.min(deltaUs / 2, 125)) - wave.rootUs) / 1000});
    }
    const offset = (tail.rootUs - wave.rootUs) / 1000;
    for (const sample of tail.samples) if (sample.relativeMs + tail.rootUs / 1000 > wave.lastUs / 1000)
        wave.samples.push({...sample, relativeMs: sample.relativeMs + offset});
    wave.partial ||= tail.partial;
    wave.invalidPackets += tail.invalidPackets;
    wave.flags |= tail.flags;
    (wave.continuationIds ??= []).push(tail.id);
    if (Number.isFinite(tail.triggerMs)) (wave.continuationMarkers ??= []).push(tail.triggerMs + offset);
    if (tail.lastUs > wave.lastUs) {
        wave.lastUs = tail.lastUs;
        wave.lastSequence = tail.lastSequence;
    }
}

// Grafica wave con referencia temporal FAST de event; las corrientes usan un eje independiente.
function renderGridWave(wave, event) {
    if (gridWaveViewer.chart) gridWaveViewer.chart.destroy();
    $('#gridWaveChart').removeClass('d-none');
    gridWaveViewer.chart = createWaveChart("gridWaveChart", wave, event, {
        voltage: gridEventsViewer.voltageVisible, current: gridEventsViewer.currentVisible, pan: gridEventsViewer.panMode,
        rangeChanged: () => syncGridChartRange(gridWaveViewer.chart)
    });
    if (gridEventsViewer.linkViews) syncGridWaveRange();
    $("#gridWaveStatus").text(waveSummary(wave));
}

// Dibuja wave en container; event agrega RMS de FAST y options controla visibilidad y zoom.
function createWaveChart(container, wave, event = null, options = {}) {
    const mobileView = window.matchMedia("(max-width: 767.98px)").matches;
    const displaySamples = gridRegularSamples(wave.samples, 0.125), fastSamples = event ? gridFastDisplaySamples(event) : [];
    const markers = [[wave.triggerMs, "Disparo Wave"], ...(wave.continuationMarkers || []).map(at => [at, "Continuación"])]
        .filter(([at]) => Number.isFinite(at)).map(([at, label]) => ({at, label}));
    const definitions = [["R", "vr", "#d9534f"], ["S", "vs", "#5cb85c"], ["T", "vt", "#337ab7"],
        ["IR", "ir", "#d9534f"], ["IS", "is", "#5cb85c"], ["IT", "it", "#337ab7"], ["IN", "inn", "#6c757d"]];
    if (typeof appPhaseColor === 'function') for (const signal of definitions)
        signal[2] = appPhaseColor(signal[1] === 'inn' ? 'N' : signal[1].slice(1),signal[1][0] === 'i' ? .22 : 0);
    const data = definitions.map(([name, key, color], index) => ({type: "line", name, color, markerSize: 0, signalGroup: index < 3 ? 'voltage' : 'current',
        lineDashType: index < 3 ? "solid" : "dash",
        axisYType: index < 3 ? "primary" : "secondary", signalUnit: index < 3 ? "V" : "A", visible: (index < 3 ? options.voltage : options.current) !== false, showInLegend: true,
        connectNullData: false, dataPoints: displaySamples.map(point => ({x: point.relativeMs, y: point[key]}))}));
    // La leyenda permite superponer RMS de referencia sin modificar la captura almacenada.
    if (event) for (const [name, key, color] of [["R RMS", "vr", "#d9534f"], ["S RMS", "vs", "#5cb85c"], ["T RMS", "vt", "#337ab7"]])
        data.push({type: "line", name, appPhase:key.slice(1).toUpperCase(), color:typeof appPhaseColor === 'function' ? appPhaseColor(key.slice(1)) : color, signalGroup:'voltage', signalUnit: "V RMS", visible: false, showInLegend: true, markerSize: 0, lineDashType: "dash",
            dataPoints: fastSamples.map(point => ({x: point.relativeMs, y: point[key]}))});
    if (event) for (const [name, key, color] of [["IR RMS", "ir", "#d9534f"], ["IS RMS", "is", "#5cb85c"], ["IT RMS", "it", "#337ab7"], ["IN RMS", "inn", "#6c757d"]])
        data.push({type:"line", name, color:typeof appPhaseColor === 'function' ? appPhaseColor(key === 'inn' ? 'N' : key.slice(1), .22) : color, signalGroup:'current', signalUnit:"A RMS", axisYType:"secondary", visible:false, showInLegend:true, markerSize:0, lineDashType:"dashDot", dataPoints:fastSamples.map(point => ({x:point.relativeMs, y:point[key]}))});
    const chart = new CanvasJS.Chart(container, {animationEnabled: false, zoomEnabled: !options.pan,
        toolTip: chartTooltip.options({title: "Oscilografía #" + wave.id, digits: 3, origin: event?.timestamp,
            markers}),
        axisX: {title: mobileView || !event ? "Tiempo (ms)" : "Tiempo relativo al FAST (ms)", titleFontSize: mobileView ? 11 : 14, labelFontSize: mobileView ? 10 : 12, stripLines: markers.map(({at, label}) => ({value: at, label}))},
        axisY: {title: mobileView ? "" : "Voltaje", labelFontSize: mobileView ? 10 : 12, suffix: " V"}, axisY2: {title: mobileView ? "" : "Corriente", labelFontSize: mobileView ? 10 : 12, suffix: " A"},
        legend: {fontSize: mobileView ? 10 : 12, cursor: "pointer", itemclick: toggleGridSeries}, rangeChanged: options.rangeChanged, data});
    chart.panEnabled = !!options.pan;
    chart.render();
    return chart;
}

// Resume wave sin confundir muestras con separadores de huecos.
function waveSummary(wave) {
    const storedPreMs = wave.samples.length && Number.isFinite(wave.triggerMs) ? Math.max(0, wave.triggerMs - wave.samples[0].relativeMs) : null;
    const warnings = [wave.invalidPackets ? wave.invalidPackets + " paquetes invalidos" : "",
        wave.flags & 1 ? "saturacion" : "", wave.flags & 2 ? "perdida de muestras" : "",
        wave.flags & 4 ? "referencia IRQ estimada" : "",
        wave.flags & 8 ? "Previo insuficiente" + (storedPreMs === null ? "" : ": " + storedPreMs.toFixed(1) + " ms") : ""].filter(Boolean);
    return "Wave " + [wave.id, ...(wave.continuationIds || [])].map(id => "#" + id).join(" + ") +
        (wave.partial ? " · Parcial" : "") + " · " + wave.samples.filter(sample => Number.isFinite(sample.vr)).length +
        " muestras" + (warnings.length ? " · " + warnings.join(", ") : "");
}

// Sincroniza el rango de la Wave; minimum y maximum son límites X o null, force ignora el check.
function syncGridWaveRange(minimum, maximum, force = false) {
    const source = gridEventsViewer.voltageChart, target = gridWaveViewer.chart;
    if (!source || !target || !force && !gridEventsViewer.linkViews) return;
    if (arguments.length === 0) {
        minimum = source.axisX[0].viewportMinimum;
        maximum = source.axisX[0].viewportMaximum;
    }
    setGridChartRange(target, minimum, maximum);
    target.render();
}
