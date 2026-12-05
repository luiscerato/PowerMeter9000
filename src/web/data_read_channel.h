#pragma once

class AsyncWebServerRequest;

// Toma el canal antes de consultar NAND; request es opcional para trabajo sin respuesta HTTP.
class dataReadGuard {
public:
	explicit dataReadGuard(AsyncWebServerRequest* request = nullptr);
	~dataReadGuard();
	explicit operator bool() const { return acquired; }
	dataReadGuard(const dataReadGuard&) = delete;
	dataReadGuard& operator=(const dataReadGuard&) = delete;

private:
	bool acquired;
};

// Conserva el canal ya adquirido mientras lo use la tarea productora o la conexion TCP.
void retainDataRead();
void releaseDataRead();
