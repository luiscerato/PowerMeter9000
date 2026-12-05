#include "consumption_nand.h"

using namespace ConsumptionFormat;

namespace {
// Traduce result: failureBit permite retirar solo por un fallo de programa o borrado ya confirmado.
NandWrite writeResult(const NandIoResult& result, uint8_t failureBit)
{
	if (result.success) return NandWrite::success;
	return result.error == NandIoError::nandFailure && !(result.nandStatus & 1U) &&
		(result.nandStatus & failureBit) ? NandWrite::badBlock : NandWrite::uncertain;
}
}

ConsumptionNand::ConsumptionNand(NandPartition& partition, RetireCallback persist, void* context) :
	partition(partition), persist(persist), context(context) {}

bool ConsumptionNand::begin()
{
	NandPartitionInfo info;
	partition.getInfo(info);
	if (!persist || !info.enabled || info.blockCount != blockCount || !info.usableBlockCount) return false;
	if (!completion) completion = xQueueCreateStatic(1, sizeof(NandIoResult), queueData, &queueStorage);
	return completion != nullptr;
}

uint16_t ConsumptionNand::factoryMask() const
{
	uint16_t mask = 0;
	for (uint8_t i = 0; i < blockCount; ++i)
		if (partition.isUsableBlock(i)) mask |= 1U << i;
	return mask;
}

SectorRead ConsumptionNand::read(uint8_t block, uint8_t sector, Sector& data)
{
	const uint32_t readId = readTicket.arm();
	const uint32_t start = millis();
	if (!completion || !partition.submitReadPage(block, pageInBlock(sector), columnInPage(sector),
		data, sectorSize, StoragePriority::low, completion, readId, nullptr, &readTicket)) return SectorRead::unavailable;
	NandIoResult result;
	if (!waitStreamRead(readTicket, readId, completion, result, [start]() { return millis() - start >= 1000U; }) ||
		!result.success || result.transferredBytes != sectorSize) return SectorRead::unavailable;
	// El estado ECC es de pagina. No se descarta un sector vecino cuyos bytes pasan su propio CRC.
	for (const uint8_t byte : data)
		if (byte != UINT8_MAX) return SectorRead::data;
	return result.nandStatus & 0x70U ? SectorRead::unreadable : SectorRead::empty;
}

NandWrite ConsumptionNand::erase(uint8_t block)
{
	if (!completion || !partition.submitEraseBlock(block, StoragePriority::low, completion)) return NandWrite::blocked;
	NandIoResult result;
	return waitResult(result) ? writeResult(result, 0x04) : NandWrite::uncertain;
}

NandWrite ConsumptionNand::program(uint8_t block, uint8_t sector, Sector& data)
{
	if (!completion || !partition.submitProgramSector(block, pageInBlock(sector), sector % 4,
		data, StoragePriority::low, completion)) return NandWrite::blocked;
	NandIoResult result;
	return waitResult(result) ? writeResult(result, 0x08) : NandWrite::uncertain;
}

bool ConsumptionNand::retire(uint8_t block)
{
	return persist && block < blockCount && persist(context, block);
}

bool ConsumptionNand::waitResult(NandIoResult& result)
{
	return xQueueReceive(completion, &result, portMAX_DELAY) == pdPASS;
}

// Compila las operaciones con el adaptador real aun antes de activar la region de Consumo.
namespace ConsumptionFormat {
template bool CheckpointRing::mount<ConsumptionNand>(ConsumptionNand&, Sector&, uint32_t, uint16_t, uint16_t);
template SaveResult CheckpointRing::append<ConsumptionNand>(ConsumptionNand&, Sector&, const Checkpoint&);
template SaveResult CheckpointRing::saveUserReset<ConsumptionNand>(ConsumptionNand&, Sector&, const Checkpoint&,
	UserGroup, uint32_t);
template bool ArchiveReader::mount<ConsumptionNand>(ConsumptionNand&, Sector&, uint32_t, uint32_t, uint16_t);
template HourRead ArchiveReader::hour<ConsumptionNand>(ConsumptionNand&, Sector&, uint32_t, Totals&) const;
}
