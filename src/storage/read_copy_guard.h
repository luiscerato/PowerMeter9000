#pragma once

#include <atomic>

// Protege una copia HTTP en curso; copying pertenece a la sesion y vive hasta que termina su productor.
class readCopyGuard {
public:
	explicit readCopyGuard(std::atomic<bool>& copying) : flag(copying), locked(!flag.exchange(true)) {}
	~readCopyGuard() { if (locked) flag = false; }
	explicit operator bool() const { return locked; }
	readCopyGuard(const readCopyGuard&) = delete;
	readCopyGuard& operator=(const readCopyGuard&) = delete;

private:
	std::atomic<bool>& flag;
	bool locked;
};
