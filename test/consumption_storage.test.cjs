const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { crc32 } = require('node:zlib');

// Prepara el codec de produccion para ejecutarlo en static_assert con el compilador ESP32.
const cpp = file => fs.readFileSync('src/storage/' + file, 'utf8')
    .replace(/^(?:#pragma once|#include "consumption_(?:format|index|recorder|recovery|export).h")\r?\n/gm, '')
    .replace(/^([\t]*)(?:inline )?(static )?(void|bool|uint8_t|uint16_t|uint32_t|int32_t|ArchiveAddress|SaveResult|HourRead) (\w+\()/gm, '$1$2constexpr $3 $4');

const start = 1796342400; // 2026-12-04 00:00 UTC.
const expected = Buffer.alloc(512);
expected.write('CNS1');
expected[4] = expected[5] = 1;
expected.writeUInt16LE(0x0801, 6);
expected.writeUInt32LE(start, 8);
expected.writeUInt32LE(start + 5, 16);
expected.writeUInt32LE(77, 24);
expected.writeInt32LE(123, 32);
expected.writeInt32LE(-7, 44);
expected.writeInt32LE(-2147483648, 68);

const harness = `
${cpp('consumption_format.h')}
${cpp('consumption_index.h')}
${cpp('consumption_recorder.h')}
${cpp('consumption_recovery.h')}
${cpp('consumption_export.h')}
${cpp('consumption_format.cpp')}
using namespace ConsumptionFormat;
constexpr uint32_t start = ${start}U, epoch = 77, halfDay = secondsPerArchiveSlot;

// Prueba el sector horario, los signos y los huecos; sin parametros.
constexpr bool archiveCases() {
    Sector sector{};
    ArchiveHeader hdr{start, {0, start + 5, 0}, epoch, 0x0801};
    Totals hours[hoursPerSector]{}, output{};
    hours[0].device[0] = 123;
    hours[0].device[3] = -7;
    hours[0].user[4] = INT32_MIN;
    ArchiveHeader actual;
    if (!encodeArchive(sector, hdr, hours) || readUint32(sector + 28) != ${crc32(expected)}U ||
        !decodeArchiveHeader(sector, epoch, actual) || actual.lastUserResetUtc[1] != start + 5 ||
        !readHour(sector, epoch, start + secondsPerHour, output) || output.device[0] != 123 ||
        output.device[3] != -7 || output.user[4] != INT32_MIN) return false;
    if (readHour(sector, epoch, start, output) || readHour(sector, epoch, start + 2 * secondsPerHour, output) ||
        readHour(sector, epoch, start + secondsPerHour + 1, output) ||
        readHour(sector, epoch + 1, start + secondsPerHour, output) ||
        !readHour(sector, epoch, start + halfDay, output) || output.device[0] ||
        readHour(sector, epoch, start + halfDay + secondsPerHour, output)) return false;
    sector[400] ^= 1;
    if (decodeArchiveHeader(sector, epoch, actual)) return false;
    hdr.validHours = 0x8000;
    return !encodeArchive(sector, hdr, hours);
}

// Simula un ultimo checkpoint incompleto y el avance de secuencia con rebalse; sin parametros.
constexpr bool checkpointCases() {
    Sector first{}, later{}, broken{};
    Checkpoint value, restored;
    value.epoch = epoch;
    value.timestampUtc = start + 15;
    value.sequence = UINT32_MAX;
    value.totals.device[0] = 99;
    value.totals.user[0] = 8;
    value.totals.user[3] = -5;
    value.totals.user[4] = 100;
    if (!encodeCheckpoint(first, value) || !resetUser(value, UserGroup::reactive, start + 16) ||
        value.totals.user[0] != 8 || value.totals.user[3] || value.totals.user[4] != 100 ||
        value.totals.device[0] != 99) return false;
    value.sequence = 0;
    if (!encodeCheckpoint(later, value)) return false;
    value.sequence = 1;
    if (!encodeCheckpoint(broken, value)) return false;
    broken[90] = 1;
    if (selectCheckpoint(broken, epoch, restored) || !selectCheckpoint(first, epoch, restored) ||
        !selectCheckpoint(later, epoch, restored) || selectCheckpoint(first, epoch, restored)) return false;
    return restored.sequence == 0 && restored.lastUserResetUtc[1] == start + 16 && !restored.totals.user[3] &&
        !resetUser(restored, UserGroup::active, start + 15);
}

// Comprueba el indice despues de fallas, huecos y vueltas del anillo; sin parametros.
constexpr bool indexCases() {
    ArchiveIndex index(epoch, start);
    ArchiveHeader hdr{start, {}, epoch, allHours};
    if (!index.observe(0, 0, hdr) || index.findHour(start + secondsPerHour).block != 0 ||
        index.findHour(start + halfDay + secondsPerHour).valid()) return false;
    hdr.startUtc = start + 4 * halfDay;
    if (!index.observe(0, 4, hdr) || index.findHour(start + 4 * halfDay + secondsPerHour).sector != 4)
        return false;
    hdr.startUtc = start + 6 * halfDay; // Un bloque retirado interrumpe el recorrido, no el calendario.
    if (nextWritableBlock(0xFFFB, 1) != 3 || nextWritableBlock(0x7FFF, 14) != 0 ||
        nextWritableBlock(0) != invalidBlock || !index.observe(3, 0, hdr)) return false;
    if (index.findHour(start + 5 * halfDay + secondsPerHour).valid() ||
        index.findHour(start + 6 * halfDay + secondsPerHour).block != 3) return false;
    index.forgetAfterErase(0);
    hdr.startUtc = start + 4096 * halfDay;
    if (!index.observe(0, 0, hdr) || index.findHour(start + secondsPerHour).valid() ||
        index.findHour(hdr.startUtc + secondsPerHour).block != 0) return false;
    return pageInBlock(255) == 63 && columnInPage(255) == 1536;
}

static_assert(archiveCases(), "archive codec, CRC, epoch and missing hours");
static_assert(checkpointCases(), "torn checkpoint, reset and sequence rollover");
static_assert(indexCases(), "archive origin, bad blocks, erases and ring rollover");
static_assert(addEnergy(INT32_MAX, 1) == INT32_MAX && addEnergy(INT32_MIN, -1) == INT32_MIN &&
    addEnergy(15, -20) == -5, "signed saturation");

struct SimNand {
    Sector bytes[3][2]{};
    bool written[3][2]{}, hiddenAttempt[3][2]{};
    uint16_t retired = 0;
    uint8_t erased = 0, eraseFailure = invalidBlock, programFailure = invalidBlock;
    bool retireBlocked = false, transportDown = false, cut = false, invisibleCut = false;

    // Devuelve el estado de block/sector y copia data solo si hay bytes visibles.
    constexpr SectorRead read(uint8_t block, uint8_t sector, Sector& data) const {
        if (transportDown) return SectorRead::unavailable;
        if (block >= 3 || sector >= 2 || !written[block][sector]) return SectorRead::empty;
        for (size_t i = 0; i < sectorSize; ++i) data[i] = bytes[block][sector][i];
        return SectorRead::data;
    }

    // Simula el borrado de block y elimina los intentos aunque parecieran vacios.
    constexpr NandWrite erase(uint8_t block) {
        if (block >= 3 || block == eraseFailure || (retired & (1U << block))) return NandWrite::badBlock;
        erased |= 1U << block;
        for (uint8_t i = 0; i < 2; ++i) written[block][i] = hiddenAttempt[block][i] = false;
        return NandWrite::success;
    }

    // Programa data en block/sector, o simula un intento incierto que puede dejar todo en FF.
    constexpr NandWrite program(uint8_t block, uint8_t sector, const Sector& data) {
        if (block >= 3 || sector >= 2 || written[block][sector] || hiddenAttempt[block][sector] ||
            !(erased & (1U << block)) || block == programFailure || (retired & (1U << block)))
            return NandWrite::badBlock;
        if (cut && invisibleCut) hiddenAttempt[block][sector] = true;
        else {
            written[block][sector] = true;
            for (size_t i = 0; i < sectorSize; ++i) bytes[block][sector][i] = data[i];
            if (cut) bytes[block][sector][15] ^= 0x80;
        }
        return cut ? NandWrite::uncertain : NandWrite::success;
    }

    // Retira block del mapa persistido, salvo si se simula un fallo de NVS.
    constexpr bool retire(uint8_t block) {
        if (retireBlocked) return false;
        retired |= 1U << block;
        return true;
    }
};

// Interrumpe un reset a mitad de escritura y comprueba que nunca se reprograme su sector; invisible simula FF.
constexpr bool powerCutCases(bool invisible) {
    SimNand nand;
    Sector scratch{};
    CheckpointRing ring, rebooted;
    Checkpoint sample, latest;
    sample.epoch = epoch;
    sample.timestampUtc = start;
    sample.totals.device[0] = 75;
    sample.totals.user[0] = 25;
    if (!ring.mount(nand, scratch, epoch, 7, 0) || ring.latest(latest) ||
        ring.append(nand, scratch, sample) != SaveResult::saved) return false;
    nand.cut = true;
    nand.invisibleCut = invisible;
    if (ring.saveUserReset(nand, scratch, sample, UserGroup::active, start + 15) != SaveResult::needsRecovery ||
        ring.latest(latest) || ring.append(nand, scratch, sample) != SaveResult::notMounted) return false;
    nand.cut = false;
    if (!rebooted.mount(nand, scratch, epoch, 7, nand.retired) || !rebooted.latest(latest) ||
        latest.totals.user[0] != 25 || latest.sequence != 0 ||
        rebooted.saveUserReset(nand, scratch, sample, UserGroup::active, start + 17) != SaveResult::saved ||
        !(nand.erased & 2) || !rebooted.latest(latest)) return false;
    return latest.totals.device[0] == 75 && !latest.totals.user[0] && latest.lastUserResetUtc[0] == start + 17;
}

// Comprueba el retiro y que el ultimo checkpoint no se borre al quedarse sin bloques; sin parametros.
constexpr bool retirementCases() {
    SimNand nand;
    Sector scratch{};
    CheckpointRing ring;
    Checkpoint sample, latest;
    sample.epoch = epoch;
    sample.timestampUtc = start;
    if (!ring.mount(nand, scratch, epoch, 7, 0) || ring.append(nand, scratch, sample) != SaveResult::saved)
        return false;
    nand.programFailure = 0;
    nand.retireBlocked = true;
    if (ring.append(nand, scratch, sample) != SaveResult::needsRecovery || nand.retired ||
        ring.mount(nand, scratch, epoch, 7, 0)) return false;
    nand.retireBlocked = false;
    nand.eraseFailure = 1;
    if (!ring.mount(nand, scratch, epoch, 7, 0) || nand.retired != 1 || !ring.latest(latest) ||
        ring.append(nand, scratch, sample) != SaveResult::saved || nand.retired != 3) return false;
    if (!ring.mount(nand, scratch, epoch, 7, nand.retired) ||
        ring.append(nand, scratch, sample) != SaveResult::noWritableBlock || !ring.latest(latest)) return false;
    nand.transportDown = true;
    return !ring.mount(nand, scratch, epoch, 7, nand.retired) && !ring.latest(latest);
}

// Simula varias vueltas y comprueba que un bloque que no tiene checkpoint nuevo se reutiliza; sin parametros.
constexpr bool wrapCases() {
    SimNand nand;
    Sector scratch{};
    CheckpointRing ring;
    Checkpoint sample, latest;
    sample.epoch = epoch;
    sample.timestampUtc = start;
    for (uint8_t i = 0; i < 6; ++i) {
        if (!ring.mount(nand, scratch, epoch, 7, nand.retired) ||
            ring.append(nand, scratch, sample) != SaveResult::saved || !ring.latest(latest) ||
            latest.sequence != i || !nand.written[i % 3][0]) return false;
        ++sample.timestampUtc;
    }
    return nand.erased == 7 && !nand.retired;
}

// Solo archiva fronteras existentes, y cierra el tramo en el siguiente limite; sin parametros.
constexpr bool batchCases() {
    ArchiveBatch batch;
    Sector sector{};
    Checkpoint sample;
    sample.epoch = epoch;
    sample.timestampUtc = start + secondsPerHour + 1;
    if (!batch.begin(start, epoch) || batch.addHour(sample)) return false;
    sample.timestampUtc = start + 2 * secondsPerHour;
    sample.totals.device[0] = 100;
    if (!batch.addHour(sample) || batch.addHour(sample) || batch.encodeClosed(sector, start + halfDay - 1)) return false;
    sample.timestampUtc = start + halfDay;
    sample.totals.device[0] = 120;
    Totals result;
    return batch.addHour(sample) && batch.encodeClosed(sector, start + halfDay) &&
        !readHour(sector, epoch, start + secondsPerHour, result) &&
        readHour(sector, epoch, start + 2 * secondsPerHour, result) && result.device[0] == 100 &&
        readHour(sector, epoch, start + halfDay, result) && result.device[0] == 120;
}
static_assert(powerCutCases(false) && powerCutCases(true), "torn reset and safe continuation");
static_assert(retirementCases(), "durable retirement, safe last good checkpoint and unavailable NAND");
static_assert(wrapCases(), "reboot and ring wrap");
static_assert(batchCases(), "archive consolidation and missing hours");

// Un CRC fallido en el medio no debe cortar el remontaje ni impedir leer el sector siguiente; sin parametros.
constexpr bool archiveRecoveryCases() {
    SimNand nand;
    Sector scratch{};
    Totals hours[hoursPerSector]{}, output;
    ArchiveHeader hdr{start, {}, epoch, 1};
    ArchiveReader reader;
    hours[0].device[0] = 50;
    if (nand.erase(0) != NandWrite::success || nand.erase(1) != NandWrite::success ||
        !encodeArchive(scratch, hdr, hours) || nand.program(0, 0, scratch) != NandWrite::success) return false;
    hdr.startUtc += halfDay;
    if (!encodeArchive(scratch, hdr, hours) || nand.program(0, 1, scratch) != NandWrite::success) return false;
    nand.bytes[0][1][400] = 1;
    hdr.startUtc += halfDay;
    hours[0].device[0] = 100;
    if (!encodeArchive(scratch, hdr, hours) || nand.program(1, 0, scratch) != NandWrite::success) return false;
    nand.retired = 1; // Retirado para escribir; se conserva para consultas.
    if (!reader.mount(nand, scratch, epoch, start, 3) ||
        reader.hour(nand, scratch, start + secondsPerHour, output) != HourRead::available ||
        output.device[0] != 50 ||
        reader.hour(nand, scratch, start + halfDay + secondsPerHour, output) != HourRead::missing) return false;
    return reader.hour(nand, scratch, start + 2 * halfDay + secondsPerHour, output) == HourRead::available &&
        output.device[0] == 100;
}

// Aplica solo diferencias confiables de Historico y evita reemplazar por un valor redondeado; sin parametros.
constexpr bool historyRecoveryCases() {
    Checkpoint saved;
    saved.epoch = epoch;
    saved.timestampUtc = start;
    saved.totals.device[0] = 107;
    saved.totals.user[0] = 13;
    saved.totals.device[1] = 90;
    saved.totals.device[3] = 40;
    HistoryEnergyPoint anchor{{110, 90, 0, 40, 0}, start, epoch, 0x0B};
    HistoryEnergyPoint recent{{120, 80, 0, 30, 100}, start + 10, epoch + 1, 0x1B};
    if (mergeHistoryDelta(saved, anchor, recent)) return false;
    recent.epoch = epoch;
    --anchor.timestampUtc;
    if (mergeHistoryDelta(saved, anchor, recent)) return false;
    ++anchor.timestampUtc;
    if (mergeHistoryDelta(saved, anchor, recent) != 9 || saved.totals.device[0] != 117 ||
        saved.totals.user[0] != 23 || saved.totals.device[1] != 90 || saved.totals.device[3] != 30 ||
        saved.totals.device[4] || saved.timestampUtc != recent.timestampUtc) return false;
    return !mergeHistoryDelta(saved, anchor, recent);
}
static_assert(archiveRecoveryCases(), "retired archive is still readable and a bad sector is a gap");
static_assert(historyRecoveryCases(), "conservative and repeat-safe history recovery");

// Comprueba el provisional primero y cuando un anio anterior ya se puede guardar; sin parametros.
constexpr bool exportCases() {
    ExportPlan plan;
    const uint32_t localOffset = 3 * secondsPerHour, from = start + localOffset, to = from + 365 * 86400U;
    if (!planExport(from, to, start + 4 * halfDay, true, plan) ||
        plan.count() != 5 || plan.sectorUtc(0) != start + 4 * halfDay ||
        plan.sectorUtc(1) != start || plan.sectorUtc(4) != start + 3 * halfDay || plan.cacheable) return false;
    if (!planExport(from, to, to - localOffset, false, plan) || plan.liveUtc || plan.cacheable) return false;
    return planExport(from, to, to - localOffset + halfDay, false, plan) &&
        plan.cacheable && plan.count() == 731 && plan.sectorUtc(730) == to - localOffset;
}
static_assert(exportCases(), "independent provisional and calendar rollover");
`;

const output = path.join('.pio', 'build', 'consumption-storage-test.cpp');
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, harness);
const compiler = process.env.CXX || path.join(process.env.USERPROFILE,
    '.platformio/packages/toolchain-xtensa-esp32/bin/xtensa-esp32-elf-g++.exe');
execFileSync(compiler, ['-std=c++14', '-fsyntax-only', output], { stdio: 'inherit' });
console.log('PASS: formato de Consumo, CRC, resets, recuperacion e indice circular.');
