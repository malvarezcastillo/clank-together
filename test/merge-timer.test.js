import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/server/db.js';
import { Merger } from '../src/server/merge.js';

// pump() is async: a failure inside it (e.g. SQLITE_BUSY from BEGIN IMMEDIATE while another process
// holds the write lock) is a rejected promise, which a synchronous try/catch around the call does not
// see. Unhandled, it terminates the worker process.
test('a failing merge pump is logged and the timer keeps running; the process survives', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.db.close());
  const merger = new Merger({ store, project: {}, config: {}, log: { info() {}, error() {} } });
  let calls = 0;
  merger.pump = async () => {
    calls++;
    throw new Error('database is locked');
  };
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  const logged = [];
  const consoleError = console.error;
  console.error = (m) => logged.push(m);
  t.after(() => {
    clearInterval(merger.timer);
    console.error = consoleError;
    process.off('unhandledRejection', onUnhandled);
  });
  t.mock.timers.enable({ apis: ['setInterval'] });
  merger.start();
  t.mock.timers.tick(3000);
  t.mock.timers.tick(3000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 2, 'the timer fired twice');
  assert.deepEqual(unhandled, [], 'no rejection escapes the timer');
  assert.ok(logged.some((m) => /merge pump: database is locked/.test(m)), 'the failure is logged');
});
