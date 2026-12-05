#pragma once

#include "consumption_format.h"

namespace ConsumptionFormat {

struct ArchiveAddress {
	uint8_t block;
	uint8_t sector;
	// Arma la direccion a partir de block y sector; sin block representa un hueco.
	constexpr ArchiveAddress(uint8_t block = invalidBlock, uint8_t sector = 0) : block(block), sector(sector) {}
	// Indica si se encontro un bloque candidato; la lectura todavia requiere CRC y fecha.
	constexpr bool valid() const { return block != invalidBlock; }
};

// Calcula la direccion NAND dentro del bloque: sector va de 0 a 255.
constexpr uint8_t pageInBlock(uint8_t sector) { return sector / 4; }
// Calcula la columna de inicio dentro de la pagina; sector va de 0 a 255.
constexpr uint16_t columnInPage(uint8_t sector) { return (sector % 4) * sectorSize; }

// Mantiene los tramos encontrados en NAND sin renumerar las fechas al retirar un bloque.
class ArchiveIndex {
public:
	// epoch identifica el archivo y originUtc es el primer tramo UTC de doce horas.
	constexpr ArchiveIndex(uint32_t epoch, uint32_t originUtc) : epoch(epoch), originUtc(originUtc) {}

	// Indexa block al verificar un sector; sector es la posicion fisica y header ya paso CRC.
	bool observe(uint8_t block, uint8_t sector, const ArchiveHeader& header)
	{
		if (block >= blockCount || !epoch || !originUtc || header.epoch != epoch || header.startUtc < originUtc ||
			originUtc % secondsPerArchiveSlot || header.startUtc % secondsPerArchiveSlot) return false;
		const uint32_t slot = (header.startUtc - originUtc) / secondsPerArchiveSlot;
		if (slot < sector) return false;
		const uint32_t firstSlot = slot - sector;
		auto& entry = blocks[block];
		if (!entry.present || firstSlot > entry.firstSlot) {
			entry.firstSlot = firstSlot;
			entry.lastSector = sector;
			entry.present = true;
		}
		else if (firstSlot < entry.firstSlot) return false;
		else if (sector > entry.lastSector) entry.lastSector = sector;
		return true;
	}

	// Busca en RAM el sector candidato a guardar la hora que cierra en closingUtc.
	ArchiveAddress findHour(uint32_t closingUtc) const
	{
		if (!originUtc || closingUtc <= originUtc || closingUtc % secondsPerHour) return {};
		const uint32_t slot = (closingUtc - originUtc - 1) / secondsPerArchiveSlot;
		ArchiveAddress result;
		uint32_t newestStart = 0;
		for (uint8_t block = 0; block < blockCount; ++block) {
			const auto& entry = blocks[block];
			if (!entry.present || slot < entry.firstSlot || slot - entry.firstSlot > entry.lastSector ||
				(result.valid() && entry.firstSlot <= newestStart)) continue;
			newestStart = entry.firstSlot;
			result = {block, uint8_t(slot - entry.firstSlot)};
		}
		return result;
	}

	// Quita block del indice solo despues de un borrado exitoso, no al retirarlo de escritura.
	void forgetAfterErase(uint8_t block)
	{
		if (block < blockCount) blocks[block] = {};
	}

private:
	struct BlockRange {
		uint32_t firstSlot = 0;
		uint8_t lastSector = 0;
		bool present = false;
	};
	BlockRange blocks[blockCount] = {};
	uint32_t epoch;
	uint32_t originUtc;
};

// Selecciona el siguiente bloque cuyo bit esta en writable; previous es el ultimo usado o invalidBlock al arrancar.
inline uint8_t nextWritableBlock(uint16_t writable, uint8_t previous = invalidBlock)
{
	const uint8_t start = previous < blockCount ? (previous + 1) % blockCount : 0;
	for (uint8_t i = 0; i < blockCount; ++i) {
		const uint8_t block = (start + i) % blockCount;
		if (writable & (1U << block)) return block;
	}
	return invalidBlock;
}

// Evalua sector durante la recuperacion; expectedEpoch identifica el anillo y latest conserva el ultimo valido.
inline bool selectCheckpoint(const Sector& sector, uint32_t expectedEpoch, Checkpoint& latest)
{
	Checkpoint candidate;
	if (!decodeCheckpoint(sector, expectedEpoch, candidate) ||
		(latest.epoch == expectedEpoch && !isNewerSequence(candidate.sequence, latest.sequence))) return false;
	latest = candidate;
	return true;
}
}
