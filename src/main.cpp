#include <Arduino.h>
#include "esp_system.h"
#include "wifiUtils.h"
#include <SPI.h>
#include "ESPAsyncWebServer.h"
#include "Freenove_WS2812_Lib_for_ESP32.h"
// #include "ST7920_SPI.h"
#include "pins.h"
#include "battery.h"
#include "meter.h"
#include "event_settings.h"
// #include "ui/keyboard.h"
#include "webserver.h"
#include "web/wave_catalog_http.h"
#include "AsyncMqttClient.h"
#include "ui/lcd_ui.h"
#include "ui/wifi_settings.h"
#include "ui/boot_screen.h"
#include "ui/nand_sector_test.h"
#include "manager_api.h"
#include "storage/winbond_spi_nand.h"
#include "storage/shared_spi_bus.h"
#include "storage/storage_manager.h"
#include "storage/history_recorder.h"
#include "storage/recording_pause.h"
#include "storage/consumption_runtime.h"
#include "diagnostic_logger.h"
#include "rtc_clock.h"
#include "memory_diagnostics.h"
#include "cpu_usage.h"
#include "boot_timing.h"
#include "network_diagnostics.h"
#include <esp_heap_caps.h>


TactSwitch BtnEnter, BtnUp, BtnDown, BtnEsc, BtnNext; // Interfase de 5 botones
keyboard Keyboard;                           // Interfase de teclado

SPIClass peripheralSpi(HSPI);
SharedSpiBus peripheralSpiBus;
ST7920_SPI lcd(peripheralSpi, pinLcdSS, pinSpiClk, pinSpiSdo, pinSpiSdi);
WinbondSpiNand eventFlash(peripheralSpi, pinMem2SS, 30000000);
WinbondSpiNandInfo flashInfo;
bool flashDetected = false;
StorageManager storageManager(eventFlash);
HistoryRecorder historyRecorder(storageManager.history());

lcd_ui ui(lcd, Keyboard, pinBuzzer);

boardButtons_t readButtons();

Freenove_ESP32_WS2812 strip(5, pinPixelLed, 1);

bool drawWindow(lcd_ui* parent, UI_Window* win);
void drawWindowTitle(lcd_ui* parent, UI_Window* win);
void drawWindowStatus(lcd_ui* parent, UI_Window* win);
void drawWindowBorder(lcd_ui* parent, UI_Window* win);

bool Draw_Main(lcd_ui* ui, UI_Action action);
bool drawSettingsMenu(lcd_ui* ui, UI_Action action);
bool Draw_Batt(lcd_ui* ui, UI_Action action);
bool Draw_Calibrate(lcd_ui* ui, UI_Action action);

void Draw_Window(const char* Title, const char* Status);
void Draw_Title(const char* Title);
void Draw_Status(const char* Status);
void Draw_Fase();
void Draw_CalibrarFase();


boardButtons_t getButtons();

bool webServerStarted = false;

// Inicia el servidor web una sola vez.
// connected: indica si la radio esta habilitada para atender estacion o AP.
void startWebServerOnce(bool connected)
{
	if (!connected || webServerStarted) return;

	Serial.println("Iniciando web en las interfaces WiFi");
	Init_WebServer();
	webServerStarted = true;
	networkDiagnosticsStart();
}



void testFormat()
{
	float vals[] = { 1.0, 12.0, 123.0, 1234.0, 12345.0, 123456.0, 1234567.0, 12345678.0, 123456789.0 };
	float divs[] = { 0.0001, 0.001, 0.01, 0.1, 1.0, 10.0, 100.0, 1000.0, 10000.0, 100000.0 };
	int32_t pos = 0, dec = 0;


	for (dec = 0; dec < 10; dec++) {
		Serial.printf("Paso: %d -> ", dec);
		for (pos = 0; pos < 9; pos++) {
			float x = vals[pos] * divs[dec];
			Serial.printf("%-20s ", ade.format(x, 5, "V").c_str());
		}
		Serial.println("");
	}
}


void setup(void)
{

	Serial.begin(115200);
	memoryDiagnosticsBegin();
	cpuUsageBegin();
	const bool loggerReady = diagnosticLogger.begin();
	if (!loggerReady) Serial.println("Diagnostic logger: sin memoria");
	DIAG_INFO(DiagnosticModule::main, "Inicio, reset=%d, heap=%u, sdk=%s", int(esp_reset_reason()),
		ESP.getFreeHeap(), ESP.getSdkVersion());
	Serial.printf("[boot] resetReason=%d heap=%u minHeap=%u\n", int(esp_reset_reason()),
		ESP.getFreeHeap(), ESP.getMinFreeHeap());

	UtilsInitSettings();
	bootTimingStart(bootPhase::clock);
	rtcClockBegin();
	timeInitClock();
	networkDiagnosticsBoot();
	bootTimingEnd(bootPhase::clock);

	// UtilsLoadDeafultSettings();
	

	pinMode(pinRelay, OUTPUT);
	pinMode(pinBuzzer, OUTPUT);
	pinMode(pinLedOk, OUTPUT);
	pinMode(pinMemSS, OUTPUT);
	pinMode(pinMem2SS, OUTPUT);
	analogWrite(pinLcdBL, 128);

	digitalWrite(pinMemSS, HIGH);
	digitalWrite(pinMem2SS, HIGH);
	digitalWrite(pinBuzzer, 0);
	digitalWrite(pinRelay, 0);
	bootTimingStart(bootPhase::settings);
	loadRecordingPause();
	eventSettingsBegin();
	bootTimingEnd(bootPhase::settings);
	bootTimingStart(bootPhase::meter);
	if (meterInitAcquisition()) bootTimingEnd(bootPhase::meter);

	// ledcSetup(4, 1000, 10);
	// ledcAttachPin(pinBuzzer, 4);

	const bool peripheralSpiReady = peripheralSpiBus.begin();
	if (peripheralSpiReady) {
		lcd.setSpiBusLock(&peripheralSpiBus);
		eventFlash.setSpiBusLock(&peripheralSpiBus);
	}
	// lcd.init configura el bus SPI compartido que tambien necesita la NAND.
	bootTimingStart(bootPhase::screen);
	lcd.init();
	bootScreenShow(lcd);
	bootTimingEnd(bootPhase::screen);
	bootTimingStart(bootPhase::nand);
	flashDetected = peripheralSpiReady && eventFlash.begin() && eventFlash.readInfo(flashInfo);
	Serial.printf("SPI NAND: %s, modelo %s, JEDEC %02X %04X, bloques %u, capacidad %u MiB, "
		"PROT %02X, CFG %02X, STAT %02X\n", flashDetected ? "detectada" : "no detectada",
		eventFlash.modelName(), flashInfo.manufacturerId, flashInfo.deviceId,
		flashInfo.geometry.blockCount, eventFlash.capacityBytes() / (1024U * 1024U),
		flashInfo.protection, flashInfo.configuration, flashInfo.status);
	if (flashDetected) {
		const bool storageStarted = storageManager.begin([](DiagnosticStore& store) {
			if (!diagnosticLogger.start(&store)) Serial.println("Diagnostic logger: no se pudo iniciar la tarea");
		});
		Serial.printf("Storage: %s, estado %u\n", storageStarted ? "iniciado" : "error", uint8_t(storageManager.state()));
		if (storageManager.isReady()) bootTimingEnd(bootPhase::nand);
		HistoryStoreMetrics historyBoot; storageManager.history().getMetrics(historyBoot);
		GridEventStoreMetrics gridBoot; storageManager.gridEvents().getMetrics(gridBoot);
		Serial.printf("[boot] NAND history mountReadyMs=%lu writeReadyMs=%lu; grid mountReadyMs=%lu writeReadyMs=%lu\n",
			static_cast<unsigned long>(historyBoot.mountReadyMs), static_cast<unsigned long>(historyBoot.writeReadyMs),
			static_cast<unsigned long>(gridBoot.mountReadyMs), static_cast<unsigned long>(gridBoot.writeReadyMs));
	}
	if (!diagnosticLogger.start(storageManager.diagnostics().isReady() ? &storageManager.diagnostics() : nullptr))
		Serial.println("Diagnostic logger: no se pudo iniciar la tarea");
	DIAG_INFO(DiagnosticModule::storage, "NAND diagnostico %s",
		storageManager.diagnostics().isReady() ? "lista" : "no disponible");
	bootScreenAdvance(lcd);
	bootTimingStart(bootPhase::history);
	historyRecorder.begin();
	bootTimingEnd(bootPhase::history);
	bootScreenAdvance(lcd);

	bootTimingStart(bootPhase::wifi);
	WifiStart();
	bootTimingEnd(bootPhase::wifi);
	bootScreenAdvance(lcd);
	bootTimingStart(bootPhase::ntp);
	TimeStart();
	bootTimingEnd(bootPhase::ntp);
	OTAStart();
	MQTTStart();
	bootScreenAdvance(lcd);

	bootTimingStart(bootPhase::web);
	startWebServerOnce(WiFi.getMode() != WIFI_MODE_NULL);
	bootTimingEnd(bootPhase::web);
	bootScreenAdvance(lcd);

	strip.begin();
	strip.setAllLedsColor(0);
	bootScreenAdvance(lcd);

	// Wave publica su reserva a la adquisicion solo cuando su cola y tarea estan listas.
	bootTimingStart(bootPhase::wave);
	if (storageManager.isReady() && storageManager.waveEvents().begin()) bootTimingEnd(bootPhase::wave);
	bootScreenAdvance(lcd);
	bootTimingStart(bootPhase::scope);
	meterInitServices();
	bootTimingEnd(bootPhase::scope);
	bootScreenAdvance(lcd);

	bootTimingStart(bootPhase::battery);
	Batt.Init();
	bootTimingEnd(bootPhase::battery);
	bootScreenAdvance(lcd);

	// La UI se prepara al final; el dibujo esperara sin bloquear adquisicion ni servicios.
	BtnEsc.begin(Keys::Esc, []()->bool { return getButtons() != buttonCancel;});
	BtnDown.begin(Keys::Down, []()->bool { return getButtons() != buttonDown;});
	BtnUp.begin(Keys::Up, []()->bool { return getButtons() != buttonUp;});
	BtnEnter.begin(Keys::Enter, []()->bool { return getButtons() != buttonOk;});
	BtnNext.begin(Keys::Next, []()->bool { return getButtons() != buttonNext;});
	Keyboard.AddButton(&BtnEnter);
	Keyboard.AddButton(&BtnUp);
	Keyboard.AddButton(&BtnDown);
	Keyboard.AddButton(&BtnEsc);
	Keyboard.AddButton(&BtnNext);
	ui.begin();
	ui.Add_UI(ui.getNewID(), "main", &Draw_Main);
	ui.Add_UI(ui.getNewID(), "settings", &drawSettingsMenu);
	ui.Add_UI(ui.getNewID(), "nandTest", &drawNandSectorTest);
	ui.Add_UI(ui.getNewID(), "wifi", &drawWifiSettings);
	ui.Add_UI(ui.getNewID(), "batt", &Draw_Batt);
	ui.Add_UI(ui.getNewID(), "calibration", &Draw_Calibrate);
	ui.SetUpdateTime(200);
	ui.setMainScreen("main");
	ui.setBackgroundDrawer(drawWindow);
	ui.Show("main");
	bootScreenAdvance(lcd);
	bootScreenFinish(lcd);
	bootTimingEnd(bootPhase::complete);

	debugI("Inicialización terminada!");
	DIAG_INFO(DiagnosticModule::main, "Inicializacion terminada, heap=%u", ESP.getFreeHeap());
}


uint32_t lastTime = 0, counter = 0, send = 0, bytes = 0, leds = 0, update = 0, screen = 0;
uint8_t color = 0;

enum class loopSection : uint8_t { services, battery, network, meter, history, screen, other, cycle, count };
static uint32_t loopMaxUs[size_t(loopSection::count)] = {}, loopCycles = 0;

// Acumula el maximo por tramo; section identifica el trabajo y startedUs su inicio en microsegundos.
static void recordLoopTime(loopSection section, uint32_t startedUs)
{
	const uint32_t elapsedUs = micros() - startedUs;
	uint32_t& maximum = loopMaxUs[size_t(section)];
	if (elapsedUs > maximum) maximum = elapsedUs;
}

void loop(void)
{
	const uint32_t loopStartedUs = micros();
	static uint32_t lastDiagnosticHeartbeat = 0;
	const uint32_t uptimeMs = millis();
	if (uint32_t(uptimeMs - lastDiagnosticHeartbeat) >= 60000) {
		lastDiagnosticHeartbeat = uptimeMs;
		DIAG_DEBUG(DiagnosticModule::main, "Heartbeat uptime=%lu heap=%u free8=%u largest8=%u min8=%u wifi=%u rssi=%d",
			static_cast<unsigned long>(uptimeMs), ESP.getFreeHeap(),
			heap_caps_get_free_size(MALLOC_CAP_8BIT), heap_caps_get_largest_free_block(MALLOC_CAP_8BIT),
			heap_caps_get_minimum_free_size(MALLOC_CAP_8BIT), unsigned(WiFi.status()), WiFi.RSSI());
		DIAG_DEBUG(DiagnosticModule::main, "Loop n=%lu max_us=%lu srv=%lu bat=%lu net=%lu meter=%lu hist=%lu lcd=%lu other=%lu",
			(unsigned long)loopCycles, (unsigned long)loopMaxUs[size_t(loopSection::cycle)],
			(unsigned long)loopMaxUs[size_t(loopSection::services)], (unsigned long)loopMaxUs[size_t(loopSection::battery)],
			(unsigned long)loopMaxUs[size_t(loopSection::network)], (unsigned long)loopMaxUs[size_t(loopSection::meter)],
			(unsigned long)loopMaxUs[size_t(loopSection::history)], (unsigned long)loopMaxUs[size_t(loopSection::screen)],
			(unsigned long)loopMaxUs[size_t(loopSection::other)]);
		memset(loopMaxUs, 0, sizeof(loopMaxUs));
		loopCycles = 0;
	}
	diagnosticLogger.pollSerial();
	networkDiagnosticsPoll();
	memoryDiagnosticsPoll();
	if (!diagnosticLogger.hasStore() && storageManager.isReady() && storageManager.diagnostics().isReady())
		diagnosticLogger.attachStore(&storageManager.diagnostics());

	// Keyboard.scan();
	webServerCleanupClients();
	waveCatalogExpire(uptimeMs);
	recordLoopTime(loopSection::services, loopStartedUs);

	uint32_t time;

	time = micros();
	Batt.Loop();
	recordLoopTime(loopSection::battery, time);

	time = micros();
	UtilsLoop();
	startWebServerOnce(WiFi.getMode() != WIFI_MODE_NULL);
	recordLoopTime(loopSection::network, time);

	time = micros();
	MeterLoop();
	recordLoopTime(loopSection::meter, time);
	time = micros();
	if (storageManager.isReady() && !networkDiagnosticsPreparingRestart()) historyRecorder.update(Meter);
	static uint32_t lastConsumptionCheck = 0;
	if (!networkDiagnosticsPreparingRestart() && uint32_t(millis() - lastConsumptionCheck) >= 1000U) {
		lastConsumptionCheck = millis();
		const uint64_t clock = managerNowMs(), sample = MeterGetLastSampleTimestampMs();
		if (clock && sample && sample <= clock && clock - sample < 5000U) {
			const double counters[] = {Meter.phaseR.Watt_H, Meter.phaseS.Watt_H, Meter.phaseT.Watt_H,
				Meter.energy.VAR_H, Meter.energy.VA_H};
			ConsumptionFormat::Totals totals;
			bool valid = true;
			for (uint8_t i = 0; i < ConsumptionFormat::counterCount; ++i) {
				const double value = counters[i];
				if (!std::isfinite(value) || value < INT32_MIN || value > INT32_MAX) { valid = false; break; }
				totals.device[i] = int32_t(value);
			}
			if (valid) consumptionPoll(storageManager, uint32_t(clock / 1000), totals);
		}
	}
	recordLoopTime(loopSection::history, time);

	time = micros();
	if (!bootScreenHold()) ui.Run();
	recordLoopTime(loopSection::screen, time);
	time = micros();

	if (millis() - send > 999) {
		send = millis();
		// ui.PrintState();
		// debugI("Loop counter: %d", counter);
		counter = 0;

		static char meterJson[1280];
		static String auxiliaryJson;
		static uint32_t batt = 0;
		uint64_t meterTimestamp = MeterGetLastSampleTimestampMs();

		if (Meter.getJsonBasic(meterJson, sizeof(meterJson)))
			managerPublishTelemetry("meter", meterJson, meterTimestamp);
		if (Meter.getJsonEnergy(meterJson, sizeof(meterJson)))
			managerPublishTelemetry("meter/energy", meterJson, meterTimestamp);
		if (Meter.getJsonFastMeasures(meterJson, sizeof(meterJson)))
			managerPublishTelemetry("meter/fast", meterJson, meterTimestamp);
		if (Meter.phaseR.getJson(meterJson, sizeof(meterJson)))
			managerPublishTelemetry("meter/r", meterJson, meterTimestamp);
		if (Meter.phaseS.getJson(meterJson, sizeof(meterJson)))
			managerPublishTelemetry("meter/s", meterJson, meterTimestamp);
		if (Meter.phaseT.getJson(meterJson, sizeof(meterJson)))
			managerPublishTelemetry("meter/t", meterJson, meterTimestamp);

		getStatus(auxiliaryJson);
		managerPublishTelemetry("status", auxiliaryJson.c_str(), managerNowMs());

		if (batt++ > 4) {
			batt = 0;
			Batt.getJson(auxiliaryJson);
			managerPublishTelemetry("battery", auxiliaryJson.c_str(), managerNowMs());

		}
	}

	if (millis() - leds > 33) {
		leds = millis();

		uint32_t time = micros();
		if (WiFi.isConnected()) {
			if (mqtt.connected())
				strip.setLedColorData(0, 0, 0, 0x1F);
			else
				strip.setLedColorData(0, 0x1F, 0, 0x1F);
		}
		else
			strip.setLedColorData(0, 0x1F, 0, 0);

		for (uint32_t fase = 0; fase < 3; fase++) {
			auto state = Meter.phaseR.gridState.state;
			if (fase == 1) state = Meter.phaseS.gridState.state;
			else if (fase == 2) state = Meter.phaseT.gridState.state;
			if (state == phaseCondition::phaseLoss) {
				strip.setLedColorData(fase + 1, millis() & 0x200 ? 0x1F : 0, 0, 0);
			}
			else if (state == phaseCondition::undervoltage)
				strip.setLedColorData(fase + 1, 0x1F, 0, 0);
			else if (state == phaseCondition::normal)
				strip.setLedColorData(fase + 1, 0, 0x1F, 0);
			else if (state == phaseCondition::overvoltage)
				strip.setLedColorData(fase + 1, 0x1F, 0, 0x1F);
			else
				strip.setLedColorData(fase + 1, 0, 0, 0);
		}

		strip.setLedColorData(4, 0, 0, 0);

		strip.show();
		time = micros() - time;
	}


	if (millis() - lastTime > 15) {
		debugV("Loop to long: %u ms", millis() - lastTime);
	}
	lastTime = millis();

	counter++;
	recordLoopTime(loopSection::other, time);
	recordLoopTime(loopSection::cycle, loopStartedUs);
	++loopCycles;
}



bool Draw_Main(lcd_ui* ui, UI_Action action)
{
	const uint32_t c1 = 1, c2 = 46, c3 = 85, c4 = 123;
	const uint32_t l1 = 1, l2 = 10, l3 = 19, l4 = 28, l5 = 37;

	static uint32_t update = 0;
	static int32_t index = 0, mode = 0;
	char str[128];


	if (action == UI_Action::Init) {
		UI_Window* win = ui->getWindow();
		// win->setPosAndSize(40, 20, 80, 40);
		// win->setFullScreen();  //Por defecto es fullscreen
		win->setWindowMode(UI_Window_Mode::Normal);
		win->Title = "Principal FN";
	}
	else if (action == UI_Action::Run) {
		ui->lcd.setFont(Small5x7PLBold);
		if (mode)
			ui->getWindow()->Title = "Home (Fase-Fase)";
		else
			// ui->getWindow()->Title = "°ñÑ áÁéÉíÍóÓúÚ";
			ui->getWindow()->Title = "Home (Fase-Neutro)";

		switch (index) {
		case 0:         //Dibujar la pantalla principal

			lcd.printStr(c1, l1, "R:");
			if (mode)
				lcd.printStr(c2, l1, ade.format(Meter.phaseR.VVrms, 5, "V").c_str(), TextAling::TopRight);
			else
				lcd.printStr(c2, l1, ade.format(Meter.phaseR.Vrms, 5, "V").c_str(), TextAling::TopRight);
			lcd.printStr(c3, l1, ade.format(Meter.phaseR.Irms, 5, "A").c_str(), TextAling::TopRight);
			lcd.printStr(c4, l1, ade.format(Meter.phaseR.Watt, 4, "W").c_str(), TextAling::TopRight);

			lcd.printStr(c1, l2, "S:");
			if (mode)
				lcd.printStr(c2, l2, ade.format(Meter.phaseS.VVrms, 5, "V").c_str(), TextAling::TopRight);
			else
				lcd.printStr(c2, l2, ade.format(Meter.phaseS.Vrms, 5, "V").c_str(), TextAling::TopRight);
			lcd.printStr(c3, l2, ade.format(Meter.phaseS.Irms, 5, "A").c_str(), TextAling::TopRight);
			lcd.printStr(c4, l2, ade.format(Meter.phaseS.Watt, 4, "W").c_str(), TextAling::TopRight);

			lcd.printStr(c1, l3, "T:");
			if (mode)
				lcd.printStr(c2, l3, ade.format(Meter.phaseT.VVrms, 5, "V", 1).c_str(), TextAling::TopRight);
			else
				lcd.printStr(c2, l3, ade.format(Meter.phaseT.Vrms, 5, "V", 1).c_str(), TextAling::TopRight);
			lcd.printStr(c3, l3, ade.format(Meter.phaseT.Irms, 5, "A", 1).c_str(), TextAling::TopRight);
			lcd.printStr(c4, l3, ade.format(Meter.phaseT.Watt, 4, "W").c_str(), TextAling::TopRight);

			lcd.printStr(c1, l4, "N:");
			lcd.printStr(c2, l4, isfinite(Meter.neutral.Vrms) ? ade.format(Meter.neutral.Vrms, 5, "V", 1).c_str() : "-- V", TextAling::TopRight);
			lcd.printStr(c3, l4, ade.format(Meter.neutral.Irms, 5, "A", 1).c_str(), TextAling::TopRight);

			lcd.printStr(c1, l5, "E:");
			lcd.printStr(c2 + 10, l5, ade.format(Meter.energy.Watt_H, 5, "Wh", 1).c_str(), TextAling::TopRight);
			lcd.printStr(c3, l5, "Pt:", TextAling::TopRight);
			lcd.printStr(c4, l5, ade.format(Meter.power.Watt, 5, "W", 1).c_str(), TextAling::TopRight);
			break;

		case 1:     ///Pantalla energía
			// win->Title = "Energia";
			lcd.printStr(c1, l1, "R:");
			lcd.printStr(c4, l1, ade.format(Meter.phaseR.Watt_H, 6, "Wh").c_str(), TextAling::TopRight);

			lcd.printStr(c1, l2, "S:");
			lcd.printStr(c4, l2, ade.format(Meter.phaseS.Watt_H, 6, "Wh").c_str(), TextAling::TopRight);

			lcd.printStr(c1, l3, "T:");
			lcd.printStr(c4, l3, ade.format(Meter.phaseT.Watt_H, 6, "Wh").c_str(), TextAling::TopRight);

			lcd.printStr(c1, l5, "TOTAL:");
			lcd.printStr(c4, l5, ade.format(Meter.energy.Watt_H, 6, "Wh", 1).c_str(), TextAling::TopRight);
			break;

		case 2:     ///Pantalla angulos
			// win->Title = "Angulos fases";
			lcd.printStr(c2, l1, "Volt", TextAling::TopRight);
			lcd.printStr(c3, l1, "VI", TextAling::TopRight);
			lcd.printStr(c4, l1, "Corr", TextAling::TopRight);

			lcd.printStr(c1, l2, "R:");
			lcd.printStr(c2, l2, ade.format(Meter.phaseR.AngleV, 5, "°", formatNoPrefix).c_str(), TextAling::TopRight);
			lcd.printStr(c3, l2, ade.format(Meter.phaseR.AngleVI, 4, "°", formatNoPrefix).c_str(), TextAling::TopRight);
			lcd.printStr(c4, l2, ade.format(Meter.phaseR.AngleI, 4, "°", formatNoPrefix).c_str(), TextAling::TopRight);

			lcd.printStr(c1, l3, "S:");
			lcd.printStr(c2, l3, ade.format(Meter.phaseS.AngleV, 5, "°", formatNoPrefix).c_str(), TextAling::TopRight);
			lcd.printStr(c3, l3, ade.format(Meter.phaseS.AngleVI, 4, "°", formatNoPrefix).c_str(), TextAling::TopRight);
			lcd.printStr(c4, l3, ade.format(Meter.phaseS.AngleI, 4, "°", formatNoPrefix).c_str(), TextAling::TopRight);

			lcd.printStr(c1, l4, "T:");
			lcd.printStr(c2, l4, ade.format(Meter.phaseT.AngleV, 5, "°", formatNoPrefix).c_str(), TextAling::TopRight);
			lcd.printStr(c3, l4, ade.format(Meter.phaseT.AngleVI, 4, "°", formatNoPrefix).c_str(), TextAling::TopRight);
			lcd.printStr(c4, l4, ade.format(Meter.phaseT.AngleI, 4, "°", formatNoPrefix).c_str(), TextAling::TopRight);

			snprintf(str, sizeof(str), "NAND:%s %02X %04X", flashDetected ? "OK" : "ERROR",
				flashInfo.manufacturerId, flashInfo.deviceId);
			lcd.printStr(c1, l5, str);
			break;
		}

		// Keys key = Keyboard.getNextKey();
		Keys key = ui->GetKeys();

		if (key == Keys::Esc)
			ui->Show("wifi");
		else if (key == Keys::Enter)
			ui->Show("settings");
		// ui->Show("wifi");
		else if (key == Keys::Next) {
			if (!mode)
				MeterWriteEnergyRegisters();	//Forzar escritura de registros de energía para probar que funcionan
			mode++;
		}
		else if (key == Keys::Up) {
			index++;
		}
		else if (key == Keys::Down) {
			index--;
		}

	}

	if (index > 2) index = 0;
	else if (index < 0) index = 2;
	if (mode > 1) mode = 0;

	return true;
}


// Muestra las pausas persistentes y los accesos locales; ui y action controlan la pantalla.
bool drawSettingsMenu(lcd_ui* ui, UI_Action action)
{
	static int32_t selected = 0;
	static bool saveFailed = false;
	constexpr int32_t itemCount = 5;
	UI_Window* win = ui->getWindow();
	if (action == UI_Action::Init) {
		win->setFullScreen();
		win->setWindowMode(UI_Window_Mode::Normal);
		win->Title = "Configuracion";
		selected = 0;
		saveFailed = false;
	}
	else if (action == UI_Action::Run) {
		ui->lcd.setFont(Small5x7PLBold);
		const bool paused = isRecordingPaused();
		const char* items[] = { paused ? "Reanudar guardado" : "Pausar guardado", "Bateria", "Wi-Fi", "Prueba NAND", "Volver" };
		for (int32_t i = 0; i < itemCount; ++i) {
			char line[24];
			snprintf(line, sizeof(line), "%c %s", i == selected ? '>' : ' ', items[i]);
			ui->lcd.printStr(2, 1 + i * 8, line);
		}
		if (saveFailed) ui->lcd.printStr(2, 41, "Error al guardar");

		const Keys key = ui->GetKeys();
		if (key == Keys::Esc) ui->Close(UI_DialogResult::Cancel);
		else if (key == Keys::Up) selected = (selected + itemCount - 1) % itemCount;
		else if (key == Keys::Down) selected = (selected + 1) % itemCount;
		else if (key == Keys::Enter) {
			if (selected == 0) saveFailed = !setRecordingPaused(!paused);
			else if (selected == 1) ui->Show("batt");
			else if (selected == 2) ui->Show("wifi");
			else if (selected == 3) ui->Show("nandTest");
			else ui->Close(UI_DialogResult::Cancel);
		}
	}
	return true;
}


bool Draw_Batt(lcd_ui* ui, UI_Action action)
{
	const uint32_t c1 = 1, c2 = 46, c3 = 85, c4 = 123;
	const uint32_t l1 = 1, l2 = 10, l3 = 19, l4 = 28, l5 = 37;

	static uint32_t update = 0;
	static int32_t x = 10, y = 25, incX = 3, incY = 1, offset = 0;
	char str[128];

	UI_Window* win = ui->getWindow();
	if (action == UI_Action::Init) {
		// win->setPosAndSize(10, 25, 80, 40);
		// win->setWindowMode(UI_Window_Mode::Small);
		win->setFullScreen();
		win->setWindowMode(UI_Window_Mode::Normal);
		win->Title = "Bateria";
		offset = 0;
	}
	else if (action == UI_Action::Run) {
		ui->lcd.setFont(Small5x7PLBold);

		// x += incX;
		// y += incY;

		// if (y > 50) incY = -1;
		// else if (y < 5) incY = 1;

		// if (x > 100) incX = -3;
		// else if (x < 7) incX = 3;
		// win->setPosAndSize(x, y, 80, 40);

		snprintf(str, sizeof(str), "Volt: %0.3f", battery.getVBAT());
		lcd.printStr(c1, l1 + offset, str);

		snprintf(str, sizeof(str), "Corr: %0.3f", battery.getICHG());
		lcd.printStr(c1, l2 + offset, str);

		snprintf(str, sizeof(str), "Stat: %d", Batt.getChargeState());
		lcd.printStr(c1, l3 + offset, str);

		Keys key = ui->GetKeys();
		if (key == Keys::Esc)
			ui->Close(UI_DialogResult::Ok);
		else if (key == Keys::Enter)
			ui->Show("batt");
		else if (key == Keys::Next) { offset = 0; }
		else if (key == Keys::Up) { offset++; }
		else if (key == Keys::Down) { offset--; }
	}

	return true;
}


void Draw_Fase()
{
	const uint32_t c1 = 0, c2 = 50, c3 = 64, c4 = 90;
	const uint32_t l1 = 9, l2 = 19, l3 = 29, l4 = 39, l5 = 49;

	static int32_t fase = 0;
	if (millis() - update > 199) {
		update = millis();

		char str[128];
		phaseValues vals;
		lcd.fillRect(0, 0, 128, 64, 0);
		if (fase == 0)
			vals = Meter.neutral;
		else if (fase == 1)
			vals = Meter.phaseR;
		else if (fase == 2)
			vals = Meter.phaseS;
		else if (fase == 3)
			vals = Meter.phaseT;

		lcd.fillRect(0, 0, 128, 64, 0);
		Draw_Window(vals.Name, "");

		lcd.setFont(Small5x7PLBold);
		lcd.printStr(c1, l1, ade.format(vals.Vrms, 6, "V").c_str());
		lcd.printStr(c2, l1, ade.format(vals.Irms, 5, "A").c_str());
		lcd.printStr(c4, l1, ade.format(vals.Freq, 5, "Hz").c_str());

		lcd.printStr(c1, l2, ade.format(vals.Vthd, 4, "%", formatNoPrefix).c_str());
		lcd.printStr(c2, l2, ade.format(vals.Ithd, 4, "%", formatNoPrefix).c_str());
		lcd.printStr(c4, l2, "THD");

		lcd.printStr(c1, l3, ade.format(vals.Watt, 5, "W").c_str());
		lcd.printStr(c3, l3, ade.format(vals.PowerFactor, 5, "PF", formatNoPrefix).c_str());

		lcd.printStr(c1, l4, ade.format(vals.VAR, 5, "VAR").c_str());
		lcd.printStr(c3, l4, ade.format(vals.AngleVI, 5, "°", formatNoPrefix).c_str());

		lcd.printStr(c1, l5, ade.format(vals.VA, 5, "VA").c_str());
		lcd.printStr(c3, l5, ade.format(vals.Watt_H, 5, "Wh").c_str());

		lcd.display(0);
	}

	Keys key = Keyboard.getNextKey();

	if (key == Keys::Esc);
	else if (key == Keys::Up) {
		fase++;
		if (fase > 3)
			fase = 0;
	}
	else if (key == Keys::Down) {
		fase--;
		if (fase < 0)
			fase = 3;
	}
}


void Draw_CalibrarFase()
{
	const uint32_t c1 = 0, c2 = 10, c3 = 55, c4 = 100;
	const uint32_t l1 = 9, l2 = 19, l3 = 29, l4 = 39, l5 = 49;
	static  calibratePhaseResult r, s, t, n;

	if (millis() - update > 999) {
		update = millis();

		// r = ade.phaseCalibrate('R');
		// s = ade.phaseCalibrate('S');
		// t = ade.phaseCalibrate('T');
		n.angle = (r.angle + s.angle + t.angle) / 3;
		n.factor = ((int64_t)r.factor + (int64_t)s.factor + (int64_t)t.factor) / 3LL;

		char str[128];
		lcd.fillRect(0, 0, 128, 64, 0);

		lcd.fillRect(0, 0, 128, 64, 0);

		Draw_Window("CALIBRAR FASE", "");

		lcd.setFont(Small5x7PLBold);
		lcd.printStr(c1, l1, "R");
		lcd.printStr(c2, l1, ade.format(Meter.phaseR.Watt, 6, "W").c_str());
		lcd.printStr(c3, l1, ade.format(Meter.phaseR.VAR, 4, "VAR").c_str());
		lcd.printStr(c4, l1, ade.format(r.angle, 5, "°", formatNoPrefix).c_str());

		lcd.printStr(c1, l2, "S");
		lcd.printStr(c2, l2, ade.format(Meter.phaseS.Watt, 6, "W").c_str());
		lcd.printStr(c3, l2, ade.format(Meter.phaseS.VAR, 4, "VAR").c_str());
		lcd.printStr(c4, l2, ade.format(s.angle, 5, "°", formatNoPrefix).c_str());

		lcd.printStr(c1, l3, "T");
		lcd.printStr(c2, l3, ade.format(Meter.phaseT.Watt, 6, "W").c_str());
		lcd.printStr(c3, l3, ade.format(Meter.phaseT.VAR, 4, "VAR").c_str());
		lcd.printStr(c4, l3, ade.format(t.angle, 5, "°", formatNoPrefix).c_str());

		lcd.printStr(c1, l4, "N");
		lcd.printStr(c4, l4, ade.format(n.angle, 5, "°", formatNoPrefix).c_str());

		lcd.display(0);
	}

	Keys key = Keyboard.getNextKey();

	if (key == Keys::Esc);
	else if (key == Keys::Enter) {
		Serial.printf("Calibracion de fases: R:%.2f [0x%X], S:%.2f [0x%X], T:%.2f [0x%X], N:%.2f [0x%X]\n", r.angle, r.factor, s.angle, s.factor, t.angle, t.factor, n.angle, n.factor);

	}
}



bool Draw_Calibrate(lcd_ui* ui, UI_Action action)
{
	const float calStart[] = { 1.0, 22.5, 0.0, 235.0, 0.0, 0.0, 1000.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0 };
	const uint32_t c1 = 0, c2 = 10, c3 = 55, c4 = 100;
	const uint32_t l1 = 1, l2 = 10, l3 = 19, l4 = 28, l5 = 37;
	const float steps[] = { 0.0001, 0.001, 0.01, 0.1, 1 };
	static bool running = false;
	static uint32_t calTime = micros(), step = 0;
	static int32_t  samples = 0;
	static float realValue = 20.0, inc, multiplier = 1.0;
	static calibrationStep_t type = calCurrentGain;
	char str[128];
	static class calibrationInfo info;


	UI_Window* win = ui->getWindow();
	if (action == UI_Action::Init) {
		win->Title = "Calibracion";
	}
	else if (action == UI_Action::Run) {
		if (type == calCurrentGain)
			multiplier = 5.0;
		else
			multiplier = 1.0;

		inc = steps[step];
		if (running) {
			if (micros() - calTime > 33332) {
				calTime = micros();
				samples = ade.updateCalibration(realValue * multiplier, &info);
			}
		}

		if (running) {
			lcd.setFont(Small5x7PLBold);
			lcd.printStr(c1, l1, "R");
			lcd.printStr(c1, l2, "S");
			lcd.printStr(c1, l3, "T");

			switch (type) {
			case calCurrentGain:
			case calCurrentOffset:
			case calFundCurrentOffset:
			case calCurrentOneOffset:
			case calCurrentTenOffset:
				lcd.printStr(c3, l1, "N");
				lcd.printStr(c2, l1, ade.format(info.values.A / multiplier, 6, "A").c_str());
				lcd.printStr(c3 + 12, l1, ade.format(info.values.N / multiplier, 6, "A").c_str());
				lcd.printStr(c2, l2, ade.format(info.values.B / multiplier, 6, "A").c_str());
				lcd.printStr(c2, l3, ade.format(info.values.C / multiplier, 6, "A").c_str());
				break;

			case calVoltageGain:
			case calVoltageOffset:
			case calFundVoltageOffset:
			case calVoltageOneOffset:
			case calVoltageTenOffset:
				multiplier = 1;
				lcd.printStr(c2, l1, ade.format(info.values.A, 6, "V").c_str());
				lcd.printStr(c2, l2, ade.format(info.values.B, 6, "V").c_str());
				lcd.printStr(c2, l3, ade.format(info.values.C, 6, "V").c_str());
				break;

			case calPowerGain:
			case calActivePowerOffset:
			case calReactivePowerOffset:
			case calFundActivePowerOffset:
			case calFundReactivePowerOffset:
				lcd.printStr(c2, l1, "Aun no implementado");
				break;

			case calPhaseGain:
				multiplier = 1;
				lcd.printStr(c2, l1, ade.format(info.values.A, 6, "°", formatNoPrefix).c_str());
				lcd.printStr(c2, l2, ade.format(info.values.B, 6, "°", formatNoPrefix).c_str());
				lcd.printStr(c2, l3, ade.format(info.values.C, 6, "°", formatNoPrefix).c_str());
				lcd.printStr(c3 + 12, l1, ade.format(Meter.average.Irms / 5.0, 5, "A").c_str());
				break;
			}

			lcd.printStr(c4, l3, ade.format(samples, 3, "s", formatNoPrefix).c_str());
			snprintf(str, sizeof(str), "Real: %.4f.  I:%.4f", realValue, inc);
			lcd.printStr(c1, l4, str);
			lcd.printStr(c1, l5, "ENTER para terminar");
		}
		else {
			lcd.setFont(Small5x7PLBold);
			lcd.printStr(1, l2, "Presione ENTER para");
			lcd.printStr(1, l3, "empezar calibracion");

			static uint32_t blink = 0;
			if (millis() - blink > 1299)
				blink = millis();
			else if (millis() - blink < 1000)
				lcd.printStr(1, l4, calibrationStepString(type));
		}

		Keys key = ui->GetKeys();

		if (key == Keys::Esc) {
			if (running)
				ade.endCalibration(false);
			running = false;
			ui->Close(UI_DialogResult::Ok);
		}
		else if (key == Keys::Up) {
			if (running)
				realValue += inc;
			else {
				type++;
				realValue = calStart[static_cast<int>(type)];
			}
		}
		else if (key == Keys::Down) {
			if (running)
				realValue -= inc;
			else {
				type--;
				realValue = calStart[static_cast<int>(type)];
			}
		}
		else if (key == Keys::Next) {
			if (running) {
				step++;
				if (step > 4) step = 0;
			}
		}
		else if (key == Keys::Enter) {
			if (!running) {
				if (type != calNone) {
					running = true;
					ade.startCalibration(type, true, true, true, true);
				}
				else {
					// indexUI = 0;
					running = false;
				}
			}
			else {
				ade.endCalibration(true);
				// indexUI = 0;
				running = false;
			}
		}
	}
	return true;
}



const uint8_t icon_cross[] = { 3, 5, 0x0A, 0x04, 0x0A };
const uint8_t icon_warn[] = { 3, 5,  0x00, 0x17, 0x00 };

const uint8_t icon_batt_empty[] = { 8, 5, 0x0E, 0x1F, 0x11, 0x11 , 0x11 , 0x11, 0x11, 0x1F };
const uint8_t icon_batt_1[] = { 8, 5, 0x0E, 0x1F, 0x11, 0x11 , 0x11 , 0x11, 0x1F, 0x1F };
const uint8_t icon_batt_2[] = { 8, 5, 0x0E, 0x1F, 0x11, 0x11 , 0x11 , 0x1F, 0x1F, 0x1F };
const uint8_t icon_batt_3[] = { 8, 5, 0x0E, 0x1F, 0x11, 0x11 , 0x1F , 0x1F, 0x1F, 0x1F };
const uint8_t icon_batt_4[] = { 8, 5, 0x0E, 0x1F, 0x11, 0x1F , 0x1F , 0x1F, 0x1F, 0x1F };
const uint8_t icon_batt_full[] = { 8, 5, 0x0E, 0x1F, 0x1F, 0x1F , 0x1F , 0x1F, 0x1F, 0x1F };

const uint8_t icon_wifi_1[] = { 8, 5, 0x00, 0x10, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00 };
const uint8_t icon_wifi_2[] = { 8, 5, 0x00, 0x10, 0x00, 0x18, 0x00, 0x00, 0x00, 0x00 };
const uint8_t icon_wifi_3[] = { 8, 5, 0x00, 0x10, 0x00, 0x18, 0x00, 0x1E, 0x00, 0x00 };
const uint8_t icon_wifi_4[] = { 8, 5, 0x00, 0x10, 0x00, 0x18, 0x00, 0x1E, 0x00, 0x1F };
const uint8_t icon_plug[] = { 8, 5, 0x0E, 0x0E, 0x0E, 0x0E, 0x1F, 0x1F, 0x0A, 0x0A };

float offset = 0, incOffset = 2;

bool drawWindow(lcd_ui* parent, UI_Window* win)
{
	int32_t posX = (int32_t)offset, posY = (int32_t)offset / 2, winW = 128 - (int32_t)offset * 2, winH = 64 - (int32_t)offset;
	bool isBlack = false;

	// parent->lcd.setFullScreen();
	// parent->lcd.fillScreen(1, 8);

	// win->setWindowMode(UI_Window_Mode::Normal);
	// if (win->Title.startsWith("LCD")) {
	//   isBlack = true;
	//   posX = posY = 0;
	//   winW = 128;
	//   winH = 64;
	//   win->setPosAndSize(posX, posY, winW, winH);
	// }
	// else {
	//   win->setPosAndSize(posX, posY, winW, winH);

	// }

	drawWindowTitle(parent, win);

	drawWindowStatus(parent, win);

	drawWindowBorder(parent, win);

	UI_Point pos = win->getUserWindowPos(), size = win->getUserWindowSize();
	parent->lcd.setWindow(pos.x, pos.y, size.x, size.y);
	parent->lcd.clear();

	// if (!isBlack) {
	//   offset += incOffset;
	//   if (offset >= 25) incOffset = -2;  //debugI("incOffset: %.2f, offset: %.2f", incOffset, offset); }
	//   else if (offset >= 1.0 && (incOffset < 0.2 && incOffset > 0.0))  incOffset = 2;// debugI("incOffset: %.2f, offset: %.2f", incOffset, offset); }
	//   else if (offset <= 0.0) { incOffset = 0.1;  offset = 0.0; }// debugI("incOffset: %.2f, offset: %.2f", incOffset, offset); }
	// }

	return true;
}


void drawWindowTitle(lcd_ui* parent, UI_Window* win)
{
	if (win->titleSize == 0) return;

	UI_Point pos = win->getTitlePos(), size = win->getTitleSize();
	parent->lcd.setWindow(pos.x, pos.y, size.x, size.y);
	parent->lcd.clear();

	if (win->mode == UI_Window_Mode::Normal || win->mode == UI_Window_Mode::Small) {
		parent->lcd.setFont(Small5x7PLBold);
		parent->lcd.printStr(1, 2, win->Title.c_str());
	}
	else {
		parent->lcd.setFont(Small5x6PL);
		parent->lcd.printStr(1, 0, win->Title.c_str());
	}
	parent->lcd.fillScreen(2);
}

void drawWindowStatus(lcd_ui* parent, UI_Window* win)
{
	if (win->statusSize == 0) return;
	char str[64];
	uint32_t posX = 1, posY = 1;
	struct tm time = getTime();

	UI_Point pos = win->getStatusPos(), size = win->getStatusSize();
	parent->lcd.setWindow(pos.x, pos.y, size.x, size.y);

	parent->lcd.clear();

	lcd.setFont(Small4x5PL);

	//Icono Wifi
	parent->lcd.printChar(posX, posY, 'W');
	posX = 5;
	if (WiFi.isConnected()) {
		char rssi = getWiFiRSSICode();
		if (rssi == WiFiChar_RSSI_1)
			parent->lcd.drawBitmap(icon_wifi_1, posX, posY);
		else if (rssi == WiFiChar_RSSI_2)
			parent->lcd.drawBitmap(icon_wifi_2, posX, posY);
		else if (rssi == WiFiChar_RSSI_3)
			parent->lcd.drawBitmap(icon_wifi_3, posX, posY);
		else if (rssi == WiFiChar_RSSI_4)
			parent->lcd.drawBitmap(icon_wifi_4, posX, posY);
	}
	else {
		parent->lcd.drawBitmap(icon_wifi_1, posX, posY);
		parent->lcd.drawBitmap(icon_cross, posX + 3, posY);
	}
	posX += 10; //Ancho del icono

	//Icono alimentación
	if (Batt.getSource() != PowerSource::Battery) {
		parent->lcd.drawBitmap(icon_plug, posX, posY);
		posX += 10;
	}
	else {
		parent->lcd.drawBitmap(icon_plug, posX, posY);
		parent->lcd.drawBitmap(icon_cross, posX + 9, posY);
		posX += 13;
	}

	//Icono batería
	if (!Batt.isBatteryPresent()) {
		parent->lcd.drawBitmap(icon_batt_empty, posX, posY);
		parent->lcd.drawBitmap(icon_warn, posX + 9, posY);
		posX += 3;
	}
	else if (Batt.getFault() == BatteryFault::None || Batt.isCharging()) {
		static int32_t porcent = 0;
		if (Batt.isCharging()) {
			porcent += 10;
			if (porcent > 100) porcent = 0;
		}
		else
			porcent = Batt.getPercent();

		if (porcent < 10)
			parent->lcd.drawBitmap(icon_batt_empty, posX, posY);
		else if (porcent < 30)
			parent->lcd.drawBitmap(icon_batt_1, posX, posY);
		else if (porcent < 50)
			parent->lcd.drawBitmap(icon_batt_2, posX, posY);
		else if (porcent < 70)
			parent->lcd.drawBitmap(icon_batt_3, posX, posY);
		else if (porcent < 90)
			parent->lcd.drawBitmap(icon_batt_4, posX, posY);
		else
			parent->lcd.drawBitmap(icon_batt_full, posX, posY);
	}
	else {
		parent->lcd.drawBitmap(icon_batt_empty, posX, posY);
		parent->lcd.drawBitmap(icon_cross, posX + 9, posY);
		posX += 3;
	}
	posX += 10;

	//Icono MQTT
	if (mqtt.connected())
		lcd.printStr(posX, posY, "MT");
	else
		lcd.printStr(posX, posY, "..");

	snprintf(str, sizeof(str), "%02d:%02d:%02d", time.tm_hour, time.tm_min, time.tm_sec);
	parent->lcd.printStr(parent->lcd.getWidth() - 2, 1, str, TextAling::TopRight);
	parent->lcd.fillScreen(2);
}

void drawWindowBorder(lcd_ui* parent, UI_Window* win)
{
	if (win->borderSize == 0) return;

	parent->lcd.setWindow(win->posX, win->posY, win->width, win->height);
	// debugI("drawWindowBorder: %d, %d, %d, %d", pos.x, pos.y, size.x, size.y);
	// debugI("win->border: %d -> %d, %d, %d, %d", win->borderSize, win->posX, win->posY, win->width, win->height);

	if (win->borderSize == 3) { //Sombra
		parent->lcd.drawRect(0, 0, win->width - 1, win->height - 1, 1);
		parent->lcd.drawLineVfast(win->width - 1, 1, win->height - 1, 0); //Right
		parent->lcd.drawLineHfast(1, win->width - 1, win->height - 1, 0);  //Bottom
	}
	else
		parent->lcd.drawRect(0, 0, win->width, win->height, 1);
}



void Draw_Window(const char* Title, const char* Status)
{
	lcd.fillRect(0, 0, 128, 64, 0);

	Draw_Title(Title);

	int32_t r = 2, x = 0, y = 6, w = 127, h = 57;
	lcd.drawLine(x + r, y, w - r, y, 1);    //Top
	lcd.drawLine(x + r, h, w - r, h, 1);    //Bottom
	lcd.drawLine(x, y + r, x, h - r, 1);    //Left
	lcd.drawLine(w, y + r, w, h - r, 1);    //Right

	lcd.drawLine(x + r, y, x, y + r, 1);    //TL
	lcd.drawLine(w - r, y, w, y + r, 1);    //TR
	lcd.drawLine(x + r, h, x, h - r, 1);    //BL
	lcd.drawLine(w - r, h, w, h - r, 1);    //Br

	Draw_Status(Status);
}

void Draw_Title(const char* Title)
{
	char str[128];
	int32_t posX = 0, posY = 0, lenLeft, lenRight, width;
	bool Invert = false;

	if (Invert) { posY++; posX++; }

	lcd.fillRect(0, 0, 128, 6, 0);
	lcd.setFont(Small4x5PL);

	//Power el icono del wifi
	lcd.printChar(posX, posY, 'W');
	lenLeft = posX = 5;
	char rssi = getWiFiRSSICode();
	if (WiFi.isConnected()) {
		if (rssi == WiFiChar_RSSI_1)
			lcd.drawBitmap(icon_wifi_1, posX, posY);
		else if (rssi == WiFiChar_RSSI_2)
			lcd.drawBitmap(icon_wifi_2, posX, posY);
		else if (rssi == WiFiChar_RSSI_3)
			lcd.drawBitmap(icon_wifi_3, posX, posY);
		else if (rssi == WiFiChar_RSSI_4)
			lcd.drawBitmap(icon_wifi_4, posX, posY);
		lenLeft += 8; //Ancho del icono
	}
	else {
		lcd.drawBitmap(icon_wifi_1, posX, posY);
		lcd.drawBitmap(icon_cross, posX + 3, posY);
		lenLeft += 8; //Ancho del icono
	}

	//Calcular ancho de los iconos de la derecha
	lenLeft += 3; //Separacion
	lenRight = 9 + 8 + 3; //Icono bateria y fuente y separacion
	if (Batt.getSource() == PowerSource::Battery) lenRight += 4;  //Icono de error
	if (Batt.getFault() != BatteryFault::None) lenRight += 5;  //Icono de error
	if (Invert) { lenLeft++; lenRight++; }

	//Dibujar el titulo, centrado, si pisa los iconos, moverlo.
	//Title = "lcd.drawBitmap(icon_batt_empty, posX, posY);";
	width = lcd.strWidth(Title);
	posX = (128 - width) / 2;
	if (posX < lenLeft) posX = lenLeft;
	lcd.printStr(posX, posY, Title);
	if (width > (128 - lenLeft - lenRight)) lcd.fillRect(128 - lenRight, posY, lenRight, 7, 0);

	//Dibujar los íconos de la batería y la fuente
	posX = 127 - lenRight + 3;  //Dejar 3 pix de separacion
	if (Batt.getSource() != PowerSource::Battery) {
		lcd.drawBitmap(icon_plug, posX, posY);
		posX += 10;
	}
	else {
		lcd.drawBitmap(icon_plug, posX, posY);
		lcd.drawBitmap(icon_cross, posX + 9, posY);
		posX += 13;
	}

	if (!Batt.isBatteryPresent()) {
		lcd.drawBitmap(icon_batt_empty, posX, posY);
		lcd.drawBitmap(icon_warn, posX + 9, posY);
	}
	else if (Batt.getFault() == BatteryFault::None || Batt.isCharging()) {
		static int32_t porcent = 0;
		if (Batt.isCharging()) {
			porcent += 10;
			if (porcent > 100) porcent = 0;
		}
		else
			porcent = Batt.getPercent();

		if (porcent < 10)
			lcd.drawBitmap(icon_batt_empty, posX, posY);
		else if (porcent < 30)
			lcd.drawBitmap(icon_batt_1, posX, posY);
		else if (porcent < 50)
			lcd.drawBitmap(icon_batt_2, posX, posY);
		else if (porcent < 70)
			lcd.drawBitmap(icon_batt_3, posX, posY);
		else if (porcent < 90)
			lcd.drawBitmap(icon_batt_4, posX, posY);
		else
			lcd.drawBitmap(icon_batt_full, posX, posY);
	}
	else {
		lcd.drawBitmap(icon_batt_empty, posX, posY);
		lcd.drawBitmap(icon_cross, posX + 9, posY);
	}

}

void Draw_Status(const char* Status)
{
	char str[64];
	int32_t posY = 59, posX = 1, width;
	struct tm time = getTime();

	lcd.setFont(Small4x5PL);
	if (mqtt.connected())
		lcd.printStr(posX, posY, "MT");
	else
		lcd.printStr(posX, posY, "..");

	if (Status)
		lcd.printStr(63, posY, Status, TextAling::TopCenter);

	snprintf(str, sizeof(str), "%02d:%02d:%02d", time.tm_hour, time.tm_min, time.tm_sec);
	width = lcd.strWidth(str);
	lcd.printStr(128 - width, posY, str);

}




boardButtons_t checkButtons(bool reset = false)
{
	static boardButtons_t lastbtn;
	boardButtons_t btn = readButtons();

	if (lastbtn != btn) {
		lastbtn = btn;
	}
	return btn;
}

boardButtons_t readButtons()
{
	static uint32_t press;
	static boardButtons_t lastButton, button;

	uint32_t volt = analogReadMilliVolts(pinBtns), hyst = 100;

	if (volt > (miliVolt_ButtonCancel - hyst) && volt < (miliVolt_ButtonCancel + hyst))
		button = buttonCancel;
	else if (volt > (miliVolt_ButtonDown - hyst) && volt < (miliVolt_ButtonDown + hyst))
		button = buttonDown;
	else if (volt > (miliVolt_ButtonUp - hyst) && volt < (miliVolt_ButtonUp + hyst))
		button = buttonUp;
	else if (volt > (miliVolt_ButtonNext - hyst) && volt < (miliVolt_ButtonNext + hyst))
		button = buttonNext;
	else if (volt > (miliVolt_ButtonOk - hyst) && volt < (miliVolt_ButtonOk + hyst))
		button = buttonOk;
	else
		button = buttonNone;

	if (button != lastButton) {
		lastButton = button;
		button = buttonNone;
		press = millis();
	}
	else {
		if (millis() - press < 40)
			button = buttonNone;
	}
	return button;
}


boardButtons_t getButtons()
{
	uint32_t volt = analogReadMilliVolts(pinBtns), hyst = 100;

	if (volt > (miliVolt_ButtonCancel - hyst) && volt < (miliVolt_ButtonCancel + hyst))
		return buttonCancel;
	else if (volt > (miliVolt_ButtonDown - hyst) && volt < (miliVolt_ButtonDown + hyst))
		return buttonDown;
	else if (volt > (miliVolt_ButtonUp - hyst) && volt < (miliVolt_ButtonUp + hyst))
		return buttonUp;
	else if (volt > (miliVolt_ButtonNext - hyst) && volt < (miliVolt_ButtonNext + hyst))
		return buttonNext;
	else if (volt > (miliVolt_ButtonOk - hyst) && volt < (miliVolt_ButtonOk + hyst))
		return buttonOk;
	else
		return buttonNone;
}

