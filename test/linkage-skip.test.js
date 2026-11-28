import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Store, now } from '../src/server/db.js';
import { Repo } from '../src/server/git.js';
import { Merger } from '../src/server/merge.js';

test('functions annotated in a linkage prelude need no decompilation; game units keep their tasks', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-linkage-'));
  const store = new Store(':memory:');
  t.after(() => {
    store.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();
  git('init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(dir, 'Source', 'Linkage', 'Source'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Source', 'A.cpp'), '// FUNCTION: fn_00003\nint a() { return 1; }\n');
  fs.writeFileSync(path.join(dir, 'Source', 'Linkage', 'Source', 'A.cpp.h'),
    '#pragma once\n// OFFSET: 0x00401000\n// FUNCTION: fn_00001\ntemplate std::set<int>::~set();\n// FUNCTION: fn_00002\ntemplate std::map<int, int>::~map();\n');
  git('add', '-A');
  git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'base');

  for (const [id, state] of [['fn_00001', 'done'], ['fn_00002', 'open'], ['fn_00003', 'open']]) {
    store.run(`INSERT INTO symbols (id, kind, created_at) VALUES (?, 'function', ?)`, id, now());
    store.run('INSERT INTO tasks (symbol_id, state, updated_at) VALUES (?, ?, ?)', id, state, now());
  }
  const merger = new Merger({ store, repo: new Repo(dir), project: { unitPrelude: 'Source/Linkage' }, config: {}, log: { info() {}, error() {} } });

  assert.deepEqual(merger.skipLinkageInstantiations('HEAD').sort(), ['fn_00001', 'fn_00002']);
  const row = (id) => store.get('SELECT s.skip_reason, t.state FROM symbols s JOIN tasks t ON t.symbol_id = s.id WHERE s.id = ?', id);
  assert.deepEqual({ ...row('fn_00001') }, { skip_reason: 'runtime_library', state: 'skipped' });
  assert.deepEqual({ ...row('fn_00002') }, { skip_reason: 'runtime_library', state: 'skipped' });
  assert.deepEqual({ ...row('fn_00003') }, { skip_reason: null, state: 'open' }, 'game source is still a decompile task');
  assert.deepEqual(merger.skipLinkageInstantiations('HEAD'), [], 'already skipped');

  const plain = new Merger({ store, repo: new Repo(dir), project: {}, config: {}, log: { info() {}, error() {} } });
  assert.deepEqual(plain.skipLinkageInstantiations('HEAD'), [], 'projects without a prelude folder are unchanged');
});
