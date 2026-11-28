// Length of one IA-32 (32-bit mode) instruction at bytes[i], or 0 when it cannot be decoded.
// Covers legacy prefixes, the one-byte map, the 0F two-byte map and the 0F38/0F3A maps
// (ModRM/SIB/displacement/immediate), which is what MSVC emits for x86 code.

// One-byte map: does the opcode take a ModRM byte?
const MODRM1 = new Uint8Array(256);
for (const r of [[0x00, 0x03], [0x08, 0x0b], [0x10, 0x13], [0x18, 0x1b], [0x20, 0x23], [0x28, 0x2b], [0x30, 0x33], [0x38, 0x3b],
  [0x62, 0x63], [0x69, 0x69], [0x6b, 0x6b], [0x80, 0x8f], [0xc0, 0xc1], [0xc4, 0xc7], [0xd0, 0xd3], [0xd8, 0xdf], [0xf6, 0xf7], [0xfe, 0xff]]) {
  for (let o = r[0]; o <= r[1]; o++) MODRM1[o] = 1;
}

// Immediate size of the one-byte map; 'z' = 4 (2 with 0x66), 'v' = moffs (4, 2 with 0x67).
function imm1(op, opsize16, adsize16, modrmReg) {
  if ((op & 0xc7) === 0x04 && op < 0x40) return 1; // ALU AL, ib
  if ((op & 0xc7) === 0x05 && op < 0x40) return opsize16 ? 2 : 4; // ALU eAX, iz
  if (op === 0x68 || op === 0x69 || op === 0xa9 || op === 0xc7 || op === 0xe8 || op === 0xe9 || op === 0x81) return opsize16 ? 2 : 4;
  if (op >= 0xb8 && op <= 0xbf) return opsize16 ? 2 : 4;
  if (op === 0x6a || op === 0x6b || op === 0x80 || op === 0x82 || op === 0x83 || op === 0xa8 || op === 0xc0 || op === 0xc1 ||
    op === 0xc6 || op === 0xcd || op === 0xd4 || op === 0xd5 || op === 0xeb || (op >= 0x70 && op <= 0x7f) ||
    (op >= 0xb0 && op <= 0xb7) || (op >= 0xe0 && op <= 0xe7)) return 1;
  if (op === 0xc2 || op === 0xca) return 2;
  if (op === 0xc8) return 3;
  if (op === 0x9a || op === 0xea) return opsize16 ? 4 : 6;
  if (op >= 0xa0 && op <= 0xa3) return adsize16 ? 2 : 4;
  if (op === 0xf6 && modrmReg <= 1) return 1; // TEST r/m8, ib
  if (op === 0xf7 && modrmReg <= 1) return opsize16 ? 2 : 4; // TEST r/m, iz
  return 0;
}

// Two-byte map (0F xx): ModRM and immediate.
function twoByte(op) {
  if (op >= 0x80 && op <= 0x8f) return { modrm: false, imm: 4 }; // Jcc rel32 (imm adjusted for 0x66 below)
  const noModrm = [0x05, 0x06, 0x07, 0x08, 0x09, 0x0b, 0x0e, 0x30, 0x31, 0x32, 0x33, 0x34, 0x35, 0x37, 0x77, 0xa0, 0xa1, 0xa2, 0xa8, 0xa9, 0xaa];
  if (noModrm.includes(op) || (op >= 0xc8 && op <= 0xcf)) return { modrm: false, imm: 0 };
  const imm8 = [0x70, 0x71, 0x72, 0x73, 0xa4, 0xac, 0xba, 0xc2, 0xc4, 0xc5, 0xc6];
  return { modrm: true, imm: imm8.includes(op) ? 1 : 0 };
}

function modrmLength(bytes, i, adsize16) {
  if (i >= bytes.length) return -1;
  const m = bytes[i], mod = m >> 6, rm = m & 7;
  if (adsize16) {
    if (mod === 3) return 1;
    if (mod === 0) return rm === 6 ? 3 : 1;
    return mod === 1 ? 2 : 3;
  }
  let n = 1;
  if (mod !== 3 && rm === 4) {
    if (i + 1 >= bytes.length) return -1;
    const base = bytes[i + 1] & 7;
    n += 1;
    if (mod === 0 && base === 5) n += 4;
  }
  if (mod === 0 && rm === 5) n += 4;
  else if (mod === 1) n += 1;
  else if (mod === 2) n += 4;
  return n;
}

export function x86InsnLength(bytes, start) {
  let i = start, opsize16 = false, adsize16 = false;
  for (let p = 0; p < 15 && i < bytes.length; p++) {
    const b = bytes[i];
    if (b === 0x66) opsize16 = true;
    else if (b === 0x67) adsize16 = true;
    else if (b === 0xf0 || b === 0xf2 || b === 0xf3 || b === 0x2e || b === 0x36 || b === 0x3e || b === 0x26 || b === 0x64 || b === 0x65) { /* prefix */ }
    else break;
    i++;
  }
  if (i >= bytes.length) return 0;
  const op = bytes[i++];
  if (op === 0x0f) {
    if (i >= bytes.length) return 0;
    const op2 = bytes[i++];
    if (op2 === 0x38 || op2 === 0x3a) {
      i++; // third opcode byte
      const ml = modrmLength(bytes, i, adsize16);
      if (ml < 0) return 0;
      i += ml + (op2 === 0x3a ? 1 : 0);
    } else {
      const t = twoByte(op2);
      if (t.modrm) {
        const ml = modrmLength(bytes, i, adsize16);
        if (ml < 0) return 0;
        i += ml;
      }
      i += op2 >= 0x80 && op2 <= 0x8f ? (opsize16 ? 2 : 4) : t.imm;
    }
  } else {
    let reg = 0;
    if (MODRM1[op]) {
      if (i >= bytes.length) return 0;
      reg = (bytes[i] >> 3) & 7;
      const ml = modrmLength(bytes, i, adsize16);
      if (ml < 0) return 0;
      i += ml;
    }
    i += imm1(op, opsize16, adsize16, reg);
  }
  return i <= bytes.length ? i - start : 0;
}
