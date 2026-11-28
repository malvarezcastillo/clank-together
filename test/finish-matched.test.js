import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store, now } from '../src/server/db.js';
import { Merger } from '../src/server/merge.js';

test('tasks of functions main already builds byte-identical are closed; their sent-back attempts retire', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.db.close());
  const user = Number(store.run(`INSERT INTO users (name, role, status, created_at) VALUES ('a', 'contributor', 'active', ?)`, now()).lastInsertRowid);
  const fn = (id, state, status) => {
    store.run(`INSERT INTO symbols (id, kind, created_at) VALUES (?, 'function', ?)`, id, now());
    const task = Number(store.run('INSERT INTO tasks (symbol_id, state, updated_at) VALUES (?, ?, ?)', id, state, now()).lastInsertRowid);
    if (status) store.run(`INSERT INTO func_status (symbol_id, file, status, score, commit_hash, updated_at) VALUES (?, 'a.c', ?, 1, 'c', ?)`, id, status, now());
    return task;
  };
  const exact = fn('fn_00001', 'open', 'exact');
  const cleanup = fn('fn_00002', 'needs_cleanup', 'match_unresolved');
  const sentBack = Number(store.run(`INSERT INTO attempts (task_id, user_id, base_commit, files_json, state, created_at) VALUES (?, ?, 'b', '{}', 'needs_cleanup', ?)`, cleanup, user, now()).lastInsertRowid);
  const mismatch = fn('fn_00003', 'open', 'mismatch');
  const review = fn('fn_00004', 'peer_review', 'exact');

  const merger = new Merger({ store, project: {}, config: {}, log: { info() {}, error() {} } });
  assert.equal(merger.finishMatchedTasks(), 2);
  const state = (id) => store.get('SELECT state FROM tasks WHERE id = ?', id).state;
  assert.equal(state(exact), 'done');
  assert.equal(state(cleanup), 'done');
  assert.equal(store.get('SELECT state FROM attempts WHERE id = ?', sentBack).state, 'superseded');
  assert.equal(state(mismatch), 'open', 'a function that still differs keeps its task');
  assert.equal(state(review), 'peer_review', 'work on its way is left to its own outcome');
  assert.equal(merger.finishMatchedTasks(), 0);
});
