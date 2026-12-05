#include "data_read_channel.h"
#include "ESPAsyncWebServer.h"
#include "../memory_diagnostics.h"
#include <atomic>

namespace {
std::atomic<unsigned> activeDataUsers{0};
}

dataReadGuard::dataReadGuard(AsyncWebServerRequest* request)
{
	unsigned idle = 0;
	acquired = activeDataUsers.compare_exchange_strong(idle, 1);
	if (acquired && !memoryHasDownloadRoom(12 * 1024)) {
		acquired = false;
		releaseDataRead();
		memoryReportState("download_memory_guard", 12 * 1024);
		if (request) request->send(507, "application/json", "{\"reason\":\"insufficient_memory\"}");
		return;
	}
	if (acquired || !request) return;
	auto* response = request->beginResponse(503, "application/json", "{\"reason\":\"data_read_busy\"}");
	response->addHeader("Retry-After", "1");
	response->addHeader("Access-Control-Expose-Headers", "Retry-After");
	response->addHeader("Cache-Control", "no-store");
	request->send(response);
}

dataReadGuard::~dataReadGuard()
{
	if (acquired) releaseDataRead();
}

// Agrega una referencia al canal que el handler ya adquirio.
void retainDataRead() { activeDataUsers.fetch_add(1); }

// Devuelve una referencia previamente adquirida; cero habilita la siguiente consulta.
void releaseDataRead() { activeDataUsers.fetch_sub(1); }
