const {execFileSync} = require('node:child_process');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {test} = require('node:test');
const assert = require('node:assert/strict');

test('MQTT nace activo si no hay preferencia y respeta el ajuste guardado', () => {
    const source = readFileSync('src/network_diagnostics.cpp', 'utf8');
    assert.match(source, /mqttRecoveryEnabled\{true\}/);
    assert.match(source, /mqttRecoveryEnabled = options\.getBool\("mqtt-restart", true\)/);
    assert.match(source, /options\.putBool\("mqtt-restart", enabled\)/);
});

test('MQTT espera una hora, limita los reintentos y rearma tras una conexion estable', () => {
    const source = `
        ${readFileSync('src/mqtt_recovery_policy.h','utf8').replace('#pragma once','').replace('bool update(', 'constexpr bool update(')}
        // Simula la perdida de MQTT, una caida Wi-Fi y el reinicio; sin parametros.
        constexpr bool run() {
            uint32_t attempted = 0;
            mqttRecoveryPolicy before;
            if (before.update(1, false, false, attempted)) return false;
            if (before.update(10, true, false, attempted)) return false;
            if (before.update(3600009, true, false, attempted)) return false;
            if (!before.update(3600010, true, false, attempted)) return false;
            if (before.update(3600011, false, false, attempted)) return false;
            if (before.update(4000000, true, false, attempted)) return false;
            if (before.update(7599999, true, false, attempted)) return false;
            if (!before.update(7600000, true, false, attempted)) return false;
            attempted = 1;
            mqttRecoveryPolicy after;
            if (after.update(0, true, false, attempted)) return false;
            if (after.update(3700000, true, false, attempted)) return false;
            after.update(3700001, true, true, attempted);
            after.update(3760000, true, true, attempted);
            if (!attempted) return false;
            after.update(3760001, true, true, attempted);
            if (attempted) return false;
            const uint32_t start = UINT32_MAX - 1000U;
            after.update(start, true, false, attempted);
            return after.update(start + 3600000U, true, false, attempted);
        }
        static_assert(run(), "invalid MQTT recovery timing");
        ${readFileSync('src/heap_recovery_policy.h','utf8').replace('#pragma once','').replace('bool update(', 'constexpr bool update(')}
        // Simula recuperacion transitoria, bloqueo luego del reinicio y rearme.
        constexpr bool heapRun() {
            uint32_t attempted = 0;
            heapRecoveryPolicy before;
            if (before.update(0, 4095, attempted)) return false;
            if (before.update(29999, 4095, attempted)) return false;
            if (before.update(30000, 4096, attempted)) return false;
            if (before.update(35000, 4095, attempted)) return false;
            if (!before.update(65000, 4095, attempted)) return false;
            attempted = 1;
            heapRecoveryPolicy after;
            if (after.update(0, 4095, attempted)) return false;
            if (after.update(50000, 4095, attempted)) return false;
            after.update(55000, 8192, attempted);
            after.update(174999, 8192, attempted);
            if (!attempted) return false;
            after.update(175000, 8192, attempted);
            if (attempted) return false;
            after.update(180000, 4095, attempted);
            return after.update(210000, 4095, attempted);
        }
        static_assert(heapRun(), "invalid heap recovery timing");
    `;
    const compiler = process.env.CXX || join(process.env.USERPROFILE, '.platformio/packages/toolchain-xtensa-esp32/bin/xtensa-esp32-elf-g++.exe');
    execFileSync(compiler, ['-std=c++14', '-fsyntax-only', '-I', 'src', '-x', 'c++', '-'], {input:source, stdio:['pipe','inherit','inherit']});
});
