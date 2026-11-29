import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewOriginalSizes } from '../tools/dryrun-original-sizes.mjs';
import { PEImage } from '../src/shared/pe.js';
import { buildPe, FN_ADDR } from './helpers.js';

const header = '; sub_401000 @ 00401000  undefined f(void)\n';
const nop = '  +0x0000 00401000  90                       NOP\n';
const ret = '  +0x0001 00401001  c3                       RET\n';
function run({ asm = header + nop + ret, size = 2, bytes = '90c3', extra = [] } = {}) {
  const pe = new PEImage(buildPe({ sections: [{ name: '.text', rva: 0x1000, data: Buffer.from(bytes, 'hex') }] }));
  const [row] = reviewOriginalSizes(pe, [{ id: 'f', addr: FN_ADDR, asm, observedSize: size }], [{ id: 'f', addr: FN_ADDR, size: null }, ...extra]);
  return row;
}

test('original size candidate requires a contiguous matching export through a real terminator', () => {
  assert.equal(run({ asm: header + nop + 'target:\n' + ret }).proposedSize, 2);
  assert.equal(run({ asm: header + nop + '  +0x0001 00401001  eb fd                    JMP 0x00401000', bytes: '90ebfd', size: 3 }).proposedSize, 3);
  for (const opts of [
    { asm: header + ret }, { asm: header + nop }, { size: 1 }, { bytes: '90cc' },
    { asm: header + nop + ret.replace('c3 ', '90 '), bytes: '9090' },
    { asm: header + nop + ret.replace('00401001', '00401000') }, { asm: header.replace('00401000', '00501000') + nop + ret },
    { extra: [{ id: 'other', addr: FN_ADDR + 1, size: null }] }, { extra: [{ id: 'other', addr: FN_ADDR - 1, size: 2 }] },
  ]) assert.equal(run(opts).status, 'review');
});

test('only the candidate’s own interior labels are part of its extent', () => {
  const label = { id: 'label', addr: FN_ADDR + 1, size: 1, interior_owner_id: 'f' };
  assert.equal(run({ extra: [label] }).proposedSize, 2);
  assert.equal(run({ extra: [{ ...label, interior_owner_id: 'another' }] }).status, 'review');
  assert.equal(run({ extra: [{ ...label, addr: FN_ADDR + 2 }] }).status, 'review');
  assert.equal(run({ extra: [{ ...label, size: 2 }] }).status, 'review');
  const pe = new PEImage(buildPe({ sections: [{ name: '.text', rva: 0x1000, data: Buffer.from('90c3', 'hex') }] }));
  const [row] = reviewOriginalSizes(pe, [{ id: 'label', addr: FN_ADDR, observedSize: 2, asm: header + nop + ret }],
    [{ ...label, addr: FN_ADDR, size: null }]);
  assert.equal(row.status, 'review');
});
