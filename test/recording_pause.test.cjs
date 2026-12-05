const assert = require('node:assert/strict');
const fs = require('node:fs');
const {test} = require('node:test');

// Lee el archivo de produccion indicado por file.
const read = file => fs.readFileSync('src/' + file, 'utf8');
const main = read('main.cpp');
const grid = read('storage/grid_event_store.cpp');
const wave = read('storage/wave_event_store.cpp');
const history = read('storage/history_recorder.cpp');
const policy = read('storage/recording_pause.cpp');

test('la pausa se restaura antes del ADE y solo se aplica si NVS confirma', () => {
    assert.match(main, /loadRecordingPause\(\);[^]*?if \(meterInitAcquisition\(\)/);
    assert.match(policy, /getUChar\("pause", 0\)/);
    assert.match(policy, /putUChar\("pause", next\) == sizeof\(next\);\s*if \(saved\) recordingPaused.store\(paused\)/);
    assert.match(main, /paused \? "Reanudar guardado" : "Pausar guardado"/);
});

test('la pausa deja cerrar grabaciones abiertas y bloquea las nuevas', () => {
    assert.match(grid, /void GridEventStore::observe\([^]*?poll\(\);\s*if \(isRecordingPaused\(\)\) return;/);
    assert.match(grid, /if \(!skipStartupCapture\) startStartupCapture\(/);
    assert.match(grid, /bool gridEventStoreRequestTest[^]*?if \(isRecordingPaused\(\)/);
    assert.match(wave, /void waveEventStore::startCapture[^]*?\{\s*if \(isRecordingPaused\(\)\) return;/);
    assert.match(history, /if \(isRecordingPaused\(\)\) \{\s*store.flush\(\);\s*sampleScheduleReady = false;\s*return;/);
});

test('la pantalla, la prueba NAND y la web comparten el mismo ajuste', () => {
    assert.match(main, /setRecordingPaused\(!paused\)/);
    assert.match(read('ui/nand_sector_test.cpp'), /setRecordingPaused\(true\)/);
    const server = read('webserver.cpp');
    assert.match(server, /"\/recording\/maintenance", HTTP_GET \| HTTP_POST[^]*?X-PowerMeter-Maintenance[^]*?setRecordingPaused\(param->value\(\) == "1"\)/);
    const web = fs.readFileSync('data/index.js', 'utf8');
    assert.match(web, /\/recording\/maintenance[^]*?X-PowerMeter-Maintenance/);
});
