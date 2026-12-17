const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const storePath = path.join(__dirname, '..', 'src', 'storage', 'grid_event_store.cpp');
const headerPath = path.join(__dirname, '..', 'src', 'storage', 'grid_event_store.h');
const statusPath = path.join(__dirname, '..', 'src', 'web', 'events_http.cpp');

// Verifica que un arranque conserve su evento FAST pero no dispare una captura Wave.
test('startup events do not request Wave captures', () => {
    const source = fs.readFileSync(storePath, 'utf8');
    const header = fs.readFileSync(headerPath, 'utf8');
    assert.doesNotMatch(source + header, /startupWavePending/);
    assert.match(source, /void GridEventStore::startStartupCapture[\s\S]*?confirmCandidate\(candidate, sampleMs, sampleMs\);/);
    assert.match(source, /const bool startup = candidate\.sourceFlags[\s\S]*?if \(!startup && waveCaptureAllows/);
});

// Confirma que el estado publique tanto inicios de captura como las ya persistidas.
test('event status reports Wave capture attempts and completions', () => {
    const status = fs.readFileSync(statusPath, 'utf8');
    assert.match(status, /wave\.captures/);
    assert.match(status, /objAppendUInt\("req", wave\.captures\)/);
    assert.match(status, /objAppendUInt\("done", wave\.committed\)/);
});
