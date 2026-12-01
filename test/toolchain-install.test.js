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
    env: { INCLUDE: '${TC}\\include' },
    shapes: [[]],
    units: {},
    shapeToolchains: { 0: 'kit-vc90', 1: 'kit-missing' },
    toolchains: { 'kit-vc90': { compiler: '${TC}/VC/bin/cl.exe', env: { INCLUDE: '${TC}\\VC\\include' } } },
  }));
  fs.writeFileSync(path.join(dir, 'data/toolchain.lock.json'), JSON.stringify({ 'kit-vc90': { clSha256: sha256('vc9') } }));
  fs.mkdirSync(path.join(dir, '.td'));
  const kept = { type: 'docker', image: 'other' };
  fs.writeFileSync(path.join(dir, '.td/config.json'), JSON.stringify({ server: `http://127.0.0.1:${server.address().port}`, token: 't', runners: { elsewhere: kept } }));

  const { Workspace } = await import('../src/client/workspace.js');
  const { toolchainInstall } = await import('../src/client/ops.js');
  const ws = new Workspace(dir);
  const smoked = [];
  const result = await toolchainInstall(ws, { log: () => {}, smoke: async (name, runner, env) => smoked.push([name, runner.clPath, env.INCLUDE]) });

  const runners = JSON.parse(fs.readFileSync(path.join(dir, '.td/config.json'), 'utf8')).runners;
  assert.deepEqual(runners.elsewhere, kept, 'a runner it does not install stays');
  assert.equal(fs.readFileSync(runners.kit.clPath, 'utf8'), 'v142');
  assert.equal(fs.readFileSync(runners['kit-vc90'].clPath, 'utf8'), 'vc9');
  assert.equal(result.toolchains['kit-vc90'].matchesLock, true);
  assert.deepEqual(result.missing, ['kit-missing'], 'a toolchain the server has no package for is reported');
  assert.deepEqual(result.env, { RODECOMP_TOOLCHAIN: runners.kit.toolchainRoot, RODECOMP_KIT_VC90_TOOLCHAIN: runners['kit-vc90'].toolchainRoot });
  assert.deepEqual(smoked, [
    ['kit', runners.kit.clPath, '${TC}\\include'],
    ['kit-vc90', runners['kit-vc90'].clPath, '${TC}\\VC\\include'],
  ], 'every installed kit is test-compiled with its own include environment');

  // A kit that cannot compile fails the install, naming the kit.
  await assert.rejects(
    toolchainInstall(new Workspace(dir), { log: () => {}, smoke: async (name) => { if (name === 'kit-vc90') throw new Error(`the ${name} compiler is installed but a test compile failed`); } }),
    /kit-vc90 compiler is installed but a test compile failed/,
  );
});

// A minimal PE header: PE32 (32-bit) or PE32+ (64-bit) optional header magic.
function peStub(is64) {
  const b = Buffer.alloc(0x200);
  b.writeUInt16LE(0x5a4d, 0);
  b.writeUInt32LE(0x80, 0x3c);
  b.writeUInt32LE(0x4550, 0x80);
  b.writeUInt16LE(is64 ? 0x8664 : 0x14c, 0x84);
  b.writeUInt16LE(is64 ? 0x20b : 0x10b, 0x98);
  return b;
}

test('td toolchain install on Linux: a 32-bit compiler that wine cannot run asks for 32-bit wine', { skip: os.platform() === 'win32' && 'wine runners only off Windows' }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'td-home-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-ws-'));
  // A wine with only 64-bit support: prints the banner for PE32+ and nothing for PE32, exit 0 both.
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'wine'), '#!/bin/sh\n[ "$1" = --version ] && { echo wine-8.0; exit 0; }\nhead -c 160 "$1" | grep -q "$(printf \'\\013\\002\')" && echo "Microsoft (R) C/C++ Optimizing Compiler"\nexit 0\n', { mode: 0o755 });
  const saved = { HOME: process.env.HOME, PATH: process.env.PATH };
  process.env.HOME = home;
  process.env.PATH = `${bin}:${process.env.PATH}`;
  t.after(() => {
    Object.assign(process.env, saved);
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const main = tarGz({ 'toolchain/bin/cl.exe': peStub(true) });
  const vc90 = tarGz({ 'toolchain/VC/bin/cl.exe': peStub(false) });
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
    shapeToolchains: { 0: 'kit-vc90' },
    toolchains: { 'kit-vc90': { compiler: '${TC}/VC/bin/cl.exe' } },
  }));
  fs.mkdirSync(path.join(dir, '.td'));
  fs.writeFileSync(path.join(dir, '.td/config.json'), JSON.stringify({ server: `http://127.0.0.1:${server.address().port}`, token: 't' }));

  const { Workspace } = await import('../src/client/workspace.js');
  const { toolchainInstall } = await import('../src/client/ops.js');
  await assert.rejects(toolchainInstall(new Workspace(dir), { log: () => {}, smoke: async () => {} }), /kit-vc90 compiler is a 32-bit Windows program.*wine32:i386/);
});
