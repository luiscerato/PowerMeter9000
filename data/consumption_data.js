const consumptionData = (() => {
    const size = 512, halfDay = 43200, hour = 3600;
    const crcTable = Uint32Array.from({length: 256}, (_, value) => {
        for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
        return value >>> 0;
    });

    // Valida la cabecera HTTP; header describe limites, sector abierto y cantidad de sectores cerrados.
    function readRange(header) {
        const text = header?.split(",") || [];
        if (text.length !== 6 || text.some(value => !/^\d+$/.test(value))) throw Error("Rango binario inválido.");
        const [from, to, first, live, closed, cacheable] = text.map(Number);
        if (!from || to <= from || to - from > 368 * 86400 || to > 0xffffffff ||
            first !== from - from % halfDay || closed > Math.ceil((to - first) / halfDay) ||
            (live && (live !== first + closed * halfDay || live >= to)) || cacheable > 1 ||
            (cacheable && (live || closed !== Math.ceil((to - first) / halfDay)))) throw Error("Rango binario inválido.");
        return {from, to, first, live, closed, cacheable: !!cacheable};
    }

    // Decodifica bytes con el plan range y la instancia epoch; rechaza errores de transporte o integridad.
    function decode(bytes, range, epoch) {
        const {from, to, first, live, closed} = range;
        if (!Number.isInteger(epoch) || epoch <= 0 || epoch > 0xffffffff ||
            bytes.byteLength !== (closed + Number(!!live)) * size) throw Error("Descarga incompleta o incompatible.");
        const view = new DataView(bytes), raw = new Uint8Array(bytes);
        const hours = new Map(), resets = Array.from({length: 3}, () => new Set());
        for (let offset = 0; offset < bytes.byteLength; offset += size) {
            const index = offset / size;
            const expectedUtc = index === 0 && live ? live : first + (index - Number(!!live)) * halfDay;
            let crc = 0xffffffff, empty = true;
            for (let i = 0; i < size; i++) {
                const byte = raw[offset + i];
                empty &&= byte === 255;
                crc = (crc >>> 8) ^ crcTable[(crc ^ (i >= 28 && i < 32 ? 0 : byte)) & 255];
            }
            if (empty) continue;
            const utc = view.getUint32(offset + 8, true), mask = view.getUint16(offset + 6, true);
            if (view.getUint32(offset, true) !== 0x31534e43 || raw[offset + 4] !== 1 || raw[offset + 5] !== 1 ||
                utc !== expectedUtc || view.getUint32(offset + 24, true) !== epoch || mask & 0xf000 ||
                view.getUint32(offset + 28, true) !== (~crc >>> 0)) throw Error("Sector de consumo inválido.");
            for (let group = 0; group < 3; group++) {
                const timestamp = view.getUint32(offset + 12 + group * 4, true);
                if (timestamp >= from && timestamp <= to) resets[group].add(timestamp);
            }
            for (let slot = 0; slot < 12; slot++) {
                const timestamp = utc + (slot + 1) * hour;
                if (!(mask & (1 << slot)) || timestamp < from || timestamp > to) continue;
                const row = Array.from({length: 10}, (_, i) => view.getInt32(offset + 32 + slot * 40 + i * 4, true));
                hours.set(timestamp, row);
            }
        }
        return {range, hours, resets: resets.map(values => Array.from(values).sort((a, b) => a - b))};
    }

    // Resume intervalos con dos extremos validos; by elige mes/dia/hora para el tramo local pedido.
    function aggregate({hours}, from, to, by, localOffset) {
        const rows = new Map();
        for (let t = from; t < to; t += hour) {
            const iso = new Date((t + localOffset) * 1000).toISOString();
            const key = by === "month" ? iso.slice(0, 7) : by === "day" ? iso.slice(0, 10) : iso.slice(0, 13);
            const row = rows.get(key) || {key, values: [0, 0, 0, 0, 0], validByChannel: [0, 0, 0, 0, 0],
                total: 0, valid: 0, expected: 0};
            row.expected++;
            const start = hours.get(t), end = hours.get(t + hour);
            if (start && end) {
                let complete = true, total = 0;
                for (let i = 0; i < 5; i++) {
                    const delta = end[i] - start[i];
                    if (i !== 3 && delta < 0) {
                        if (i < 3) complete = false;
                        continue;
                    }
                    row.values[i] += delta;
                    row.validByChannel[i]++;
                    if (i < 3) total += delta;
                }
                if (complete) { row.total += total; row.valid++; }
            }
            rows.set(key, row);
        }
        return Array.from(rows.values());
    }

    return {size, halfDay, readRange, decode, aggregate};
})();

if (typeof module !== "undefined" && module.exports) module.exports = consumptionData;
