#include "nand_sector_test.h"
#include "../storage/recording_pause.h"
#include "../storage/storage_manager.h"
#include <Preferences.h>

extern StorageManager storageManager;

namespace {
uint8_t sectorData[WinbondSpiNand::sectorDataSize];
char results[4];
constexpr uint8_t eraseItem = 5;

// Genera un patron distinto para cada sector e indice, verificable sin guardar una copia.
uint8_t testByte(uint8_t sector, uint16_t index)
{
	return uint8_t((index * 73U) ^ (index >> 2) ^ (sector * 53U) ^ 0xA6U);
}

// Lee los cuatro sectores y clasifica cada uno; sin parametros.
void scanSectors()
{
	for (uint8_t sector = 0; sector < 4; ++sector) {
		if (!storageManager.runSectorTest(NandOperation::readPage, sector, sectorData)) {
			results[sector] = '?';
			continue;
		}
		bool matches = true, blank = true;
		for (uint16_t i = 0; i < sizeof(sectorData); ++i) {
			matches &= sectorData[i] == testByte(sector, i);
			blank &= sectorData[i] == 0xFF;
		}
		results[sector] = matches ? '+' : blank ? '-' : '!';
	}
}

// Ejecuta la opcion seleccionada; item 0 pausa, 1-4 programan y 5 borra.
const char* runTestItem(uint8_t item)
{
	if (!item) {
		return setRecordingPaused(true) ? "Guardado pausado" : "Error al pausar";
	}
	if (!isRecordingPaused()) return "Primero pausa guardado";
	Preferences prefs;
	if (!prefs.begin("nandtest", false)) return "Error NVS";
	const bool erase = item == eraseItem;
	scanSectors();
	if (!erase) {
		if (prefs.getUChar("next", 0) != item) return "Orden o falta borrar";
		for (uint8_t i = 0; i < 4; ++i)
			if (results[i] != (i < item - 1 ? '+' : '-')) return "Revisar o borrar";
	}
	// Invalida el permiso antes de tocar NAND: un corte nunca permite reintentar a ciegas.
	if (prefs.putUChar("next", 0) != 1) return "Error NVS";
	const uint8_t sector = erase ? 0 : item - 1;
	if (!erase)
		for (uint16_t i = 0; i < sizeof(sectorData); ++i) sectorData[i] = testByte(sector, i);
	const bool ok = storageManager.runSectorTest(erase ? NandOperation::eraseBlock : NandOperation::programSector,
		sector, erase ? nullptr : sectorData);
	scanSectors();
	if (!ok) return "NAND: fallo u ocupado";
	for (uint8_t i = 0; i < 4; ++i)
		if (results[i] != (!erase && i < item ? '+' : '-')) return "No verifica";
	if (prefs.putUChar("next", erase ? 1 : item + 1) != 1) return "Verifica; error NVS";
	return erase ? "Borrado verificado" : "Escritura verificada";
}
}

// Muestra el menu y el resultado leido de NAND; ui y action controlan la pantalla.
bool drawNandSectorTest(lcd_ui* ui, UI_Action action)
{
	static uint8_t selected;
	static bool confirmErase;
	static const char* message;
	auto* win = ui->getWindow();
	if (action == UI_Action::Init) {
		win->setFullScreen();
		win->setWindowMode(UI_Window_Mode::Small);
		win->Title = "Prueba NAND 512 B";
		selected = 0;
		confirmErase = false;
		message = "+OK -Vacio !Mal ?Err";
		scanSectors();
	}
	else if (action == UI_Action::Run) {
		ui->lcd.setFont(Small5x7PLBold);
		char line[24];
		snprintf(line, sizeof(line), "%c %s", selected == 0 ? '>' : ' ',
			isRecordingPaused() ? "Guardado pausado" : "Detener guardado");
		ui->lcd.printStr(2, 0, line);
		for (uint8_t i = 0; i < 4; ++i) {
			snprintf(line, sizeof(line), "%c Escribir %u     %c", selected == i + 1 ? '>' : ' ', unsigned(i + 1), results[i]);
			ui->lcd.printStr(2, 7 + i * 7, line);
		}
		snprintf(line, sizeof(line), "%c Borrar bloque prueba", selected == eraseItem ? '>' : ' ');
		ui->lcd.printStr(2, 35, line);
		ui->lcd.printStr(2, 42, message);
		const Keys key = ui->GetKeys();
		if (key == Keys::Esc) ui->Close(UI_DialogResult::Cancel);
		else if (key == Keys::Up || key == Keys::Down) {
			selected = (selected + (key == Keys::Up ? eraseItem : 1)) % (eraseItem + 1);
			confirmErase = false;
			message = "+OK -Vacio !Mal ?Err";
		}
		else if (key == Keys::Next) {
			scanSectors();
			confirmErase = false;
			message = "+OK -Vacio !Mal ?Err";
		}
		else if (key == Keys::Enter) {
			if (selected == eraseItem && !confirmErase) {
				confirmErase = true;
				message = "Enter confirma borrar";
			}
			else {
				confirmErase = false;
				message = runTestItem(selected);
			}
		}
	}
	return true;
}
