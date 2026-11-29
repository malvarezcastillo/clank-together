import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CoffObject } from '../src/shared/coff.js';
import { PEImage } from '../src/shared/pe.js';
import { compareFunction, STATUS } from '../src/shared/compare.js';
import { decoratedNameIndex, localConstructorLookup } from '../src/shared/local-constructors.js';
import { buildCoff, buildPe, FN_ADDR, GLOBAL_ADDR } from './helpers.js';

const cls = 'Widget@?A0x12345678@@';
const ctor = '??0' + cls + 'QAE@XZ';
const method = '?Create@' + cls + 'UAEXXZ';
const candidate = { id: 'fn_00002', addr: FN_ADDR + 32, size: 7, decorated: ctor.replace('12345678', '87654321') };
function check({ ambiguous, wrongSlot, wrongCall, changedBody } = {}) {
  const object = new CoffObject(buildCoff({ sections: [
    { name: '.text', data: Buffer.from('e800000000c3', 'hex'), relocs: [{ offset: 1, symbolIndex: 1, type: 20 }] },
    { name: '.text', data: Buffer.from('c70100000000c3', 'hex'), relocs: [{ offset: 2, symbolIndex: 2, type: 6 }] },
    { name: '.rdata', data: Buffer.alloc(4), characteristics: 0x40001040, relocs: [{ offset: 0, symbolIndex: 3, type: 6 }] },
    { name: '.text', data: Buffer.from('c3', 'hex') },
  ], symbols: [{ name: '_caller', section: 1, type: 32 }, { name: ctor, section: 2, type: 32, storageClass: 3 },
    { name: '??_7' + cls + '6B@', section: 3 }, { name: method, section: 4, type: 32 }] }));
  const functions = new Map(object.functions().map(f => [f.name, f]));
  const text = Buffer.alloc(64);
  functions.get('_caller').bytes.copy(text); text.writeInt32LE((wrongCall ? 48 : 32) - 5, 1);
  functions.get(ctor).bytes.copy(text, 32); text.writeUInt32LE(GLOBAL_ADDR, 34);
  if (changedBody) text[32] = 0x90;
  const table = Buffer.alloc(4); table.writeUInt32LE(FN_ADDR + (wrongSlot ? 58 : 59));
  const pe = new PEImage(buildPe({ sections: [{ name: '.text', rva: 0x1000, data: text },
    { name: '.rdata', rva: 0x5000, data: table, characteristics: 0xc0000040 }], baseRelocs: [FN_ADDR + 34, GLOBAL_ADDR] }));
  const symbols = new Map([[candidate.id, candidate], ['method', { addr: FN_ADDR + 59 }]]);
  if (ambiguous) symbols.set('other', { ...candidate, id: 'other', decorated: ctor.replace('12345678', '00000001') });
  const resolve = localConstructorLookup(object, functions, pe, symbols, decoratedNameIndex(symbols.values()), new Map([[method, 'method']]));
  return compareFunction({ fn: functions.get('_caller'), addr: FN_ADDR, origSize: 6, resolve, symbols, pe }).status;
}

test('local constructor needs an unambiguous ID, matching body and same-object dispatch anchor', () => {
  assert.equal(check(), STATUS.EXACT);
  assert.equal(check({ wrongCall: true }), STATUS.MISMATCH);
  assert.equal(check({ ambiguous: true }), STATUS.UNRESOLVED);
  assert.equal(check({ wrongSlot: true }), STATUS.UNRESOLVED);
  assert.equal(check({ changedBody: true }), STATUS.UNRESOLVED);
});
