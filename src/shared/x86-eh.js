// MSVC x86 FH3. Follow the *linked* pointers, not the layout of .text$x or .xdata$x:
// the linker can fold actions and reorder tables. An unproved edge is not a match.
import { relocInfo } from './coff.js';
import { proveInitThreadAbort } from './init-thread-abort.js';
import { x86InsnLength } from './x86len.js';

// push ebp; mov ebp,esp; push -1; push <handler>: the FH3 frame whose state lives at [ebp-4].
const ehFrame = Buffer.from('558bec6aff68', 'hex');

// v142 14.29.30133 x86 msvcrt.lib, delete_scalar_nothrow.obj and delete_scalar.obj:
// ??3@YAXPAXABUnothrow_t@std@@@Z = 55 8b ec ff 75 08 e8 <REL32 ??3@YAXPAX@Z> 59 5d c3
// ??3@YAXPAX@Z                    = e9 <REL32 _free>. libcmt.lib has the same two COFF bodies.
const nothrowProlog = Buffer.from('558becff7508e8', 'hex');
const nothrowEpilog = Buffer.from('595dc3', 'hex');

// MSVC's array cleanup passes the element destructor as argument 4 of the vector destructor
// iterator. The other pushes supply count, stride and the frame-relative array base. Restrict
// code equivalence of an address-taken function to this use, where pointer identity is unobserved.
function arrayDtorCallback(fn, r, parent) {
  const b = fn.bytes;
  if (r.kind !== 'abs' || r.offset !== 1 || !fn.name.startsWith(`__unwindfunclet$${parent.name}$`) ||
      !r.symbol.name.startsWith('??1') || b.length < 19 || b[0] !== 0x68 || b[5] !== 0x6a || b[7] !== 0x6a) return false;
  // LEA takes a stack array's address. For a member array, load the saved object
  // pointer instead, then add the member offset. Only these instructions may occur.
  const lea = b[9] === 0x8d;
  if ((!lea && b[9] !== 0x8b) || (b[10] !== 0x45 && b[10] !== 0x85)) return false;
  let pos = b[10] === 0x45 ? 12 : 15;
  if (!lea) {
    if (b[pos] === 0x05) pos += 5;
    else if (b[pos] === 0x83 && b[pos + 1] === 0xc0) pos += 3;
    else return false;
  }
  return b.length === pos + 7 && b[pos] === 0x50 && b[pos + 1] === 0xe8 && b[pos + 6] === 0xc3 &&
    fn.relocs.length === 2 && fn.relocs[1].kind === 'rel' && fn.relocs[1].offset === pos + 2 &&
    fn.relocs[1].symbol?.name === '??_M@YGXPAXIIP6EX0@Z@Z' && !b.readInt32LE(pos + 2);
}

export function compareX86Handler({ obj, functions, pe, known, sameCopy }, owner, handler, va, ownerVa, onUnresolved, onCatch) {
  const seen = new Map();
  const active = new Map();
  const deletes = new Map();
  // Bound the entire walk, not just the size of each individual FuncInfo. RegisterAllocators
  // alone has 1,264 non-null unwind actions, so 256 visited functions is not a useful limit.
  let nodesLeft = 8192, bytesLeft = 2 * 1024 * 1024;
  const unknown = reason => { if (reason) onUnresolved?.(reason); throw new Error('incomplete EH evidence'); };
  const different = (reason) => ({ ok: false, reason });
  const checked = { ok: true };
  const baseRelocs = pe.baseRelocations();
  const byValue = pe.relocsStripped && !baseRelocs.size;
  const pointer = at => byValue || baseRelocs.has(at);
  const fileRange = (at, n) => pe.inFile(at) && pe.inFile(at + n - 1) && pe.sectionForVa(at) === pe.sectionForVa(at + n - 1);

  function accounting(n) {
    if (--nodesLeft < 0 || (bytesLeft -= n) < 0) unknown();
  }

  function body(at, size) {
    if (!pe.isCode(at) || !fileRange(at, size)) return null;
    return pe.read(at, size);
  }

  function jumpTarget(at) {
    const b = body(at, 5);
    return b?.[0] === 0xe9 ? (at + 5 + b.readInt32LE(1)) >>> 0 : null;
  }

  function thunkImport(at) {
    const b = body(at, 6);
    return b?.readUInt16LE() === 0x25ff && pointer(at + 2) ? pe.imports().get(b.readUInt32LE(2)) : null;
  }

  function runtimeDelete(name, at) {
    if (name !== '??3@YAXPAXABUnothrow_t@std@@@Z' && name !== '??3@YAXPAX@Z') return false;
    const key = `${name}:${at}`;
    if (!deletes.has(key)) deletes.set(key, matchesDelete(name, at));
    return deletes.get(key);
  }

  function matchesDelete(name, at) {
    if (name === '??3@YAXPAXABUnothrow_t@std@@@Z') {
      const b = body(at, 14);
      if (!b || !b.subarray(0, 7).equals(nothrowProlog) || !b.subarray(11).equals(nothrowEpilog)) return false;
      at = (at + 11 + b.readInt32LE(7)) >>> 0;
    }
    // Require both archive relocation edges; a similar wrapper or an IAT name alone is not the ABI.
    const free = jumpTarget(at);
    return free != null && thunkImport(free) === 'ucrtbase.dll!free';
  }

  function code(sym, addr, parent, parentAddr, depth) {
    let fn = functions.get(sym.name);
    // Multiple catch-table entries can name the same first instruction. COFF slicing
    // gives only the last co-located label the bytes. Never substitute by name alone.
    if (fn && !fn.bytes.length && sym.name.startsWith(`__catch$${parent.name}$`) &&
        fn.section === sym.section && fn.offset === sym.value) {
      for (const other of functions.values()) {
        if (other.section === sym.section && other.offset === sym.value && other.bytes.length &&
            other.name.startsWith(`__catch$${parent.name}$`)) { fn = other; break; }
      }
    }
    if (!fn || fn.section !== sym.section || fn.offset !== sym.value || !fn.bytes.length || !pe.isCode(addr)) return unknown();
    // A funclet may address an instruction in its owning body. An active (COFF, VA, owner)
    // pair closes a recursive edge only; the first visit must still verify *all* remaining edges.
    const key = `${sym.index}:${addr}:${parent.section}:${parent.offset}:${parentAddr}`;
    if (active.has(sym.index) && active.get(sym.index) !== key) return unknown();
    if (seen.has(key)) return seen.get(key);
    // Nested map<..., map<..., list<...>>> cleanups alone reach 18 code/handler/funclet frames.
    if (depth > 32 || fn.bytes.length > 65536) return unknown();
    accounting(fn.bytes.length);
    active.set(sym.index, key);
    seen.set(key, checked);
    const isHandler = sym.name === `__ehhandler$${parent.name}`;
    if (isHandler) {
      const n = fn.bytes.length;
      if (n < 10 || fn.bytes[n - 10] !== 0xb8 || fn.bytes[n - 5] !== 0xe9 ||
          !fn.relocs.some(r => r.offset === n - 9 && r.kind === 'abs' && r.symbol?.name === `__ehfuncinfo$${parent.name}`) ||
          !fn.relocs.some(r => r.offset === n - 4 && r.kind === 'rel' && r.symbol?.name === '___CxxFrameHandler3')) return unknown();
    }
    const result = compare(fn.bytes, fn.relocs, addr, (r, target, addend) => {
      const s = r.symbol;
      if (r.kind === 'secrel') {
        // SECREL is relative to its symbol's section, not necessarily TLS. Only
        // resolve a defined TLS symbol against the original PE's TLS template.
        if (!/^\.tls(?:\$.*)?$/.test(obj.section(s.section)?.name ?? '')) return unknown();
        const expected = known(s.name);
        const base = pe.tlsBase();
        if (expected == null || base == null) return unknown();
        return ((base + target) >>> 0) === expected ? checked : different(`different EH TLS target for ${s.name}`);
      }
      if (isHandler && s.name === `__ehfuncinfo$${parent.name}`)
        return r.kind === 'abs' && !addend ? info(s, target, parent, parentAddr, depth) : unknown();
      if (s.name === `__ehhandler$${fn.name}`)
        return r.kind === 'abs' && !addend ? code(s, target, fn, addr, depth + 1) : unknown();
      if (s.name.startsWith('$')) {
        for (const [f, at] of [[fn, addr], [parent, parentAddr]]) {
          if (s.section === f.section && s.value >= f.offset && s.value < f.offset + f.bytes.length)
            return target === at + s.value - f.offset ? checked : different('EH reference to a different instruction');
        }
        return unknown(); // local labels are not globally unique names
      }
      const expected = known(s.name);
      const op = fn.bytes[r.offset - 1];
      // mov ecx,[ecx]; test ecx,ecx; jne <cleanup>; ret. The REL32 is a tail
      // call, not a pointer whose identity could be observed. Require instruction boundaries.
      const guardedTail = r.offset === 6 && fn.bytes.length === 11 && fn.bytes[10] === 0xc3 &&
        fn.bytes.readUInt32LE() === 0xc985098b && fn.bytes.readUInt16LE(4) === 0x850f;
      const direct = r.kind === 'rel' && !addend && (op === 0xe8 || op === 0xe9 || guardedTail) && pe.isCode(target);
      if (expected === target) return checked;
      if (direct || (!addend && pe.isCode(target) && arrayDtorCallback(fn, r, parent))) {
        const def = s.section > 0 ? functions.get(s.name) : null;
        const jump = def || expected != null ? jumpTarget(target) : null;
        if (expected != null && jump === expected && pe.isCode(expected)) return checked;
        // A direct call's target identity is unobservable: the original may reach another copy of the
        // bound function (same code, only its own EH tables differ), possibly behind linker thunks on
        // both sides, as compareFunction accepts for the function body (sameTarget).
        if (direct && expected != null && sameCopy && pe.isCode(expected)) {
          const ours = jumpTarget(expected), theirs = jumpTarget(target);
          if ((ours == null) === (theirs == null) && sameCopy(ours ?? expected, theirs ?? target)) return checked;
        }
        // The linked target may be a second copy of a template destructor, possibly behind a
        // linker thunk. Prove the actual COFF body including its own FH3 graph, not a PE prefix.
        if (obj.section(s.section)?.isComdat && def && def.section === s.section && def.offset === s.value) {
          // The compiler can emit the destructor solely as `jmp _Tidy` while the
          // original calls _Tidy directly. Check the entire COMDAT and its sole
          // relocated operand: no this-adjustment, stack change, or extra work.
          if (def.offset === 0 && obj.section(s.section).size === 5 && def.bytes.length === 5 && def.bytes[0] === 0xe9 &&
              def.bytes.readInt32LE(1) === 0 && def.relocs.length === 1) {
            const tail = def.relocs[0];
            if (tail.offset === 1 && tail.kind === 'rel' && tail.width === 4 && !tail.bias && tail.symbol) {
              const bound = known(tail.symbol.name);
              if (bound === target) return checked;
              const impl = functions.get(tail.symbol.name);
              // An unbound implementation has no identity to compare: prove its whole body,
              // including its own FH3 graph, at the original's destination instead.
              if (direct && jump == null && (bound == null || pe.isCode(bound)) && obj.section(tail.symbol.section)?.isComdat &&
                  impl?.bytes.length > 5 && impl.section === tail.symbol.section && impl.offset === tail.symbol.value) {
                if (bound != null) {
                  const originalBody = code(tail.symbol, bound, impl, bound, depth + 1);
                  if (!originalBody.ok) return originalBody;
                }
                return code(tail.symbol, target, impl, target, depth + 1);
              }
            }
          }
          const entry = jump != null && def.bytes[0] !== 0xe9 ? jump : target;
          return code(s, entry, def, entry, depth + 1);
        }
        if (direct && s.section === 0 && expected == null) {
          // vcruntime140 on x86 exports the FH1/FH3 dispatcher at the same entry point.
          if (s.name === '___CxxFrameHandler3' && /^vcruntime140\.dll!__CxxFrameHandler(?:3)?$/.test(thunkImport(target) ?? '')) return checked;
          if (runtimeDelete(s.name, target)) return checked;
          if (s.name === '__Init_thread_abort' && proveInitThreadAbort(pe, target, known)) return checked;
        }
      }
      // `jmp [__imp_X]` in an unwind funclet (compare already required the base relocation): the
      // slot is X when the original's import table names it so (C names carry one more underscore).
      if (s.section === 0 && expected == null && r.kind === 'abs' && !addend && s.name.startsWith('__imp_')) {
        const imported = pe.imports().get(target)?.split('!')[1];
        const name = s.name.slice(6);
        if (imported && (imported === name || (name.startsWith('_') && imported === name.slice(1)))) return checked;
      }
      if (expected != null) return different(`different EH target for ${s.name}`);
      return unknown(`unverified EH target ${s.name} at 0x${target.toString(16)} in ${fn.name}`);
    });
    active.delete(sym.index);
    if (result.ok && parent === owner && sym.name.startsWith(`__catch$${owner.name}$`)) onCatch?.(fn, addr);
    seen.set(key, result);
    return result;
  }

  function compare(bytes, relocs, addr, edge) {
    if (!fileRange(addr, bytes.length)) return unknown();
    const original = pe.read(addr, bytes.length);
    let pos = 0;
    for (const r of relocs) {
      if (!r.symbol || r.width !== 4 || !['abs', 'rel', 'secrel'].includes(r.kind) || r.offset < pos || r.offset + 4 > bytes.length) return unknown();
      if (!bytes.subarray(pos, r.offset).equals(original.subarray(pos, r.offset))) return different('different EH code or metadata');
      if (r.kind === 'abs' && !pointer(addr + r.offset)) return unknown();
      const addend = bytes.readInt32LE(r.offset);
      const target = (original.readUInt32LE(r.offset) - addend + (r.kind === 'rel' ? addr + r.offset + 4 : 0)) >>> 0;
      const result = edge(r, target, addend);
      if (!result.ok) return result;
      pos = r.offset + 4;
    }
    return bytes.subarray(pos).equals(original.subarray(pos)) ? checked : different('different EH code or metadata');
  }

  function record(sym, size, addr, edge, pointerFields = null) {
    const sec = obj.section(sym.section);
    if (!sec || sec.name !== '.xdata$x' || !size || sym.value + size > sec.data.length || pe.isCode(addr)) return unknown();
    accounting(size);
    const relocs = sec.relocs.filter(r => r.offset >= sym.value && r.offset < sym.value + size).map(r => ({ ...relocInfo(obj.machine, r.type), offset: r.offset - sym.value, symbol: obj.symbols[r.symbolIndex] }));
    if (pointerFields) {
      const offsets = new Set(relocs.map(r => r.offset));
      for (let at = 0; at < size; at += 4) {
        const required = pointerFields(at);
        if (required === undefined) continue;
        if (sec.data.readUInt32LE(sym.value + at) !== 0 || (required && !offsets.has(at))) return unknown();
      }
    }
    return compare(sec.data.subarray(sym.value, sym.value + size), relocs, addr, edge);
  }

  // The states the function's own code can put in [ebp-4], or null when that is not provable:
  // the FH3 frame prologue, then only `mov byte/dword ptr [ebp-4], imm` may touch the slot.
  // A linear sweep cannot see past an inline switch table, so a table jump (FF /4 with SIB) is null.
  function enteredStates(at, size) {
    const b = body(at, size);
    if (!b || !b.subarray(0, ehFrame.length).equals(ehFrame)) return null;
    const states = new Set();
    for (let i = 0; i < b.length;) {
      const n = x86InsnLength(b, i);
      if (!n || i + n > b.length) return null;
      const insn = b.subarray(i, i + n);
      if (n === 4 && insn[0] === 0xc6 && insn[1] === 0x45 && insn[2] === 0xfc) {
        // A byte store is the state only above an earlier small state; 0xff would be the -1 byte.
        if (insn[3] === 0xff) return null;
        states.add(insn[3]);
      } else if (n === 7 && insn[0] === 0xc7 && insn[1] === 0x45 && insn[2] === 0xfc) {
        states.add(insn.readInt32LE(3));
      } else if (insn[0] === 0xff && n >= 3 && (insn[1] & 0x38) === 0x20 && (insn[1] & 0x07) === 0x04) {
        return null;
      } else {
        for (let k = 1; k + 1 < n; k++) {
          if ((insn[k] & 0xc7) === 0x45 && insn[k + 1] === 0xfc) return null;
          if ((insn[k] & 0xc7) === 0x85 && k + 4 < n && insn.readInt32LE(k + 1) === -4) return null;
        }
      }
      i += n;
    }
    return states;
  }

  // FH3 reads an unwind entry only while unwinding from the state [ebp-4] holds, following toState.
  // MSVC can leave an entry the function never enters (one with no action, or a destructor no state
  // reaches) in one build and not in the other, shifting maxState. Without try blocks, compare exactly
  // the entries the code can reach; their numbers are shared by both builds' identical code. Null:
  // not provable this way (the strict comparison's result stands).
  function reachableUnwind(sym, data, addr, parent, parentAddr, depth) {
    if (!fileRange(addr, 36) || !pointer(addr + 8)) return null;
    const original = pe.read(addr, 36);
    if (original.readUInt32LE() !== 0x19930522 || !original.subarray(12, 36).equals(data.subarray(12, 36))) return null;
    const ours = data.readUInt32LE(4), theirs = original.readUInt32LE(4), at = original.readUInt32LE(8);
    if (!ours || !theirs || theirs > 4096 || !fileRange(at, theirs * 8) || pe.isCode(at)) return null;
    const sec = obj.section(sym.section);
    const slot = sec.relocs.find(r => r.offset === sym.value + 8);
    const table = slot && obj.symbols[slot.symbolIndex];
    const tsec = table && obj.section(table.section);
    if (table?.name !== `__unwindtable$${parent.name}` || tsec?.name !== '.xdata$x' || table.value + ours * 8 > tsec.data.length) return null;
    const entered = enteredStates(parentAddr, parent.bytes.length);
    if (!entered) return null;
    accounting(theirs * 8);
    const linked = pe.read(at, theirs * 8);
    const local = tsec.data.subarray(table.value, table.value + ours * 8);
    const reach = new Set(), queue = [...entered];
    while (queue.length) {
      const s = queue.pop();
      if (s === -1 || reach.has(s)) continue;
      if (s < 0 || s >= ours || s >= theirs) return null;
      reach.add(s);
      const to = local.readInt32LE(s * 8);
      if (to !== linked.readInt32LE(s * 8)) return different('different EH unwind state');
      queue.push(to);
    }
    for (const s of reach) {
      const field = table.value + s * 8 + 4;
      const action = tsec.relocs.find(r => r.offset === field);
      const target = linked.readUInt32LE(s * 8 + 4);
      if (local.readUInt32LE(s * 8 + 4) !== 0) return null;
      if (!action) {
        if (target !== 0) return different('different EH unwind action');
        continue;
      }
      const info = relocInfo(obj.machine, action.type), fn = obj.symbols[action.symbolIndex];
      if (info.kind !== 'abs' || !fn.name.startsWith(`__unwindfunclet$${parent.name}$`) || !pointer(at + s * 8 + 4)) return null;
      const result = code(fn, target, parent, parentAddr, depth + 1);
      if (!result.ok) return result;
    }
    return checked;
  }

  function info(sym, addr, parent, parentAddr, depth) {
    const sec = obj.section(sym.section);
    const data = sec?.data.subarray(sym.value, sym.value + 36);
    if (data?.length !== 36 || data.readUInt32LE() !== 0x19930522) return unknown();
    const states = data.readUInt32LE(4);
    const tries = data.readUInt32LE(12);
    if (states > 4096 || tries > 4096 || data.subarray(16, 32).some(b => b) || data.readUInt32LE(8) !== 0) return unknown();
    if ((nodesLeft -= states + tries) < 0) return unknown();
    const slots = sec.relocs.filter(r => r.offset >= sym.value && r.offset < sym.value + 36).map(r => r.offset - sym.value);
    if (slots.length !== Number(states !== 0) + Number(tries !== 0) || Boolean(states) !== slots.includes(8) || Boolean(tries) !== slots.includes(16)) return unknown();
    const strict = record(sym, 36, addr, (r, table, addend) => {
      if (r.kind !== 'abs' || addend) return unknown();
      if (r.offset === 16 && r.symbol.name === `__tryblocktable$${parent.name}`) {
        const blocks = obj.section(r.symbol.section);
        return record(r.symbol, tries * 20, table, (handlers, list, bias) => {
          if (handlers.offset % 20 !== 16 || handlers.kind !== 'abs' || bias || !handlers.symbol.name.startsWith(`__catchsym$${parent.name}$`)) return unknown();
          const count = blocks.data.readUInt32LE(r.symbol.value + handlers.offset - 4);
          if (!count || count > 4096) return unknown();
          if ((nodesLeft -= count) < 0) return unknown();
          return record(handlers.symbol, count * 16, list, (field, target, offset) => {
            if (field.kind !== 'abs' || offset) return unknown();
            if (field.offset % 16 === 12 && field.symbol.name.startsWith(`__catch$${parent.name}$`)) return code(field.symbol, target, parent, parentAddr, depth + 1);
            const expected = known(field.symbol.name);
            if (field.offset % 16 !== 4 || expected == null) return unknown();
            return expected === target ? checked : different('different EH catch type');
          }, at => ({ 4: false, 12: true })[at % 16]);
        }, at => at % 20 === 16 ? true : undefined);
      }
      if (r.offset !== 8 || r.symbol.name !== `__unwindtable$${parent.name}`) return unknown();
      return record(r.symbol, states * 8, table, (action, entry, bias) => {
        if (action.offset % 8 !== 4 || action.kind !== 'abs' || bias || !action.symbol.name.startsWith(`__unwindfunclet$${parent.name}$`)) return unknown();
        return code(action.symbol, entry, parent, parentAddr, depth + 1);
      }, at => at % 8 === 4 ? false : undefined);
    });
    if (strict.ok || tries) return strict;
    return reachableUnwind(sym, data, addr, parent, parentAddr, depth) ?? strict;
  }

  try {
    if (handler.name !== `__ehhandler$${owner.name}`) return null;
    return code(handler, va, owner, ownerVa, 0);
  } catch {
    // Unsupported forms, missing bindings, malformed records and unmapped image addresses.
    return null;
  }
}
