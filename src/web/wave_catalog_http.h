#pragma once
#include <stdint.h>
class AsyncWebServer;

// Instala las rutas de catalogo en server antes de las rutas generales FAST y Wave.
void waveCatalogHttpBegin(AsyncWebServer& server);
// Libera resultados de catalogo abandonados; nowMs es el reloj del loop principal.
void waveCatalogExpire(uint32_t nowMs);
