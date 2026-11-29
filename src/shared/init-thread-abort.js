// The x86 CRT aborts static initialization by clearing *guard under the same lock
// as _Init_thread_footer and waking the same waiters. Verify both links to the
// independently bound footer; the helper's name or a zero store alone isn't proof.
const abort = Buffer.from('558bec56be0000000056ff15000000008b450856832000ff15000000005e5de900000000', 'hex');
const fields = [[5, 9], [12, 16], [25, 29], [32, 36]];
export function proveInitThreadAbort(pe, addr, known) {
  const footer = known('__Init_thread_footer');
  if (pe.is64 || footer == null || !pe.isCode(addr) || !pe.isCode(footer)) return false;
  try {
    const a = pe.read(addr, abort.length), f = pe.read(footer, 74);
    let p = 0;
    for (const [start, end] of fields) {
      if (!a.subarray(p, start).equals(abort.subarray(p, start))) return false;
      p = end;
    }
    const imports = pe.imports(), lock = a.readUInt32LE(5);
    if (!pe.isWritable(lock) || !a.subarray(0, 16).equals(f.subarray(0, 16)) ||
        imports.get(a.readUInt32LE(12)) !== 'kernel32.dll!EnterCriticalSection' ||
        imports.get(a.readUInt32LE(25)) !== 'kernel32.dll!LeaveCriticalSection' ||
        !a.subarray(23, 32).equals(f.subarray(61, 70))) return false;
    const notify = (addr + 36 + a.readInt32LE(32)) >>> 0;
    return pe.isCode(notify) && notify === ((footer + 74 + f.readInt32LE(70)) >>> 0);
  } catch { return false; }
}
