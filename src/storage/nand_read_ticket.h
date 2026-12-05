#pragma once

#include <atomic>
#include <stdint.h>

// Vive en el lector permanente, incluso si se libera el buffer de un pedido cancelado.
class nandReadTicket {
public:
	// Arma el siguiente pedido del lector y devuelve su generacion; sin parametros.
	uint32_t arm()
	{
		const uint32_t id = (state.load() & ~1U) + 3U;
		state = id;
		return id;
	}

	// Reclama id para ejecutarlo o cancelarlo. Solo uno de los dos puede ganar.
	bool claim(uint32_t id)
	{
		return (id & 1U) && state.compare_exchange_strong(id, id & ~1U);
	}

private:
	std::atomic<uint32_t> state{0};
};
