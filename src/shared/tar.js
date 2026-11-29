// Minimal tar reader for the compiler package: regular files and directories, with GNU long names
// and pax path headers. Entries that would land outside the target directory are refused.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/** Extracts a .tar.gz into `dest`; returns the number of files written. */
export async function extractTarGz(file, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const root = path.resolve(dest);
  const gunzip = fs.createReadStream(file).pipe(zlib.createGunzip());
  let buf = Buffer.alloc(0);
  let entry = null; // { name, size, left, fd, type, data }
  let longName = null;
  let paxPath = null;
  let files = 0;

  const target = (name) => {
    const clean = name.replace(/\\/g, '/').replace(/^\.\/+/, '');
    const out = path.resolve(root, clean);
    if (out !== root && !out.startsWith(root + path.sep)) throw new Error(`refusing tar entry outside the target: ${name}`);
    return out;
  };

  const headerField = (h, off, len) => h.subarray(off, off + len).toString('utf8').replace(/\0.*$/s, '');
  const octal = (h, off, len) => {
    // Sizes over 8 GB use base-256 (first byte 0x80); the package never gets there.
    if (h[off] & 0x80) throw new Error('tar entry too large');
    return Number.parseInt(headerField(h, off, len).trim() || '0', 8);
  };

  const startEntry = (h) => {
    const type = String.fromCharCode(h[156] || 48);
    const size = octal(h, 124, 12);
    const prefix = headerField(h, 345, 155);
    let name = headerField(h, 0, 100);
    if (prefix) name = `${prefix}/${name}`;
    if (longName) (name = longName), (longName = null);
    if (paxPath) (name = paxPath), (paxPath = null);
    const mode = octal(h, 100, 8);
    entry = { name, size, left: size, type, mode, data: type === 'L' || type === 'x' || type === 'g' ? [] : null, fd: null };
    if (type === '5') fs.mkdirSync(target(name), { recursive: true });
    else if (type === '0' || type === '7') {
      const out = target(name);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      entry.fd = fs.openSync(out, 'w', mode & 0o111 ? 0o755 : 0o644);
      files++;
    }
    // Links and devices are not part of the package: skipped.
  };

  const endEntry = () => {
    if (entry.fd !== null) fs.closeSync(entry.fd);
    if (entry.type === 'L') longName = Buffer.concat(entry.data).toString('utf8').replace(/\0.*$/s, '');
    if (entry.type === 'x') {
      const text = Buffer.concat(entry.data).toString('utf8');
      for (const m of text.matchAll(/^\d+ ([^=]+)=(.*)$/gm)) if (m[1] === 'path') paxPath = m[2];
    }
    entry = null;
  };

  for await (const chunk of gunzip) {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    let pos = 0;
    for (;;) {
      if (!entry) {
        if (buf.length - pos < 512) break;
        const h = buf.subarray(pos, pos + 512);
        pos += 512;
        if (h.every((b) => b === 0)) continue; // end-of-archive blocks
        startEntry(h);
        if (entry.size === 0) endEntry();
        continue;
      }
      const padded = Math.ceil(entry.size / 512) * 512;
      const take = Math.min(entry.left, buf.length - pos);
      if (take > 0) {
        const part = buf.subarray(pos, pos + take);
        if (entry.fd !== null) fs.writeSync(entry.fd, part);
        else if (entry.data) entry.data.push(Buffer.from(part));
        entry.left -= take;
        pos += take;
      }
      if (entry.left > 0) break;
      const pad = padded - entry.size;
      if (buf.length - pos < pad) break; // the padding comes with the next chunk
      pos += pad;
      endEntry();
    }
    buf = buf.subarray(pos);
  }
  if (entry) throw new Error('truncated tar archive');
  return files;
}

/**
 * Writes the files under `dir` to `file` as a .tar.gz, each named `<prefix>/<path inside dir>` (a
 * pax path record when the name is too long for the header); returns the number of files. Only
 * regular files: what extractTarGz needs to rebuild the folder.
 */
export async function writeTarGz(dir, file, prefix) {
  const { pipeline } = await import('node:stream/promises');
  const header = (name, size, type) => {
    const h = Buffer.alloc(512);
    h.write(name.slice(0, 100), 0);
    h.write('0000644\0', 100);
    h.write('0000000\0', 108);
    h.write('0000000\0', 116);
    h.write(size.toString(8).padStart(11, '0') + '\0', 124);
    h.write('00000000000\0', 136);
    h[156] = type.charCodeAt(0);
    h.write('ustar\0', 257);
    h.write('00', 263);
    h.fill(' ', 148, 156);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    return h;
  };
  const padding = (size) => Buffer.alloc((512 - (size % 512)) % 512);
  const paxRecord = (key, value) => {
    const body = ` ${key}=${value}\n`;
    let length = Buffer.byteLength(body) + 1;
    while (String(length).length + Buffer.byteLength(body) !== length) length = String(length).length + Buffer.byteLength(body);
    return Buffer.from(`${length}${body}`);
  };
  let files = 0;
  async function* blocks() {
    const pending = [''];
    while (pending.length) {
      const relative = pending.pop();
      for (const entry of fs.readdirSync(path.join(dir, relative), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? 1 : -1))) {
        const inside = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) pending.push(inside);
        else if (entry.isFile()) {
          const name = `${prefix}/${inside}`;
          const bytes = fs.readFileSync(path.join(dir, inside));
          if (Buffer.byteLength(name) > 100) {
            const pax = paxRecord('path', name);
            yield header('PaxHeader', pax.length, 'x');
            yield pax;
            yield padding(pax.length);
          }
          yield header(name, bytes.length, '0');
          yield bytes;
          yield padding(bytes.length);
          files++;
        }
      }
    }
    yield Buffer.alloc(1024);
  }
  await pipeline(blocks, zlib.createGzip({ level: 9 }), fs.createWriteStream(file));
  return files;
}
