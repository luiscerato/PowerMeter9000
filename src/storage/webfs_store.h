#pragma once

#include <Arduino.h>
#include <freertos/queue.h>
#include <freertos/semphr.h>
#include "nand_partition.h"
#include "webfs_format.h"

enum class WebFsBank : uint8_t {
	none,
	a,
	b
};

struct WebFsBankInfo {
	bool valid = false;
	uint32_t sequence = 0;
	uint32_t imageSize = 0;
	uint16_t fileCount = 0;
	uint32_t capacityBytes = 0;
};

struct WebFsInfo {
	bool mounted = false;
	WebFsBank activeBank = WebFsBank::none;
	WebFsBankInfo bankA;
	WebFsBankInfo bankB;
};

struct WebFsFile {
	WebFsBank bank = WebFsBank::none;
	WebFsFormat::FileEntry entry{};
};

enum class WebFsUploadResult : uint8_t {
	none,
	inProgress,
	completed,
	busy,
	invalidImage,
	capacityExceeded,
	nandError,
	verificationFailed,
	cancelled
};

struct WebFsUploadInfo {
	WebFsUploadResult result = WebFsUploadResult::none;
	uint32_t totalBytes = 0;
	uint32_t receivedBytes = 0;
	WebFsBank targetBank = WebFsBank::none;
};

// Monta y consulta las dos imagenes WebFS almacenadas en NAND.
class WebFsStore {
public:
	// Asocia dos bancos NAND ya configurados; bankA y bankB identifican las regiones A/B.
	void configure(NandPartition& bankA, NandPartition& bankB);

	// Lee los commits y monta la imagen valida mas reciente; sin parametros.
	bool begin();

	// Relee ambos commits sin modificar la NAND; sin parametros.
	bool refresh();

	// Indica si existe una imagen WebFS valida; sin parametros.
	bool isMounted() const;

	// Copia el estado de ambos bancos y de la imagen activa; info recibe la instantanea.
	void getInfo(WebFsInfo& info) const;

	// Busca path en el banco activo; file recibe el descriptor y busy distingue una consulta incompleta.
	bool findFile(const char* path, WebFsFile& file, bool& busy);

	// Lee una pagina logica de la imagen seleccionada; bank, pageIndex, data y completionQueue definen la operacion.
	bool readImagePage(WebFsBank bank, uint32_t pageIndex, uint8_t* data, QueueHandle_t completionQueue,
		uint32_t requestId, nandReadTicket* readTicket) const;

	// Devuelve el banco activo para fijar una descarga; sin parametros.
	WebFsBank activeBank() const;

	// Devuelve la capacidad util de una imagen en el banco solicitado; bank identifica A o B.
	uint32_t imageCapacity(WebFsBank bank) const;

	// Devuelve el descriptor de un banco aun si no esta activo; bank identifica A o B.
	bool getBankInfo(WebFsBank bank, WebFsBankInfo& info) const;

	// Reserva el banco A/B indicado y rechaza el formato si hay carga o consulta en curso.
	bool preparePartitionFormat(WebFsBank bank);

	// Remonta o invalida bank segun success y luego libera su reserva.
	void finishPartitionFormat(WebFsBank bank, bool success);

	// Reserva el banco inactivo; totalBytes mide la imagen y page es el buffer prestado hasta finalizar.
	bool beginUpload(uint32_t totalBytes, uint8_t* page);

	// Programa la pagina completa que el cliente dejo en el buffer prestado; sin parametros.
	bool appendUploadPage();

	// Verifica y confirma la imagen escrita al terminar el cuerpo HTTP; sin parametros.
	WebFsUploadResult finishUpload();

	// Cancela la sesion desde su tarea propietaria; no cambia el banco activo.
	void cancelUpload();

	// Invalida el banco activo para volver al otro banco valido; sin parametros.
	bool rollback();

private:
	struct BankState {
		NandPartition* partition = nullptr;
		WebFsFormat::BankCommit commit{};
		WebFsFormat::ImageHeader header{};
		uint16_t usableBlocks = 0;
		uint16_t commitBlock = NandPartition::invalidBlock;
		bool valid = false;
	};

	BankState banks[2];
	WebFsBank mountedBank = WebFsBank::none;
	SemaphoreHandle_t lookupMutex = nullptr;
	StaticSemaphore_t lookupMutexStorage;
	uint8_t* uploadPage = nullptr;
	StaticQueue_t readResultQueueStorage;
	uint8_t readResultQueueData[sizeof(NandIoResult)] = {};
	QueueHandle_t readResultQueue = nullptr;
	StaticQueue_t uploadQueueStorage;
	uint8_t uploadQueueData[sizeof(NandIoResult)] = {};
	QueueHandle_t uploadQueue = nullptr;
	uint8_t lookupBuffer[sizeof(WebFsFormat::FileEntry)];
	bool lookupPending = false;
	uint32_t nextRequestId = 0;
	WebFsUploadInfo upload;
	BankState uploadBank;
	uint32_t uploadSequence = 0;
	uint32_t uploadCrc = 0xFFFFFFFFU;
	bool uploadPrepared = false;
	bool uploadReserved = false; // Protegido por lookupMutex.
	uint8_t formattingBanks = 0;
	portMUX_TYPE formatMutex = portMUX_INITIALIZER_UNLOCKED;

	// Devuelve el indice interno de un banco; bank identifica A o B y index recibe 0 o 1.
	bool bankIndex(WebFsBank bank, uint8_t& index) const;

	// Indica si index esta reservado para formato.
	bool isBankFormatting(uint8_t index) const;

	// Monta un banco leyendo su commit y cabecera; bank identifica el estado a actualizar.
	bool mountBank(BankState& bank);

	// Lee bytes consecutivos de una imagen durante una consulta protegida; bank, offset, data y length definen el rango.
	bool readImageBytes(BankState& bank, uint32_t offset, uint8_t* data, size_t length, bool uploading = false);

	// Busca una entrada sin pasar a NAND un puntero de la pila; bank, offset y entry describen la lectura.
	bool readLookupEntry(BankState& bank, uint32_t offset, WebFsFormat::FileEntry& entry);

	// Convierte una pagina logica de imagen a bloque y pagina relativos; bank, pageIndex, block y page reciben el resultado.
	bool translateImagePage(const BankState& bank, uint32_t pageIndex, uint16_t& block, uint8_t& page) const;

	// Devuelve el ultimo bloque utilizable reservado para commit; bank identifica la region a revisar.
	uint16_t findCommitBlock(const BankState& bank) const;

	// Verifica estructura y CRC de una cabecera WebFS; header identifica los datos recibidos y capacity limita la imagen.
	bool validateHeader(const WebFsFormat::ImageHeader& header, uint32_t capacity) const;

	// Verifica el CRC de la tabla de archivos; bank contiene la cabecera y la ubicacion de la imagen.
	bool validateTable(BankState& bank, bool uploading = false);

	// Espera una lectura NAND completada; requestId identifica la solicitud y result recibe la respuesta.
	bool waitReadResult(uint32_t requestId, NandIoResult& result, TickType_t ticks = portMAX_DELAY) const;

	// Espera que NAND devuelva el buffer de la tarea de carga; sin parametros.
	bool waitUploadResult();

	// Libera memoria y reserva de la carga; result indica el desenlace.
	WebFsUploadResult endUpload(WebFsUploadResult result);

	// Prepara el banco de carga despues de recibir una cabecera completa; sin parametros.
	bool prepareUpload();

	// Borra todos los bloques utilizables del banco elegido; bank contiene la region destino.
	bool eraseBank(BankState& bank);

	// Programa una pagina completa de imagen durante la carga; imagePage identifica el indice logico.
	bool programUploadPage(uint32_t imagePage);

	// Relee la imagen escrita y calcula su CRC32; bank contiene el destino y crc recibe el resultado.
	bool verifyUploadImage(BankState& bank, uint32_t& crc);

	// Escribe la confirmacion final de un banco validado; bank contiene el destino y imageCrc protege la imagen.
	bool writeCommit(BankState& bank, uint32_t imageCrc);

	// Actualiza un CRC32 IEEE incremental; crc es el estado y data/length delimitan los bytes nuevos.
	static uint32_t updateCrc32(uint32_t crc, const uint8_t* data, size_t length);

	// Compara secuencias uint32 con desborde modular; candidate y current son los valores a ordenar.
	static bool isNewerSequence(uint32_t candidate, uint32_t current);
};
