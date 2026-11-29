// Compare an otherwise unbound x86 direct-call target with the function actually
// emitted into this object. This proves a reference, not a decorated-name alias.
import { compareX86Handler } from './x86-eh.js';

// A disassembler may split the tail of a switch into short functions. Accept a
// split extent only if each extra function is an independently sized case entry
// in a dense trailing table reached by a JMP [index*4 + table] in the main body.
function splitSwitch(fn, size, addr, sizeAt) {
  const { bytes, relocs } = fn;
  for (const r of relocs) {
    const s = r.symbol;
    if (r.kind !== 'abs' || r.width !== 4 || r.offset < 3 || r.offset + 4 > size ||
        bytes[r.offset - 3] !== 0xff || bytes[r.offset - 2] !== 0x24 || (bytes[r.offset - 1] & 0xc7) !== 0x85 ||
        !s?.name.startsWith('$') || s.section !== fn.section || bytes.readUInt32LE(r.offset)) continue;
    const table = s.value - fn.offset;
    if (table < size || table >= bytes.length || (bytes.length - table) % 4) continue;
    const entries = relocs.filter(q => q.offset >= table);
    if (entries.length !== (bytes.length - table) / 4 || !entries.every((q, i) =>
      q.kind === 'abs' && q.width === 4 && q.offset === table + i * 4 && !bytes.readUInt32LE(q.offset) &&
      q.symbol?.section === fn.section && q.symbol.name.startsWith('$') && q.symbol.value >= fn.offset && q.symbol.value < fn.offset + table)) continue;
    const cases = new Set(entries.map(q => q.symbol.value - fn.offset));
    let pos = size;
    while (pos < table) {
      const n = cases.has(pos) && sizeAt(addr + pos);
      if (n > 0 && n <= table - pos) pos += n;
      else if (bytes[pos] === 0x90 || bytes[pos] === 0xcc) ++pos;
      else break;
    }
    if (pos === table) return true;
  }
  return false;
}

const boundaries = new WeakMap();
function functionSizes(symbols) {
  let sizes = boundaries.get(symbols);
  if (sizes) return sizes;
  sizes = new Map();
  for (const { kind, addr, size, interior_owner_id } of symbols.values()) {
    if (kind !== 'function' || addr == null || interior_owner_id != null) continue;
    sizes.set(addr, sizes.has(addr) && sizes.get(addr) !== size ? null : size);
  }
  boundaries.set(symbols, sizes);
  return sizes;
}

const checked = { ok: true };
const different = reason => ({ ok: false, reason });

export function createLocalCodeProof({ obj, functions, pe, known, symbols, sizeAt = addr => functionSizes(symbols).get(addr) }) {
  const cache = new Map();
  function inFile(at, size) {
    return size > 0 && pe.inFile(at) && pe.inFile(at + size - 1) && pe.sectionForVa(at) === pe.sectionForVa(at + size - 1);
  }
  function walk(sym, addr, depth, budget) {
    const fn = functions.get(sym?.name);
    const sec = obj.section(sym?.section);
    if (!sec?.isCode || !sec.isComdat || !fn || fn.section !== sym.section || fn.offset !== sym.value ||
        fn.offset !== 0 || !pe.isCode(addr)) return null;
    const bytes = fn.bytes;
    const size = sizeAt(addr);
    // A function COMDAT may also contain the owner's catch funclets. An original
    // extent can include a contiguous prefix of those funclets. Account for every
    // extra byte using catches actually reached and compared through this owner's EH.
    const catches = sec.size !== bytes.length ? new Map() : null;
    if (catches && (size < bytes.length || size > sec.size || !fn.relocs.some(r =>
        r.symbol?.name === `__ehhandler$${fn.name}` && r.kind === 'abs'))) return null;
    if (!size || bytes.length > 65536 || depth > 16 || --budget.nodes < 0 || !inFile(addr, bytes.length)) return null;
    const original = pe.read(addr, bytes.length);
    // Some MSVC COMDATs end in INT3 alignment after a noreturn call. Compare
    // those bytes too, but don't treat a matching prefix of a larger body as proof.
    const sameSize = size === bytes.length || (size < bytes.length &&
      (bytes.subarray(size).every(b => b === 0xcc) || splitSwitch(fn, size, addr, sizeAt)));
    if (size < bytes.length && !sameSize) return null;
    const fixups = pe.baseRelocations();
    const stripped = pe.relocsStripped && fixups.size === 0;
    let pos = 0;
    let unresolved = false;
    for (const r of fn.relocs) {
      if (!r.symbol || r.width !== 4 || !['rel', 'abs'].includes(r.kind) || r.offset < pos || r.offset + 4 > bytes.length) return null;
      if (!bytes.subarray(pos, r.offset).equals(original.subarray(pos, r.offset))) return different('different helper code');
      if (!stripped && r.kind === 'abs' && !fixups.has(addr + r.offset)) return null;
      const addend = bytes.readInt32LE(r.offset);
      const target = (original.readUInt32LE(r.offset) - addend + (r.kind === 'rel' ? addr + r.offset + 4 : 0)) >>> 0;
      const s = r.symbol;
      const direct = r.kind === 'rel' && !r.bias && !addend && (bytes[r.offset - 1] === 0xe8 || bytes[r.offset - 1] === 0xe9);
      let result = null;
      if (s.name === `__ehhandler$${fn.name}` && r.kind === 'abs' && !addend) {
        const expected = known(s.name);
        result = expected != null && expected !== target ? different('different helper exception handler') :
          compareX86Handler({ obj, functions, pe, known }, fn, s, target, addr, undefined,
            catches && ((f, at) => {
              if (f.section === fn.section && at === addr + f.offset) catches.set(f.offset, f);
            }));
      } else if (s.section === fn.section && s.value >= fn.offset && s.value < fn.offset + bytes.length && (s.name.startsWith('$') || s.index === sym.index)) {
        result = target === addr + s.value - fn.offset ? checked : different('different helper instruction target');
      } else {
        const expected = known(s.name);
        if (expected != null) {
          result = expected === target ? checked : different(`different helper target for ${s.name}`);
          if (!result.ok && direct && pe.isCode(target) && pe.isCode(expected) && inFile(target, 5)) {
            const jump = pe.read(target, 5);
            if (jump[0] === 0xe9 && ((target + 5 + jump.readInt32LE(1)) >>> 0) === expected) result = checked;
            else if (s.section > 0 && walk(s, target, depth + 1, budget)?.ok && walk(s, expected, depth + 1, budget)?.ok) result = checked;
          }
        } else if (direct) {
          result = walk(s, target, depth + 1, budget);
        } else if (r.kind === 'abs' && !addend) {
          const literal = obj.literal(s);
          if (literal?.length && !pe.isCode(target) && inFile(target, literal.length)) {
            result = literal.equals(pe.read(target, literal.length)) ? checked : different('different helper literal');
          }
        }
      }
      if (result && !result.ok) return result;
      if (!result) unresolved = true;
      pos = r.offset + 4;
    }
    if (!bytes.subarray(pos).equals(original.subarray(pos))) return different('different helper code');
    if (!stripped) {
      const absolute = new Set(fn.relocs.filter(r => r.kind === 'abs').map(r => r.offset));
      for (let i = 0; i < bytes.length; ++i) if (fixups.has(addr + i) && !absolute.has(i)) return null;
    }
    if (catches) {
      let pos = bytes.length, hitsEnd = pos === size;
      while (catches.has(pos)) {
        const f = catches.get(pos);
        if (!stripped) {
          const absolute = new Set(f.relocs.filter(r => r.kind === 'abs').map(r => r.offset));
          for (let i = 0; i < f.bytes.length; ++i) if (fixups.has(addr + pos + i) && !absolute.has(i)) return null;
        }
        pos += f.bytes.length;
        if (pos === size) hitsEnd = true;
      }
      if (!hitsEnd || pos === bytes.length || pos > sec.size || !sec.data.subarray(pos).every(b => b === 0xcc)) return null;
      return unresolved ? null : checked;
    }
    return !unresolved && sameSize ? checked : null;
  }
  return (sym, addr) => {
    if (obj.is64 || pe.is64 || !sym || sym.section <= 0) return null;
    const key = `${sym.index}:${addr}`;
    if (!cache.has(key)) cache.set(key, walk(sym, addr, 0, { nodes: 256 }));
    return cache.get(key);
  };
}
