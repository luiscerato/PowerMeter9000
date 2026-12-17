const captureCacheState = {db: null, opening: null, memory: new Map(), memoryBytes: 0, limit: 32 * 1024 * 1024,
    memoryLimit: 1024 * 1024, maxEntries: 3000, queue: Promise.resolve(), touches: new Map(), touchTimer: null, hits: 0, downloads: 0};

// Abre IndexedDB sin bloquear indefinidamente; no recibe parametros y admite navegadores sin almacenamiento.
function openCaptureCache() {
    if (captureCacheState.db) return Promise.resolve(captureCacheState.db);
    if (captureCacheState.opening) return captureCacheState.opening;
    captureCacheState.opening = new Promise(resolve => {
        if (typeof indexedDB === "undefined") return resolve(null);
        let request, settled = false;
        const finish = db => { if (!settled) { settled = true; clearTimeout(timer); captureCacheState.db = db; resolve(db); } else db?.close(); };
        const timer = setTimeout(() => finish(null), 1500);
        try { request = indexedDB.open("powerMeterCaptures", 1); } catch (_) { finish(null); return; }
        request.onupgradeneeded = () => {
            const db = request.result;
            db.createObjectStore("records", {keyPath: "key"}); db.createObjectStore("metadata", {keyPath: "key"});
        };
        request.onsuccess = () => {
            const db = request.result;
            db.onversionchange = () => { db.close(); captureCacheState.db = null; captureCacheState.opening = null; };
            finish(db);
        };
        request.onerror = request.onblocked = () => finish(null);
    });
    return captureCacheState.opening;
}

// Actualiza la cache RAM de respaldo con limite LRU; key identifica la captura y buffer contiene el binario completo.
function rememberCaptureBuffer(key, buffer) {
    const state = captureCacheState, previous = state.memory.get(key);
    if (previous) { state.memoryBytes -= previous.byteLength; state.memory.delete(key); }
    if (buffer.byteLength > state.memoryLimit) return;
    state.memory.set(key, buffer); state.memoryBytes += buffer.byteLength;
    while (state.memoryBytes > state.memoryLimit || state.memory.size > state.maxEntries) {
        const oldest = state.memory.keys().next().value;
        state.memoryBytes -= state.memory.get(oldest).byteLength; state.memory.delete(oldest);
    }
}

// Agrupa las marcas de uso por clave; db es la base abierta y key identifica la captura leida.
function touchCaptureBuffer(db, key) {
    const state = captureCacheState;
    state.touches.set(key, Date.now());
    if (state.touchTimer !== null) return;
    state.touchTimer = setTimeout(() => {
        const touches = state.touches;
        state.touches = new Map(); state.touchTimer = null;
        try {
            const metadata = db.transaction("metadata", "readwrite").objectStore("metadata");
            for (const [key, usedAt] of touches) {
                const request = metadata.get(key);
                request.onsuccess = () => {
                    const entry = request.result;
                    if (entry && entry.usedAt < usedAt) metadata.put({...entry, usedAt});
                };
            }
        } catch (_) { /* La marca de uso es auxiliar; no afecta el binario. */ }
    }, 1000);
}

// Lee el binario; key identifica la captura y onSource informa RAM, IndexedDB o fallo de caché.
async function readCaptureBuffer(key, onSource = null) {
    const memory = captureCacheState.memory.get(key);
    if (memory) { onSource?.("RAM"); rememberCaptureBuffer(key, memory); return memory; }
    const db = await openCaptureCache();
    if (!db) { onSource?.("sin IndexedDB ni copia RAM"); return null; }
    return new Promise(resolve => {
        try {
            const request = db.transaction("records", "readonly").objectStore("records").get(key);
            request.onsuccess = () => {
                const result = request.result?.buffer || null;
                onSource?.(result ? "IndexedDB" : "fallo de caché (IndexedDB)");
                if (result) touchCaptureBuffer(db, key);
                resolve(result);
            };
            request.onerror = () => resolve(null);
        } catch (_) { resolve(null); }
    });
}

// Borra una entrada invalida tanto en disco como RAM; key es su identificador completo.
async function removeCaptureBuffer(key) {
    const state = captureCacheState, previous = state.memory.get(key);
    if (previous) { state.memoryBytes -= previous.byteLength; state.memory.delete(key); }
    const db = await openCaptureCache();
    if (!db) return;
    await new Promise(resolve => {
        try {
            const transaction = db.transaction(["records", "metadata"], "readwrite");
            transaction.objectStore("records").delete(key); transaction.objectStore("metadata").delete(key);
            transaction.oncomplete = transaction.onabort = transaction.onerror = resolve;
        } catch (_) { resolve(); }
    });
}

// Persiste key/buffer y, si replace existe, migra esa clave en la misma transaccion.
async function writeCaptureBuffer(key, buffer, replace = null) {
    const state = captureCacheState, db = await openCaptureCache();
    if (!db) {
        const previous = state.memory.get(replace);
        if (previous && replace !== key) { state.memoryBytes -= previous.byteLength; state.memory.delete(replace); }
        rememberCaptureBuffer(key, buffer);
        return;
    }
    if (buffer.byteLength > state.limit) return;
    const stored = await new Promise(resolve => {
        try {
            const transaction = db.transaction(["records", "metadata"], "readwrite"), records = transaction.objectStore("records"), metadata = transaction.objectStore("metadata");
            const request = metadata.getAll();
            request.onsuccess = () => {
                const usedAt = entry => Math.max(entry.usedAt, state.touches.get(entry.key) || 0);
                const entries = request.result.filter(entry => entry.key !== key && entry.key !== replace).sort((a, b) => usedAt(a) - usedAt(b));
                let size = entries.reduce((sum, entry) => sum + entry.bytes, buffer.byteLength), count = entries.length + 1;
                for (const entry of entries) {
                    if (size <= state.limit && count <= state.maxEntries) break;
                    records.delete(entry.key); metadata.delete(entry.key); size -= entry.bytes; --count;
                }
                if (replace && replace !== key) { records.delete(replace); metadata.delete(replace); }
                records.put({key, buffer}); metadata.put({key, bytes: buffer.byteLength, usedAt: Date.now()});
            };
            transaction.oncomplete = () => resolve(true);
            transaction.onabort = transaction.onerror = () => resolve(false);
        } catch (_) { resolve(false); }
    });
    if (!stored) rememberCaptureBuffer(key, buffer);
}

// Comprueba una identidad del firmware; value contiene MAC y generaciones en hexadecimal, sin convertir uint64 a Number.
function validCaptureCacheScope(value) {
    return value?.ready === true && /^[0-9a-f]{12}$/i.test(value.deviceId) &&
        /^[0-9a-f]{16}$/i.test(value.fastEpoch) && !/^0+$/.test(value.fastEpoch) &&
        /^[0-9a-f]{16}$/i.test(value.waveEpoch) && !/^0+$/.test(value.waveEpoch);
}

// Refresca la identidad al empezar una accion; signal permite cancelar, sin cachear estados de formato.
async function refreshCaptureCacheScope(signal) {
    try {
        const scope = await fetchEventHistory("/capture-cache", signal);
        return validCaptureCacheScope(scope) ? scope : null;
    } catch (error) { if (signal.aborted) throw error; return null; }
}

// Forma una clave independiente de IP y bloques fisicos; scope identifica el dispositivo, kind el formato y parts su firma.
function captureCacheKey(scope, kind, parts) {
    if (!validCaptureCacheScope(scope)) return null;
    return JSON.stringify([1, scope.deviceId.toLowerCase(), kind, kind === "fast" ? scope.fastEpoch : scope.waveEpoch, ...parts]);
}

// Refleja reutilizacion y descargas en Historial; no recibe parametros.
function renderCaptureCacheStatus() {
    if (typeof document === "undefined") return;
    const target = document.getElementById("eventHistoryCacheStatus");
    if (target) target.textContent = "Cache local: " + captureCacheState.hits + " lecturas reutilizadas · " + captureCacheState.downloads + " descargas binarias";
}

// Serializa el acceso a key; identity/path validan origen, decode/complete verifican datos, oldKeys migra y onCacheSource diagnostica.
function cachedCapture(key, identity, path, signal, decode, complete, oldKeys = null, onCacheSource = null) {
    const job = async () => {
        if (signal.aborted) throw new DOMException("Cancelado", "AbortError");
        if (!key) onCacheSource?.("sin clave válida; no reutilizable");
        const cached = key ? await readCaptureBuffer(key, onCacheSource) : null;
        if (signal.aborted) throw new DOMException("Cancelado", "AbortError");
        if (cached) {
            try {
                const decoded = decode(cached);
                if (complete(decoded)) { ++captureCacheState.hits; renderCaptureCacheStatus(); return decoded; }
            } catch (_) { /* El CRC o la referencia no coinciden: recuperar el original. */ }
            onCacheSource?.("entrada inválida; se elimina y recupera del medidor");
            await removeCaptureBuffer(key);
        }
        if (key && oldKeys) for (const old of await oldKeys()) {
            const buffer = await readCaptureBuffer(old);
            if (signal.aborted) throw new DOMException("Cancelado", "AbortError");
            if (!buffer) continue;
            let decoded;
            try { decoded = decode(buffer); } catch (_) { continue; }
            if (!complete(decoded)) continue;
            await writeCaptureBuffer(key, buffer, old);
            onCacheSource?.("caché anterior migrada");
            ++captureCacheState.hits; renderCaptureCacheStatus();
            return decoded;
        }
        onCacheSource?.("medidor (descarga binaria)");
        ++captureCacheState.downloads; renderCaptureCacheStatus();
        const response = await fetchEventHistory(path, signal, "capture");
        if (identity && response.identity && response.identity !== identity) throw new Error("El almacenamiento cambio durante la lectura. Actualice el historial.");
        const decoded = decode(response.buffer);
        if (signal.aborted) throw new DOMException("Cancelado", "AbortError");
        if (key && identity === response.identity && complete(decoded)) await writeCaptureBuffer(key, response.buffer);
        return decoded;
    };
    const pending = captureCacheState.queue.then(job);
    captureCacheState.queue = pending.catch(() => {});
    return pending;
}

// Busca claves anteriores de capture en la misma placa/generacion scope sin leer muestras.
async function legacyWaveCacheKeys(scope, capture) {
    const prefix = captureCacheKey(scope, "wave", []).slice(0, -1) + ",";
    const keys = [...captureCacheState.memory.keys()];
    const db = await openCaptureCache();
    if (db) keys.push(...await new Promise(resolve => {
        try {
            const range = IDBKeyRange.bound(prefix, prefix + "\uffff");
            const request = db.transaction("metadata", "readonly").objectStore("metadata").getAllKeys(range);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => resolve([]);
        } catch (_) { resolve([]); }
    }));
    return [...new Set(keys)].filter(key => {
        if (typeof key !== "string" || !key.startsWith(prefix)) return false;
        try {
            const [, , , , oldScope, eventOrId, stampOrVersion, version, id] = JSON.parse(key);
            if (oldScope === "standalone") return eventOrId === capture.id && stampOrVersion === capture.version;
            return /^[0-9a-f]{16}$/i.test(oldScope) && id === capture.id && version === capture.version;
        } catch (_) { return false; }
    });
}

// Comparte el binario Wave entre vistas; capture identifica ID y formato, scope separa placas y formateos.
function cachedWaveBuffer(capture, scope, signal, decode) {
    const key = captureCacheKey(scope, "wave", ["binary", capture.version, capture.id]);
    const identity = scope ? scope.deviceId + ":" + scope.waveEpoch : null;
    return cachedCapture(key, identity, waveDataPath(capture), signal, decode,
        wave => wave.id === capture.id && !wave.partial && !wave.invalidPackets,
        key ? () => legacyWaveCacheKeys(scope, capture) : null);
}

// Lee un FAST; id/timestamp provienen del índice, scope identifica firmware, signal cancela y onCacheSource informa origen.
function loadCachedFast(id, timestamp, scope, signal, onCacheSource = null) {
    const stamp = Number(timestamp), knownTime = Number.isFinite(stamp) && stamp > 0;
    const key = knownTime ? captureCacheKey(scope, "fast", [4, id, stamp.toFixed(1)]) : null;
    const identity = scope ? scope.deviceId + ":" + scope.fastEpoch : null;
    return cachedCapture(key, identity, "/grid-events/data?eventId=" + id, signal, buffer => {
        const event = decodeGridEvent(buffer);
        if (event.id !== id || knownTime && Math.abs(event.timestamp - stamp) > 0.2) throw new Error("La captura no coincide con el indice.");
        event.cacheIdentity = identity;
        return event;
    }, event => !event.partial, null, onCacheSource);
}

// Consulta las Wave actuales y comprueba su propietario; event es el FAST, scope su identidad y signal cancela.
async function loadCachedWaveIndex(event, scope, signal) {
    if (event.format !== 5) return lookupWaveFooterIndex(event, scope, signal);
    const result = await locateFastWaves(event.waveRefs, scope, signal);
    if (event.lateWaveLookup) {
        try {
            const footer = await lookupWaveFooterIndex(event, scope, signal);
            for (const wave of footer.captures || []) if (!result.captures.some(item => item.id === wave.id)) result.captures.push(wave);
        } catch (error) { if (signal.aborted) throw error; result.pending++; }
    }
    return result;
}

// Consulta el cierre durable por ID y fecha exactos; event/scope identifican el FAST y signal cancela.
async function lookupWaveFooterIndex(event, scope, signal) {
    const deadline = Date.now() + 20000;
    const unixUs = Math.round(event.timestamp * 1000);
    if (!Number.isSafeInteger(unixUs) || unixUs < 0) throw Error("La captura no tiene una fecha válida para consultar su oscilografía.");
    let info;
    for (;;) {
        try { info = await fetchEventHistory("/wave-events?eventId=" + event.id + "&unixUs=" + unixUs, signal); }
        catch (error) {
            if (error.status !== 503 || error.reason !== "wave_index_busy") throw error;
            info = {ready: false, reason: error.reason};
        }
        if (info.ready !== false) break;
        if (!["wave_index_pending", "wave_index_busy"].includes(info.reason)) throw Error("No se pudo consultar el índice de oscilografías.");
        if (Date.now() >= deadline) throw Error("La consulta de oscilografías sigue ocupada. Intente nuevamente.");
        await waitWaveIndexRetry(signal, info.reason === "wave_index_busy" ? 1000 : 200);
    }
    if (scope && (info.fastIdentity !== scope.deviceId + ":" + scope.fastEpoch || info.waveIdentity !== scope.deviceId + ":" + scope.waveEpoch) ||
        Number.isFinite(info.eventTimestamp) && Math.abs(info.eventTimestamp - event.timestamp) > 0.2) {
        throw new Error("El registro cambio. Actualice la captura antes de leer su oscilografia.");
    }
    return info;
}

// Resuelve refs de FAST v5 en el inventario Wave sin escanear NAND; scope identifica la generacion actual.
async function locateFastWaves(refs, scope, signal) {
    const captures = [], deadline = Date.now() + 10000;
    let pending = 0, unavailable = 0;
    let group = null, savedEpoch = null;
    for (const ref of refs) {
        if (!ref.continuation || group === null || ref.epoch !== savedEpoch) group = ref.id;
        savedEpoch = ref.epoch;
        if (scope && ref.epoch !== scope.waveEpoch.toLowerCase()) { unavailable++; continue; }
        const path = "/wave-events/refs?waveId=" + ref.id + "&epoch=" + BigInt("0x" + ref.epoch);
        for (;;) {
            try {
                const entry = await fetchEventHistory(path, signal);
                if (entry.ready !== false) {
                    if (entry.id === ref.id) captures.push({...entry, ...ref, group}); else unavailable++;
                    break;
                }
            } catch (error) {
                if (signal.aborted) throw error;
                if (error.status === 404) unavailable++; else pending++;
                break;
            }
            if (Date.now() >= deadline) { pending++; break; }
            await waitWaveIndexRetry(signal, 250);
        }
    }
    return {captures, pending, unavailable};
}

// Espera delayMs sin retener HTTP; signal cancela inmediatamente el reintento.
function waitWaveIndexRetry(signal, delayMs) {
    return new Promise((resolve, reject) => {
        const cancel = () => { clearTimeout(timer); signal.removeEventListener("abort", cancel); reject(new DOMException("Cancelado", "AbortError")); };
        const timer = setTimeout(() => { signal.removeEventListener("abort", cancel); resolve(); }, delayMs);
        signal.addEventListener("abort", cancel, {once: true});
        if (signal.aborted) cancel();
    });
}

// Lee una Wave enlazada al FAST; event es su cabecera, capture la ubicacion indexada, scope su generacion y signal cancela.
function loadCachedWave(event, capture, scope, signal) {
    return cachedWaveBuffer(capture, scope, signal, buffer => {
        const wave = decodeWaveEvent(buffer, event.id, capture);
        if (wave.id !== capture.id) throw new Error("La oscilografia no coincide con el indice.");
        if (Number.isFinite(capture.triggerUs) && Math.abs(wave.rootUs + wave.triggerMs * 1000 - capture.triggerUs) > 1) throw new Error("El disparo de la oscilografia cambio.");
        return wave;
    });
}

// Arma la descarga de capture con su ubicacion y, si existe, generacion.
function waveDataPath(capture) {
    const {block, page, version, id, epoch} = capture;
    return "/wave-events/data?block=" + block + "&page=" + page + "&version=" + version + "&waveId=" + id +
        (epoch ? "&epoch=" + BigInt("0x" + epoch) : "");
}

// Lee solo la Wave seleccionada; scope identifica la placa y signal cancela la descarga.
function loadStandaloneWave(capture, scope, signal) {
    const record = {...capture, epoch: scope?.waveEpoch || capture.epoch, standalone: true};
    return cachedWaveBuffer(record, scope, signal, buffer => decodeWaveEvent(buffer, null, record));
}

if (typeof module !== "undefined") module.exports = {validCaptureCacheScope, captureCacheKey};
