import { test } from 'node:test';
import assert from 'node:assert/strict';
import { virtualizedChanges } from '../src/shared/virtualized.js';
import { Verifier } from '../src/server/verify.js';

const REAL = [
  '// OFFSET: 0x0065AA70',
  '// FUNCTION: fn_05134',
  '// VIRTUALIZED: 2026-01-07 0x00659C00',
  'void A::Process(const unsigned char* in) const {',
  '  unsigned x = in[0];',
  '  Mix(x);',
  '}',
  '',
  '// OFFSET: 0x0065ACF0',
  '// FUNCTION: fn_05135',
  'void A::Other() {',
  '  Plain();',
  '}',
].join('\n');

const STUB = REAL.replace('  unsigned x = in[0];\n  Mix(x);', '  volatile unsigned char frame[20];\n  frame[0] = 0;\n  reinterpret_cast<void (*)()>(0x021ca21e)();');

test('replacing a VIRTUALIZED body is a change, whatever it scores', () => {
  assert.deepEqual(virtualizedChanges({ 'a.cpp': STUB }, { 'a.cpp': REAL }), [{ file: 'a.cpp', id: 'fn_05134', change: 'body' }]);
});

test('changing, adding or removing the marker are changes', () => {
  const moved = REAL.replace('2026-01-07 0x00659C00', '2025-12-02 0x00603EF0');
  assert.deepEqual(virtualizedChanges({ 'a.cpp': moved }, { 'a.cpp': REAL }), [{ file: 'a.cpp', id: 'fn_05134', change: 'marker' }]);
  const dropped = REAL.replace('// VIRTUALIZED: 2026-01-07 0x00659C00\n', '');
  assert.deepEqual(virtualizedChanges({ 'a.cpp': dropped }, { 'a.cpp': REAL }), [{ file: 'a.cpp', id: 'fn_05134', change: 'removed' }]);
  assert.deepEqual(virtualizedChanges({ 'a.cpp': REAL }, { 'a.cpp': dropped }), [{ file: 'a.cpp', id: 'fn_05134', change: 'added' }]);
});

test('deleting the file removes its VIRTUALIZED functions', () => {
  assert.deepEqual(virtualizedChanges({ 'a.cpp': null }, { 'a.cpp': REAL }), [{ file: 'a.cpp', id: 'fn_05134', change: 'removed' }]);
});

test('edits elsewhere in the file, reformatting blank lines, or the unmarked neighbour are not changes', () => {
  const neighbour = REAL.replace('  Plain();', '  Plain();\n  More();');
  assert.deepEqual(virtualizedChanges({ 'a.cpp': neighbour }, { 'a.cpp': REAL }), []);
  const spaced = REAL.replace('  Mix(x);', '\n  Mix(x);');
  assert.deepEqual(virtualizedChanges({ 'a.cpp': spaced }, { 'a.cpp': REAL }), []);
  assert.deepEqual(virtualizedChanges({ 'a.cpp': REAL }, { 'a.cpp': REAL }), []);
});

function gate(role, files, base) {
  const v = Object.create(Verifier.prototype);
  v.store = { get: () => (role ? { role } : undefined) };
  v.repo = { showMany: (_commit, paths) => paths.map((p) => [p, base[p] ?? null]) };
  v.project = { vendored: [] };
  return v.virtualizedGate(files, 'base', 1);
}

test('only maintainers and admins pass the gate', () => {
  const files = { 'a.cpp': STUB };
  const base = { 'a.cpp': REAL };
  for (const role of ['contributor', 'reviewer']) {
    assert.equal(gate(role, files, base).length, 1, role);
  }
  assert.deepEqual(gate('maintainer', files, base), []);
  assert.deepEqual(gate('admin', files, base), []);
  assert.equal(gate(null, files, base).length, 1, 'an unknown author has no role');
});
