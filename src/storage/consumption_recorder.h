#pragma once

#include "consumption_index.h"

namespace ConsumptionFormat {

enum class SectorRead : uint8_t { data, empty, unreadable, unavailable };
enum class NandWrite : uint8_t { success, blocked, badBlock, uncertain };
enum class SaveResult : uint8_t { saved, notMounted, invalidSample, noWritableBlock, busy, needsRecovery };

// Anillo rapido. Io lee sectores, borra bloques, programa sectores y persiste retiros.
class CheckpointRing {
public:
	// Habilita epoch despues de borrar toda la region reservada; writable incluye solo bloques sanos.
	void mountEmpty(uint32_t epoch, uint16_t writable)
	{
		*this = CheckpointRing{};
		this->epoch = epoch;
		this->writable = writable;
		mounted = epoch && writable;
	}

	// Remonta epoch con el mapa factoryUsable y retired. io presta NAND y scratch recibe un sector temporal.
	template<class Io>
	bool mount(Io& io, Sector& scratch, uint32_t epoch, uint16_t factoryUsable, uint16_t retired)
	{
		mounted = false;
		if (!epoch || !factoryUsable) return false;
		for (uint8_t block = 0; block < blockCount; ++block) {
			if (!(pendingRetires & (1U << block))) continue;
			if (!retire(io, block)) return false;
			retired |= 1U << block;
		}
		Checkpoint found;
		uint8_t foundBlock = invalidBlock;
		bool occupied = false;
		for (uint8_t block = 0; block < blockCount; ++block) {
			if (!(factoryUsable & (1U << block))) continue;
			for (uint16_t sector = 0; sector < sectorsPerBlock; ++sector) {
				const auto result = io.read(block, uint8_t(sector), scratch);
				if (result == SectorRead::unavailable) return false;
				if (result != SectorRead::empty) occupied = true;
				if (result == SectorRead::data && selectCheckpoint(scratch, epoch, found))
					foundBlock = block;
			}
		}
		// Una region no vacia sin checkpoint verificable no se debe volver a inicializar sola.
		if (occupied && foundBlock == invalidBlock) return false;
		this->epoch = epoch;
		writable = factoryUsable & ~retired;
		saved = found;
		savedBlock = foundBlock;
		writeBlock = foundBlock;
		// Un intento cortado puede parecer borrado. Solo se reanuda en un bloque borrado de nuevo.
		writeSector = sectorsPerBlock;
		mounted = true;
		return true;
	}

	// Devuelve en checkpoint el ultimo valor verificado; no devuelve datos tras un fallo de remonte.
	bool latest(Checkpoint& checkpoint) const
	{
		if (!mounted || savedBlock == invalidBlock) return false;
		checkpoint = saved;
		return true;
	}

	// Guarda sample mediante io y verifica lo almacenado con scratch antes de publicarlo.
	template<class Io>
	SaveResult append(Io& io, Sector& scratch, const Checkpoint& sample)
	{
		if (!mounted) return SaveResult::notMounted;
		if (sample.epoch != epoch || (savedBlock != invalidBlock && sample.timestampUtc < saved.timestampUtc))
			return SaveResult::invalidSample;
		Checkpoint next = sample;
		next.sequence = savedBlock == invalidBlock ? 0 : saved.sequence + 1;
		if (!encodeCheckpoint(scratch, next)) return SaveResult::invalidSample;
		for (uint8_t attempts = 0; attempts < blockCount; ++attempts) {
			if (writeSector == sectorsPerBlock) {
				const uint8_t candidate = nextWritableBlock(writable, writeBlock);
				if (candidate == invalidBlock || candidate == savedBlock) return SaveResult::noWritableBlock;
				const auto erased = io.erase(candidate);
				if (erased == NandWrite::blocked) return SaveResult::busy;
				if (erased == NandWrite::uncertain) return invalidate();
				writeBlock = candidate;
				if (erased == NandWrite::badBlock) {
					if (!retire(io, candidate)) return invalidate();
					continue;
				}
				writeSector = 0;
			}
			const auto written = io.program(writeBlock, uint8_t(writeSector), scratch);
			if (written == NandWrite::blocked) return SaveResult::busy;
			if (written == NandWrite::uncertain) return invalidate();
			if (written == NandWrite::badBlock) {
				writeSector = sectorsPerBlock;
				// P-FAIL no prueba que el sector sea ilegible: puede reaparecer al remontar.
				retire(io, writeBlock);
				return invalidate();
			}
			Checkpoint verified;
			if (io.read(writeBlock, uint8_t(writeSector), scratch) != SectorRead::data ||
				!decodeCheckpoint(scratch, epoch, verified) || !matches(next, verified)) return invalidate();
			saved = verified;
			savedBlock = writeBlock;
			++writeSector;
			return SaveResult::saved;
		}
		return SaveResult::noWritableBlock;
	}

	// Guarda el reset de group en nowUtc usando una muestra current; solo publica el resultado verificado.
	template<class Io>
	SaveResult saveUserReset(Io& io, Sector& scratch, const Checkpoint& current, UserGroup group, uint32_t nowUtc)
	{
		Checkpoint next = current;
		if (!resetUser(next, group, nowUtc)) return SaveResult::invalidSample;
		return append(io, scratch, next);
	}

private:
	Checkpoint saved;
	uint32_t epoch = 0;
	uint16_t writable = 0;
	uint16_t pendingRetires = 0;
	uint16_t writeSector = sectorsPerBlock;
	uint8_t savedBlock = invalidBlock;
	uint8_t writeBlock = invalidBlock;
	bool mounted = false;

	// Obliga a remontar antes de escribir despues de un intento incierto; sin parametros.
	SaveResult invalidate()
	{
		mounted = false;
		return SaveResult::needsRecovery;
	}

	// Persiste el retiro de block usando io antes de permitir mas escrituras.
	template<class Io>
	bool retire(Io& io, uint8_t block)
	{
		writable &= ~(1U << block);
		if (io.retire(block)) {
			pendingRetires &= ~(1U << block);
			return true;
		}
		pendingRetires |= 1U << block;
		return false;
	}

	// Compara todos los campos persistidos de expected y actual, ademas del CRC validado.
	static bool matches(const Checkpoint& expected, const Checkpoint& actual)
	{
		if (expected.epoch != actual.epoch || expected.sequence != actual.sequence ||
			expected.timestampUtc != actual.timestampUtc) return false;
		for (uint8_t i = 0; i < 3; ++i)
			if (expected.lastUserResetUtc[i] != actual.lastUserResetUtc[i]) return false;
		for (uint8_t i = 0; i < counterCount; ++i)
			if (expected.totals.device[i] != actual.totals.device[i] || expected.totals.user[i] != actual.totals.user[i])
				return false;
		return true;
	}
};

// Agrupa las fronteras horarias confirmadas de un solo tramo de doce horas.
class ArchiveBatch {
public:
	// Abre un tramo en startUtc de la instancia epoch; ambos deben ser no nulos.
	bool begin(uint32_t startUtc, uint32_t epoch)
	{
		if (!epoch || !startUtc || startUtc % secondsPerArchiveSlot || startUtc > UINT32_MAX - secondsPerArchiveSlot)
			return false;
		header = {};
		header.startUtc = startUtc;
		header.epoch = epoch;
		return true;
	}

	// Agrega el checkpoint de una frontera, sin copiar su valor a horas faltantes.
	bool addHour(const Checkpoint& checkpoint)
	{
		if (!header.epoch || checkpoint.epoch != header.epoch || checkpoint.timestampUtc <= header.startUtc) return false;
		const uint32_t elapsed = checkpoint.timestampUtc - header.startUtc;
		if (elapsed > secondsPerArchiveSlot || elapsed % secondsPerHour) return false;
		const uint8_t hour = elapsed / secondsPerHour - 1;
		if (header.validHours & (1U << hour)) return false;
		for (const uint32_t reset : checkpoint.lastUserResetUtc)
			if (reset > checkpoint.timestampUtc) return false;
		for (uint8_t i = 0; i < 3; ++i)
			if (checkpoint.lastUserResetUtc[i] > header.lastUserResetUtc[i])
				header.lastUserResetUtc[i] = checkpoint.lastUserResetUtc[i];
		hours[hour] = checkpoint.totals;
		header.validHours |= 1U << hour;
		return true;
	}

	// Genera el sector out cuando nowUtc permite cerrar el tramo; las horas ausentes siguen sin validar.
	bool encodeClosed(Sector& out, uint32_t nowUtc) const
	{
		return header.validHours && nowUtc >= header.startUtc + secondsPerArchiveSlot && encodeArchive(out, header, hours);
	}

	// Serializa en out el tramo aun abierto con el mismo mapa de horas validas.
	bool encodeLive(Sector& out) const { return header.epoch && encodeArchive(out, header, hours); }

private:
	ArchiveHeader header;
	Totals hours[hoursPerSector] = {};
};

enum class HourRead : uint8_t { available, missing, unavailable };

// Permite recuperar horas del archivo sin recorrer NAND en cada consulta.
class ArchiveReader {
public:
	// Reconstruye el indice para epoch y originUtc. factoryUsable incluye los bloques retirados que aun se pueden leer.
	template<class Io>
	bool mount(Io& io, Sector& scratch, uint32_t epoch, uint32_t originUtc, uint16_t factoryUsable)
	{
		ready = false;
		if (!epoch || !originUtc || originUtc % secondsPerArchiveSlot || !factoryUsable) return false;
		index = ArchiveIndex(epoch, originUtc);
		for (uint8_t block = 0; block < blockCount; ++block) {
			if (!(factoryUsable & (1U << block))) continue;
			for (uint16_t sector = 0; sector < sectorsPerBlock; ++sector) {
				const auto status = io.read(block, uint8_t(sector), scratch);
				if (status == SectorRead::unavailable) return false;
				ArchiveHeader header;
				if (status == SectorRead::data && decodeArchiveHeader(scratch, epoch, header))
					index.observe(block, uint8_t(sector), header);
			}
		}
		this->epoch = epoch;
		ready = true;
		return true;
	}

	// Lee la frontera exacta closingUtc mediante io y scratch; totals solo cambia si encontro datos validos.
	template<class Io>
	HourRead hour(Io& io, Sector& scratch, uint32_t closingUtc, Totals& totals) const
	{
		if (!ready) return HourRead::unavailable;
		const auto address = index.findHour(closingUtc);
		if (!address.valid()) return HourRead::missing;
		const auto status = io.read(address.block, address.sector, scratch);
		if (status == SectorRead::unavailable) return HourRead::unavailable;
		return status == SectorRead::data && readHour(scratch, epoch, closingUtc, totals) ?
			HourRead::available : HourRead::missing;
	}

private:
	ArchiveIndex index{0, 0};
	uint32_t epoch = 0;
	bool ready = false;
};
}
