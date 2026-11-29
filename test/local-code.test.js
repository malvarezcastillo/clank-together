import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CoffObject } from '../src/shared/coff.js';
import { PEImage } from '../src/shared/pe.js';
import { createLocalCodeProof } from '../src/shared/local-code.js';
import { compareFunction, STATUS } from '../src/shared/compare.js';
import { buildCoff, buildPe, FN_ADDR } from './helpers.js';

// A C wrapper (like the CRT's __snprintf_s): a local helper call and an IAT
// reference must both reach the correct targets; matching opcode bytes aren't enough.
function wrapper({ input = {}, size = 12, pad = 0, callee = 32, importSlot = 0x405020,
    body = 0xc3, baseReloc = true, knownImport = true, helperSection = 2, otherLeaf } = {}) {
  const bytes = Buffer.from('e800000000ff1500000000c3' + 'cc'.repeat(pad), 'hex');
  const obj = new CoffObject(buildCoff({ sections: [
    { name: '.text', data: bytes, relocs: [{ offset: 1, type: 20, symbolIndex: 1 }, { offset: 7, type: 6, symbolIndex: 2 }] },
    { name: '.text', data: Buffer.from('c3', 'hex') },
  ], symbols: [{ name: '__snprintf_s', type: 32, section: 1 }, { name: '_callee', type: 32, section: helperSection }, { name: '__imp__external', section: 0 }] }));
  const text = Buffer.alloc(64, 0x90);
  bytes.copy(text); text.writeInt32LE(callee - 5, 1); text.writeUInt32LE(importSlot, 7); text[32] = body;
  if (otherLeaf != null) text[48] = otherLeaf;
  const pe = new PEImage(buildPe({ sections: [{ name: '.text', rva: 0x1000, data: text }], baseRelocs: baseReloc ? [FN_ADDR + 7] : [] }));
  const symbols = new Map([['otherName', { kind: 'function', addr: FN_ADDR, size }], ['leaf', { kind: 'function', addr: FN_ADDR + 32, size: 1 }]]);
  if (otherLeaf != null) symbols.set('otherLeaf', { kind: 'function', addr: FN_ADDR + 48, size: 1 });
  const prove = createLocalCodeProof({ obj, pe, functions: new Map(obj.functions().map(f => [f.name, f])), symbols,
    known: name => name === '_callee' && otherLeaf != null ? FN_ADDR + 48 : knownImport && name === '__imp__external' ? 0x405020 : null });
  return prove({ ...obj.symbols[0], ...input }, FN_ADDR);
}

test('local function identity checks the whole linked body, nested call, and external address', () => {
  assert.deepEqual(wrapper(), { ok: true });
  assert.deepEqual(wrapper({ pad: 5 }), { ok: true });
  assert.equal(wrapper({ body: 0x90 }).ok, false);
  assert.equal(wrapper({ importSlot: 0x405024 }).ok, false);
  assert.equal(wrapper({ knownImport: false }), null);
  assert.equal(wrapper({ baseReloc: false }), null);
  assert.equal(wrapper({ helperSection: 0 }), null);
  assert.equal(wrapper({ input: { section: 2 } }), null);
  assert.deepEqual(wrapper({ otherLeaf: 0xc3 }), { ok: true }, 'nested call targets are equivalent');
  assert.equal(wrapper({ otherLeaf: 0x90 }).ok, false, 'catalogued nested target differs');
  assert.equal(wrapper({ otherLeaf: 0xc3, body: 0x90 }).ok, false, 'linked nested target differs');
});

test('a bound direct call requires both linked COMDAT copies to match', () => {
  const obj = new CoffObject(buildCoff({ sections: [
    { name: '.text', data: Buffer.from('e800000000c3', 'hex'), relocs: [{ offset: 1, type: 20, symbolIndex: 1 }] },
    { name: '.text', data: Buffer.from('33c0c3', 'hex') },
  ], symbols: [{ name: '_caller', section: 1, type: 32 }, { name: '_helper', section: 2, type: 32 }] }));
  const functions = new Map(obj.functions().map(f => [f.name, f]));
  const run = (atKnown, atActual) => {
    const text = Buffer.alloc(64, 0xcc); functions.get('_caller').bytes.copy(text); text.writeInt32LE(32 - 5, 1);
    Buffer.from(atKnown, 'hex').copy(text, 16); Buffer.from(atActual, 'hex').copy(text, 32);
    const pe = new PEImage(buildPe({ sections: [{ name: '.text', rva: 0x1000, data: text }] }));
    const symbols = new Map([['known', { kind: 'function', addr: FN_ADDR + 16, size: 3 }], ['copy', { kind: 'function', addr: FN_ADDR + 32, size: 3 }]]);
    const proveCode = createLocalCodeProof({ obj, functions, pe, symbols, known: () => null });
    return compareFunction({ fn: functions.get('_caller'), addr: FN_ADDR, origSize: 6, pe, symbols, resolve: () => 'known', eh: { proveCode } }).status;
  };
  assert.equal(run('33c0c3', '33c0c3'), STATUS.EXACT);
  assert.equal(run('33c9c3', '33c0c3'), STATUS.MISMATCH);
  assert.equal(run('33c0c3', '33c9c3'), STATUS.MISMATCH);
});

test('code prefixes, non-padding size discrepancies and unbounded callee entries are insufficient', () => {
  assert.equal(wrapper({ size: 13 }), null);
  assert.equal(wrapper({ size: 11 }), null);
  assert.equal(wrapper({ callee: 33 }), null);
});

test('split switch requires bounded case entries and all linked table slots', () => {
  const bytes = Buffer.from('ff248500000000b001c39000000000', 'hex');
  const obj = new CoffObject(buildCoff({ sections: [{ name: '.text', data: bytes,
    relocs: [{ offset: 3, symbolIndex: 1, type: 6 }, { offset: 11, symbolIndex: 2, type: 6 }] }],
    symbols: [{ name: '_type', section: 1, type: 32 }, { name: '$table', section: 1, value: 11 }, { name: '$case', section: 1, value: 7 }] }));
  const functions = new Map(obj.functions().map(f => [f.name, f]));
  function proof(caseSize, target) {
    const text = Buffer.from(bytes);
    text.writeUInt32LE(FN_ADDR + 11, 3); text.writeUInt32LE(target, 11);
    const pe = new PEImage(buildPe({ sections: [{ name: '.text', rva: 0x1000, data: text }], baseRelocs: [FN_ADDR + 3, FN_ADDR + 11] }));
    const extents = new Map([[FN_ADDR, 7], [FN_ADDR + 7, caseSize]]);
    return createLocalCodeProof({ obj, functions, pe, known: () => null, sizeAt: addr => extents.get(addr) })(obj.symbols[0], FN_ADDR);
  }
  assert.deepEqual(proof(3, FN_ADDR + 7), { ok: true });
  assert.equal(proof(1, FN_ADDR + 7), null);
  assert.equal(proof(3, FN_ADDR + 8).ok, false);
});

test('an extent ending at a co-located catch requires the FH3 table, body, and exact boundary', () => {
  const rel = (offset, symbolIndex, type = 6) => ({ offset, symbolIndex, type });
  const symbols = [['_owner', 1, 0, 32], ['__catch$_owner$0', 1, 6, 32], ['__catch$_owner$1', 1, 6, 32],
    ['__ehhandler$_owner', 2, 0, 32], ['___CxxFrameHandler3', 0], ['__ehfuncinfo$_owner', 3],
    ['__tryblocktable$_owner', 3, 36], ['__catchsym$_owner$0', 3, 56]]
    .map(([name, section, value, type]) => ({ name, section, value, type }));
  const owner = Buffer.from('6800000000c36a01c3cc', 'hex'), stub = Buffer.from('b800000000e900000000', 'hex');
  const data = Buffer.alloc(72); data.writeUInt32LE(0x19930522); data.writeUInt32LE(1, 12); data.writeUInt32LE(1, 48);
  const obj = new CoffObject(buildCoff({ sections: [
    { name: '.text', data: owner, relocs: [rel(1, 3)] },
    { name: '.text$x', data: stub, relocs: [rel(1, 5), rel(6, 4, 20)] },
    { name: '.xdata$x', data, characteristics: 0x40000040, relocs: [rel(16, 6), rel(52, 7), rel(68, 1)] },
  ], symbols }));
  const meta = FN_ADDR + 0x1000;
  function proof(size, { change = false, catchOffset = 6, extraFixup = false } = {}) {
    const text = Buffer.alloc(64); owner.copy(text); stub.copy(text, 16); text.writeUInt32LE(FN_ADDR + 16, 1);
    text.writeUInt32LE(meta, 17); text.writeInt32LE(32 - 26, 22); if (change) text[7]++;
    owner.copy(text, 40, 6, 9);
    const linked = Buffer.from(data); linked.writeUInt32LE(meta + 36, 16); linked.writeUInt32LE(meta + 56, 52);
    linked.writeUInt32LE(FN_ADDR + catchOffset, 68);
    const pe = new PEImage(buildPe({ sections: [{ name: '.text', rva: 0x1000, data: text },
      { name: '.rdata', rva: 0x2000, data: linked, characteristics: 0x40000040 }],
      baseRelocs: [FN_ADDR + 1, FN_ADDR + 17, meta + 16, meta + 52, meta + 68, ...(extraFixup ? [FN_ADDR + 6] : [])] }));
    const functions = new Map(obj.functions().map(f => [f.name, f]));
    return createLocalCodeProof({ obj, pe, functions, sizeAt: () => size,
      known: name => name === '___CxxFrameHandler3' ? FN_ADDR + 32 : null })(obj.symbols[0], FN_ADDR);
  }
  assert.deepEqual(proof(9), { ok: true });
  assert.equal(proof(8), null);
  assert.equal(proof(9, { change: true })?.ok, false);
  assert.equal(proof(9, { catchOffset: 40 }), null);
  assert.equal(proof(9, { extraFixup: true }), null);
});
