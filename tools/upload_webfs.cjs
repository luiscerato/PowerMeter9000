const fs = require("node:fs/promises");
const path = require("node:path");
const {randomBytes, createHash} = require("node:crypto");
const {setTimeout: delay} = require("node:timers/promises");
const {crc32, pageSize, headerSize, entrySize} = require("../data/webfs_image.js");

// Valida imagen antes de tocar el banco alternativo; image contiene el archivo FS32.
function validateImage(image) {
    if (image.length < pageSize * 2 || image.length % pageSize || image.toString("ascii", 0, 4) !== "FS32" ||
        image.readUInt16LE(4) !== 1 || image.readUInt16LE(6) !== entrySize || image.readUInt32LE(8) !== image.length)
        throw Error("Imagen WebFS invalida.");
    const table = image.readUInt32LE(16), data = image.readUInt32LE(20);
    if (table < headerSize || !image.readUInt16LE(12) || table + image.readUInt16LE(12) * entrySize > data ||
        data >= image.length || data % pageSize) throw Error("Tabla WebFS invalida.");
    const header = Buffer.from(image.subarray(0, headerSize));
    const expected = header.readUInt32LE(36);
    header.writeUInt32LE(0, 36);
    if (crc32(header) !== expected || crc32(image.subarray(table, data)) !== image.readUInt32LE(28) ||
        crc32(image.subarray(data)) !== image.readUInt32LE(32)) throw Error("CRC de WebFS invalido.");
}

// Comprueba firmware, sesion de carga y banco activo; request ejecuta HTTP sin mutar el medidor.
async function inspectDevice(request) {
    const manager = await (await request("/manager/status")).json();
    if (!manager.storage?.available) throw Error("El medidor no tiene NAND disponible.");
    const upload = await (await request("/webfs/upload")).json();
    if (typeof upload.result !== "string") throw Error("Falta el firmware con la carga WebFS por paginas.");
    if (upload.result === "in_progress") throw Error("Ya hay una carga WebFS en curso.");
    const store = (await (await request("/webfs")).json()).nand;
    if (!store || !Number.isInteger(store.sequence)) throw Error("Estado WebFS no disponible.");
    return {manager, store};
}

// Sube image pagina por pagina con request; cancelAfter corta voluntariamente y progress informa bytes confirmados.
async function uploadImage(request, image, {cancelAfter = 0, progress = () => {}} = {}) {
    validateImage(image);
    const before = await inspectDevice(request);
    const target = before.store.active === "a" ? "b" : "a";
    if (image.length > before.store[target].capacityBytes) throw Error("La imagen no entra en el banco alternativo.");
    if (cancelAfter && (!before.store.mounted || cancelAfter * pageSize >= image.length))
        throw Error("La prueba de cancelacion requiere un banco activo y debe cortar antes de la ultima pagina.");
    const id = randomBytes(4).readUInt32LE() || 1;
    const cancel = () => request("/webfs/upload?id=" + id, {method: "POST"});
    // Espera el estado de la sesion id; done decide si finalizar y terminal son estados aceptables mientras se espera.
    async function wait(done, terminal) {
        const deadline = Date.now() + 30000;
        do {
            const state = await (await request("/webfs/upload")).json();
            if (state.id !== id || !(state.totalBytes === image.length) || !terminal.includes(state.result))
                throw Error("Estado de carga inesperado: " + state.result);
            if (done(state)) return;
            await delay(25);
        } while (Date.now() < deadline);
        throw Error("No se confirmo el avance de la carga.");
    }
    try {
        for (let offset = 0; offset < image.length; offset += pageSize) {
            const end = offset + pageSize;
            const route = `/webfs/image?id=${id}&total=${image.length}&offset=${offset}`;
            let response;
            for (let retries = 0; ; retries++) {
                try {
                    response = await request(route, {
                        method: "POST", headers: {"Content-Type": "application/octet-stream"}, body: image.subarray(offset, end)
                    });
                    break;
                } catch (error) {
                    if (error.status !== 409 || !offset || retries >= 4) throw error;
                    // Un rechazo explicito no pudo encolar la pagina. Un corte de red nunca se reintenta aqui.
                    const state = await (await request("/webfs/upload")).json();
                    if (state.id !== id || state.result !== "in_progress" || state.receivedBytes !== offset ||
                        state.totalBytes !== image.length) throw error;
                    await delay(30);
                }
            }
            if (response.status !== 202) throw Error("El medidor no acepto la pagina " + offset / pageSize);
            await wait(state => state.receivedBytes === end &&
                state.result === (end === image.length ? "completed" : "in_progress"), ["in_progress", "completed"]);
            progress(end, image.length);
            if (cancelAfter === end / pageSize) {
                await cancel();
                await wait(state => state.result === "cancelled", ["in_progress", "cancelled"]);
                const after = await inspectDevice(request);
                if (!after.store.mounted || after.store.active !== before.store.active ||
                    after.store.sequence !== before.store.sequence) throw Error("El banco activo cambio tras cancelar.");
                if (before.manager.mqtt?.connected && !after.manager.mqtt?.connected) throw Error("MQTT no volvio a responder.");
                const index = await request("/index.html");
                if (!(await index.text()).includes("Power Meter")) throw Error("La web anterior no volvio a responder.");
                return {cancelled: true, bank: after.store.active};
            }
        }
    } catch (error) {
        await cancel().catch(() => {});
        throw error;
    }
    const after = await inspectDevice(request);
    if (after.store.active !== target || !after.store[target].valid || after.store[target].imageSize !== image.length ||
        after.store.sequence !== (before.store.mounted ? (before.store.sequence + 1) >>> 0 : 1))
        throw Error("La carga termino pero no se verifico el cambio de banco.");
    return {cancelled: false, bank: target, sequence: after.store.sequence};
}

// Lee argumentos y opera solo contra el origen indicado; no usa tunnel ni cambia particiones por defecto.
async function main() {
    const [address, file = path.join(".pio", "build", "webfs.fs32"), mode = "--check", pages] = process.argv.slice(2);
    if (!address || !["--check", "--upload", "--test-cancel"].includes(mode) ||
        (mode === "--test-cancel" && (!/^\d+$/.test(pages || "") || Number(pages) < 1)))
        throw Error("Uso: node tools/upload_webfs.cjs http://192.168.1.90 .pio/build/webfs.fs32 [--check|--upload|--test-cancel PAGINAS]");
    const base = new URL(address);
    if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.pathname !== "/" ||
        base.search || base.hash) throw Error("Indica solo el origen HTTP del medidor.");
    // Limita cada llamada contra la placa; route y options describen la solicitud.
    const request = async (route, options = {}) => {
        const response = await fetch(new URL(route, base), {...options, redirect: "error", signal: AbortSignal.timeout(8000)});
        if (!response.ok) throw Object.assign(Error(`${route.split("?")[0]}: HTTP ${response.status}`), {status: response.status});
        return response;
    };
    const image = await fs.readFile(file);
    validateImage(image);
    console.log(`Imagen validada: ${image.length} bytes, SHA256 ${createHash("sha256").update(image).digest("hex")}`);
    if (mode === "--check") {
        const {store, manager} = await inspectDevice(request);
        console.log(`Banco ${store.active || "sin imagen"}, secuencia ${store.sequence}, MQTT ${manager.mqtt?.connected ? "conectado" : "sin conexion"}.`);
        return;
    }
    const result = await uploadImage(request, image, {
        cancelAfter: mode === "--test-cancel" ? Number(pages) : 0,
        progress: (received, total) => {
            if (received % (pageSize * 32) === 0 || received === total) console.log(`${received}/${total} bytes`);
        }
    });
    console.log(result.cancelled ? `Carga cancelada: el banco ${result.bank} sigue activo.` :
        `WebFS verificado: banco ${result.bank}, secuencia ${result.sequence}.`);
}

if (require.main === module) main().catch(error => {
    console.error("WebFS:", error.message);
    process.exitCode = 1;
});

module.exports = {validateImage, uploadImage};
