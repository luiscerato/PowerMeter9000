const homeUpdates = {controller: null, timer: null, latest: {}};

// Controla las consultas de novedades y recuerda el ultimo resumen disponible al visitar page.
function setHomeUpdatesPage(page) {
    homeUpdates.controller?.abort();
    clearTimeout(homeUpdates.timer);
    if (page === "home") {
        const controller = new AbortController();
        homeUpdates.controller = controller;
        refreshHomeUpdates(controller.signal);
        return;
    }
    const kind = page === "history" ? "history" : ["eventHistory", "gridEvents"].includes(page) ? "events" : null;
    if (kind && homeUpdates.latest[kind]) {
        rememberHomeUpdate(homeUpdates.latest[kind]);
        renderHomeUpdate(kind, homeUpdates.latest[kind]);
    }
}

// Guarda el cursor de snapshot en este navegador, separado por almacenamiento de la placa.
function rememberHomeUpdate(snapshot) {
    try { localStorage.setItem(snapshot.key, String(snapshot.last)); } catch (_) {}
}

// Muestra el intervalo o contador de snapshot para kind, solo si hay una visita previa.
function renderHomeUpdate(kind, snapshot) {
    const badge = $('[data-home-update="' + kind + '"]');
    badge.prop("hidden", true).empty().removeAttr("title");
    if (!snapshot) return;
    homeUpdates.latest[kind] = snapshot;
    let previous = null;
    try { previous = localStorage.getItem(snapshot.key); } catch (_) { return; }
    if (previous === null || !Number.isSafeInteger(Number(previous)) || Number(previous) > snapshot.last) {
        rememberHomeUpdate(snapshot);
        return;
    }
    const since = Math.max(Number(previous), snapshot.oldest || 0);
    const delta = snapshot.last - since;
    if (delta <= 0) return;
    const message = kind === "events" ? "Hasta " + delta.toLocaleString() + (delta === 1 ? " captura nueva" : " capturas nuevas")
        : "+" + formatGridStateAge(delta * 1000) + " de intervalo";
    const title = kind === "events" ? "Según los IDs desde la última visita; puede haber IDs omitidos."
        : "Intervalo desde la última visita con datos aún guardados; puede tener huecos.";
    badge.text(message).attr("title", title).prop("hidden", false);
}

// Refresca metadatos en serie mientras signal siga activo; nunca baja muestras ni escanea el indice FAST.
async function refreshHomeUpdates(signal) {
    const scope = await refreshCaptureCacheScope(signal).catch(() => null);
    if (scope && !signal.aborted) {
        try {
            const events = await fetchEventHistory("/events/status", signal);
            if (!signal.aborted && events.ready && Number.isSafeInteger(events.last) && events.last >= 0)
                renderHomeUpdate("events", {key: "powerMeter.home.events." + scope.deviceId + ":" + scope.fastEpoch, last: events.last});
        } catch (_) {}
    }
    if (!signal.aborted) {
        try {
            const history = await fetchEventHistory("/history", signal);
            if (!signal.aborted && history.ready && /^[0-9a-f]{12}:[0-9a-f]{16}$/i.test(history.identity) &&
                Number.isSafeInteger(history.newestTimestamp) && history.newestTimestamp > 0)
                renderHomeUpdate("history", {key: "powerMeter.home.history." + history.identity,
                    last: history.newestTimestamp, oldest: history.oldestTimestamp});
        } catch (_) {}
    }
    if (!signal.aborted) homeUpdates.timer = setTimeout(() => refreshHomeUpdates(signal), 60000);
}
