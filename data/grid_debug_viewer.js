let gridEventDebugEnabled = false;
let gridEventDebugState = {modal: null, event: null, buffer: null, pages: [], activePage: 0, request: 0, controller: null, opening: false};

// Inicializa el modo de inspección y libera el binario al cerrar el modal; no recibe parámetros.
function initGridEventDebugViewer() {
    const toggle = document.getElementById("gridEventDebugEnabled"), modal = document.getElementById("gridEventDebugModal");
    if (!toggle || !modal || typeof bootstrap === "undefined") return;
    initGridChartOptionsMenu();
    gridEventDebugState.modal = bootstrap.Modal.getOrCreateInstance(modal);
    gridEventDebugEnabled = localStorage.getItem("powerMeter.gridEventDebug") === "true";
    toggle.checked = gridEventDebugEnabled;
    modal.addEventListener("show.bs.modal", () => { gridEventDebugState.opening = true; });
    modal.addEventListener("shown.bs.modal", () => { gridEventDebugState.opening = false; });
    toggle.addEventListener("change", () => {
        gridEventDebugEnabled = toggle.checked;
        localStorage.setItem("powerMeter.gridEventDebug", String(gridEventDebugEnabled));
        renderGridEventsList();
    });
    modal.addEventListener("hidden.bs.modal", () => {
        if (gridEventDebugState.opening || modal.classList.contains("show")) return;
        ++gridEventDebugState.request;
        gridEventDebugState.controller?.abort();
        gridEventDebugState.buffer = null;
        gridEventDebugState.pages = [];
        document.getElementById("gridEventDebugPages").replaceChildren();
        document.getElementById("gridEventDebugPageContent").replaceChildren();
    });
}

// Mueve temporalmente el menú fuera de las barras con scroll en pantallas angostas; sin parámetros.
function initGridChartOptionsMenu() {
    const toggle = document.querySelector('[aria-label="Opciones de las gráficas"]');
    const dropdown = toggle?.closest(".dropdown"), menu = dropdown?.querySelector(".gridChartOptions");
    if (!toggle || !dropdown || !menu) return;
    const placeholder = document.createComment("gridChartOptions");
    menu.before(placeholder);
    dropdown.addEventListener("show.bs.dropdown", () => {
        if (window.innerWidth >= 1100) return;
        requestAnimationFrame(() => {
            if (!menu.classList.contains("show")) return;
            document.body.append(menu);
            menu.classList.add("gridChartOptionsFloating");
            menu.removeAttribute("data-bs-popper");
            gridDebugPositionChartOptions(toggle, menu);
        });
    });
    dropdown.addEventListener("hide.bs.dropdown", () => {
        if (menu.parentElement !== document.body) return;
        menu.classList.remove("gridChartOptionsFloating");
        menu.style.removeProperty("left");
        menu.style.removeProperty("top");
        placeholder.after(menu);
    });
    window.addEventListener("resize", () => {
        if (menu.classList.contains("gridChartOptionsFloating")) gridDebugPositionChartOptions(toggle, menu);
    });
}

// Ubica el menú junto al engranaje y lo mantiene dentro del viewport; toggle y menu son elementos DOM.
function gridDebugPositionChartOptions(toggle, menu) {
    const anchor = toggle.getBoundingClientRect(), box = menu.getBoundingClientRect();
    const left = Math.max(8, Math.min(anchor.right - box.width, window.innerWidth - box.width - 8));
    const top = Math.max(8, Math.min(anchor.bottom + 4, window.innerHeight - box.height - 8));
    menu.style.left = left + "px";
    menu.style.top = top + "px";
}

// Abre una captura desde caché o NAND; event aporta su ID y timestamp indexados.
async function openGridEventInspector(event) {
    const state = gridEventDebugState, request = ++state.request;
    state.controller?.abort();
    const controller = new AbortController();
    state.controller = controller;
    state.event = event;
    state.buffer = null;
    state.pages = [];
    state.activePage = 0;
    document.getElementById("gridEventDebugTitle").textContent = "FAST · captura #" + event.i;
    document.getElementById("gridEventDebugSummary").textContent = "Buscando primero en la caché local…";
    document.getElementById("gridEventDebugPages").replaceChildren();
    document.getElementById("gridEventDebugPageContent").replaceChildren();
    gridDebugSetStatus("Leyendo captura…");
    state.modal.show();
    try {
        const scope = await refreshCaptureCacheScope(controller.signal);
        const key = scope ? captureCacheKey(scope, "fast", [4, event.i, Number(event.t).toFixed(1)]) : null;
        let buffer = key ? await readCaptureBuffer(key) : null, source = buffer ? "Caché local" : "NAND";
        if (buffer && !gridDebugMatchesEvent(buffer, event)) {
            await removeCaptureBuffer(key);
            buffer = null;
        }
        if (!buffer) {
            const response = await fetchEventHistory("/grid-events/data?eventId=" + encodeURIComponent(event.i), controller.signal, "capture");
            const identity = scope ? scope.deviceId + ":" + scope.fastEpoch : null;
            if (identity && response.identity && response.identity !== identity) throw new Error("La generación de la memoria cambió; actualice la lista de capturas.");
            buffer = response.buffer;
            if (!gridDebugMatchesEvent(buffer, event)) throw new Error("Los datos recibidos no coinciden con la captura seleccionada.");
            let decoded = null;
            try { decoded = decodeGridEvent(buffer); } catch (_) {}
            if (key && identity === response.identity && decoded && !decoded.partial) await writeCaptureBuffer(key, buffer);
        }
        if (request !== state.request) return;
        state.buffer = buffer;
        state.pages = gridDebugDescribePages(buffer);
        let decoded = null;
        try { decoded = decodeGridEvent(buffer); } catch (_) {}
        const samples = state.pages.reduce((sum, page) => sum + page.samples, 0);
        const transitions = state.pages.reduce((sum, page) => sum + page.transitions, 0);
        const waveRefs = state.pages.reduce((sum, page) => sum + gridDebugPageWaveRefCount(page), 0);
        const partial = !decoded || decoded.partial || state.pages.some(page => !page.headerCrc || !page.dataCrc);
        document.getElementById("gridEventDebugSummary").textContent =
            "Formato v" + new DataView(buffer).getUint8(0) + " · " + state.pages.length + " páginas · " + samples +
            " muestras · " + transitions + " transiciones · " + waveRefs +
            " referencias Wave · " + buffer.byteLength.toLocaleString("es-AR") + " bytes · " + source;
        gridDebugSetStatus(partial ? "Captura parcial: hay cabeceras o páginas inválidas; los bytes siguen disponibles." : "Captura completa · CRC verificados por página.", partial);
        gridDebugRenderPageButtons();
        gridDebugRenderPage(0);
    } catch (error) {
        if (request !== state.request || controller.signal.aborted) return;
        gridDebugSetStatus(error.message || "No se pudo leer la captura.", true);
    }
}

// Comprueba que el binario corresponde al evento listado; buffer es el FAST y event su índice.
function gridDebugMatchesEvent(buffer, event) {
    try {
        if (buffer.byteLength < 2048) return false;
        const view = new DataView(buffer), format = view.getUint8(0);
        const timestamp = view.getUint32(5, true) * 1000 + view.getUint16(9, true) / 10;
        return (format === 4 || format === 5) && view.getUint32(1, true) === event.i && Math.abs(timestamp - Number(event.t)) <= 0.2;
    } catch (_) { return false; }
}

// Actualiza el estado accesible del modal; message es el texto y isError indica un fallo.
function gridDebugSetStatus(message, isError = false) {
    const status = document.getElementById("gridEventDebugStatus");
    status.textContent = message;
    status.classList.toggle("text-danger", isError);
    status.classList.toggle("text-muted", !isError);
}

// Calcula los rangos usados de cada página; buffer contiene la captura FAST completa.
function gridDebugDescribePages(buffer) {
    const bytes = new Uint8Array(buffer), root = new DataView(buffer), format = root.getUint8(0), declaredCount = root.getUint8(27);
    if (format !== 4 && format !== 5) throw new Error("Versión FAST no reconocida por el inspector.");
    const count = Math.max(1, Math.min(declaredCount || 1, 5, Math.floor(buffer.byteLength / 2048))), refs = format === 5 ? 20 : 0;
    return Array.from({length: count}, (_, index) => {
        const start = index * 2048, view = new DataView(buffer, start, 2048);
        if (index === 0) {
            const declaredSamples = view.getUint8(26), samples = Math.min(declaredSamples, 112), crcAt = 234 + declaredSamples * 16 + refs;
            return {index, start, view, samples, declaredSamples, transitions: 0, refs, used: crcAt + 2,
                headerCrc: gridCrc16(bytes, start, 28) === view.getUint16(28, true),
                dataCrc: crcAt + 2 <= 2048 && gridCrc16(bytes, start + 30, crcAt - 30) === view.getUint16(crcAt, true)};
        }
        const flags = view.getUint8(7), declaredTransitions = flags & (format === 5 ? 63 : 127), declaredSamples = view.getUint8(6);
        const samples = Math.min(declaredSamples, format === 5 ? 117 : 118), transitions = Math.min(declaredTransitions, 12), used = 154 + declaredSamples * 16 + refs;
        const validHeader = view.getUint32(0, true) === root.getUint32(1, true) && view.getUint8(4) === index && view.getUint8(5) === count && declaredSamples <= (format === 5 ? 117 : 118) && declaredTransitions <= 12;
        return {index, start, view, samples, transitions, declaredSamples, declaredTransitions, refs, used,
            dropped: !!(flags & 128), lateWave: format === 5 && !!(flags & 64),
            dataCrc: used <= 2048 && gridCrc16(bytes, start, used, start + 8) === view.getUint16(8, true), headerCrc: validHeader};
    });
}

// Cuenta las referencias Wave no nulas de una página; page contiene sus offsets validados.
function gridDebugPageWaveRefCount(page) {
    const format = new DataView(gridEventDebugState.buffer).getUint8(0);
    if (format !== 5) return 0;
    const start = (page.index === 0 ? 234 : 154) + page.samples * 16;
    if (start + 20 > 2048 || page.view.getBigUint64(start, true) === 0n) return 0;
    return Number(page.view.getUint32(start + 8, true) !== 0) + Number(page.view.getUint32(start + 14, true) !== 0);
}

// Dibuja los botones de página; pages contiene los rangos y CRC ya calculados.
function gridDebugRenderPageButtons() {
    const target = document.getElementById("gridEventDebugPages");
    target.replaceChildren();
    for (const page of gridEventDebugState.pages) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "btn btn-outline-secondary" + (page.index === gridEventDebugState.activePage ? " active" : "");
        button.textContent = page.index === 0 ? "Raíz" : "Página " + page.index;
        button.setAttribute("aria-pressed", String(page.index === gridEventDebugState.activePage));
        button.addEventListener("click", () => gridDebugRenderPage(page.index));
        target.append(button);
    }
}

// Presenta una página y sus estructuras; pageIndex identifica la página FAST a mostrar.
function gridDebugRenderPage(pageIndex) {
    const page = gridEventDebugState.pages[pageIndex], target = document.getElementById("gridEventDebugPageContent");
    if (!page) return;
    gridEventDebugState.activePage = pageIndex;
    gridDebugRenderPageButtons();
    target.replaceChildren();
    const title = document.createElement("h3");
    title.className = "fs-6";
    title.textContent = "Página " + page.index + " · offset NAND 0x" + page.start.toString(16).toUpperCase().padStart(4, "0") +
        " · " + page.used + "/2048 bytes usados";
    target.append(title, gridDebugCrcBadge(page));
    if (page.index === 0) gridDebugRenderRoot(page, target);
    else gridDebugRenderContinuation(page, target);
    gridDebugRenderRawDump(page, target);
}

// Crea el resumen visual de CRC y cabecera; page contiene resultados del análisis binario.
function gridDebugCrcBadge(page) {
    const box = document.createElement("div");
    box.className = "d-flex flex-wrap gap-2 small mb-2";
    const entries = page.index === 0 ? [["CRC cabecera", page.headerCrc], ["CRC datos", page.dataCrc]] : [["ID y número de página", page.headerCrc], ["CRC página", page.dataCrc]];
    for (const [label, valid] of entries) {
        const badge = document.createElement("span");
        badge.className = "badge " + (valid ? "text-bg-success" : "text-bg-danger");
        badge.textContent = label + ": " + (valid ? "válido" : "inválido");
        box.append(badge);
    }
    if (page.dropped || page.lateWave) {
        const flags = document.createElement("span");
        flags.className = "badge text-bg-warning";
        flags.textContent = [page.dropped && "transiciones omitidas", page.lateWave && "referencia Wave tardía"].filter(Boolean).join(" · ");
        box.append(flags);
    }
    return box;
}

// Renderiza cabecera, configuración, snapshot, muestras y WaveRefs de la raíz; page es la página cero.
function gridDebugRenderRoot(page, target) {
    const view = page.view, format = view.getUint8(0);
    gridDebugFieldTable("Cabecera FAST", gridDebugRootHeaderFields(view), view, target);
    gridDebugFieldTable("Configuración capturada", gridDebugSettingsFields(), view, target);
    gridDebugFieldTable("Snapshot de medición", gridDebugMeterFields(), view, target);
    gridDebugRenderSamples(page, target);
    if (format === 5) gridDebugRenderWaveRefs(page, target, 234 + page.samples * 16);
}

// Renderiza cabecera, transiciones, muestras y enlaces de una página secundaria; page es la página a mostrar.
function gridDebugRenderContinuation(page, target) {
    const view = page.view, format = new DataView(gridEventDebugState.buffer).getUint8(0);
    const fields = [
        {at: 0, label: "ID de evento", size: 4, kind: "u32"},
        {at: 4, label: "Índice de página", size: 1, kind: "u8"},
        {at: 5, label: "Cantidad de páginas", size: 1, kind: "u8"},
        {at: 6, label: "Cantidad de muestras", size: 1, kind: "u8", meaning: "declaradas: " + page.declaredSamples + " · mostradas: " + page.samples},
        {at: 7, label: "Contador y banderas", size: 1, kind: "u8", meaning: "declaradas: " + page.declaredTransitions + " · mostradas: " + page.transitions + " · bits 0–5: transiciones v5 / bits 0–6: v4; bit 6 v5: Wave tardía; bit 7: transiciones omitidas"},
        {at: 8, label: "CRC-16 de página", size: 2, kind: "u16"}
    ];
    gridDebugFieldTable("Cabecera de continuación", fields, view, target);
    gridDebugRenderTransitions(page, target);
    gridDebugRenderSamples(page, target);
    if (format === 5) gridDebugRenderWaveRefs(page, target, 154 + page.samples * 16);
}

// Devuelve los campos de la cabecera raíz y sus interpretaciones; view es la vista de página cero.
function gridDebugRootHeaderFields(view) {
    const state = view.getUint16(11, true), status = view.getUint8(13);
    const statusNames = [[1, "hora estimada"], [2, "inicio por encendido"], [4, "inicio por brownout"], [8, "estado recuperado"], [16, "muestras previas incompletas"], [32, "muestras RMS empaquetadas"], [64, "registros omitidos"], [128, "evento sintético"]];
    return [
        {at: 0, label: "Versión de formato", size: 1, kind: "u8"},
        {at: 1, label: "ID de evento", size: 4, kind: "u32"},
        {at: 5, label: "Segundos Unix", size: 4, kind: "u32", meaning: new Date(view.getUint32(5, true) * 1000 + view.getUint16(9, true) / 10).toLocaleString("es-AR")},
        {at: 9, label: "Fracción de 100 µs", size: 2, kind: "u16", scale: 0.1, unit: "ms"},
        {at: 11, label: "Sujeto y estados empaquetados", size: 2, kind: "u16", meaning: JSON.stringify(decodeGridStates(state, view.getUint8(0)))},
        {at: 13, label: "timeStatus", size: 1, kind: "u8", meaning: statusNames.filter(([bit]) => status & bit).map(([, name]) => name).join(" · ") || "sin banderas"},
        {at: 14, label: "Duración del estado previo", size: 4, kind: "u32", scale: 10, unit: "ms"},
        {at: 18, label: "Tensión previa", size: 2, kind: "u16", scale: 0.01, unit: "V", unavailable: 65535},
        {at: 20, label: "Tensión actual", size: 2, kind: "u16", scale: 0.01, unit: "V", unavailable: 65535},
        {at: 22, label: "Offset de primera muestra", size: 4, kind: "i32", scale: 0.001, unit: "ms"},
        {at: 26, label: "Muestras en raíz", size: 1, kind: "u8"},
        {at: 27, label: "Páginas del evento", size: 1, kind: "u8"},
        {at: 28, label: "CRC-16 de cabecera", size: 2, kind: "u16"}
    ];
}

// Describe los 48 bytes de SettingsSnapshot; offsets siguen el formato FAST en flash.
function gridDebugSettingsFields() {
    const phase = ["R", "S", "T"], fields = [];
    for (let i = 0; i < 3; ++i) fields.push({at: 30 + i * 2, label: "Umbral de baja tensión " + phase[i], size: 2, kind: "u16", scale: 0.1, unit: "V"});
    for (let i = 0; i < 3; ++i) fields.push({at: 36 + i * 2, label: "Umbral de alta tensión " + phase[i], size: 2, kind: "u16", scale: 0.1, unit: "V"});
    fields.push(
        {at: 42, label: "Umbral de ausencia de tensión", size: 2, kind: "u16", scale: 0.1, unit: "V"},
        {at: 44, label: "Histéresis de tensión", size: 2, kind: "u16", scale: 0.1, unit: "V"},
        {at: 46, label: "Confirmación de pérdida", size: 2, kind: "u16", scale: 10, unit: "ms"},
        {at: 48, label: "Confirmación de recuperación", size: 2, kind: "u16", scale: 10, unit: "ms"},
        {at: 50, label: "Límite de evento puntual", size: 2, kind: "u16", scale: 10, unit: "ms"},
        {at: 52, label: "Umbral de sobrecorriente", size: 2, kind: "u16", scale: 0.1, unit: "A"},
        {at: 54, label: "Histéresis de corriente", size: 2, kind: "u16", scale: 0.01, unit: "A"},
        {at: 56, label: "Confirmación DIP", size: 1, kind: "u8", scale: 10, unit: "ms"},
        {at: 57, label: "Confirmación SWELL", size: 1, kind: "u8", scale: 10, unit: "ms"},
        {at: 58, label: "Confirmación de sobrecorriente", size: 1, kind: "u8", scale: 10, unit: "ms"},
        {at: 59, label: "Banderas de configuración", size: 1, kind: "u8"},
        {at: 60, label: "Umbral alto de neutro", size: 2, kind: "u16", scale: 0.1, unit: "V"},
        {at: 62, label: "Histéresis de neutro", size: 2, kind: "u16", scale: 0.1, unit: "V"},
        {at: 64, label: "Confirmación de neutro", size: 2, kind: "u16", scale: 10, unit: "ms"},
        {at: 66, label: "Recuperación de neutro", size: 2, kind: "u16", scale: 10, unit: "ms"},
        {at: 68, label: "Muestras previas configuradas", size: 2, kind: "u16"},
        {at: 70, label: "Muestras posteriores configuradas", size: 2, kind: "u16"},
        {at: 72, label: "Páginas de captura configuradas", size: 1, kind: "u8"},
        {at: 73, label: "Páginas reservadas", size: 1, kind: "u8"},
        {at: 74, label: "Ventana de confirmación", size: 2, kind: "u16", scale: 10, unit: "ms"},
        {at: 76, label: "Reservado / razón de reinicio", size: 2, kind: "u16", meaning: "0xB0xx identifica motivo de reinicio"}
    );
    return fields;
}

// Describe los 156 bytes del snapshot de medición; offsets respetan el orden de MeterSnapshot.
function gridDebugMeterFields() {
    const fields = [];
    let at = 78;
    for (const [name, count, unit, kind] of [
        ["Voltaje RMS", 4, "V", "f32"], ["Corriente RMS", 4, "A", "f32"],
        ["Potencia activa por fase", 3, "W", "f32"], ["Potencia reactiva por fase", 3, "var", "f32"],
        ["Potencia aparente por fase", 3, "VA", "f32"], ["Factor de potencia por fase", 3, "", "f32"],
        ["Potencia total P/Q/S", 3, "W/var/VA", "f32"], ["Frecuencia", 1, "Hz", "f32"],
        ["Energía activa por fase", 3, "Wh", "f32"], ["Energía reactiva por fase", 3, "varh", "f32"],
        ["Energía aparente por fase", 3, "VAh", "f32"], ["Energía total P/Q/S", 3, "Wh/varh/VAh", "f64"]
    ]) {
        const labels = count === 4 ? ["R", "S", "T", "N"] : count === 3 ? (name.includes("total") ? ["P", "Q", "S"] : ["R", "S", "T"]) : [""];
        for (let i = 0; i < count; ++i) {
            const size = kind === "f64" ? 8 : 4;
            fields.push({at, label: name + (labels[i] ? " · " + labels[i] : ""), size, kind, unit});
            at += size;
        }
    }
    return fields;
}

// Renderiza una tabla de campos; fields contiene descriptores y view la página little-endian.
function gridDebugFieldTable(title, fields, view, target) {
    const section = document.createElement("section"), heading = document.createElement("h4"), wrapper = document.createElement("div"), table = document.createElement("table");
    section.className = "gridDebugSection";
    heading.className = "fs-6 mt-3 mb-1";
    heading.textContent = title;
    wrapper.className = "table-responsive";
    table.className = "table table-sm table-striped small gridDebugTable mb-2";
    table.innerHTML = "<thead><tr><th>Offset</th><th>Campo</th><th>Tipo</th><th>Decimal</th><th>Hex (bytes)</th><th>Interpretación</th></tr></thead>";
    const body = document.createElement("tbody");
    for (const field of fields) {
        const row = document.createElement("tr"), raw = gridDebugReadField(view, field), cells = ["0x" + field.at.toString(16).toUpperCase().padStart(4, "0"), field.label, field.kind, raw.decimal, raw.hex, gridDebugInterpretField(raw.value, field)];
        for (const value of cells) { const cell = document.createElement("td"); cell.textContent = value; row.append(cell); }
        body.append(row);
    }
    table.append(body); wrapper.append(table); section.append(heading, wrapper); target.append(section);
}

// Lee un campo de la página y devuelve su valor raw y bytes; field define offset, tamaño y tipo.
function gridDebugReadField(view, field) {
    const at = field.at, kind = field.kind;
    const value = kind === "u8" ? view.getUint8(at) : kind === "u16" ? view.getUint16(at, true) :
        kind === "u32" ? view.getUint32(at, true) : kind === "i32" ? view.getInt32(at, true) :
        kind === "f64" ? view.getFloat64(at, true) : view.getFloat32(at, true);
    return {value, decimal: Number.isFinite(value) ? String(value) : "No finito", hex: gridDebugHexBytes(view, at, field.size)};
}

// Formatea la lectura escalada o el significado del descriptor; raw contiene el valor binario.
function gridDebugInterpretField(raw, field) {
    if (field.unavailable === raw.value) return "No disponible";
    if (field.meaning) return field.meaning;
    if (field.scale) return String(raw.value * field.scale) + (field.unit ? " " + field.unit : "");
    return field.unit ? raw.value + " " + field.unit : "";
}

// Devuelve bytes como hexadecimal little-endian; view es la página, at el inicio y size la longitud.
function gridDebugHexBytes(view, at, size) {
    return Array.from({length: size}, (_, index) => view.getUint8(at + index).toString(16).toUpperCase().padStart(2, "0")).join(" ");
}

// Presenta las transiciones registradas en la página; page contiene su contador validado.
function gridDebugRenderTransitions(page, target) {
    const view = page.view, table = document.createElement("table"), wrapper = document.createElement("div"), heading = document.createElement("h4");
    heading.className = "fs-6 mt-3 mb-1";
    heading.textContent = "Transiciones · " + page.transitions;
    table.className = "table table-sm table-striped small gridDebugTable mb-2";
    table.innerHTML = "<thead><tr><th>Offset</th><th>Tiempo (dec / hex)</th><th>Duración previa (dec / hex)</th><th>Estados (dec / hex)</th><th>Tensión previa (dec / hex)</th><th>Tensión actual (dec / hex)</th></tr></thead>";
    const body = document.createElement("tbody");
    for (let index = 0; index < page.transitions; ++index) {
        const at = 10 + index * 12, entry = document.createElement("tr"), state = view.getUint16(at + 6, true);
        const cells = [
            "0x" + at.toString(16).toUpperCase().padStart(4, "0"), gridDebugPair(view.getInt16(at, true), view, at, 2),
            gridDebugPair(view.getUint32(at + 2, true), view, at + 2, 4), gridDebugPair(state, view, at + 6, 2) + " · " + JSON.stringify(decodeGridStates(state, view.getUint8(0))),
            gridDebugPair(view.getUint16(at + 8, true), view, at + 8, 2), gridDebugPair(view.getUint16(at + 10, true), view, at + 10, 2)
        ];
        for (const value of cells) { const cell = document.createElement("td"); cell.textContent = value; entry.append(cell); }
        body.append(entry);
    }
    table.append(body); wrapper.className = "table-responsive"; wrapper.append(table); target.append(heading, wrapper);
}

// Formatea un entero decimal y sus bytes hexadecimales; view y at ubican el valor.
function gridDebugPair(value, view, at, size) {
    return value + " / " + gridDebugHexBytes(view, at, size);
}

// Presenta las muestras empaquetadas en códigos de 14 bits; page indica página y contador.
function gridDebugRenderSamples(page, target) {
    const details = document.createElement("details"), summary = document.createElement("summary"), wrapper = document.createElement("div"), table = document.createElement("table");
    details.className = "gridDebugSection mt-3";
    summary.textContent = "Muestras FAST · " + page.samples;
    wrapper.className = "table-responsive mt-2";
    table.className = "table table-sm table-striped small gridDebugSamples mb-2";
    const channels = [["VR", "V"], ["VS", "V"], ["VT", "V"], ["IR", "A"], ["IS", "A"], ["IT", "A"], ["IN", "A"], ["VN", "V"]];
    const head = document.createElement("thead"), headRow = document.createElement("tr");
    for (const label of ["#", "Offset", "Tiempo (dec / hex)", ...channels.map(([name, unit]) => name + " · " + unit + " (dec / hex → lectura)")]) { const cell = document.createElement("th"); cell.textContent = label; headRow.append(cell); }
    head.append(headRow); table.append(head);
    const body = document.createElement("tbody"), start = page.index === 0 ? 234 : 154;
    for (let index = 0; index < page.samples; ++index) {
        const at = start + index * 16, row = document.createElement("tr"), timestamp = page.view.getUint16(at, true);
        const prefix = [String(index), "0x" + at.toString(16).toUpperCase().padStart(4, "0"), gridDebugPair(timestamp, page.view, at, 2)];
        for (const value of prefix) { const cell = document.createElement("td"); cell.textContent = value; row.append(cell); }
        for (let channel = 0; channel < channels.length; ++channel) {
            const code = gridDebugSampleCode(page.view, at + 2, channel), unit = channels[channel][1], factor = unit === "V" ? 0.025 : 0.01;
            const cell = document.createElement("td");
            cell.textContent = code + " / 0x" + code.toString(16).toUpperCase().padStart(4, "0") + " → " + (code === 16383 ? "sin dato" : (code * factor).toFixed(3) + " " + unit);
            row.append(cell);
        }
        body.append(row);
    }
    table.append(body); wrapper.append(table); details.append(summary, wrapper); target.append(details);
}

// Extrae el canal de 14 bits del paquete de muestras; payload es su inicio y channel va de 0 a 7.
function gridDebugSampleCode(view, payload, channel) {
    const bit = channel * 14, byte = payload + Math.floor(bit / 8), shift = bit % 8;
    let value = 0;
    for (let index = 0; index < Math.ceil((shift + 14) / 8); ++index) value |= view.getUint8(byte + index) << (index * 8);
    return value >>> shift & 0x3fff;
}

// Presenta los enlaces Wave v5; page aporta bytes y start el offset del bloque de referencias.
function gridDebugRenderWaveRefs(page, target, start) {
    const view = page.view, epoch = view.getBigUint64(start, true), heading = document.createElement("h4"), table = document.createElement("table"), body = document.createElement("tbody"), wrapper = document.createElement("div");
    heading.className = "fs-6 mt-3 mb-1"; heading.textContent = "Referencias Wave v5";
    table.className = "table table-sm table-striped small gridDebugTable mb-2";
    table.innerHTML = "<thead><tr><th>Offset</th><th>Campo</th><th>Decimal</th><th>Hex (bytes)</th><th>Interpretación</th></tr></thead>";
    gridDebugAppendSimpleRow(body, ["0x" + start.toString(16).toUpperCase(), "Época Wave (64 bits)", epoch.toString(), gridDebugHexBytes(view, start, 8), "identifica el formato actual"]);
    for (let index = 0; index < 2; ++index) {
        const at = start + 8 + index * 6, id = view.getUint32(at, true), timing = view.getUint16(at + 4, true), offsetUs = ((timing & 0x7fff) - 2048) * 250;
        gridDebugAppendSimpleRow(body, ["0x" + at.toString(16).toUpperCase(), "WaveRef " + (index + 1) + " · ID", String(id), gridDebugHexBytes(view, at, 4), id ? "oscilografía vinculada" : "sin referencia"]);
        gridDebugAppendSimpleRow(body, ["0x" + (at + 4).toString(16).toUpperCase(), "WaveRef " + (index + 1) + " · timing", String(timing), gridDebugHexBytes(view, at + 4, 2), offsetUs + " µs" + (timing & 0x8000 ? " · continuación" : "")]);
    }
    wrapper.className = "table-responsive"; table.append(body); wrapper.append(table); target.append(heading, wrapper);
}

// Añade una fila simple con texto escapado por textContent; body es la tabla y values sus celdas.
function gridDebugAppendSimpleRow(body, values) {
    const row = document.createElement("tr");
    for (const value of values) { const cell = document.createElement("td"); cell.textContent = value; row.append(cell); }
    body.append(row);
}

// Permite inspeccionar cada byte de la página, incluyendo relleno; page contiene el buffer original.
function gridDebugRenderRawDump(page, target) {
    const details = document.createElement("details"), summary = document.createElement("summary"), wrapper = document.createElement("div"), table = document.createElement("table"), body = document.createElement("tbody");
    details.className = "gridDebugSection mt-3";
    summary.textContent = "Volcado completo · 2048 bytes (decimal y hexadecimal)";
    wrapper.className = "table-responsive mt-2";
    table.className = "table table-sm table-striped small gridDebugRaw mb-2";
    table.innerHTML = "<thead><tr><th>Offset</th><th>Decimal</th><th>Hex</th></tr></thead>";
    for (let at = 0; at < 2048; at += 16) {
        const row = document.createElement("tr"), decimal = [], hex = [];
        for (let index = 0; index < 16; ++index) {
            const value = page.view.getUint8(at + index);
            decimal.push(String(value).padStart(3, "0")); hex.push(value.toString(16).toUpperCase().padStart(2, "0"));
        }
        gridDebugAppendSimpleRow(row, ["0x" + (page.start + at).toString(16).toUpperCase().padStart(4, "0"), decimal.join(" "), hex.join(" ")]);
        body.append(row);
    }
    table.append(body); wrapper.append(table); details.append(summary, wrapper); target.append(details);
}
