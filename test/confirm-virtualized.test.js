import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Store, now } from '../src/server/db.js';
import { createApp, openServer } from '../src/server/app.js';
import { buildPe } from './helpers.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const quiet = { info() {}, error() {}, warn() {} };

const STUB = 0x401000;
const PLAIN = 0x401100;
const UNMARKED = 0x401040;

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-confirm-virtualized-'));
  const text = Buffer.alloc(0x200, 0xcc);
  // Protector stubs: prologue, then jmp into .vm, which has no bytes in the file.
  for (const at of [STUB, UNMARKED]) {
    const stub = Buffer.from([0x55, 0x8b, 0xec, 0x83, 0xec, 0x18, 0xe9, 0, 0, 0, 0]);
    stub.writeInt32LE(0x1000800 - (at + 11), 7);
    stub.copy(text, at - STUB);
  }
  Buffer.from([0x55, 0x8b, 0xec, 0x5d, 0xc3]).copy(text, PLAIN - STUB);
  const pe = buildPe({
    sections: [
      { name: '.text', rva: 0x1000, data: text },
      { name: '.vm', rva: 0xc00000, data: Buffer.alloc(0x10), virtualSize: 0x100000 },
    ],
  });
  const exe = path.join(dir, 'target.exe');
  fs.writeFileSync(exe, pe);

  fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify({ listen: { host: '127.0.0.1', port: 0 } }));
  const repoDir = path.join(dir, 'repo');
  fs.cpSync(path.join(ROOT, 'template'), repoDir, { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  const git = (...a) => execFileSync('git', a, { cwd: repoDir, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  const store = new Store(path.join(dir, 'td.sqlite'));
  store.run('INSERT INTO versions (id, sha256, file, size, is_current, created_at) VALUES (?, ?, ?, ?, 1, ?)', 'v', 'x', exe, pe.length, now());
  const ids = {};
  for (const [key, addr] of [['stub', STUB], ['plain', PLAIN], ['unmarked', UNMARKED]]) {
    ids[key] = store.ensureSymbol({ kind: 'function', versionId: 'v', addr, size: 17, name: key }).symbol.id;
  }
  for (const id of Object.values(ids)) {
    store.run("INSERT INTO func_status (symbol_id, file, status, score, commit_hash, updated_at, confirmed) VALUES (?, 'src/v.cpp', 'mismatch', 0.1, 'c', 1, 0)", id);
    store.run("INSERT INTO tasks (symbol_id, state, updated_at) VALUES (?, 'done', 1)", id);
  }
  fs.writeFileSync(path.join(repoDir, 'src/v.cpp'), [
    `// FUNCTION: ${ids.stub}`, '// VIRTUALIZED: emulated 0x01000800', 'void Stub() {}', '',
    `// FUNCTION: ${ids.plain}`, '// VIRTUALIZED: emulated 0x01000800', 'void Plain() {}', '',
    `// FUNCTION: ${ids.unmarked}`, 'void Unmarked() {}', '',
  ].join('\n'));
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '-qm', 'seed');

  store.db.close();

  const ctx = openServer(dir, { log: quiet });
  const user = (role) => {
    const id = Number(ctx.store.run("INSERT INTO users (name, role, status, created_at) VALUES (?, ?, 'active', ?)", `u_${role}`, role, now()).lastInsertRowid);
    return ctx.accounts.createApiToken(id, 'test').token;
  };
  const tokens = { admin: user('admin'), maintainer: user('maintainer') };
  const server = createApp(ctx);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    ctx.store.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const confirm = async (id, body, token = tokens.admin) => {
    const res = await fetch(`${base}/api/admin/symbols/${id}/confirm-virtualized`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const confirmed = (id) => ctx.store.get('SELECT confirmed FROM func_status WHERE symbol_id = ?', id).confirmed;
  return { ids, tokens, confirm, confirmed, store: ctx.store };
}

test('an admin confirms a VIRTUALIZED function whose original is a protector stub', async (t) => {
  const f = await fixture(t);
  const reason = 'body recovered by emulating the VM';
  assert.equal((await f.confirm(f.ids.stub, { reason }, f.tokens.maintainer)).status, 403);
  assert.equal((await f.confirm(f.ids.stub, {})).status, 400);
  assert.equal(f.confirmed(f.ids.stub), 0);

  const ok = await f.confirm(f.ids.stub, { reason });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(f.confirmed(f.ids.stub), 1);
  const ev = f.store.get("SELECT data FROM events WHERE type = 'virtualized_confirmed'");
  assert.equal(JSON.parse(ev.data).reason, reason);
  assert.equal((await f.confirm(f.ids.stub, { reason })).status, 409, 'already done');
});

test('no confirmation without the marker on main or a stub in the original', async (t) => {
  const f = await fixture(t);
  const reason = 'r';
  const unmarked = await f.confirm(f.ids.unmarked, { reason });
  assert.equal(unmarked.status, 409);
  assert.match(unmarked.body.error, /no \/\/ VIRTUALIZED: marker/);
  const plain = await f.confirm(f.ids.plain, { reason });
  assert.equal(plain.status, 409);
  assert.match(plain.body.error, /not a protector stub/);
  assert.equal(f.confirmed(f.ids.unmarked), 0);
  assert.equal(f.confirmed(f.ids.plain), 0);
});
