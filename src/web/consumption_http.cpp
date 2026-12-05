#include "consumption_http.h"
#include "data_read_channel.h"
#include "ESPAsyncWebServer.h"
#include "manager_api.h"
#include "memory_diagnostics.h"
#include "storage/consumption_export.h"
#include <atomic>
#include <new>
#include <time.h>

using namespace ConsumptionFormat;

namespace {
ConsumptionSource* provider = nullptr;

struct Download {
	Sector buffers[2]{};
	StaticQueue_t freeStorage, readyStorage;
	uint8_t freeBytes[2]{}, readyBytes[2]{};
	QueueHandle_t free = nullptr, ready = nullptr;
	ExportPlan plan;
	uint32_t epoch = 0;
	uint32_t id = 0;
	uint8_t buffer = 2;
	uint16_t position = 0;
	std::atomic<bool> active{true}, failed{false};
	std::atomic<uint32_t> lastUse{0};
	bool inUse = false; // Protegido por downloadMutex.
};
Download* download = nullptr;
uint32_t sessionId = 0;
portMUX_TYPE downloadMutex = portMUX_INITIALIZER_UNLOCKED;

// Calcula el inicio UTC del anio en la zona local configurada en el medidor.
uint32_t yearStart(int year)
{
	struct tm info{};
	info.tm_year = year - 1900;
	info.tm_mday = 1;
	info.tm_isdst = -1;
	const time_t value = mktime(&info);
	return value > 0 && uint64_t(value) <= UINT32_MAX ? uint32_t(value) : 0;
}

// Devuelve el anio local correspondiente a utc.
int localYear(uint32_t utc)
{
	const time_t value = utc;
	struct tm info{};
	return localtime_r(&value, &info) ? info.tm_year + 1900 : 0;
}

// Revisa el estado de la sesion mientras la red consume las paginas; job vive en la tarea.
bool stillActive(const Download& job)
{
	return job.active && uint32_t(millis() - job.lastUse.load()) < 10000U;
}

// Produce sectores precargados y libera job al terminar. parameter es la descarga reservada.
void produceDownload(void* parameter)
{
	auto* job = static_cast<Download*>(parameter);
	const bool opened = provider->beginRead(job->epoch);
	if (!opened) job->failed = true;
	for (uint16_t index = 0; opened && index < job->plan.count() && stillActive(*job); ++index) {
		uint8_t buffer = 0;
		while (stillActive(*job) && xQueueReceive(job->free, &buffer, pdMS_TO_TICKS(25)) != pdPASS) {}
		if (!stillActive(*job)) break;
		auto& raw = job->buffers[buffer];
		const auto utc = job->plan.sectorUtc(index);
		const bool provisional = !index && job->plan.liveUtc;
		SectorRead result = SectorRead::unavailable;
		for (uint8_t tries = 0; tries < 10 && stillActive(*job); ++tries) {
			result = provider->read(utc, provisional, raw);
			if (result != SectorRead::unavailable) break;
			vTaskDelay(pdMS_TO_TICKS(10));
		}
		if (result == SectorRead::unavailable) {
			job->failed = true;
			break;
		}
		ArchiveHeader header;
		if (result != SectorRead::data || !decodeArchiveHeader(raw, job->epoch, header) || header.startUtc != utc)
			memset(raw, 0xFF, sectorSize);
		xQueueSend(job->ready, &buffer, 0);
	}
	if (opened) provider->endRead();
	while (stillActive(*job)) vTaskDelay(pdMS_TO_TICKS(25));
	for (;;) {
		portENTER_CRITICAL(&downloadMutex);
		job->active = false;
		const bool idle = !job->inUse;
		if (idle) download = nullptr;
		portEXIT_CRITICAL(&downloadMutex);
		if (idle) break;
		vTaskDelay(1);
	}
	delete job;
	releaseDataRead();
	vTaskDelete(nullptr);
}

// Renueva la vida de la descarga id y la devuelve mientras la tarea sigue activa.
Download* touchDownload(uint32_t id)
{
	const uint32_t now = millis();
	portENTER_CRITICAL(&downloadMutex);
	auto* job = download && download->id == id && download->active &&
		!download->inUse && uint32_t(now - download->lastUse.load()) < 10000U ? download : nullptr;
	if (job) {
		job->lastUse = now;
		job->inUse = true;
	}
	portEXIT_CRITICAL(&downloadMutex);
	return job;
}

// Devuelve la referencia que uso el callback de red; job sigue vivo hasta esta llamada.
size_t finishChunk(Download& job, size_t count)
{
	portENTER_CRITICAL(&downloadMutex);
	job.inUse = false;
	portEXIT_CRITICAL(&downloadMutex);
	return count;
}

// Cancela solo la descarga id, incluida una desconexion durante la espera.
void cancelDownload(uint32_t id)
{
	portENTER_CRITICAL(&downloadMutex);
	if (download && download->id == id) download->active = false;
	portEXIT_CRITICAL(&downloadMutex);
}

// Envia lo ya leido; dest, limit y offset pertenecen a HTTP, id protege contra sesiones viejas.
size_t sendChunk(uint8_t* dest, size_t limit, size_t offset, uint32_t id)
{
	auto* job = touchDownload(id);
	if (!job) return 0;
	const uint32_t started = millis();
	size_t sent = 0;
	while (sent < limit) {
		if (job->buffer == 2) {
			const uint32_t elapsed = millis() - started;
			if (xQueueReceive(job->ready, &job->buffer, pdMS_TO_TICKS(elapsed < 20 ? 20 - elapsed : 0)) != pdPASS) {
				if (sent) return finishChunk(*job, sent);
				if (job->failed) { cancelDownload(id); return finishChunk(*job, 0); }
				return finishChunk(*job, RESPONSE_TRY_AGAIN);
			}
			job->position = 0;
		}
		const size_t count = min(limit - sent, sectorSize - job->position);
		memcpy(dest + sent, job->buffers[job->buffer] + job->position, count);
		job->position += count;
		sent += count;
		if (job->position == sectorSize) {
			xQueueSend(job->free, &job->buffer, 0);
			job->buffer = 2;
		}
		if (offset + sent == job->plan.count() * sectorSize) {
			cancelDownload(id);
			break;
		}
	}
	return finishChunk(*job, sent);
}

// Devuelve los contadores values en un array JSON de orden fijo.
void appendCounters(String& json, const int32_t (&values)[counterCount])
{
	json += '[';
	for (uint8_t i = 0; i < counterCount; ++i) {
		if (i) json += ',';
		json += values[i];
	}
	json += ']';
}

// Informa estado y totales de Consumo para request, sin acceder a NAND.
void sendStatus(AsyncWebServerRequest* request)
{
	if (request->url() != "/consumption/status") { request->send(404); return; }
	ConsumptionStatus status;
	const bool ready = provider && provider->snapshot(status);
	String json;
	json.reserve(420);
	json = F("{\"version\":1,\"ready\":");
	json += ready ? "true" : "false";
	json += F(",\"device\":\"");
	json += managerGetDeviceId();
	json += '"';
	if (ready) {
		json += F(",\"epoch\":"); json += status.epoch;
		json += F(",\"firstYear\":"); json += localYear(status.firstUtc);
		json += F(",\"year\":"); json += localYear(status.nowUtc);
		json += F(",\"now\":"); json += status.nowUtc;
		json += F(",\"lastCheckpoint\":"); json += status.totals.timestampUtc;
		json += F(",\"sequence\":"); json += status.totals.sequence;
		json += F(",\"deviceTotals\":"); appendCounters(json, status.totals.totals.device);
		json += F(",\"userTotals\":"); appendCounters(json, status.totals.totals.user);
		json += F(",\"lastReset\":[");
		for (uint8_t group = 0; group < 3; ++group) {
			if (group) json += ',';
			json += status.totals.lastUserResetUtc[group];
		}
		json += ']';
	}
	json += '}';
	auto* response = request->beginResponse(200, "application/json", json);
	response->addHeader("Cache-Control", "no-store");
	request->send(response);
}

// Abre la descarga binaria solicitada por request, con un limite fijo al comenzar.
void sendYear(AsyncWebServerRequest* request)
{
	if (request->url() != "/consumption/data") { request->send(404); return; }
	const auto* param = request->getParam("year");
	if (!param || param->value().length() != 4 || param->value().toInt() < 2000 || param->value().toInt() > 2099 ||
		String(param->value().toInt()) != param->value()) { request->send(400); return; }
	const int year = param->value().toInt();
	ConsumptionStatus status;
	if (!provider || !provider->snapshot(status)) {
		request->send(503, "application/json", "{\"error\":\"consumption_not_ready\"}");
		return;
	}
	const int current = localYear(status.nowUtc);
	const uint32_t from = yearStart(year), to = yearStart(year + 1);
	ExportPlan plan;
	if (year < localYear(status.firstUtc) || year > current || !planExport(from, to, status.openUtc, year == current, plan)) {
		request->send(404);
		return;
	}
	dataReadGuard channel(request);
	if (!channel) return;
	portENTER_CRITICAL(&downloadMutex);
	const bool busy = download != nullptr;
	portEXIT_CRITICAL(&downloadMutex);
	if (busy) { request->send(429); return; }
	if (!memoryHasRoom(3072, sizeof(Download) + 16 * 1024)) { request->send(503); return; }
	auto* job = new (std::nothrow) Download;
	if (!job) { request->send(503); return; }
	job->free = xQueueCreateStatic(2, sizeof(uint8_t), job->freeBytes, &job->freeStorage);
	job->ready = xQueueCreateStatic(2, sizeof(uint8_t), job->readyBytes, &job->readyStorage);
	job->epoch = status.epoch;
	job->plan = plan;
	job->id = ++sessionId;
	job->lastUse = millis();
	for (uint8_t i = 0; i < 2; ++i) xQueueSend(job->free, &i, 0);
	// Los handlers HTTP corren en la misma tarea de AsyncTCP.
	const uint32_t id = job->id;
	portENTER_CRITICAL(&downloadMutex);
	download = job;
	portEXIT_CRITICAL(&downloadMutex);
	retainDataRead();
	if (xTaskCreate(produceDownload, "consumptionRead", 3072, job, 1, nullptr) != pdPASS) {
		releaseDataRead();
		cancelDownload(id);
		portENTER_CRITICAL(&downloadMutex);
		download = nullptr;
		portEXIT_CRITICAL(&downloadMutex);
		delete job;
		request->send(503);
		return;
	}
	const uint32_t bytes = plan.count() * sectorSize;
	auto* response = request->beginResponse("application/octet-stream", bytes,
		[id](uint8_t* data, size_t len, size_t offset) { return sendChunk(data, len, offset, id); });
	retainDataRead();
	request->onDisconnect([id]() { cancelDownload(id); releaseDataRead(); });
	response->addHeader("Cache-Control", "no-store");
	response->addHeader("X-Consumption-Range", String(from) + ',' + String(to) + ',' + String(plan.firstUtc) + ',' +
		String(plan.liveUtc) + ',' + String(plan.closed) + ',' + (plan.cacheable ? '1' : '0'));
	response->addHeader("X-Consumption-Epoch", String(status.epoch));
	response->addHeader("Access-Control-Expose-Headers", "X-Consumption-Range, X-Consumption-Epoch");
	request->send(response);
}
}

void consumptionHttpBegin(AsyncWebServer& server, ConsumptionSource* source)
{
	provider = source;
	server.on("/consumption/status", HTTP_GET, sendStatus);
	server.on("/consumption/data", HTTP_GET, sendYear);
}
