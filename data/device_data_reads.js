const deviceDataReads = {busy:false, pending:[]};

// Ejecuta la proxima lectura; no admite una segunda hasta consumir o cerrar la respuesta.
function advanceDeviceDataReads() {
    if (deviceDataReads.busy || !deviceDataReads.pending.length) return;
    const item = deviceDataReads.pending.shift();
    item.signal?.removeEventListener("abort", item.cancel);
    deviceDataReads.busy = true;
    Promise.resolve().then(() => {
        item.signal?.throwIfAborted();
        return item.read();
    }).then(item.resolve, item.reject).finally(() => {
        deviceDataReads.busy = false;
        advanceDeviceDataReads();
    });
}

// Encola read y elimina el pedido si signal cancela antes de que obtenga el turno.
function queueDeviceRead(signal, read) {
    return new Promise((resolve, reject) => {
        signal?.throwIfAborted();
        const item = {signal, read, resolve, reject, cancel:() => {
            const index = deviceDataReads.pending.indexOf(item);
            if (index >= 0) deviceDataReads.pending.splice(index, 1);
            reject(signal.reason);
        }};
        deviceDataReads.pending.push(item);
        signal?.addEventListener("abort", item.cancel, {once:true});
        advanceDeviceDataReads();
    });
}

// Reintenta una lectura url con options solo si el ESP pide esperar; no retiene el cuerpo rechazado.
async function fetchDeviceData(url, options) {
    for (let attempt = 0; ; ++attempt) {
        const startedAt = performance.now();
        const response = await fetch(url, options);
        const signal = options?.signal;
        if (typeof traceEventHistory === "function" && signal?.eventHistoryTrace)
            traceEventHistory(signal, "HTTP del medidor", {path: new URL(url, location.href).pathname, status: response.status,
                attempt: attempt + 1, waitMs: Math.round(performance.now() - startedAt), contentLength: response.headers.get("Content-Length")});
        if (response.status === 507) {
            await response.text();
            throw new Error("Memoria insuficiente en el medidor. La descarga se detuvo para proteger la conexión.");
        }
        const retry = response.headers.get("Retry-After");
        if (response.status !== 503 || retry === null || attempt === 5) return response;
        if (typeof traceEventHistory === "function" && signal?.eventHistoryTrace)
            traceEventHistory(signal, "Medidor ocupado; reintento", {waitMs: Math.min(3000, Math.max(250, Number(retry) * 1000 || 1000))});
        await response.text();
        const delay = Math.min(3000, Math.max(250, Number(retry) * 1000 || 1000));
        await new Promise((resolve, reject) => {
            const {signal} = options;
            signal?.throwIfAborted();
            const cancel = () => { clearTimeout(timer); reject(signal.reason); };
            const timer = setTimeout(() => {
                signal?.removeEventListener("abort", cancel);
                resolve();
            }, delay + Math.floor(Math.random() * 150));
            signal?.addEventListener("abort", cancel, {once:true});
        });
    }
}
