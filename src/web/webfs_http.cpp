#include "webfs_http.h"

#include <new>

#include "memory_diagnostics.h"
#include "storage/storage_manager.h"
#include "storage/webfs_read_session.h"

namespace {

struct WebFsUploadSession {
	WebFsUploadInfo info;
	AsyncWebServerRequest* owner = nullptr;
	uint8_t* page = nullptr;
	uint32_t id = 0;
	size_t filled = 0;
	bool running = false;
	bool queued = false;
	bool cancel = false;
};

static StorageManager* storageManager = nullptr;
static WebFsUploadSession uploadSession;
static StaticSemaphore_t uploadMutexStorage;
static SemaphoreHandle_t uploadMutex = nullptr;
// La carga de la interfaz es secuencial; dos sesiones alcanzan y preservan heap para WiFi.
static constexpr uint8_t webFsReadSessionCount = 2;
static WebFsReadSession webFsReadSessions[webFsReadSessionCount];

static const char recoveryPage[] PROGMEM = R"HTML(
<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Power Meter Recovery</title>
<style>
body{font:15px Arial;margin:24px;max-width:540px;color:#20252b}h1{font-size:22px}section{border:1px solid #ccd3dc;padding:12px;margin:12px 0}button,input{font:inherit;padding:6px;margin:4px 0}small{color:#56616c}#result{white-space:pre-wrap}
</style>
<h1>Power Meter - Recovery</h1>
<section id="state">Loading status...</section>
<section><label>WebFS image <input id="file" type="file" accept=".fs32,application/octet-stream"></label><br><button onclick="upload()">Upload to NAND</button><div id="result"></div></section>
<script>
const state=document.querySelector('#state'),result=document.querySelector('#result');
// load: muestra el estado de WebFS y sus dos bancos NAND; no recibe parametros.
async function load(){try{let r=await fetch('/webfs',{cache:'no-store'}),d=await r.json();state.textContent=`NAND WebFS: ${d.nand.mounted?'ready':'missing'}\nNAND A: ${d.nand.a.valid?'valid':'invalid'} (${d.nand.a.imageSize} bytes)\nNAND B: ${d.nand.b.valid?'valid':'invalid'} (${d.nand.b.imageSize} bytes)\nActive: ${d.nand.active||'none'} sequence ${d.nand.sequence}`;}catch(e){state.textContent='Unable to read recovery status';}}
// upload: carga la imagen seleccionada a la NAND; no recibe parámetros y usa el input file.
async function upload(){
  const f=document.querySelector('#file').files[0],page=2048,id=crypto.getRandomValues(new Uint32Array(1))[0]||1;
  if(!f)return;
  try{
    for(let offset=0;offset<f.size;offset+=page){
      const r=await fetch(`/webfs/image?id=${id}&total=${f.size}&offset=${offset}`,{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:f.slice(offset,offset+page)});
      if(!r.ok)throw Error(await r.text());
      const deadline=Date.now()+30000,end=offset+page;
      for(;;){
        const s=await (await fetch('/webfs/upload',{cache:'no-store'})).json();
        if(s.id!==id||!['in_progress','completed'].includes(s.result))throw Error(s.result);
        if(s.result==='completed'||(end<f.size&&s.receivedBytes===end))break;
        if(Date.now()>=deadline)throw Error('Timeout');
        await new Promise(resolve=>setTimeout(resolve,30));
      }
      result.textContent=`Saved ${end}/${f.size} bytes`;
    }
    result.textContent='WebFS installed';
  }catch(e){
    fetch(`/webfs/upload?id=${id}`,{method:'POST'}).catch(()=>{});
    result.textContent='Upload failed: '+e.message;
  }
  load();
}
load();
</script>
)HTML";

// Devuelve una sesion WebFS libre para una respuesta HTTP; sin parametros.
WebFsReadSession* findWebFsReadSession()
{
	for (WebFsReadSession& session : webFsReadSessions) {
		if (!session.isActive()) return &session;
	}
	return nullptr;
}

// Envia un archivo desde la imagen WebFS activa.
// request: solicitud HTTP. path: ruta absoluta del recurso.
bool sendNandAsset(AsyncWebServerRequest* request, const String& path)
{
	WebFsFile file;
	bool busy = false;
	if (!storageManager->webFs().findFile(path.c_str(), file, busy)) {
		if (!busy) return false;
		auto* response = request->beginResponse(503, "text/plain", "WebFS lookup busy");
		response->addHeader("Cache-Control", "no-store");
		response->addHeader("Retry-After", "1");
		request->send(response);
		return true;
	}
	const bool library = path.startsWith("/lib/");
	const char* cacheControl = library ? "public, max-age=31536000, immutable" : "private, no-cache, must-revalidate, no-transform";
	const String etag = String('"') + String(file.entry.dataCrc32, HEX) + '"';
	const String validator = request->header("If-None-Match");
	// El proxy puede convertir la misma firma a un ETag debil al comprimir.
	if (validator == etag || (validator.startsWith("W/") && strcmp(validator.c_str() + 2, etag.c_str()) == 0)) {
		AsyncWebServerResponse* response = request->beginResponse(304);
		response->addHeader("Cache-Control", cacheControl);
		response->addHeader("ETag", etag);
		request->send(response);
		return true;
	}
	WebFsReadSession* session = findWebFsReadSession();
	if (!memoryHasDownloadRoom(8 * 1024)) {
		memoryReportState("webfs_memory_guard", 8 * 1024);
		request->send(507, "text/plain", "Memoria insuficiente para descargar");
		return true;
	}
	if (!session || !session->begin(storageManager->webFs(), file)) {
		request->send(503, "text/plain", "WebFS download busy or insufficient memory");
		return true;
	}
	const uint32_t sessionId = session->getId();
	AsyncWebServerResponse* response = request->beginResponse(WebFsFormat::contentType(WebFsFormat::MimeType(file.entry.mimeType)),
		file.entry.storedSize, [session, sessionId](uint8_t* data, size_t maxLength, size_t offset) -> size_t {
			return session->copyChunk(data, maxLength, offset, sessionId);
		});
	request->onDisconnect([session, sessionId]() { session->cancel(sessionId); });
	if (file.entry.encoding == uint8_t(WebFsFormat::Encoding::gzip)) response->addHeader("Content-Encoding", "gzip");
	response->addHeader("Cache-Control", cacheControl);
	response->addHeader("ETag", etag);
	request->send(response);
	return true;
}

// Convierte un resultado de carga WebFS a una etiqueta JSON estable.
// result: estado final informado por WebFsStore.
const char* webFsUploadResultName(WebFsUploadResult result)
{
	switch (result) {
	case WebFsUploadResult::completed: return "completed";
	case WebFsUploadResult::busy: return "busy";
	case WebFsUploadResult::invalidImage: return "invalid_image";
	case WebFsUploadResult::capacityExceeded: return "capacity_exceeded";
	case WebFsUploadResult::nandError: return "nand_error";
	case WebFsUploadResult::verificationFailed: return "verification_failed";
	case WebFsUploadResult::inProgress: return "in_progress";
	case WebFsUploadResult::cancelled: return "cancelled";
	default: return "none";
	}
}

// Devuelve el entero decimal de name en request, o false si falta o desborda; value recibe el resultado.
bool readUploadNumber(AsyncWebServerRequest* request, const char* name, uint32_t& value)
{
	const auto* param = request->getParam(name);
	if (!param || !param->value().length() || param->value().length() > 10) return false;
	uint64_t number = 0;
	for (const char c : param->value()) {
		if (c < '0' || c > '9') return false;
		number = number * 10 + uint8_t(c - '0');
	}
	if (number > UINT32_MAX) return false;
	value = uint32_t(number);
	return true;
}

// Publica el fin de la sesion y libera el unico buffer HTTP; result indica el resultado.
void clearUploadSession(WebFsUploadResult result)
{
	untrackAllocation(uploadSession.page);
	delete[] uploadSession.page;
	uploadSession.page = nullptr;
	uploadSession.running = uploadSession.queued = uploadSession.cancel = false;
	uploadSession.owner = nullptr;
	uploadSession.info.result = result;
}

// Escribe en NAND fuera de AsyncTCP; el contexto global tiene una sola pagina en vuelo.
void webFsUploadTask(void*)
{
	auto& store = storageManager->webFs();
	const uint32_t total = uploadSession.info.totalBytes;
	auto result = WebFsUploadResult::busy;
	const bool reserved = storageManager->reserveWebFsUpload();
	if (reserved && store.beginUpload(total, uploadSession.page)) {
		uint32_t received = 0, waitingSince = millis();
		for (;;) {
			xSemaphoreTake(uploadMutex, portMAX_DELAY);
			const bool queued = uploadSession.queued;
			const bool cancel = uploadSession.cancel || uint32_t(millis() - waitingSince) >= 15000U;
			xSemaphoreGive(uploadMutex);
			if (cancel) {
				store.cancelUpload();
				result = WebFsUploadResult::cancelled;
				break;
			}
			if (!queued) { vTaskDelay(pdMS_TO_TICKS(10)); continue; }
			if (!store.appendUploadPage()) {
				result = store.finishUpload();
				break;
			}
			received += WebFsFormat::pageSize;
			if (received == total) {
				result = store.finishUpload();
				if (result == WebFsUploadResult::completed) {
					xSemaphoreTake(uploadMutex, portMAX_DELAY);
					uploadSession.info.receivedBytes = received;
					xSemaphoreGive(uploadMutex);
				}
				break;
			}
			xSemaphoreTake(uploadMutex, portMAX_DELAY);
			uploadSession.queued = false;
			uploadSession.info.receivedBytes = received;
			xSemaphoreGive(uploadMutex);
			waitingSince = millis();
		}
	}
	if (reserved) storageManager->releaseWebFsUpload();
	xSemaphoreTake(uploadMutex, portMAX_DELAY);
	clearUploadSession(result);
	xSemaphoreGive(uploadMutex);
	vTaskDelete(nullptr);
}

// Reune el cuerpo de una pagina sin esperar NAND; request, data, length, index y total vienen de HTTP.
void receiveUploadPage(AsyncWebServerRequest* request, uint8_t* data, size_t length, size_t index, size_t total)
{
	if (request->url() != "/webfs/image" || total != WebFsFormat::pageSize || index > total ||
		length > total - index || !uploadMutex || xSemaphoreTake(uploadMutex, 0) != pdTRUE) return;
	if (!index) {
		uint32_t id = 0, imageSize = 0, offset = 0;
		if (!uploadSession.owner && !uploadSession.queued && !uploadSession.cancel &&
			readUploadNumber(request, "id", id) && id && readUploadNumber(request, "total", imageSize) &&
			readUploadNumber(request, "offset", offset) && imageSize % total == 0 &&
			imageSize >= total && imageSize <= 24U * 64 * total && offset < imageSize) {
			if (!uploadSession.running && !offset && storageManager->isReady() &&
				memoryHasRoom(3072, total + 12 * 1024)) {
				uploadSession.page = new (std::nothrow) uint8_t[total];
				trackAllocation(uploadSession.page, total, "webfsUpload");
				if (uploadSession.page) {
					uploadSession.id = id;
					uploadSession.info = WebFsUploadInfo{};
					uploadSession.info.totalBytes = imageSize;
					uploadSession.info.result = WebFsUploadResult::inProgress;
				}
			}
			if (uploadSession.page && uploadSession.id == id && uploadSession.info.totalBytes == imageSize &&
				uploadSession.info.receivedBytes == offset) {
				uploadSession.owner = request;
				uploadSession.filled = 0;
				request->onDisconnect([request]() {
					xSemaphoreTake(uploadMutex, portMAX_DELAY);
					if (uploadSession.owner == request) {
						uploadSession.owner = nullptr;
						if (uploadSession.running) uploadSession.cancel = true;
						else clearUploadSession(WebFsUploadResult::cancelled);
					}
					xSemaphoreGive(uploadMutex);
				});
			}
		}
	}
	if (uploadSession.owner == request && index == uploadSession.filled) {
		memcpy(uploadSession.page + index, data, length);
		uploadSession.filled += length;
	}
	xSemaphoreGive(uploadMutex);
}

// Entrega al worker una pagina completa y responde enseguida; request identifica a su propietario.
void queueUploadPage(AsyncWebServerRequest* request)
{
	if (request->url() != "/webfs/image" || request->contentLength() != WebFsFormat::pageSize || !uploadMutex) {
		request->send(400, "application/json", "{\"error\":\"use_page_upload\"}");
		return;
	}
	xSemaphoreTake(uploadMutex, portMAX_DELAY);
	bool accepted = uploadSession.owner == request && uploadSession.filled == WebFsFormat::pageSize && !uploadSession.cancel;
	if (uploadSession.owner == request) uploadSession.owner = nullptr;
	if (accepted) {
		uploadSession.queued = true;
		if (!uploadSession.running) {
			uploadSession.running = true;
			accepted = xTaskCreate(webFsUploadTask, "webfsUpload", 3072, nullptr, 1, nullptr) == pdPASS;
			if (!accepted) clearUploadSession(WebFsUploadResult::busy);
		}
	}
	else if (uploadSession.page && !uploadSession.running && !uploadSession.owner)
		clearUploadSession(WebFsUploadResult::cancelled);
	xSemaphoreGive(uploadMutex);
	request->send(accepted ? 202 : 409, "application/json", accepted ? "{\"queued\":true}" : "{\"error\":\"upload_busy_or_out_of_order\"}");
}

// Registra los endpoints para consultar, actualizar y recuperar WebFS.
// server: servidor HTTP principal.
void registerWebFsEndpoints(AsyncWebServer& server)
{
	server.on("/recovery", HTTP_GET, [](AsyncWebServerRequest* request) { webFsHttpSendRecovery(request); });

	// Registra el estado despues de /webfs/image porque el servidor coincide por prefijo.
	auto registerWebFsStatus = [&server]() {
	server.on("/webfs", HTTP_GET, [](AsyncWebServerRequest* request) {
		if (request->url() != "/webfs") {
			request->send(404, "application/json", "{\"error\":\"not_found\"}");
			return;
		}
		WebFsInfo info;
		storageManager->webFs().getInfo(info);
		String json = "{\"nand\":{\"mounted\":";
		json += info.mounted ? "true" : "false";
		json += ",\"active\":\"";
		json += info.activeBank == WebFsBank::a ? "a" : info.activeBank == WebFsBank::b ? "b" : "";
		json += "\",\"sequence\":";
		const WebFsBankInfo& activeInfo = info.activeBank == WebFsBank::b ? info.bankB : info.bankA;
		json += activeInfo.sequence;
		json += ",\"a\":{\"valid\":";
		json += info.bankA.valid ? "true" : "false";
		json += ",\"imageSize\":";
		json += info.bankA.imageSize;
		json += ",\"capacityBytes\":";
		json += info.bankA.capacityBytes;
		json += "},\"b\":{\"valid\":";
		json += info.bankB.valid ? "true" : "false";
		json += ",\"imageSize\":";
		json += info.bankB.imageSize;
		json += ",\"capacityBytes\":";
		json += info.bankB.capacityBytes;
		json += "}}}";
		AsyncWebServerResponse* response = request->beginResponse(200, "application/json", json);
		response->addHeader("Cache-Control", "no-store");
		request->send(response);
	});
	};

	server.on("/webfs/image", HTTP_GET, [](AsyncWebServerRequest* request) {
		if (request->url() != "/webfs/image") {
			request->send(404, "application/json", "{\"error\":\"not_found\"}");
			return;
		}
		WebFsInfo info;
		storageManager->webFs().getInfo(info);
		if (!info.mounted) {
			request->send(404, "application/json", "{\"ok\":false,\"reason\":\"webfs_unavailable\"}");
			return;
		}
		WebFsReadSession* session = findWebFsReadSession();
		if (!memoryHasDownloadRoom(8 * 1024)) {
			memoryReportState("webfs_memory_guard", 8 * 1024);
			request->send(507, "application/json", "{\"reason\":\"insufficient_memory\"}");
			return;
		}
		if (!session) {
			request->send(429, "application/json", "{\"ok\":false,\"reason\":\"webfs_download_busy\"}");
			return;
		}
		WebFsFile image;
		image.bank = info.activeBank;
		image.entry.dataOffset = 0;
		image.entry.storedSize = info.activeBank == WebFsBank::a ? info.bankA.imageSize : info.bankB.imageSize;
		if (!session->begin(storageManager->webFs(), image)) {
			request->send(503, "application/json", "{\"ok\":false,\"reason\":\"webfs_session_unavailable\"}");
			return;
		}
		const uint32_t sessionId = session->getId();
		AsyncWebServerResponse* response = request->beginResponse("application/octet-stream", image.entry.storedSize,
			[session, sessionId](uint8_t* data, size_t maxLength, size_t offset) -> size_t { return session->copyChunk(data, maxLength, offset, sessionId); });
		request->onDisconnect([session, sessionId]() { session->cancel(sessionId); });
		response->addHeader("Content-Disposition", "attachment; filename=power-meter-webfs.fs32");
		response->addHeader("Cache-Control", "no-store");
		request->send(response);
	});

	server.on("/webfs/image", HTTP_POST, queueUploadPage, nullptr, receiveUploadPage);
	server.on("/webfs/upload", HTTP_GET | HTTP_POST, [](AsyncWebServerRequest* request) {
		if (request->url() != "/webfs/upload" || !uploadMutex) {
			request->send(404);
			return;
		}
		uint32_t id = 0;
		const bool cancel = request->method() == HTTP_POST;
		if (cancel && (!readUploadNumber(request, "id", id) || !id)) {
			request->send(400);
			return;
		}
		xSemaphoreTake(uploadMutex, portMAX_DELAY);
		if (cancel && id == uploadSession.id && uploadSession.page) {
			if (uploadSession.running) uploadSession.cancel = true;
			else clearUploadSession(WebFsUploadResult::cancelled);
		}
		const auto info = uploadSession.info;
		id = uploadSession.id;
		xSemaphoreGive(uploadMutex);
		char json[128];
		snprintf(json, sizeof(json), "{\"id\":%lu,\"result\":\"%s\",\"receivedBytes\":%lu,\"totalBytes\":%lu}",
			static_cast<unsigned long>(id), webFsUploadResultName(info.result),
			static_cast<unsigned long>(info.receivedBytes), static_cast<unsigned long>(info.totalBytes));
		auto* response = request->beginResponse(200, "application/json", json);
		response->addHeader("Cache-Control", "no-store");
		request->send(response);
	});

	server.on("/webfs/rollback", HTTP_POST, [](AsyncWebServerRequest* request) {
		if (request->url() != "/webfs/rollback") {
			request->send(404, "application/json", "{\"error\":\"not_found\"}");
			return;
		}
		if (!request->hasParam("confirm", true) || request->getParam("confirm", true)->value() != "ROLLBACK") {
			request->send(400, "application/json", "{\"ok\":false,\"reason\":\"confirmation_required\"}");
			return;
		}
		for (WebFsReadSession& session : webFsReadSessions) {
			if (session.isActive()) {
				request->send(409, "application/json", "{\"ok\":false,\"reason\":\"webfs_read_active\"}");
				return;
			}
		}
		if (!storageManager->webFs().rollback()) {
			request->send(409, "application/json", "{\"ok\":false,\"reason\":\"previous_bank_unavailable\"}");
			return;
		}
		request->send(200, "application/json", "{\"ok\":true}");
	});
	registerWebFsStatus();
}

}

// Registra los endpoints WebFS y asocia el almacenamiento NAND.
// server: servidor HTTP principal. storage: administrador de almacenamiento NAND.
void webFsHttpBegin(AsyncWebServer& server, StorageManager& storage)
{
	storageManager = &storage;
	if (!uploadMutex) uploadMutex = xSemaphoreCreateMutexStatic(&uploadMutexStorage);
	registerWebFsEndpoints(server);
}

// Sirve un recurso estatico desde la imagen WebFS activa en NAND.
// request: solicitud HTTP para el recurso o la pagina principal.
void webFsHttpHandleAsset(AsyncWebServerRequest* request)
{
	const String path = request->url() == "/" ? "/index.html" : request->url();
	const bool root = path == "/index.html";
	if (sendNandAsset(request, path)) return;
	if (root) webFsHttpSendRecovery(request);
	else request->send(404, "text/plain", "Page Not Found");
}

// Envia la pagina de recuperacion compilada en el firmware.
// request: solicitud HTTP que debe recibir la pagina minima.
void webFsHttpSendRecovery(AsyncWebServerRequest* request)
{
	AsyncWebServerResponse* response = request->beginResponse(200, "text/html; charset=utf-8", recoveryPage);
	response->addHeader("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
	request->send(response);
}
