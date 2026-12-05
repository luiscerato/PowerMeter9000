const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');

const source = fs.readFileSync('src/storage/winbond_spi_nand.cpp', 'utf8');
const methods = source.slice(source.indexOf('bool W25N02Kv::programPage('), source.indexOf('bool W25N02Kv::readPage('))
    .replace(/bool W25N02Kv::/g, 'constexpr bool W25N02Kv::');
const harness = `
#include <stddef.h>
#include <stdint.h>
struct W25N02KvTiming {};
enum class WinbondSpiNandModel { w25n02kv, unknown };
constexpr int LOW = 0, HIGH = 1;
constexpr void digitalWrite(int, int) {}
constexpr uint32_t micros() { return 0; }
struct Bus {
    uint8_t bytes[7]{};
    unsigned count = 0;
    size_t payload = 0;
    constexpr void transfer(uint8_t byte) { bytes[count++] = byte; }
    constexpr void writeBytes(const uint8_t*, size_t length) { payload = length; }
};
struct W25N02Kv {
    static constexpr unsigned pageDataSize = 2048, sectorDataSize = 512, pagesPerBlock = 64;
    static constexpr uint8_t commandWriteEnable = 6, commandProgramLoad = 2, commandProgramExecute = 16;
    static constexpr uint8_t configurationRegister = 0xb0, eccEnableMask = 0x10;
    WinbondSpiNandModel detectedModel = WinbondSpiNandModel::w25n02kv;
    struct { unsigned blockCount = 2048; } detectedGeometry;
    int settings = 0, chipSelectPin = 0, enables = 0;
    uint8_t config = eccEnableMask, finalStatus = 0;
    Bus spi;
    constexpr bool waitReady(unsigned ms, uint8_t& status, W25N02KvTiming*, unsigned = 0, unsigned = 0) {
        status = ms == 1000 ? finalStatus : 0; return true;
    }
    constexpr uint8_t readStatus(uint8_t, W25N02KvTiming*) { return config; }
    constexpr void sendCommand(uint8_t, W25N02KvTiming*) { ++enables; }
    constexpr bool beginSpiTransaction(int, W25N02KvTiming*) { return true; }
    constexpr void endSpiTransaction(uint32_t, W25N02KvTiming*) {}
    constexpr bool programPage(uint32_t, const uint8_t*, size_t, uint8_t&, W25N02KvTiming* = nullptr);
    constexpr bool programSector(uint32_t, uint8_t, const uint8_t*, uint8_t&, W25N02KvTiming* = nullptr);
    constexpr bool programData(uint32_t, uint16_t, const uint8_t*, size_t, uint8_t&, W25N02KvTiming*);
};
${methods}
// Verifica columnas y trama SPI de sectores, argumentos invalidos y API anterior; sin parametros.
constexpr bool programCases() {
    uint8_t data[2048]{}, status = 0;
    for (uint8_t sector = 0; sector < 4; ++sector) {
        W25N02Kv nand;
        if (!nand.programSector(0x10203, sector, data, status) || nand.enables != 1 || nand.spi.payload != 512 ||
            nand.spi.count != 7 || nand.spi.bytes[0] != 2 || nand.spi.bytes[1] != sector * 2 || nand.spi.bytes[2] ||
            nand.spi.bytes[3] != 16 || nand.spi.bytes[4] != 1 || nand.spi.bytes[5] != 2 || nand.spi.bytes[6] != 3) return false;
    }
    W25N02Kv nand;
    if (nand.programSector(0, 4, data, status) || nand.programSector(131072, 0, data, status) ||
        nand.programSector(0, 0, nullptr, status)) return false;
    nand.config = 0;
    if (nand.programSector(0, 0, data, status)) return false;
    nand.config = 0x10;
    nand.detectedModel = WinbondSpiNandModel::unknown;
    if (nand.programSector(0, 0, data, status) || nand.enables || nand.spi.count) return false;
    nand.finalStatus = 8;
    return !nand.programPage(0, data, 2048, status) && status == 8 && nand.enables == 1 &&
        nand.spi.payload == 2048 && nand.spi.bytes[1] == 0 && nand.spi.bytes[2] == 0;
}
static_assert(programCases(), "NAND partial program command and validation");
`;
const output = path.join('.pio', 'build', 'nand-sector-program-test.cpp');
fs.mkdirSync(path.dirname(output), {recursive: true});
fs.writeFileSync(output, harness);
const compiler = path.join(process.env.USERPROFILE, '.platformio/packages/toolchain-xtensa-esp32/bin/xtensa-esp32-elf-g++.exe');
execFileSync(compiler, ['-std=c++14', '-fsyntax-only', output], {stdio: 'inherit'});
console.log('PASS: cuatro columnas ECC, rechazo de parametros invalidos y API de pagina completa.');
