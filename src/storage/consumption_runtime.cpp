#include "consumption_runtime.h"
#include "consumption_nand.h"
#include "recording_pause.h"
#include "storage_manager.h"
#include <Preferences.h>
#include <esp_system.h>

using namespace ConsumptionFormat;

namespace {
constexpr uint32_t runtimeVersion = 1;
constexpr uint32_t protoYear2024 = 1704067200;
struct Config {
	uint32_t version = runtimeVersion;
	uint32_t epoch = 0;
	uint32_t origin = 0;
	uint32_t closed = 0;
	uint32_t nextUtc = 0;
	uint16_t fastRetired = 0;
	uint16_t archiveRetired = 0;
	uint16_t archiveSector = sectorsPerBlock;
	uint8_t archiveBlock = invalidBlock;
	uint8_t pending = 0;
	uint8_t formatted = 0;
	uint8_t reserved[3] = {};
};
struct Input {
	Totals meter;
	uint32_t minute = 0;
};

class Runtime final : public ConsumptionSource {
public:
	// Inicia la tarea cuando hay reloj y una muestra real; conserva origin con el tramo de arranque.
	void poll(StorageManager& storage, uint32_t utc, const Totals& meter)
	{
		if (utc < protoYear2024 || isRecordingPaused() || !storage.isReady() || !storage.consumptionPartition(false).isEnabled()) return;
		const uint32_t minute = utc - utc % 60;
		if (minute == offered) return;
		if (!inputs) {
			inputs = xQueueCreateStatic(1, sizeof(Input), inputData, &inputStorage);
			ioLock = xSemaphoreCreateMutexStatic(&lockStorage);
		}
		if (!worker && xTaskCreate(taskEntry, "consumption", 4096, &storage, 1, &worker) != pdPASS) return;
		Input input;
		input.meter = meter;
		input.minute = minute;
		xQueueOverwrite(inputs, &input);
		offered = minute;
	}

	// Copia la instantanea validada en out y agrega la hora actual sin tocar NAND.
	bool snapshot(ConsumptionStatus& out) override
	{
		portENTER_CRITICAL(&statusLock);
		out = published;
		portEXIT_CRITICAL(&statusLock);
		const time_t now = time(nullptr);
		if (now >= protoYear2024) out.nowUtc = uint32_t(now);
		return out.epoch && out.nowUtc;
	}

	// Toma acceso exclusivo para la descarga de epoch; la tarea de adquisicion no usa este mutex.
	bool beginRead(uint32_t epoch) override
	{
		if (!ioLock || xSemaphoreTake(ioLock, pdMS_TO_TICKS(250)) != pdTRUE) return false;
		if (epoch == config.epoch) return true;
		xSemaphoreGive(ioLock);
		return false;
	}

	// Devuelve el sector cerrado o provisional de utc. Una falla de transporte no se vuelve un hueco.
	SectorRead read(uint32_t utc, bool provisional, Sector& raw) override
	{
		if (provisional) {
			return utc == batchUtc && batch.encodeLive(raw) ? SectorRead::data : SectorRead::empty;
		}
		const auto address = archiveIndex.findHour(utc + secondsPerHour);
		if (!address.valid()) return SectorRead::empty;
		return archive->read(address.block, address.sector, raw);
	}

	// Devuelve el acceso reservado para una descarga; sin parametros.
	void endRead() override { xSemaphoreGive(ioLock); }

private:
	Config config;
	ArchiveIndex archiveIndex{0, 0};
	ArchiveBatch batch;
	CheckpointRing ring;
	Checkpoint current;
	Totals previous;
	Sector scratch{};
	uint32_t batchUtc = 0, offered = 0;
	ConsumptionNand* archive = nullptr;
	TaskHandle_t worker = nullptr;
	QueueHandle_t inputs = nullptr;
	SemaphoreHandle_t ioLock = nullptr;
	StaticQueue_t inputStorage;
	uint8_t inputData[sizeof(Input)] = {};
	StaticSemaphore_t lockStorage;
	portMUX_TYPE statusLock = portMUX_INITIALIZER_UNLOCKED;
	ConsumptionStatus published;

	// Persiste config atomica del anillo, incluidos retiros y cursor de archivo; sin parametros.
	bool saveConfig()
	{
		Preferences prefs;
		return prefs.begin("consumption", false) && prefs.putBytes("config", &config, sizeof(config)) == sizeof(config);
	}

	// Asigna por unica vez la instancia; utc fija el origen cronologico del archivo.
	bool loadConfig(uint32_t utc)
	{
		{
			Preferences prefs;
			if (prefs.begin("consumption", true)) {
				const size_t size = prefs.getBytesLength("config");
				if (size) return size == sizeof(config) && prefs.getBytes("config", &config, size) == size &&
					config.version == runtimeVersion && config.epoch && config.origin % secondsPerArchiveSlot == 0 &&
					config.archiveSector <= sectorsPerBlock &&
					(config.archiveBlock < blockCount || config.archiveBlock == invalidBlock);
			}
		}
		config.epoch = esp_random();
		if (!config.epoch) config.epoch = 1;
		config.origin = utc - utc % secondsPerArchiveSlot;
		return saveConfig();
	}

	// Guarda como retirado block de la region rapida; context identifica Runtime.
	static bool retireFast(void* context, uint8_t block)
	{
		auto& self = *static_cast<Runtime*>(context);
		self.config.fastRetired |= 1U << block;
		return self.saveConfig();
	}

	// Guarda como retirado block de la region horaria; context identifica Runtime.
	static bool retireArchive(void* context, uint8_t block)
	{
		auto& self = *static_cast<Runtime*>(context);
		self.config.archiveRetired |= 1U << block;
		return self.saveConfig();
	}

	// Borra solo la region reservada, antes de la primera escritura; retired contiene los bloques omitidos.
	bool eraseNewRegion(ConsumptionNand& nand, uint16_t retired)
	{
		for (uint8_t i = 0; i < blockCount; ++i) {
			if (!(nand.factoryMask() & ~retired & (1U << i))) continue;
			NandWrite result;
			do {
				result = nand.erase(i);
				if (result == NandWrite::blocked) vTaskDelay(pdMS_TO_TICKS(20));
			} while (result == NandWrite::blocked);
			if (result == NandWrite::uncertain || (result == NandWrite::badBlock && !nand.retire(i))) return false;
		}
		return true;
	}

	// Cierra el tramo activo con cursor persistente previo al programa; utc es la siguiente frontera.
	bool closeBatch(uint32_t utc)
	{
		if (!batch.encodeClosed(scratch, utc)) return true;
		const uint16_t writable = archive->factoryMask() & ~config.archiveRetired;
		if (config.archiveSector == sectorsPerBlock || config.nextUtc != batchUtc) {
			const uint8_t block = nextWritableBlock(writable, config.archiveBlock);
			if (block == invalidBlock || block == config.archiveBlock) return false;
			const auto result = archive->erase(block);
			if (result == NandWrite::badBlock) archive->retire(block);
			if (result != NandWrite::success) return false;
			archiveIndex.forgetAfterErase(block);
			config.archiveBlock = block;
			config.archiveSector = 0;
		}
		config.pending = 1;
		config.nextUtc = batchUtc;
		if (!saveConfig()) { config.archiveSector = sectorsPerBlock; return false; }
		const auto address = uint8_t(config.archiveSector);
		const auto result = archive->program(config.archiveBlock, address, scratch);
		if (result == NandWrite::badBlock) archive->retire(config.archiveBlock);
		ArchiveHeader header;
		const bool ok = result == NandWrite::success && archive->read(config.archiveBlock, address, scratch) == SectorRead::data &&
			decodeArchiveHeader(scratch, config.epoch, header) && header.startUtc == batchUtc;
		if (ok) {
			archiveIndex.observe(config.archiveBlock, address, header);
			++config.archiveSector;
			config.closed = batchUtc;
			config.nextUtc = batchUtc + secondsPerArchiveSlot;
		} else config.archiveSector = sectorsPerBlock;
		config.pending = 0;
		saveConfig();
		return ok;
	}

	// Carga las cabeceras recuperables y vuelve a armar el tramo abierto desde checkpoints de frontera.
	void recoverArchive(ConsumptionNand& fast)
	{
		archiveIndex = ArchiveIndex(config.epoch, config.origin);
		// Los bloques archivados se recuperan de sectores validos, incluso si luego se retiraron.
		if (config.closed || config.pending) {
			for (uint8_t block = 0; block < blockCount; ++block) {
				if (!(archive->factoryMask() & (1U << block))) continue;
				for (uint16_t slot = 0; slot < sectorsPerBlock; ++slot) {
					ArchiveHeader header;
					if (archive->read(block, uint8_t(slot), scratch) == SectorRead::data &&
						decodeArchiveHeader(scratch, config.epoch, header))
						archiveIndex.observe(block, uint8_t(slot), header);
				}
			}
		}
		if (config.pending) config.archiveSector = sectorsPerBlock;
		for (uint8_t block = 0; block < blockCount; ++block) {
			if (!(fast.factoryMask() & (1U << block))) continue;
			for (uint16_t slot = 0; slot < sectorsPerBlock; ++slot) {
				Checkpoint checkpoint;
				if (fast.read(block, uint8_t(slot), scratch) == SectorRead::data && decodeCheckpoint(scratch, config.epoch, checkpoint))
					batch.addHour(checkpoint);
			}
		}
	}

	// Toma deltas de la misma sesion del ADE; previous se actualiza solo al confirmar la escritura.
	void accumulate(Checkpoint& next, const Input& input)
	{
		next.timestampUtc = input.minute;
		for (uint8_t i = 0; i < counterCount; ++i) {
			const int32_t before = previous.device[i], after = input.meter.device[i];
			if ((before > 0 && after < INT32_MIN + before) || (before < 0 && after > INT32_MAX + before)) continue;
			const int32_t delta = after - before;
			if (i != 3 && delta < 0) continue;
			next.totals.device[i] = addEnergy(next.totals.device[i], delta);
			next.totals.user[i] = addEnergy(next.totals.user[i], delta);
		}
	}

	// Ejecuta la inicializacion y el guardado fuera de la tarea de medicion; storage conserva las regiones.
	void run(StorageManager& storage)
	{
		Input input;
		if (xQueueReceive(inputs, &input, portMAX_DELAY) != pdPASS) return;
		ConsumptionNand fast(storage.consumptionPartition(false), retireFast, this);
		ConsumptionNand longStore(storage.consumptionPartition(true), retireArchive, this);
		if (!fast.begin() || !longStore.begin() || !loadConfig(input.minute)) return;
		archive = &longStore;
		const bool fresh = !config.formatted;
		if (fresh) {
			if (!eraseNewRegion(fast, config.fastRetired) || !eraseNewRegion(longStore, config.archiveRetired)) return;
			config.formatted = 1;
			if (!saveConfig()) return;
		}
		if (fresh) ring.mountEmpty(config.epoch, fast.factoryMask() & ~config.fastRetired);
		else while (!ring.mount(fast, scratch, config.epoch, fast.factoryMask(), config.fastRetired))
			vTaskDelay(pdMS_TO_TICKS(2000));
		previous = input.meter;
		const bool recovered = ring.latest(current);
		if (!recovered) {
			current.epoch = config.epoch;
			for (uint8_t i = 0; i < counterCount; ++i) current.totals.device[i] = input.meter.device[i];
		}
		batchUtc = input.minute - input.minute % secondsPerArchiveSlot;
		if (recovered && current.timestampUtc <= batchUtc && current.timestampUtc > batchUtc - secondsPerArchiveSlot &&
			batchUtc - secondsPerArchiveSlot >= config.origin &&
			(!config.closed || config.closed < batchUtc - secondsPerArchiveSlot))
			batchUtc -= secondsPerArchiveSlot;
		batch.begin(batchUtc, config.epoch);
		if (recovered || config.closed || config.pending) recoverArchive(fast);
		for (;;) {
			if (!isRecordingPaused() && (!recovered || input.minute >= current.timestampUtc) &&
				xSemaphoreTake(ioLock, pdMS_TO_TICKS(15000)) == pdTRUE) {
				Checkpoint next = current;
				accumulate(next, input);
				const auto result = ring.append(fast, scratch, next);
				if (result == SaveResult::saved && ring.latest(current)) {
					previous = input.meter;
					if (input.minute <= batchUtc + secondsPerArchiveSlot) batch.addHour(current);
					if (input.minute >= batchUtc + secondsPerArchiveSlot && closeBatch(input.minute)) {
						batchUtc = input.minute - input.minute % secondsPerArchiveSlot;
						batch.begin(batchUtc, config.epoch);
					}
					portENTER_CRITICAL(&statusLock);
					published.totals = current;
					published.epoch = config.epoch;
					published.firstUtc = config.origin;
					published.openUtc = batchUtc;
					portEXIT_CRITICAL(&statusLock);
				}
				else if (result == SaveResult::needsRecovery)
					ring.mount(fast, scratch, config.epoch, fast.factoryMask(), config.fastRetired);
				xSemaphoreGive(ioLock);
			}
			xQueueReceive(inputs, &input, portMAX_DELAY);
		}
	}

	// Arranca la unica tarea; parameter apunta al StorageManager de vida estatica.
	static void taskEntry(void* parameter);
};
Runtime runtime;

void Runtime::taskEntry(void* parameter)
{
	runtime.run(*static_cast<StorageManager*>(parameter));
	Serial.println("[consumption] init failed; recording not enabled");
	vTaskDelete(nullptr);
}
}

ConsumptionSource& consumptionSource() { return runtime; }

void consumptionPoll(StorageManager& storage, uint32_t utc, const Totals& meter)
{
	runtime.poll(storage, utc, meter);
}
