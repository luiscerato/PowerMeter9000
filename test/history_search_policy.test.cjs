const fs = require("node:fs");
const path = require("node:path");
const {execFileSync} = require("node:child_process");

const source = fs.readFileSync("src/storage/history_store.cpp", "utf8");
const search = source.slice(source.indexOf("bool HistoryStore::findPageAtOrBefore("), source.indexOf("// Evalua si el intervalo"));
const harness = `
#include <stdint.h>
namespace HistoryFormat {
struct PageHeader { uint8_t sequence[3] = {}; uint32_t timestamp = 0; };
}
struct NandPartitionInfo { uint16_t usableBlockCount = 0; };
struct WinbondSpiNand { static constexpr uint8_t pagesPerBlock = 64; };
struct Partition {
    constexpr void getInfo(NandPartitionInfo& info) const { info.usableBlockCount = 500; }
};
struct HistoryStore {
    Partition partition;
    int hole = -1;
    constexpr bool findPageAtOrBefore(uint32_t, uint16_t&, uint8_t&, uint32_t&, uint32_t&);
    // Simula una posicion cerca de la vuelta del anillo; block/page ubican la cabecera.
    constexpr bool readPlanHeader(uint16_t block, uint8_t page, HistoryFormat::PageHeader& h, bool& valid, bool& erased) {
        const uint32_t position = uint32_t(block) * 64 + page;
        valid = int(position) != hole;
        erased = !valid;
        const uint32_t sequence = position > 16000 ? position : position + 32000;
        for (uint8_t i = 0; i < 3; ++i) h.sequence[i] = sequence >> (8 * i);
        h.timestamp = position * 10;
        return true;
    }
    // Retrocede distance paginas desde block/page.
    constexpr bool previousPages(uint16_t& block, uint8_t& page, uint32_t distance) {
        const uint32_t position = uint32_t(block) * 64 + page;
        if (distance > position) return false;
        block = (position - distance) / 64;
        page = (position - distance) % 64;
        return true;
    }
    // Retrocede una pagina desde block/page.
    constexpr bool previousPage(uint16_t& block, uint8_t& page) { return previousPages(block, page, 1); }
    // Lee source como entero de 24 bits.
    constexpr uint32_t readUint24(const uint8_t* source) {
        return uint32_t(source[0]) | uint32_t(source[1]) << 8 | uint32_t(source[2]) << 16;
    }
};
${search.replace(/^bool /, "constexpr bool ")}

// Comprueba el salto grueso a otra vuelta y un hueco vecino; sin parametros.
constexpr bool findPastRange() {
    HistoryStore store;
    uint16_t block = 20000 / 64;
    uint8_t page = 20000 % 64;
    uint32_t sequence = 20000, reads = 0;
    store.hole = 19998;
    return store.findPageAtOrBefore(199980, block, page, sequence, reads) && sequence == 19997 && reads > 2 && reads < 15;
}
static_assert(findPastRange(), "search must refine an overshoot and cross a short gap");
`;
const output = path.join(".pio", "build", "history-search-test.cpp");
fs.mkdirSync(path.dirname(output), {recursive: true});
fs.writeFileSync(output, harness);
const compiler = process.env.CXX || path.join(process.env.USERPROFILE,
    ".platformio/packages/toolchain-xtensa-esp32/bin/xtensa-esp32-elf-g++.exe");
execFileSync(compiler, ["-std=c++14", "-fsyntax-only", output], {stdio: "inherit"});
