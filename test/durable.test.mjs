import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { history, journey } from '../src/durable.mjs';

const MODULE = new URL('../src/durable.mjs', import.meta.url).href;
const dir = () => mkdtempSync(join(tmpdir(), 'durable-'));
const asleep = (ms) => new Promise((r) => setTimeout(r, ms));
const count = (events, kind, step) => events.filter((e) => e.kind === kind && e.step === step).length;

// One test body per case, each with its own private temp dir, removed at the end.
const withDir = (fn) =>
  test(fn.name, async () => {
    const d = dir();
    try {
      assert.equal(statSync(d).mode & 0o077, 0, 'each rehearsal directory must be private');
      await fn(d);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

const marked = (log, n) => writeFileSync(log, n + '\n', { flag: 'a' });

// Spawn a journey in a child process. The exit listener is registered on the
// returned child the instant it exists, so no exit is ever missed.
function spawnJourney(d, runId, log, hold = 'setTimeout(r, 30000)', mode = 'retrySafe') {
  const src = `const { journey } = await import(${JSON.stringify(MODULE)});
    const { appendFileSync } = await import('node:fs');
    const mark = (n) => appendFileSync(${JSON.stringify(log)}, n + '\\n');
    await journey(${JSON.stringify(d)}, ${JSON.stringify(runId)}, [
      ['one', async () => { mark('one'); return 1; }],
      ['two', async () => { mark('two'); await new Promise((r) => { ${hold} }); return 2; }, ${JSON.stringify(mode)}],
      ['three', async () => { mark('three'); return 3; }],
    ]);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', src], { stdio: 'ignore' });
  child.exited = new Promise((r) => child.once('exit', (code, signal) => r({ code, signal })));
  return child;
}

// Bounded wait for the child to reach a step; fails rather than hanging forever.
async function until(path, text, tries = 400) {
  for (let i = 0; i < tries; i++) {
    try {
      if (readFileSync(path, 'utf8').includes(text)) return;
    } catch {}
    await asleep(25);
  }
  throw new Error(`timed out waiting for ${text} in ${path}`);
}

// The resume plan: `one` throws if replayed, `two` succeeds without side effects.
const resumePlan = (log, two) => [
  ['one', async () => {
    marked(log, 'rerun-one');
    throw new Error('step one must not rerun');
  }],
  ['two', two, 'retrySafe'],
  ['three', async () => 3],
];

async function sigkillRun(d, log) {
  const kid = spawnJourney(d, 'r1', log);
  await until(log, 'two');
  kid.kill('SIGKILL'); // only the child we spawned, by its own handle
  const exit = await kid.exited;
  assert.equal(exit.signal, 'SIGKILL', 'child must die of the signal we sent');
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['one', 'two']);
}

const run = (dir) => {
  const log = join(dir, 'exec.log');
  return { log };
};

await withDir(async function sigkillThenResume(d) {
  const { log } = run(d);
  await sigkillRun(d, log);

  const results = await journey(d, 'r1', resumePlan(log, async () => 2));
  assert.deepEqual(results, { one: 1, two: 2, three: 3 });
  assert.ok(!readFileSync(log, 'utf8').includes('rerun-one'), 'finished step must not rerun');

  const events = await history(d, 'r1');
  assert.equal(count(events, 'resume', ''), 1, 'exactly one resume');
  // One `finish` per named step; the run-level finish event carries step ''.
  for (const name of ['one', 'two', 'three']) assert.equal(count(events, 'finish', name), 1, name);
  assert.equal(count(events, 'finish', ''), 1);
  assert.equal(events.filter((e) => e.kind === 'finish' && e.step !== '').length, 3);
  assert.deepEqual(Object.keys(events[0]), ['step', 'kind', 'at']);
});

await withDir(async function concurrentJourneyIsRejected(d) {
  const { log } = run(d);
  const holder = spawnJourney(d, 'r2', log);
  await until(log, 'two');

  const second = spawn(process.execPath, ['--input-type=module', '-e',
    `const { journey } = await import(${JSON.stringify(MODULE)});
     try { await journey(${JSON.stringify(d)}, 'r2', [['one', async () => 1]]); } catch (e) { console.error(e.code); process.exit(3); }`],
  { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  second.stderr.on('data', (c) => (stderr += c));
  const code = await new Promise((r) => second.once('exit', (c) => r(c)));
  assert.equal(code, 3, 'second contender must be refused');
  assert.match(stderr, /ELOCK/);

  holder.kill('SIGKILL');
  const exit = await holder.exited;
  assert.equal(exit.signal, 'SIGKILL');
  const results = await journey(d, 'r2', resumePlan(log, async () => 2));
  assert.deepEqual(results, { one: 1, two: 2, three: 3 });
});

await withDir(async function failedStepPropagates(d) {
  const boom = new Error('boom');
  await assert.rejects(journey(d, 'r3', [['a', async () => 1], ['b', async () => { throw boom; }]]),
    (err) => err === boom);
  // It left `b` in flight; a later run holds instead of silently retrying it.
  await assert.rejects(journey(d, 'r3', [['a', async () => 1], ['b', async () => 2]]), { code: 'EHOLD' });
  assert.equal(count(await history(d, 'r3'), 'hold', 'b'), 1);
});

await withDir(async function planChangeAndCorruption(d) {
  await journey(d, 'r4', [['a', async () => 1], ['b', async () => ({ ok: true })]]);
  await assert.rejects(journey(d, 'r4', [['a', async () => 1], ['c', async () => 2]]), { code: 'EPLAN' });
  assert.equal(count(await history(d, 'r4'), 'rejected', ''), 1);

  const db = new DatabaseSync(join(d, '.journeys', 'r4.db'));
  try {
    db.prepare("UPDATE steps SET result = 'not json' WHERE run_id = 'r4' AND ord = 1").run();
  } finally {
    db.close();
  }
  await assert.rejects(journey(d, 'r4', [['a', async () => 1], ['b', async () => ({ ok: true })]]),
    { code: 'ECORRUPT' });
});

await withDir(async function unsafeRunIdRejected(d) {
  for (const id of ['../../etc', 'a/b', '', '.hidden']) {
    await assert.rejects(journey(d, id, [['a', async () => 1]]), TypeError, id);
  }
});

await withDir(async function folderPrivateLockReleased(d) {
  await journey(d, 'r5', [['only', async () => 'x']]);
  assert.equal(statSync(join(d, '.journeys')).mode & 0o777, 0o700);
  // WAL sidecar files come and go, so only our own two files are asserted.
  const files = readdirSync(join(d, '.journeys'));
  assert.ok(files.includes('r5.db') && files.includes('r5.lock'), files.join(','));
  const fd = openSync(join(d, '.journeys', 'r5.lock'), 'a');
  closeSync(fd);
  await journey(d, 'r5', [['only', async () => 'x']]); // no throw: the lock was free
});
