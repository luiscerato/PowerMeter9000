const waveCatalog = {active: false, loaded: false, items: [], fast: new Map(), byWave: new Map(),
    done: false, uncertain: 0, selected: null, chart: null, reading: false};
const waveCatalogLabels = {closed: "Con cierre", partial: "Incompleta", failed: "Fallida", pending: "En escritura", unchecked: "Sin verificar"};

// Carga al entrar y cancela ambas lecturas al salir; active indica la pestaña visible.
function setWaveCatalogActive(active) {
    waveCatalog.active = active;
    if (!active) {
        waveCatalog.controller?.abort();
        waveCatalog.waveController?.abort();
        return;
    }
    if (!waveCatalog.loaded) refreshWaveCatalog();
    else waveCatalog.chart?.render();
}

// Solicita un lote de path/cursor; signal detiene los reintentos y la consulta.
async function readWaveCatalogBatch(path, cursor, signal) {
    const deadline = Date.now() + 20000;
    for (;;) {
        const batch = await fetchEventHistory(path + "?cursor=" + cursor, signal);
        if (batch.ready !== false) return batch;
        if (Date.now() >= deadline) throw Error("El catálogo sigue ocupado. Volvé a actualizar.");
        await waitWaveIndexRetry(signal, 120);
    }
}

// Recorre primero Wave y luego FAST sin descargar muestras; no recibe parametros.
async function refreshWaveCatalog() {
    waveCatalog.controller?.abort();
    waveCatalog.waveController?.abort();
    waveCatalog.chart?.destroy();
    waveCatalog.chart = null;
    const controller = new AbortController(), {signal} = controller;
    Object.assign(waveCatalog, {controller, loaded: false, done: false, uncertain: 0, items: [],
        fast: new Map(), byWave: new Map(), selected: null, reading: false});
    $("#waveCatalogChart").addClass("d-none");
    $("#waveCatalogTitle").text("Seleccione una oscilografía");
    $("#waveCatalogLinks, #waveCatalogDetailStatus").empty();
    $("#waveCatalogStatus").text("Leyendo catálogo Wave…");
    renderWaveCatalog();
    try {
        const scope = await refreshCaptureCacheScope(signal);
        if (!scope) throw Error("El almacenamiento de eventos no está disponible.");
        waveCatalog.scope = scope;
        for (const [path, fast] of [["/wave-events/catalog", false], ["/grid-events/wave-refs", true]]) {
            let cursor = 0;
            for (;;) {
                while (waveCatalog.reading) await waitWaveIndexRetry(signal, 120);
                const batch = await readWaveCatalogBatch(path, cursor, signal);
                if (signal.aborted) return;
                if (batch.fastEpoch !== scope.fastEpoch || batch.waveEpoch !== scope.waveEpoch)
                    throw Error("El almacenamiento cambió. Actualizá el catálogo.");
                if (!Array.isArray(batch.rows) || (!batch.done && !(batch.next > cursor)))
                    throw Error("El medidor devolvió un catálogo incompleto.");
                if (fast) {
                    for (const row of batch.rows) addWaveCatalogFast(row);
                    waveCatalog.uncertain += Number(batch.uncertain) || 0;
                    $("#waveCatalogStatus").text("Cruzando vínculos: " + waveCatalog.fast.size + " eventos FAST…");
                } else {
                    waveCatalog.items.push(...batch.rows);
                    $("#waveCatalogStatus").text("Leyendo catálogo: " + waveCatalog.items.length + " oscilografías…");
                }
                renderWaveCatalog();
                if (batch.done) break;
                cursor = batch.next;
            }
        }
        waveCatalog.loaded = waveCatalog.done = true;
        $("#waveCatalogStatus").text(waveCatalog.uncertain ?
            "No se pudieron verificar todas las páginas FAST. Los vínculos restantes quedan sin verificar." : "");
        renderWaveCatalog();
    } catch (error) {
        if (!signal.aborted) $("#waveCatalogStatus").text(error.message);
    }
}

// Indexa el FAST row por identidad y por IDs Wave v5, sin retener muestras.
function addWaveCatalogFast(row) {
    const key = row.id + ":" + row.unixUs;
    waveCatalog.fast.set(key, row);
    for (const id of new Set(row.waves)) {
        if (!waveCatalog.byWave.has(id)) waveCatalog.byWave.set(id, new Map());
        waveCatalog.byWave.get(id).set(key, row);
    }
}

// Une referencias v5 y cierres Wave cuyos FAST aun existen; item es una fila Wave.
function waveCatalogLinks(item) {
    const links = new Map(waveCatalog.byWave.get(item.id));
    for (const [id, stamp] of item.links || []) {
        const key = id + ":" + stamp;
        if (waveCatalog.fast.has(key)) links.set(key, waveCatalog.fast.get(key));
    }
    return Array.from(links.values()).sort((a, b) => b.unixUs - a.unixUs);
}

// Clasifica item y links sin llamar huerfana a una Wave si el cruce aun no es concluyente.
function waveCatalogRelation(item, links) {
    if (links.length) return "linked";
    if (!item.id || ["pending", "unchecked", "failed"].includes(item.state) || !waveCatalog.done || waveCatalog.uncertain) return "unknown";
    return "orphan";
}

// Actualiza los contadores y todas las filas del filtro; no solicita datos.
function renderWaveCatalog() {
    const rows = waveCatalog.items.map(item => {
        const links = waveCatalogLinks(item);
        return {item, links, relation: waveCatalogRelation(item, links)};
    }).sort((a, b) => b.item.id - a.item.id || b.item.slot - a.item.slot);
    const count = state => rows.filter(row => row.item.state === state || row.relation === state).length;
    $("#waveCatalogStats").text(rows.length + " totales · " + count("closed") + " con cierre · " +
        count("partial") + " incompletas · " + count("failed") + " fallidas · " + count("orphan") + " huérfanas" +
        (count("unknown") ? " · " + count("unknown") + " sin verificar" : ""));
    const filter = $("#waveCatalogFilter").val();
    const matches = rows.filter(row => filter === "all" || row.item.state === filter || row.relation === filter);
    const list = document.getElementById("waveCatalogRows"), fragment = document.createDocumentFragment();
    const scrollTop = list.parentElement.scrollTop;
    for (const {item, links, relation} of matches) {
        const title = item.id ? "Wave #" + item.id : "Ranura " + item.slot;
        const date = links.find(link => !link.estimated);
        const association = links.length ? links.map(link => "#" + link.id).join(", ") :
            relation === "orphan" ? "Huérfana" : "Vínculo sin verificar";
        const selected = item.slot === waveCatalog.selected;
        fragment.append($("<button>", {type:"button", class:"list-group-item list-group-item-action py-1", "aria-pressed":selected})
            .toggleClass("active", selected)
            .append($("<span>", {class:"d-flex justify-content-between gap-2"}).append($("<strong>").text(title), $("<small>").text(waveCatalogLabels[item.state] || "Sin verificar")),
                $("<small>", {class:"d-block"}).text((links.length ? "FAST " : "") + association + (date ? " · " + formatGridTime(date.unixUs / 1000) : "")))
            .on("click", () => selectCatalogWave(item))[0]);
    }
    if (!matches.length) fragment.append($("<div>", {class:"text-muted small p-2"}).text(waveCatalog.done ? "No hay oscilografías para este filtro." : "Sin resultados todavía.")[0]);
    list.replaceChildren(fragment);
    list.parentElement.scrollTop = scrollTop;
    const selected = rows.find(row => row.item.slot === waveCatalog.selected);
    if (selected) renderWaveCatalogLinks(selected.links, selected.item.id);
}

// Crea enlaces a los FAST de links y preselecciona la oscilografia waveId.
function renderWaveCatalogLinks(links, waveId) {
    const target = $("#waveCatalogLinks").empty();
    for (const event of links) {
        const url = new URL(location.href);
        url.search = "";
        url.searchParams.set("event", event.id);
        url.searchParams.set("eventTime", event.unixUs / 1000);
        url.searchParams.set("wave", waveId);
        url.hash = "gridEvents";
        target.append($("<a>", {href:url.href}).text("Ver evento #" + event.id)
            .on("click", click => {
                if (click.ctrlKey || click.metaKey || click.shiftKey || click.altKey) return;
                click.preventDefault();
                history.pushState(null, "", url);
                showAppPage("gridEvents");
            }));
    }
}

// Descarga item de forma independiente y usa el mismo grafico de Eventos.
async function selectCatalogWave(item) {
    waveCatalog.waveController?.abort();
    waveCatalog.chart?.destroy();
    waveCatalog.chart = null;
    const controller = new AbortController(), {signal} = controller;
    waveCatalog.waveController = controller;
    waveCatalog.selected = item.slot;
    waveCatalog.reading = false;
    $("#waveCatalogTitle").text(item.id ? "Oscilografía #" + item.id : "Ranura " + item.slot);
    $("#waveCatalogChart").addClass("d-none");
    renderWaveCatalog();
    const status = $("#waveCatalogDetailStatus");
    if (!item.id || !item.version || item.state === "pending") {
        status.text(item.state === "pending" ? "La captura todavía se está guardando." : "No hay muestras identificables en esta ranura.");
        return;
    }
    waveCatalog.reading = true;
    status.text("Leyendo muestras…");
    try {
        let wave;
        for (let tryCount = 0; ; ++tryCount) {
            try { wave = await loadStandaloneWave(item, waveCatalog.scope, signal); break; }
            catch (error) {
                if (error.status !== 409 || tryCount >= 5) throw error;
                await waitWaveIndexRetry(signal, 250);
            }
        }
        if (signal.aborted) return;
        item.state = wave.partial ? "partial" : "closed";
        renderWaveCatalog();
        $("#waveCatalogChart").removeClass("d-none");
        waveCatalog.chart = createWaveChart("waveCatalogChart", wave);
        status.text(waveSummary(wave));
    } catch (error) { if (!signal.aborted) status.text(error.message); }
    finally { if (waveCatalog.waveController === controller) waveCatalog.reading = false; }
}

$(function () {
    $("#waveCatalogRefresh").on("click", refreshWaveCatalog);
    $("#waveCatalogFilter").on("change", () => {
        document.getElementById("waveCatalogRows").parentElement.scrollTop = 0;
        renderWaveCatalog();
    });
});
