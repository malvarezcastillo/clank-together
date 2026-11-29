import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

// A .tar.gz of `files` (name -> text), ustar headers only.
function tarGz(files) {
  const blocks = [];
  for (const [name, text] of Object.entries(files)) {
    const body = Buffer.from(text);
    const h = Buffer.alloc(512);
    h.write(name, 0);
    h.write('0000644\0', 100);
    h.write(body.length.toString(8).padStart(11, '0') + '\0', 124);
    h.write('00000000000\0', 136);
    h[156] = '0'.charCodeAt(0);
    h.write('ustar\0', 257);
    h.write('00', 263);
    h.fill(' ', 148, 156);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    blocks.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return zlib.gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

test('td toolchain install: the default compiler and every extra one, keeping other runners', { skip: os.platform() !== 'win32' && 'native runners only on Windows' }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'td-home-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-ws-'));
  const saved = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
  process.env.USERPROFILE = process.env.HOME = home;
  t.after(() => {
    Object.assign(process.env, saved);
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const main = tarGz({ 'toolchain/bin/cl.exe': 'v142' });
  const vc90 = tarGz({ 'toolchain/VC/bin/cl.exe': 'vc9' });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/api/toolchain') {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({
        available: true, sha256: sha256(main), size: main.length, root: 'toolchain',
        extra: [{ name: 'kit-vc90', sha256: sha256(vc90), size: vc90.length, root: 'toolchain' }],
      }));
    }
    if (url.pathname === '/api/toolchain/download') return res.end(url.searchParams.get('name') === 'kit-vc90' ? vc90 : main);
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  fs.mkdirSync(path.join(dir, 'data'));
  fs.writeFileSync(path.join(dir, 'data/decomp.json'), JSON.stringify({ toolchain: 'kit', compileCommands: 'data/compile.json' }));
  fs.writeFileSync(path.join(dir, 'data/compile.json'), JSON.stringify({
    compiler: '${TC}/bin/cl.exe',
    shapes: [[]],
    units: {},
    shapeToolchains: { 0: 'kit-vc90', 1: 'kit-missing' },
    toolchains: { 'kit-vc90': { compiler: '${TC}/VC/bin/cl.exe' } },
  }));
  fs.writeFileSync(path.join(dir, 'data/toolchain.lock.json'), JSON.stringify({ 'kit-vc90': { clSha256: sha256('vc9') } }));
  fs.mkdirSync(path.join(dir, '.td'));
  const kept = { type: 'docker', image: 'other' };
  fs.writeFileSync(path.join(dir, '.td/config.json'), JSON.stringify({ server: `http://127.0.0.1:${server.address().port}`, token: 't', runners: { elsewhere: kept } }));

  const { Workspace } = await import('../src/client/workspace.js');
  const { toolchainInstall } = await import('../src/client/ops.js');
  const ws = new Workspace(dir);
  const result = await toolchainInstall(ws, { log: () => {} });

  const runners = JSON.parse(fs.readFileSync(path.join(dir, '.td/config.json'), 'utf8')).runners;
  assert.deepEqual(runners.elsewhere, kept, 'a runner it does not install stays');
  assert.equal(fs.readFileSync(runners.kit.clPath, 'utf8'), 'v142');
  assert.equal(fs.readFileSync(runners['kit-vc90'].clPath, 'utf8'), 'vc9');
  assert.equal(result.toolchains['kit-vc90'].matchesLock, true);
  assert.deepEqual(result.missing, ['kit-missing'], 'a toolchain the server has no package for is reported');
});
