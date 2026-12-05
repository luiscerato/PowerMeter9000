const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const output = path.resolve('.pio/build/web-response-patch-test');
const target = path.join(output, 'test/ESPAsyncWebServer/src/WebResponses.cpp');
const allocation = '    uint8_t *buf = (uint8_t *)malloc(outLen + headLen);';
const source = `${allocation}
    if (!buf) {
      request->abort();
      return 0;
    }

    if (headLen) {}
    if (!_chunked) {
      outLen = readLen + headLen;
    }
    if (outLen) {
      _writtenLength += request->client()->write((const char *)buf, outLen);
    }
`;
fs.mkdirSync(path.dirname(target), {recursive: true});
fs.writeFileSync(target, source);
const python = path.join(process.env.USERPROFILE, '.esphome-venv/Scripts/python.exe');
const script = `import ast,sys
from pathlib import Path
tree = ast.parse(Path("tools/patch_async_webserver.py").read_text(encoding="utf-8"))
tree.body = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == "patchResponseAllocation"]
exec(compile(tree, "<patch>", "exec"))
patchResponseAllocation(Path(sys.argv[1]))
`;
execFileSync(python, ['-c', script, target], {stdio: 'inherit'});
const patched = fs.readFileSync(target, 'utf8');
assert.match(patched, /outLen = 2 \* CONFIG_LWIP_TCP_MSS;[^]*if \(!outLen\)[^]*malloc\(outLen \+ headLen\)/);
assert.match(patched, /if \(!readLen && _sendContentLength && _sentLength < _contentLength\)[^]*free\(buf\);[^]*_state = RESPONSE_FAILED;/);
assert.match(patched, /if \(written != outLen\)[^]*_state = RESPONSE_FAILED;/);
assert.doesNotMatch(patched, /request->abort\(\)/);
execFileSync(python, ['-c', script, target], {stdio: 'inherit'});
assert.equal(fs.readFileSync(target, 'utf8'), patched, 'Patch is idempotent');
fs.writeFileSync(target, 'a newer implementation without the expected allocation');
assert.throws(() => execFileSync(python, ['-c', script, target], {stdio: 'pipe'}), 'Unknown versions must fail visibly');
console.log('PASS: salida TCP llena espera antes de malloc, parche idempotente y cambio de version detectado.');
