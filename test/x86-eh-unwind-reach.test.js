import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCoff, buildPe } from './helpers.js';
import { CoffObject } from '../src/shared/coff.js';
import { PEImage } from '../src/shared/pe.js';
import { compareX86Handler } from '../src/shared/x86-eh.js';

const textVa = 0x401000, metaVa = 0x801000;
const ownerAt = 0x000, handlerAt = 0x100, dispatcherAt = 0x180, actionAt = 0x200, ACTION = 8;
const rel = (offset, symbolIndex, type = 6) => ({ offset, symbolIndex, type });
const call = (b, at, target) => b.writeInt32LE(target - (textVa + at + 4), at);

// An FH3 owner that enters only `entered` states, whose cleanup actions call a shared leaf.
// Our object has `ours` = [toState, hasAction] per state; the linked original has `theirs`.
// MSVC can emit an entry no state reaches in one build and not in the other.
function unwind({ ours, theirs, entered, ownerExtra = '', patchText }) {
  const names = [];
  const sym = (name, section, value = 0, type = 0) => (names.push({ name, section, value, type, storageClass: section ? 3 : 2 }), names.length - 1);
  const fn = (name, section, value) => sym(name, section, value, 0x20);
  // push ebp; mov ebp,esp; push -1; push <handler>; ... stores; ... ; mov esp,ebp; pop ebp; ret
  const stores = entered.map(s => s < 0 || s > 0x7f ? 'c745fc' + Buffer.from(Int32Array.of(s).buffer).toString('hex') : 'c645fc' + s.toString(16).padStart(2, '0')).join('');
  const owner = Buffer.from('558bec6aff6800000000' + stores + ownerExtra + '8be55dc3', 'hex');
  const stub = Buffer.from('b800000000e900000000', 'hex');
  const ownerSym = fn('_owner', 1, 0), handler = fn('__ehhandler$_owner', 2, 0);
  const infoSym = sym('__ehfuncinfo$_owner', 3, 0), table = sym('__unwindtable$_owner', 3, 36);
  const dispatcher = sym('___CxxFrameHandler3', 0), leaf = fn('_leaf', 5, 0);
  const info = Buffer.alloc(36 + ours.length * 8);
  info.writeUInt32LE(0x19930522); info.writeUInt32LE(ours.length, 4);
  const xrelocs = [rel(8, table)], actions = [], arelocs = [];
  ours.forEach(([to, has], s) => {
    info.writeInt32LE(to, 36 + s * 8);
    if (!has) return;
    const name = fn(`__unwindfunclet$_owner$${s}`, 4, actions.length * ACTION);
    xrelocs.push(rel(36 + s * 8 + 4, name));
    arelocs.push(rel(actions.length * ACTION + 1, leaf, 20));
    actions.push(Buffer.from('e800000000c39090', 'hex'));
  });
  const obj = new CoffObject(buildCoff({ sections: [
    { name: '.text', data: owner, relocs: [rel(6, handler)] },
    { name: '.text$x', data: stub, relocs: [rel(1, infoSym), rel(6, dispatcher, 20)] },
    { name: '.xdata$x', data: info, characteristics: 0x40000040, relocs: xrelocs },
    { name: '.text$x', data: Buffer.concat(actions.length ? actions : [Buffer.alloc(0)]), relocs: arelocs },
    { name: '.text', data: Buffer.from('c3', 'hex'), characteristics: 0x60001020 },
  ], symbols: names }));

  const text = Buffer.alloc(0x400, 0xcc), data = Buffer.alloc(36 + theirs.length * 8);
  owner.copy(text, ownerAt); text.writeUInt32LE(textVa + handlerAt, ownerAt + 6);
  stub.copy(text, handlerAt); text.writeUInt32LE(metaVa, handlerAt + 1); call(text, handlerAt + 6, textVa + dispatcherAt);
  text[0x300] = 0xc3;
  data.writeUInt32LE(0x19930522); data.writeUInt32LE(theirs.length, 4); data.writeUInt32LE(metaVa + 36, 8);
  const fixups = [textVa + ownerAt + 6, textVa + handlerAt + 1, metaVa + 8];
  theirs.forEach(([to, has], s) => {
    data.writeInt32LE(to, 36 + s * 8);
    if (!has) return;
    const at = actionAt + s * ACTION;
    Buffer.from('e800000000c39090', 'hex').copy(text, at); call(text, at + 1, textVa + 0x300);
    data.writeUInt32LE(textVa + at, 36 + s * 8 + 4); fixups.push(metaVa + 36 + s * 8 + 4);
  });
  patchText?.(text);
  const pe = new PEImage(buildPe({ sections: [
    { name: '.text', data: text, rva: 0x1000 }, { name: '.rdata', data, rva: metaVa - 0x400000, characteristics: 0x40000040 },
  ], baseRelocs: fixups }));
  const functions = new Map(obj.functions().map(f => [f.name, f]));
  const known = new Map([['___CxxFrameHandler3', textVa + dispatcherAt], ['_leaf', textVa + 0x300]]);
  return compareX86Handler({ obj, functions, pe, known: n => known.get(n) }, functions.get('_owner'), obj.symbols[handler], textVa + handlerAt, textVa + ownerAt);
}

// L_InsertAchieveInfo: the original keeps state 7 (no action, never stored) that our build drops.
const original = [[-1, 1], [0, 1], [1, 1], [2, 1], [3, 1], [4, 1], [2, 1], [2, 0], [2, 1]];
const ours = original.filter((_, s) => s !== 7).map(([to, has]) => [to, has]);

test('the original may keep an unwind entry no state of the identical code reaches', () => {
  assert.equal(unwind({ ours: original, theirs: original, entered: [0, 1, 2, 3, 4, 5, 6, 7, 8, -1] })?.ok, true, 'identical tables');
  // Our entry 7 is the original's entry 8: states this code stores are 0..6 only.
  assert.equal(unwind({ ours: ours.slice(0, 7), theirs: original, entered: [0, 1, 2, 3, 4, 5, 6, 2, 1, 0, -1] })?.ok, true);
});

test('an unreachable extra entry is no excuse for a reachable difference', () => {
  const entered = [0, 1, 2, 3, 4, 5, 6, -1];
  // A reachable state's parent differs.
  const parent = original.map(([to, has], s) => [s === 5 ? 3 : to, has]);
  assert.equal(unwind({ ours: ours.slice(0, 7), theirs: parent, entered })?.ok, false);
  // A reachable state loses its action.
  const action = original.map(([to, has], s) => [to, s === 4 ? 0 : has]);
  assert.equal(unwind({ ours: ours.slice(0, 7), theirs: action, entered })?.ok, false);
  // A reachable cleanup action's code differs.
  assert.equal(unwind({ ours: ours.slice(0, 7), theirs: original, entered, patchText: t => { t[0x200 + 3 * ACTION + 5] = 0x90; } })?.ok, false);
});

test('only stores the code proves can set [ebp-4] decide which entries count', () => {
  const short = ours.slice(0, 7);
  // A state the code stores but our table lacks must be compared, not skipped.
  assert.notEqual(unwind({ ours: short, theirs: original, entered: [0, 1, 2, 3, 4, 5, 6, 8, -1] })?.ok, true);
  // Any other write to [ebp-4] (here: inc dword ptr [ebp-4]) makes the reachable set unprovable.
  assert.notEqual(unwind({ ours: short, theirs: original, entered: [0, 1, 6, -1], ownerExtra: 'ff45fc' })?.ok, true);
  // A computed store through [ebp-4] likewise (mov [ebp-4], eax).
  assert.notEqual(unwind({ ours: short, theirs: original, entered: [0, -1], ownerExtra: '8945fc' })?.ok, true);
});

test('a switch table jump makes the reachable states unprovable', () => {
  // jmp dword ptr [eax*4 + 0x401000]: an inline table can follow, hiding further stores from a sweep.
  assert.notEqual(unwind({ ours: ours.slice(0, 7), theirs: original, entered: [0, 1, 2, 3, 4, 5, 6, -1], ownerExtra: 'ff248500104000' })?.ok, true);
});
