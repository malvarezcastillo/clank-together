import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCoff, buildPe } from './helpers.js';
import { CoffObject } from '../src/shared/coff.js';
import { PEImage } from '../src/shared/pe.js';
import { compareX86Handler } from '../src/shared/x86-eh.js';

const textVa = 0x401000, metaVa = 0x801000, importVa = 0x811000;
const nothrow = '??3@YAXPAXABUnothrow_t@std@@@Z';
const stub = Buffer.from('b800000000e900000000', 'hex');
const rel = (offset, symbolIndex, type = 6) => ({ offset, symbolIndex, type });
const call = (b, off, target) => b.writeInt32LE(target - (textVa + off + 4), off);

// Build real COFF records and a separately laid out PE, including its import directory and fixups.
// The final state is deliberately far from the first; all states must be visited even if they
// call the same runtime target. The helper variant has a second EH graph and a recursive edge.
function graph({ states = 1, callback, arrayBase = '8b45f00548010000', forwarder, copy = false, unbound = false, guarded = false, helper = !!callback || !!forwarder, name = nothrow, patch, omitFixup, stride = callback ? 16 + arrayBase.length / 2 : guarded ? 11 : 8, boundAt, sameCopy } = {}) {
  const names = [], sym = (name, section, value = 0, type = 0) => {
    names.push({ name, section, value, type, storageClass: section ? 3 : 2 });
    return names.length - 1;
  };
  const fn = (name, section, value) => sym(name, section, value, 0x20);
  const owner = fn('_owner', 1, 0), handler = fn('__ehhandler$_owner', 2, 0);
  const info = sym('__ehfuncinfo$_owner', 3), unwind = sym('__unwindtable$_owner', 3, 36);
  const helperName = callback ? '??1Element@@QAE@XZ' : '_helper';
  const iterator = callback && sym(callback, 0);
  const dispatcher = sym('___CxxFrameHandler3', 0), callee = helper ? fn(helperName, 5, 0) : sym(name, 0);
  const nestedHandler = fn('__ehhandler$' + helperName, 6, 0), nestedInfo = sym('__ehfuncinfo$' + helperName, 3, 36 + states * 8);
  const nestedTarget = copy ? fn('_mustMatch', 7, 0) : sym('_mustMatch', 0);
  const data = Buffer.alloc(72 + states * 8);
  data.writeUInt32LE(0x19930522); data.writeUInt32LE(states, 4); data.writeUInt32LE(0x19930522, 36 + states * 8);
  const actions = Buffer.alloc(states * stride, 0x90), refs = [], slots = [rel(8, unwind)];
  const text = Buffer.alloc(0x200 + actions.length), linkedData = Buffer.from(data);
  const fixups = [textVa + 1, metaVa + 8, textVa + 0x62, textVa + 0x81, textVa + 0xb1];
  const wrapper = 0x40, scalar = 0x50, free = 0x60, thunk = 0x70, actual = 0x80, nested = 0xb0, anchor = 0xc0;
  stub.copy(text); text.writeUInt32LE(metaVa, 1); call(text, 6, textVa + 0x30);
  linkedData.writeUInt32LE(metaVa + 36, 8);
  for (let i = 0; i < states; i++) {
    const offset = i * stride, dest = 0x200 + offset, at = 36 + i * 8;
    const action = fn(`__unwindfunclet$_owner$${i}`, 4, offset);
    slots.push(rel(at + 4, action)); data.writeInt32LE(i - 1, at); linkedData.writeInt32LE(i - 1, at);
    linkedData.writeUInt32LE(textVa + dest, at + 4); fixups.push(metaVa + at + 4);
    if (callback) {
      Buffer.from(`68000000006a036a0c${arrayBase}50e800000000c3`, 'hex').copy(actions, offset);
      actions.copy(text, dest, offset, offset + stride);
      const callField = stride - 5;
      refs.push(rel(offset + 1, callee), rel(offset + callField, iterator, 20));
      fixups.push(textVa + dest + 1); text.writeUInt32LE(textVa + actual, dest + 1); call(text, dest + callField, textVa + anchor);
      continue;
    }
    if (guarded) {
      Buffer.from('8b0985c90f8500000000c3', 'hex').copy(actions, offset);
      actions.copy(text, dest, offset, offset + stride);
      refs.push(rel(offset + 6, callee, 20)); call(text, dest + 6, textVa + thunk);
      continue;
    }
    actions[offset] = text[dest] = 0xe8; actions.writeInt32LE(0, offset + 1); refs.push(rel(offset + 1, callee, 20));
    actions[offset + stride - 1] = 0xc3; actions.copy(text, dest, offset, offset + stride);
    call(text, dest + 1, textVa + (copy ? 0x100 : forwarder ? anchor : helper ? thunk : wrapper));
  }
  Buffer.from('558becff7508e800000000595dc3', 'hex').copy(text, wrapper);
  call(text, wrapper + 7, textVa + scalar); text[scalar] = 0xe9; call(text, scalar + 1, textVa + free);
  text.writeUInt16LE(0x25ff, free); text.writeUInt32LE(importVa + 0x60, free + 2);
  text[thunk] = 0xe9; call(text, thunk + 1, textVa + actual);
  // Full linked helper: reference its own handler, itself, a known external, and its local label.
  // Placing the checked external *after* the cycle catches an incorrectly short-circuited walk.
  const code = Buffer.from('6800000000e800000000e800000000b800000000c3', 'hex');
  const label = sym('$LN7', 5, code.length - 1);
  code.copy(text, actual); text.writeUInt32LE(textVa + nested, actual + 1);
  call(text, actual + 6, textVa + thunk); call(text, actual + 11, textVa + anchor);
  text.writeUInt32LE(textVa + actual + code.length - 1, actual + 16); fixups.push(textVa + actual + 16);
  stub.copy(text, nested); text.writeUInt32LE(metaVa + 36 + states * 8, nested + 1); call(text, nested + 6, textVa + 0x30);
  const leaf = Buffer.from('b834120000c3', 'hex');
  if (copy) { leaf.copy(text, anchor); leaf.copy(text, 0x100); }
  const obj = new CoffObject(buildCoff({ sections: [
    { name: '.text', data: Buffer.from([0xc3]) }, { name: '.text$x', data: stub, relocs: [rel(1, info), rel(6, dispatcher, 20)] },
    { name: '.xdata$x', data, characteristics: 0x40000040, relocs: slots }, { name: '.text$x', data: actions, relocs: refs },
    forwarder ? { name: '.text', data: Buffer.from(forwarder, 'hex'), characteristics: 0x60001020, relocs: [rel(1, nestedTarget, 20)] } :
      { name: '.text', data: code, characteristics: 0x60001020, relocs: [rel(1, nestedHandler), rel(6, callee, 20), rel(11, nestedTarget, 20), rel(16, label)] },
    { name: '.text$x', data: stub, relocs: [rel(1, nestedInfo), rel(6, dispatcher, 20)] },
    ...(copy ? [{ name: '.text', data: leaf, characteristics: 0x60001020 }] : []),
  ], symbols: names }));
  const imports = Buffer.alloc(160), irva = importVa - 0x400000;
  for (const [at, rva] of [[0, 0x40], [12, 0x70], [16, 0x60], [0x40, 0x80]]) imports.writeUInt32LE(irva + rva, at);
  imports.write('ucrtbase.dll', 0x70); imports.write('free', 0x82);
  patch?.({ text, linkedData, imports });
  const pe = new PEImage(buildPe({ sections: [
    { name: '.text', data: text, rva: 0x1000 }, { name: '.rdata', data: linkedData, rva: metaVa - 0x400000, characteristics: 0x40000040 },
    { name: '.idata', data: imports, rva: irva, characteristics: 0x40000040 },
  ], baseRelocs: fixups.filter(at => at !== omitFixup), imports: { rva: irva, size: 40 } }));
  const functions = new Map(obj.functions().map(f => [f.name, f]));
  const known = new Map([['___CxxFrameHandler3', textVa + 0x30], [helperName, textVa + 0xe0], ...(unbound ? [] : [['_mustMatch', textVa + anchor]])]);
  if (callback) known.set(callback, textVa + anchor);
  if (boundAt != null) known.set(name, textVa + boundAt);
  return compareX86Handler({ obj, functions, known: n => known.get(n), pe, sameCopy }, functions.get(names[owner].name), obj.symbols[handler], textVa, textVa + 0xe8);
}

test('cleanup may bypass an emitted tail jump only to its exact bound destination', () => {
  assert.equal(graph({ forwarder: 'e900000000' })?.ok, true);
  for (const forwarder of ['e901000000', 'e800000000', 'e900000000c3']) assert.notEqual(graph({ forwarder })?.ok, true);
  assert.notEqual(graph({ forwarder: 'e900000000', patch: ({ text }) => text[0x201]++ })?.ok, true);
  assert.equal(graph({ forwarder: 'e900000000', copy: true })?.ok, true);
  for (const at of [0xc1, 0x101]) assert.equal(graph({ forwarder: 'e900000000', copy: true, patch: ({ text }) => text[at]++ })?.ok, false);
});

test('cleanup that bypasses a tail jump to an unbound body must reach an identical copy of it', () => {
  assert.equal(graph({ forwarder: 'e900000000', copy: true, unbound: true })?.ok, true);
  assert.equal(graph({ forwarder: 'e900000000', copy: true, unbound: true, patch: ({ text }) => text[0x101]++ })?.ok, false);
  assert.notEqual(graph({ forwarder: 'e900000000', unbound: true })?.ok, true, 'an imported, unbound target has no body to prove');
});

test('FH3 follows every action of a large unwind table and the complete nothrow-delete chain', () => {
  assert.equal(graph({ states: 1264 })?.ok, true);
  assert.equal(graph({ states: 1264, patch: ({ text }) => text[text.length - 1]-- })?.ok, false);
  assert.equal(graph({ name: '??_V@YAXPAXABUnothrow_t@std@@@Z' }), null, 'another overload is not evidence');
  for (const at of [0x45, 0x47, 0x4b, 0x4d, 0x50, 0x51, 0x61, 0x62])
    assert.equal(graph({ patch: ({ text }) => text[at]++ }), null, `runtime byte +0x${at.toString(16)}`);
  for (const at of [0x70, 0x82]) assert.equal(graph({ patch: ({ imports }) => imports[at]++ }), null, 'both DLL and export must match');
  assert.equal(graph({ omitFixup: textVa + 0x62 }), null, 'FF25 must dereference a relocated IAT address');
});

test('FH3 recursively proves the thunked COMDAT, nested FuncInfo, recursive call and local label', () => {
  assert.equal(graph({ helper: true })?.ok, true);
  for (const at of [0x80 + 11, 0x80 + 16, 0x80 + 20])
    assert.equal(graph({ helper: true, patch: ({ text }) => text[at]++ })?.ok, false);
  assert.equal(graph({ helper: true, patch: ({ linkedData }) => linkedData[44 + 32]++ })?.ok, false, 'nested metadata is not a masked pointer');
  assert.notEqual(graph({ helper: true, patch: ({ text }) => text[0x80 + 6]++ })?.ok, true, 'recursive call to a different entry');
});

test('guarded tail branches prove the full cleanup body and its nested targets', () => {
  assert.equal(graph({ guarded: true, helper: true })?.ok, true);
  assert.equal(graph({ guarded: true, helper: true, patch: ({ text }) => text[0x80 + 11]++ })?.ok, false);
  assert.notEqual(graph({ guarded: true, helper: true, patch: ({ text }) => text[0x205]++ })?.ok, true);
});

test('FH3 limits cumulative bytes even for legal individual states and function sizes', () => {
  assert.equal(graph({ states: 33, stride: 65536 }), null);
});

test('only the vector destructor iterator may take a structurally equivalent destructor callback', () => {
  const callback = '??_M@YGXPAXIIP6EX0@Z@Z';
  assert.equal(graph({ callback })?.ok, true);
  for (const arrayBase of ['8d45c0', '8d85e4feffff', '8b45f083c008', '8b85e4feffff0580110000']) {
    assert.equal(graph({ callback, arrayBase })?.ok, true, arrayBase);
  }
  assert.notEqual(graph({ callback, arrayBase: '8945c0' })?.ok, true, 'store is not a frame-relative array address');
  assert.notEqual(graph({ callback: '_storesOrComparesAddresses' })?.ok, true);
  assert.notEqual(graph({ callback, omitFixup: textVa + 0x201 })?.ok, true);
  assert.equal(graph({ callback, patch: ({ text }) => text[0x213]++ })?.ok, false, 'iterator target differs');
  assert.equal(graph({ callback, patch: ({ text }) => text[0x94]++ })?.ok, false, 'callback body differs');
});

test('a cleanup call may reach another copy of its bound function only when the copy proof accepts the pair', () => {
  // The action calls textVa+0x40; the database binds the callee to textVa+0x90.
  const pairs = [];
  const accept = (a, b) => (pairs.push([a, b]), a === textVa + 0x90 && b === textVa + 0x40);
  assert.equal(graph({ name: '_tidy', boundAt: 0x90, sameCopy: accept })?.ok, true);
  assert.deepEqual(pairs, [[textVa + 0x90, textVa + 0x40]], 'compares the bound body with the linked one');
  assert.equal(graph({ name: '_tidy', boundAt: 0x90, sameCopy: () => false })?.ok, false, 'no proof, different target');
  assert.equal(graph({ name: '_tidy', boundAt: 0x90 })?.ok, false, 'no copy proof available');
});
