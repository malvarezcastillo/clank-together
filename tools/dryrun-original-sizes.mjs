// Review unsized x86 functions offline. Writes only a JSON plan to stdout:
// node tools/dryrun-original-sizes.mjs --pe target.exe --symbols symbols.json --records records.json
// records.json: [{id,addr,observedSize,asm}], with asm from original_code / ExportOriginals
// (not objdump) and observedSize from the compiler. symbols.json is the full compact
// symbol export for the same PE version. A candidate is not a symbol-table update.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { PEImage } from '../src/shared/pe.js';
import { MACHINE_I386 } from '../src/shared/coff.js';

// Require agreement between the listing's mnemonic and the actual instruction,
// not a final byte of C3 inside an immediate. A call to a suspected noreturn
// function is not independently established as terminal by this evidence.
function terminal(mnemonic, b) {
  if (mnemonic === 'RET') return (b.length === 1 && b[0] === 0xc3) || (b.length === 3 && b[0] === 0xc2);
  if (mnemonic === 'JMP') return (b.length === 5 && b[0] === 0xe9) || (b.length === 2 && b[0] === 0xeb);
  return false;
}

export function reviewOriginalSizes(pe, records, functions) {
  if (pe.machine !== MACHINE_I386 || pe.is64) throw new Error('expected an x86 PE32 image');
  const byId = new Map(functions.map(f => [f.id, f]));
  return records.map(({ id, addr: input, observedSize, asm }) => {
    const addr = Number(input);
    const evidence = { id, addr: input, observedSize };
    const review = reason => ({ ...evidence, status: 'review', reason });
    const fn = byId.get(id);
    if (!fn || fn.addr !== addr || fn.size != null) return review('not an unsized catalogued function at this entry');
    if (fn.interior_owner_id != null) return review('catalogued interior of another function');
    if (!Number.isSafeInteger(addr) || addr <= 0 || !Number.isSafeInteger(observedSize) || observedSize <= 0 || observedSize > 0x100000000 - addr) return review('invalid compiler extent');
    const end = addr + observedSize;
    const sec = pe.sectionForVa(addr);
    if (!pe.isCode(addr) || !pe.inFile(addr) || !pe.inFile(end - 1) || pe.sectionForVa(end - 1) !== sec ||
        sec.rawPtr + end - pe.imageBase - sec.rva > pe.buf.length) return review('extent is not wholly file-backed executable code');
    for (const f of functions) {
      if (f.id === id || f.addr == null) continue;
      if (f.interior_owner_id === id) {
        if (f.addr <= addr || f.addr >= end || f.addr + (f.size ?? 0) > end) return review('extent does not contain catalogued interior');
      } else if (f.addr < end && (f.addr >= addr || f.addr + (f.size ?? 0) > addr)) {
        return review('overlapping catalogued function');
      }
    }
    const lines = typeof asm === 'string' ? asm.trimEnd().split(/\r?\n/) : [];
    const header = /^; .* @ ([0-9a-f]{8})  /.exec(lines[0] ?? '');
    if (!header || parseInt(header[1], 16) !== addr) return review('missing matching ExportOriginals header');
    let pos = 0, lastMnemonic, lastBytes;
    const original = pe.read(addr, observedSize);
    for (let i = 1; i < lines.length; ++i) {
      const line = lines[i];
      if (/^\S.*:$/.test(line)) continue; // exported symbol label
      const m = /^  \+0x([0-9a-f]+) ([0-9a-f]{8})  ((?:[0-9a-f]{2} ){0,14}[0-9a-f]{2}) +([A-Z][A-Z0-9_.]*)(?:\s.*)?$/.exec(line);
      if (!m || parseInt(m[1], 16) !== pos || parseInt(m[2], 16) !== addr + pos) return review('malformed or noncontiguous instructions');
      lastBytes = Buffer.from(m[3].replaceAll(' ', ''), 'hex');
      if (lastBytes.length > observedSize - pos) return review('listing extends beyond compiler extent');
      if (!lastBytes.equals(original.subarray(pos, pos + lastBytes.length))) return review('instruction bytes differ from PE');
      lastMnemonic = m[4];
      pos += lastBytes.length;
    }
    if (pos !== observedSize) return review('listing does not cover compiler extent');
    if (!terminal(lastMnemonic, lastBytes)) return review('last instruction is not a verified return or direct jump');
    return { ...evidence, status: 'candidate', proposedSize: pos, terminal: lastMnemonic };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { pe: { type: 'string' }, symbols: { type: 'string' }, records: { type: 'string' } } });
  if (!values.pe || !values.symbols || !values.records) throw new Error('expected --pe <file> --symbols <full symbol export> --records <json array>');
  const { columns, symbols, version } = JSON.parse(fs.readFileSync(values.symbols, 'utf8'));
  const keys = ['id', 'kind', 'addr', 'size'].map(k => columns.indexOf(k));
  if (keys.includes(-1)) throw new Error('missing symbol export columns');
  const [id, kind, addr, size] = keys;
  const owner = columns.indexOf('interior_owner_id');
  const functions = symbols.filter(r => r[kind] === 'function').map(r => ({ id: r[id], addr: r[addr], size: r[size], interior_owner_id: r[owner] ?? null }));
  const rows = reviewOriginalSizes(new PEImage(fs.readFileSync(values.pe)), JSON.parse(fs.readFileSync(values.records, 'utf8')), functions);
  console.log(JSON.stringify({ version, rows }, null, 2));
}
