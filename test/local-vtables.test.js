import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCoff, buildPe, FN_ADDR, GLOBAL_ADDR } from './helpers.js';
import { PEImage } from '../src/shared/pe.js';
import { CoffObject } from '../src/shared/coff.js';
import { addLocalVtableCandidate, localVtableLookup } from '../src/shared/local-vtables.js';

const cls = 'Widget@?A0xaabbccdd@@', raw = '??_7' + cls + '6B@', method = '?Create@' + cls + 'UAEXXZ';
function lookup({ dest = FN_ADDR, bound = true, ambiguous = false } = {}) {
  const old = 'old/Widgets.obj|' + raw.replace('aabbccdd', '00112233');
  const index = new Map(); addLocalVtableCandidate(index, old, 'vt');
  if (ambiguous) addLocalVtableCandidate(index, old.replace('old/', 'other/'), 'other');
  const obj = new CoffObject(buildCoff({ sections: [{ name: '.rdata', data: Buffer.alloc(4), characteristics: 0x40001040, relocs: [{ offset: 0, type: 6, symbolIndex: 1 }] },
    { name: '.text', data: Buffer.from([0xc3]) }], symbols: [{ name: raw, storageClass: 3, section: 1 }, { name: method, section: 2, type: 32 }] }));
  const data = Buffer.alloc(4); data.writeUInt32LE(dest);
  const pe = new PEImage(buildPe({ sections: [{ name: '.rdata', rva: 0x5000, data, characteristics: 0x40000040 }, { name: '.text', rva: 0x1000, data: Buffer.from([0xc3]) }], baseRelocs: [GLOBAL_ADDR] }));
  const unitObj = 'new/Widgets.obj';
  return localVtableLookup({ obj, functions: new Map(obj.functions().map(f => [f.name, f])), pe,
    symbols: new Map([['vt', { addr: GLOBAL_ADDR }], ['fn', { addr: FN_ADDR }]]), nameIndex: index,
    bindings: new Map(bound ? [[method, 'fn']] : []), unitObj, locals: new Map([[raw, obj.symbols[0]]]) })(unitObj + '|' + raw);
}
test('a moved object-local vtable needs a unique candidate and its own linked virtual slot', () => {
  assert.equal(lookup(), 'vt');
  assert.equal(lookup({ dest: FN_ADDR + 1 }), null);
  assert.equal(lookup({ bound: false }), null);
  assert.equal(lookup({ ambiguous: true }), null);
});
