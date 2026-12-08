import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { publishBundledClients, publishedBuilds } from '../src/server/install.js';

const NAMES = ['td-windows-x64.exe', 'td-linux-x64', 'td-linux-arm64'];

function bundle(dir, tag) {
  fs.mkdirSync(dir, { recursive: true });
  const lines = NAMES.map((n, i) => {
    fs.writeFileSync(path.join(dir, n), `${tag}-${n}`);
    return `${String(i).repeat(64)}  ${n}`.replace(/^./, tag[0]);
  });
  fs.writeFileSync(path.join(dir, 'SHA256SUMS'), lines.join('\n') + '\n');
}

test('the bundled td is published once per build, keeping the previous one', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'td-publish-'));
  const config = { dataDir: path.join(root, 'data') };
  const downloads = path.join(config.dataDir, 'downloads');

  assert.equal(publishBundledClients(config, path.join(root, 'missing')), null, 'no bundled build: nothing published');

  bundle(path.join(root, 'a'), 'a');
  const first = publishBundledClients(config, path.join(root, 'a'));
  assert.deepEqual(first, publishedBuilds(config));
  assert.equal(fs.readFileSync(path.join(downloads, 'td-linux-x64'), 'utf8'), 'a-td-linux-x64');
  assert.equal(zlib.gunzipSync(fs.readFileSync(path.join(downloads, 'td-linux-x64.gz'))).toString(), 'a-td-linux-x64');

  assert.equal(publishBundledClients(config, path.join(root, 'a')), null, 'same build: unchanged');

  bundle(path.join(root, 'b'), 'b');
  publishBundledClients(config, path.join(root, 'b'));
  assert.equal(fs.readFileSync(path.join(downloads, 'td-windows-x64.exe'), 'utf8'), 'b-td-windows-x64.exe');
  assert.equal(fs.readFileSync(path.join(downloads, 'td-windows-x64.exe.prev'), 'utf8'), 'a-td-windows-x64.exe');
  assert.equal(fs.readFileSync(path.join(downloads, 'SHA256SUMS'), 'utf8'), fs.readFileSync(path.join(root, 'b', 'SHA256SUMS'), 'utf8'));
  assert.deepEqual(fs.readdirSync(downloads).filter((f) => f.endsWith('.tmp')), []);
});
