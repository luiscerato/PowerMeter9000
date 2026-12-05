#include "consumption_recorder.h"
#include "consumption_recovery.h"

namespace ConsumptionFormat {
namespace {
constexpr uint32_t magic = 0x31534E43U; // CNS1 little-endian.
constexpr uint8_t archiveKind = 1, checkpointKind = 2;
constexpr size_t crcOffset = 28;
constexpr size_t sequenceOffset = headerSize + sampleSize;

// Escribe value de 32 bits en los cuatro bytes de out, en orden little-endian.
void writeUint32(uint8_t* out, uint32_t value)
{
	for (uint8_t i = 0; i < 4; ++i) out[i] = uint8_t(value >> (8U * i));
}

// Lee un entero little-endian de los cuatro bytes que empiezan en data.
uint32_t readUint32(const uint8_t* data)
{
	return uint32_t(data[0]) | (uint32_t(data[1]) << 8) | (uint32_t(data[2]) << 16) | (uint32_t(data[3]) << 24);
}

// Convierte los bits de value a un int32 sin conversiones fuera de rango.
int32_t readSigned(uint32_t value)
{
	return value <= INT32_MAX ? int32_t(value) : -1 - int32_t(UINT32_MAX - value);
}

// Calcula el CRC IEEE de sector tratando los cuatro bytes del CRC como cero.
uint32_t sectorCrc(const Sector& sector)
{
	uint32_t crc = UINT32_MAX;
	for (size_t i = 0; i < sectorSize; ++i) {
		crc ^= i < crcOffset || i >= crcOffset + 4 ? sector[i] : 0;
		for (uint8_t bit = 0; bit < 8; ++bit)
			crc = (crc >> 1) ^ ((crc & 1U) ? 0xEDB88320U : 0U);
	}
	return ~crc;
}

// Escribe los diez contadores de totals en el registro de 40 bytes out.
void writeTotals(uint8_t* out, const Totals& totals)
{
	for (uint8_t i = 0; i < counterCount; ++i) {
		writeUint32(out + i * 4, uint32_t(totals.device[i]));
		writeUint32(out + (counterCount + i) * 4, uint32_t(totals.user[i]));
	}
}

// Decodifica el registro de 40 bytes data en totals, conservando sus signos.
void readTotals(const uint8_t* data, Totals& totals)
{
	for (uint8_t i = 0; i < counterCount; ++i) {
		totals.device[i] = readSigned(readUint32(data + i * 4));
		totals.user[i] = readSigned(readUint32(data + (counterCount + i) * 4));
	}
}

// Prepara out con la cabecera comun; kind selecciona el formato y header contiene los campos.
void writeHeader(Sector& out, uint8_t kind, const ArchiveHeader& header)
{
	for (auto& byte : out) byte = 0;
	writeUint32(out, magic);
	out[4] = formatVersion;
	out[5] = kind;
	out[6] = uint8_t(header.validHours);
	out[7] = uint8_t(header.validHours >> 8);
	writeUint32(out + 8, header.startUtc);
	for (uint8_t i = 0; i < 3; ++i) writeUint32(out + 12 + i * 4, header.lastUserResetUtc[i]);
	writeUint32(out + 24, header.epoch);
}

// Lee la cabecera de sector si coinciden kind, expectedEpoch y el CRC; header recibe los campos.
bool readHeader(const Sector& sector, uint8_t kind, uint32_t expectedEpoch, ArchiveHeader& header)
{
	if (!expectedEpoch || readUint32(sector) != magic || sector[4] != formatVersion || sector[5] != kind ||
		readUint32(sector + 24) != expectedEpoch || readUint32(sector + crcOffset) != sectorCrc(sector)) return false;
	header.startUtc = readUint32(sector + 8);
	header.validHours = uint16_t(sector[6]) | (uint16_t(sector[7]) << 8);
	for (uint8_t i = 0; i < 3; ++i) header.lastUserResetUtc[i] = readUint32(sector + 12 + i * 4);
	header.epoch = expectedEpoch;
	return true;
}

// Comprueba que las fechas del header sean compatibles con el formato archive o rapido.
bool validDates(const ArchiveHeader& header, bool archive)
{
	if (!header.epoch || !header.startUtc) return false;
	if (archive && (header.startUtc % secondsPerArchiveSlot || header.startUtc > UINT32_MAX - secondsPerArchiveSlot))
		return false;
	const uint32_t endUtc = header.startUtc + (archive ? secondsPerArchiveSlot : 0);
	for (const uint32_t reset : header.lastUserResetUtc)
		if (reset > endUtc) return false;
	return true;
}
}

bool encodeArchive(Sector& out, const ArchiveHeader& header, const Totals (&hours)[hoursPerSector])
{
	if (!validDates(header, true) || (header.validHours & ~allHours)) return false;
	writeHeader(out, archiveKind, header);
	for (uint8_t i = 0; i < hoursPerSector; ++i)
		if (header.validHours & (1U << i)) writeTotals(out + headerSize + i * sampleSize, hours[i]);
	writeUint32(out + crcOffset, sectorCrc(out));
	return true;
}

bool decodeArchiveHeader(const Sector& sector, uint32_t expectedEpoch, ArchiveHeader& header)
{
	ArchiveHeader parsed;
	if (!readHeader(sector, archiveKind, expectedEpoch, parsed) || !validDates(parsed, true) ||
		(parsed.validHours & ~allHours)) return false;
	header = parsed;
	return true;
}

bool readHour(const Sector& sector, uint32_t expectedEpoch, uint32_t closingUtc, Totals& totals)
{
	ArchiveHeader header;
	if (!decodeArchiveHeader(sector, expectedEpoch, header) || closingUtc <= header.startUtc) return false;
	const uint32_t elapsed = closingUtc - header.startUtc;
	if (elapsed > secondsPerArchiveSlot || elapsed % secondsPerHour) return false;
	const uint8_t hour = elapsed / secondsPerHour - 1;
	if (!(header.validHours & (1U << hour))) return false;
	readTotals(sector + headerSize + hour * sampleSize, totals);
	return true;
}

bool encodeCheckpoint(Sector& out, const Checkpoint& checkpoint)
{
	ArchiveHeader header;
	header.startUtc = checkpoint.timestampUtc;
	header.epoch = checkpoint.epoch;
	for (uint8_t i = 0; i < 3; ++i) header.lastUserResetUtc[i] = checkpoint.lastUserResetUtc[i];
	if (!validDates(header, false)) return false;
	writeHeader(out, checkpointKind, header);
	writeTotals(out + headerSize, checkpoint.totals);
	writeUint32(out + sequenceOffset, checkpoint.sequence);
	writeUint32(out + crcOffset, sectorCrc(out));
	return true;
}

bool decodeCheckpoint(const Sector& sector, uint32_t expectedEpoch, Checkpoint& checkpoint)
{
	ArchiveHeader header;
	if (!readHeader(sector, checkpointKind, expectedEpoch, header) || header.validHours || !validDates(header, false))
		return false;
	checkpoint.timestampUtc = header.startUtc;
	for (uint8_t i = 0; i < 3; ++i) checkpoint.lastUserResetUtc[i] = header.lastUserResetUtc[i];
	checkpoint.epoch = header.epoch;
	checkpoint.sequence = readUint32(sector + sequenceOffset);
	readTotals(sector + headerSize, checkpoint.totals);
	return true;
}
}
