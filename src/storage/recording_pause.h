#pragma once
// Lee la pausa persistente antes de arrancar la adquisicion; sin parametros.
void loadRecordingPause();
// Indica si el mantenimiento bloquea nuevas grabaciones; sin parametros.
bool isRecordingPaused();
// Persiste paused para todos los registros y lo aplica solo si NVS confirma.
bool setRecordingPaused(bool paused);
