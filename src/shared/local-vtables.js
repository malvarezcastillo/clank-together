// An anonymous class's qualified table name changes when the compiler tag or
// object path changes. A candidate, independent of the call operand, is needed
// so a reference to the wrong table is still reported as a mismatch.
const normalize = name => name.replace(/\?A0x[\da-f]{8}@/g, '?A@');
const key = (unit, raw) => `local-vtable:${unit}|${normalize(raw)}`;
const base = file => file.slice(file.lastIndexOf('/') + 1);
export function addLocalVtableCandidate(names, name, id) {
  const sep = name.indexOf('.obj|??_7');
  if (sep < 0 || !/\?A0x[\da-f]{8}@/.test(name)) return;
  const unit = name.slice(0, sep + 4), raw = name.slice(sep + 5);
  for (const owner of new Set([unit, base(unit)])) {
    const k = key(owner, raw);
    names.set(k, names.has(k) ? null : id);
  }
}

export function localVtableLookup({ obj, functions, pe, symbols, nameIndex, bindings, unitObj, locals }) {
  const cache = new Map();
  function identify(raw, sym, isPublic) {
    if (!raw.endsWith('6B@')) return null;
    const full = nameIndex.get(isPublic ? `public-vtable:${raw}` : key(unitObj, raw));
    const id = full ?? (!isPublic && nameIndex.get(key(base(unitObj), raw)));
    const target = id && symbols.get(id);
    const table = obj.section(sym.section);
    if (!target?.addr || (!isPublic && sym.storageClass !== 3) || !table?.isComdat || table.isCode) return null;
    const cls = raw.slice(4, -3), pointer = at => pe.baseRelocations().has(at) || (pe.relocsStripped && !pe.baseRelocations().size);
    try {
      const va = target.addr;
      if (!pe.inFile(va) || pe.isCode(va)) return null;
      let anchored = false;
      for (const r of table.relocs) {
        if (r.offset < sym.value) continue;
        const method = obj.symbols[r.symbolIndex]?.name;
        const anchor = method && functions.has(method) && method.includes(`@${cls}`) && bindings.get(method);
        if (!anchor) continue;
        const at = va + r.offset - sym.value;
        if (r.type !== 6 || table.data.readUInt32LE(r.offset) !== 0 || !pointer(at) || !pe.inFile(at + 3) ||
            pe.sectionForVa(va) !== pe.sectionForVa(at + 3) || pe.readU32(at) !== symbols.get(anchor)?.addr) return null;
        anchored = true;
      }
      if (anchored && !isPublic) return id;
      // With no annotated slot, require the original unit and a matching x86
      // primary RTTI locator (zero signature, offset and construction displacement).
      if (!full || !pointer(va - 4)) return null;
      const col = pe.readU32(va - 4);
      if (!pe.inFile(col + 19) || pe.isCode(col) || !pointer(col + 12) || pe.read(col, 12).some(b => b !== 0)) return null;
      const descriptor = pe.readU32(col + 12), len = 4 + cls.length + 1;
      if (!pe.inFile(descriptor + 8 + len - 1) || pe.isCode(descriptor)) return null;
      const spelling = pe.read(descriptor + 8, len).toString('latin1');
      return /^\.\?A[UV]/.test(spelling) && normalize(spelling.slice(4)) === normalize(cls) + '\0' ? id : null;
    } catch { return null; }
  }
  return name => {
    if (pe.is64 || obj.is64) return null;
    const isPublic = name.startsWith('??_7');
    if (!isPublic && !name.startsWith(`${unitObj}|??_7`)) return null;
    if (!cache.has(name)) {
      const raw = isPublic ? name : name.slice(unitObj.length + 1);
      const sym = isPublic ? obj.symbols.find(s => s?.storageClass === 2 && s.section > 0 && s.name === raw) : locals.get(raw);
      cache.set(name, sym ? identify(raw, sym, isPublic) : null);
    }
    return cache.get(name);
  };
}
