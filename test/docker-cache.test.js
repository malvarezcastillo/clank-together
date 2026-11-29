import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compileUnits, prepareJobDir } from '../src/shared/build.js';

// A Docker stand-in: `image inspect` prints the image ID it was given; `run` executes the unit
// scripts with a stub compiler that writes outputs from the unit and the header it "includes",
// and records the image it was started with.
const IMAGE_ID = 'sha256:' + 'ab'.repeat(32);

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'td-dcache-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'u.cpp'), 'unit\n');
  fs.writeFileSync(path.join(repo, 'src', 'a.h'), 'header 1\n');
  const cl = path.join(root, 'cl.cjs');
  fs.writeFileSync(cl, `
const fs = require('node:fs');
const args = process.argv.slice(2);
const job = process.env.JOB;
const p = (w) => w.replace(/^Z:\\\\job/, job).replaceAll('\\\\', '/');
const src = p(args.at(-1));
const text = fs.readFileSync(src, 'utf8') + fs.readFileSync(job + '/src/a.h', 'utf8');
const pre = args.includes('/P') || args.includes('/E');
fs.appendFileSync(process.env.CALLS, (pre ? 'pre' : 'compile') + '\\n');
if (args.includes('/E')) process.stdout.write('i:' + text);
else if (args.includes('/P')) fs.writeFileSync(p(args.find((a) => a.startsWith('/Fi')).slice(3)), 'i:' + text);
else {
  const kit = process.env.SELECTED_CL ? process.env.SELECTED_CL + '\\n' + process.env.INCLUDE + '\\n' : '';
  fs.writeFileSync(p(args.find((a) => a.startsWith('/Fo')).slice(3)), 'obj:' + kit + text);
  fs.writeFileSync(p(args.find((a) => a.startsWith('/Fa')).slice(3)), 'cod:' + text);
  console.log('Note: including file: Z:\\\\job\\\\src\\\\a.h');
}
`);
  const calls = path.join(root, 'calls');
  const images = path.join(root, 'images');
  const wine = path.join(root, 'wine');
  fs.writeFileSync(wine, `#!/bin/sh
export SELECTED_CL="$1"
shift
exec ${JSON.stringify(process.execPath)} ${JSON.stringify(cl)} "$@"
`, { mode: 0o755 });
  const docker = path.join(root, 'docker');
  fs.writeFileSync(docker, `#!/bin/sh
if [ "$1" = image ]; then echo ${IMAGE_ID}; exit 0; fi
for a; do img=$a; case "$a" in sha256:*|stub) echo "$a" >> ${JSON.stringify(images)};; esac; done
job=$(printf '%s\\n' "$@" | sed -n 's/^\\(.*\\):\\/job:rw$/\\1/p')
export JOB="$job" CALLS=${JSON.stringify(calls)}
for s in "$job"/out/*.sh; do
  sed -e 's#^\\. /opt/td/env.sh##' -e "s#/job/#$job/#g" -e "s#^td_cl #JOB=$job CALLS=${calls} ${JSON.stringify(process.execPath)} ${cl} #" -e "s# td_cl # JOB=$job CALLS=${calls} ${JSON.stringify(process.execPath)} ${cl} #g" "$s" > "$s.run"
  sh "$s.run"
done
`, { mode: 0o755 });
  const project = { toolchain: 'stub', cflags: ['/c'], includeDirs: [], sourceDirs: ['src'] };
  const runners = { stub: { type: 'docker', docker, image: 'stub', jobs: 1 } };
  const count = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).length : 0);
  const started = () => (fs.existsSync(images) ? fs.readFileSync(images, 'utf8').split('\n').filter(Boolean) : []);
  const cache = { dir: path.join(root, 'cache'), capMb: 100 };
  const build = async (name, { pre = true, compiler, preprocessToStdout = true } = {}) => {
    if (compiler) {
      project.compile = { shapes: [['/c']], units: { 'src/u.cpp': 0 }, shapeToolchains: { 0: 'legacy' },
        toolchains: { legacy: { compiler, preprocessToStdout, env: { INCLUDE: '${TC}\\VC\\include' } } } };
      runners.legacy = { ...runners.stub, toolchainRoot: 'Z:\\legacy kit', wine, env: { INCLUDE: 'not the selected profile' } };
    }
    const jobDir = path.join(root, name);
    prepareJobDir({ repoDir: repo, jobDir, project });
    const [r] = await compileUnits({ jobDir, units: ['src/u.cpp'], project, runners, cache, preprocess: () => pre });
    return r;
  };
  return { repo, build, count, started };
}

test('docker runner: a unit compiled from the same inputs is not compiled again; any input change compiles', { skip: process.platform === 'win32' }, async (t) => {
  const { repo, build, count, started } = fixture(t);

  const first = await build('job1');
  assert.equal(first.ok, true);
  assert.equal(count(), 2, 'compile and /P');
  assert.deepEqual(started(), [IMAGE_ID], 'the container runs the image by the ID the cache key holds');

  const second = await build('job2');
  assert.equal(second.cached, true);
  assert.equal(count(), 2);
  assert.equal(started().length, 1, 'no container when every unit hits');
  assert.equal(fs.readFileSync(second.obj, 'utf8'), 'obj:unit\nheader 1\n');
  assert.equal(fs.readFileSync(second.pre, 'utf8'), 'i:unit\nheader 1\n');
  assert.deepEqual(second.includes, ['src/a.h']);

  fs.writeFileSync(path.join(repo, 'src', 'a.h'), 'header 2\n');
  const third = await build('job3');
  assert.notEqual(third.cached, true, 'an included header changed');
  assert.equal(fs.readFileSync(third.obj, 'utf8'), 'obj:unit\nheader 2\n');

  fs.writeFileSync(path.join(repo, 'src', 'b.h'), 'new\n');
  const fourth = await build('job4');
  assert.notEqual(fourth.cached, true, 'a file added to the tree can change include resolution');
});

test('Docker selects the named executable and keys cache by compiler within one image', { skip: process.platform === 'win32' }, async (t) => {
  const { build, count, started } = fixture(t);
  const legacy = { compiler: '${TC}/VC/bin/cl.exe' };
  const first = await build('legacy1', legacy);
  assert.equal(first.ok, true, first.log);
  assert.match(fs.readFileSync(first.obj, 'utf8'), /^obj:Z:\\legacy kit\\VC\\bin\\cl\.exe\nZ:\\legacy kit\\VC\\include\n/);
  assert.equal(fs.readFileSync(first.pre, 'utf8'), 'i:unit\nheader 1\n');
  assert.equal((await build('legacy2', legacy)).cached, true);
  assert.equal(count(), 2);

  const second = await build('legacy3', { compiler: '${TC}/VC/bin/other-cl.exe' });
  assert.equal(second.ok, true, second.log);
  assert.notEqual(second.cached, true);
  assert.match(fs.readFileSync(second.obj, 'utf8'), /bin\\other-cl\.exe/);
  assert.match(fs.readFileSync(second.pre, 'utf8'), /^i:unit/);
  assert.equal(count(), 4);
  assert.deepEqual(started(), [IMAGE_ID, IMAGE_ID]);

  const modern = await build('modern-preprocess', { ...legacy, preprocessToStdout: false });
  assert.equal(modern.ok, true, modern.log);
  assert.notEqual(modern.cached, true, 'changing just the preprocess mode also changes the cache key');
  assert.equal(fs.readFileSync(modern.pre, 'utf8'), 'i:unit\nheader 1\n');
  assert.equal(count(), 6);
});
