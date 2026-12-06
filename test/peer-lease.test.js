import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store, now } from '../src/server/db.js';
import { PeerReviews } from '../src/server/peer.js';

function fixture(files = {}) {
  const store = new Store(':memory:');
  store.run(`INSERT INTO versions (id, sha256, file, size, is_current, created_at) VALUES ('1.0', 'x', 'x', 1, 1, ?)`, now());
  const user = (name) => ({ id: Number(store.run(`INSERT INTO users (name, role, status, created_at) VALUES (?, 'contributor', 'active', ?)`, name, now()).lastInsertRowid) });
  const author = user('author');
  store.run(`INSERT INTO symbols (id, kind, created_at) VALUES ('fn_00001', 'function', ?)`, now());
  const taskId = Number(store.run(`INSERT INTO tasks (symbol_id, state, updated_at) VALUES ('fn_00001', 'peer_review', ?)`, now()).lastInsertRowid);
  const attemptId = Number(store.run(`INSERT INTO attempts (task_id, user_id, base_commit, files_json, state, created_at) VALUES (?, ?, 'base', ?, 'peer_review', ?)`, taskId, author.id, JSON.stringify(files), now()).lastInsertRowid);
  return { store, user, attemptId };
}

test('a review claim carries each submitted definition, not the whole files', () => {
  const unit = ['int other() { return 1; }', '// FUNCTION: fn_00001', 'int f(int x) {', '  return x + 1;', '}', 'int tail() { return 2; }', ''].join('\n');
  const { store, user, attemptId } = fixture({ 'src/unit.cpp': unit });
  const peers = new PeerReviews({ store, project: { matchPolicy: {} } });
  const claim = peers.claim(user('reviewer'), attemptId);
  assert.deepEqual(claim.functions[0].source, { file: 'src/unit.cpp', line: 2, text: '// FUNCTION: fn_00001\nint f(int x) {\n  return x + 1;\n}' });
  assert.equal(claim.submission.files, undefined);
  assert.deepEqual(claim.submission.fileSizes, { 'src/unit.cpp': Buffer.byteLength(unit) });
  assert.equal(peers.context(attemptId, null, { fullFiles: true }).submission.files['src/unit.cpp'], unit);
});

test('renewing extends live peer leases only', () => {
  const { store, user, attemptId } = fixture();
  const peers = new PeerReviews({ store, project: { matchPolicy: {} } });
  const reviewer = user('reviewer');
  const late = user('late');
  peers.claim(reviewer, attemptId);
  store.run('UPDATE peer_leases SET expires_at = ? WHERE reviewer_id = ?', now() + 1000, reviewer.id);
  store.run('INSERT INTO peer_leases (attempt_id, reviewer_id, expires_at) VALUES (?, ?, ?)', attemptId, late.id, now() - 1000);
  const before = now();
  assert.equal(peers.renew(reviewer), 1);
  assert.ok(store.get('SELECT expires_at FROM peer_leases WHERE reviewer_id = ?', reviewer.id).expires_at >= before + 5 * 60_000);
  assert.equal(peers.renew(late, [attemptId]), 0, 'an expired lease is not revived');
});

test('a peer review claim lasts five minutes by default', () => {
  const { store, user, attemptId } = fixture();
  const peers = new PeerReviews({ store, project: { matchPolicy: {} } });
  const before = now();
  peers.claim(user('reviewer'), attemptId);
  const { expires_at: expires } = store.get('SELECT expires_at FROM peer_leases WHERE attempt_id = ?', attemptId);
  assert.ok(expires >= before + 5 * 60_000 && expires <= now() + 5 * 60_000);
});

test('leases taken under a longer limit are cut to the current one when the service starts', () => {
  const { store, user, attemptId } = fixture();
  const holder = user('holder');
  store.run('INSERT INTO peer_leases (attempt_id, reviewer_id, expires_at) VALUES (?, ?, ?)', attemptId, holder.id, now() + 60 * 60_000);
  new PeerReviews({ store, project: { matchPolicy: {} } });
  const { expires_at: expires } = store.get('SELECT expires_at FROM peer_leases WHERE attempt_id = ?', attemptId);
  assert.ok(expires <= now() + 5 * 60_000);
});
