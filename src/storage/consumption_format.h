#pragma once

#include <stddef.h>
#include <stdint.h>

namespace ConsumptionFormat {
constexpr uint8_t formatVersion = 1;
constexpr size_t sectorSize = 512;
constexpr size_t headerSize = 32;
constexpr uint8_t hoursPerSector = 12;
constexpr uint8_t counterCount = 5;
constexpr uint8_t blockCount = 16;
constexpr uint16_t sectorsPerBlock = 256;
constexpr uint32_t secondsPerHour = 3600;
constexpr uint32_t secondsPerArchiveSlot = hoursPerSector * secondsPerHour;
constexpr uint16_t allHours = (1U << hoursPerSector) - 1;
constexpr uint8_t invalidBlock = UINT8_MAX;
constexpr size_t sampleSize = 2 * counterCount * sizeof(int32_t);
static_assert(headerSize + hoursPerSector * sampleSize == sectorSize, "Invalid archive layout");

enum class UserGroup : uint8_t { active, reactive, apparent };

// Orden de cada conjunto: activa R/S/T en Wh, reactiva total en varh y aparente total en VAh.
struct Totals {
	int32_t device[counterCount] = {};
	int32_t user[counterCount] = {};
};

struct ArchiveHeader {
	uint32_t startUtc = 0;
	uint32_t lastUserResetUtc[3] = {};
	uint32_t epoch = 0;
	uint16_t validHours = 0;
};

struct Checkpoint {
	Totals totals;
	uint32_t timestampUtc = 0;
	uint32_t lastUserResetUtc[3] = {};
	uint32_t epoch = 0;
	uint32_t sequence = 0;
};

using Sector = uint8_t[sectorSize];

// Limita la suma de counter y delta al rango de un totalizador de 32 bits.
constexpr int32_t addEnergy(int32_t counter, int32_t delta)
{
	return delta > 0 && counter > INT32_MAX - delta ? INT32_MAX :
		delta < 0 && counter < INT32_MIN - delta ? INT32_MIN : counter + delta;
}

// Prepara el reset de group en checkpoint, fechado en nowUtc, sin cambiar el totalizador del equipo.
inline bool resetUser(Checkpoint& checkpoint, UserGroup group, uint32_t nowUtc)
{
	const uint8_t index = uint8_t(group);
	if (index > 2 || !nowUtc || nowUtc < checkpoint.timestampUtc) return false;
	const uint8_t first = index ? index + 2 : 0;
	const uint8_t end = index ? first + 1 : 3;
	for (uint8_t i = first; i < end; ++i) checkpoint.totals.user[i] = 0;
	checkpoint.lastUserResetUtc[index] = nowUtc;
	checkpoint.timestampUtc = nowUtc;
	return true;
}

// Serializa header y las doce muestras hours al sector de archivo out.
bool encodeArchive(Sector& out, const ArchiveHeader& header, const Totals (&hours)[hoursPerSector]);
// Verifica el CRC y devuelve la cabecera de sector en header; expectedEpoch identifica el archivo activo.
bool decodeArchiveHeader(const Sector& sector, uint32_t expectedEpoch, ArchiveHeader& header);
// Lee la frontera exacta closingUtc de sector; expectedEpoch evita mezclar formatos y totals recibe la muestra valida.
bool readHour(const Sector& sector, uint32_t expectedEpoch, uint32_t closingUtc, Totals& totals);

// Guarda los contadores y la identidad de checkpoint en el sector rapido out.
bool encodeCheckpoint(Sector& out, const Checkpoint& checkpoint);
// Lee un checkpoint completo de sector, solo si coincide con expectedEpoch.
bool decodeCheckpoint(const Sector& sector, uint32_t expectedEpoch, Checkpoint& checkpoint);
// Compara dos secuencias consecutivas de la misma epoca, incluso cuando el contador pasa por cero.
constexpr bool isNewerSequence(uint32_t candidate, uint32_t current)
{
	return candidate != current && candidate - current < 0x80000000U;
}
}
