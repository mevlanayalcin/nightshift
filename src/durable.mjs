// Durable, resumable step journeys on node:sqlite (WAL, synchronous FULL).
// Exclusion is `flock -n` on an fd this process inherits; the kernel drops it when
// the process dies, even on SIGKILL, so no stale lock can outlive its owner.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, openSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const NOW = () => new Date().toISOString();
const sha = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const validId = (v) => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(v);
const fail = (code, message) => Object.assign(new Error(message), { code });
const STEPS = 'SELECT ord, name, status, result FROM steps WHERE run_id = ? ORDER BY ord';

function openDb(dir, runId) {
  const d = new DatabaseSync(join(dir, `${runId}.db`));
  d.exec(`PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS runs(run_id TEXT PRIMARY KEY, plan TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS steps(run_id TEXT, ord INTEGER, name TEXT, status TEXT, result TEXT,
      started_at TEXT, ended_at TEXT, PRIMARY KEY(run_id, ord));
    CREATE TABLE IF NOT EXISTS events(run_id TEXT, seq INTEGER PRIMARY KEY AUTOINCREMENT, step TEXT,
      kind TEXT NOT NULL, at TEXT NOT NULL);`);
  return d;
}

// One transaction: the state change and its event commit together, or neither does.
function tx(d, runId, step, kind, sql, ...a) {
  d.exec('BEGIN IMMEDIATE');
  try {
    if (sql) d.prepare(sql).run(...a);
    d.prepare('INSERT INTO events(run_id, step, kind, at) VALUES (?, ?, ?, ?)').run(runId, step, kind, NOW());
    d.exec('COMMIT');
  } catch (err) {
    d.exec('ROLLBACK');
    throw err;
  }
}

// The lock fd is passed as child stdio entry 3, so flock must be told fd 3, not the
// parent's fd number: flock only locks the fd it is given, and the parent keeps its
// copy open, so the kernel releases the lock when this process dies, SIGKILL included.
const LOCK_FD = 3;

const proc = (args, fd) =>
  new Promise((res, rej) => {
    const p = spawn('/usr/bin/flock', args, { stdio: ['ignore', 'ignore', 'pipe', fd] });
    let err = '';
    p.stderr.on('data', (c) => (err += c));
    p.on('error', rej);
    p.on('close', (code) => (code === 0 ? res() : rej(fail('ELOCK', err.trim() || `flock exited ${code}`))));
  });

// Returns a release fn; closing the inherited lock fd is what unlocks.
async function lock(file) {
  const fd = openSync(file, 'a', 0o600);
  try {
    await proc(['-n', String(LOCK_FD)], fd);
  } catch (err) {
    closeSync(fd);
    throw err;
  }
  return () => closeSync(fd);
}

function planOf(steps) {
  if (!Array.isArray(steps) || !steps.length) throw new TypeError('journey: steps must be a non-empty array');
  const plan = steps.map((s, i) => {
    if (!Array.isArray(s) || typeof s[0] !== 'string' || !s[0] || typeof s[1] !== 'function') {
      throw new TypeError(`journey: step ${i} must be [name, async fn, ('retrySafe')?]`);
    }
    if (s[0] === '__proto__') throw new TypeError(`journey: reserved step name at step ${i}`);
    if (s[2] !== undefined && s[2] !== 'retrySafe') throw new TypeError(`journey: bad mode on step ${i}`);
    return [s[0], s[2] === 'retrySafe'];
  });
  if (new Set(plan.map((s) => s[0])).size !== plan.length) throw new TypeError('journey: duplicate step names');
  return plan;
}

// The run row and every pending step row are written in one transaction, so a run
// never exists with a partial plan. A resumed run must have exactly one row per step,
// in order, named as planned and never duplicated.
function checkRows(rows, plan) {
  if (rows.length !== plan.length) throw fail('ECORRUPT', 'journey: step rows do not match the plan');
  for (const [i, [name]] of plan.entries()) {
    const row = rows[i];
    if (!row || row.ord !== i || row.name !== name) throw fail('ECORRUPT', 'journey: inconsistent step rows');
  }
}

export async function journey(directory, runId, steps) {
  if (!validId(runId)) throw new TypeError('journey: unsafe runId');
  const plan = planOf(steps);
  const dir = join(directory, '.journeys');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const release = await lock(join(dir, `${runId}.lock`));
  let d;
  try {
    d = openDb(dir, runId);
  } catch (err) {
    release(); // an unusable db must not strand the lock
    throw err;
  }
  try {
    const row = d.prepare('SELECT plan FROM runs WHERE run_id = ?').get(runId);
    if (row && row.plan !== sha(plan)) {
      tx(d, runId, '', 'rejected');
      throw fail('EPLAN', 'journey: plan changed for this runId');
    }
    let rows;
    if (!row) {
      d.exec('BEGIN IMMEDIATE');
      try {
        d.prepare('INSERT INTO runs(run_id, plan, created_at) VALUES (?, ?, ?)').run(runId, sha(plan), NOW());
        const ins = d.prepare('INSERT INTO steps(run_id, ord, name, status) VALUES (?, ?, ?, ?)');
        plan.forEach(([name], i) => ins.run(runId, i, name, 'pending'));
        d.prepare('INSERT INTO events(run_id, step, kind, at) VALUES (?, ?, ?, ?)').run(runId, '', 'start', NOW());
        d.exec('COMMIT');
      } catch (err) {
        d.exec('ROLLBACK');
        throw err;
      }
      rows = d.prepare(STEPS).all(runId);
    } else {
      rows = d.prepare(STEPS).all(runId);
    }
    checkRows(rows, plan);
    const results = {};
    for (const { name, status, result } of rows) {
      if (status !== 'pending' && status !== 'running' && status !== 'done') {
        throw fail('ECORRUPT', `journey: unknown step status ${status} for ${name}`);
      }
      if (status === 'running' && !plan.find(([n]) => n === name)[1]) {
        tx(d, runId, name, 'hold');
        throw fail('EHOLD', `journey: step ${name} was interrupted mid-flight; held, not retried`);
      }
      if (status !== 'done') continue;
      try {
        results[name] = JSON.parse(result); // corrupt checkpoint throws here, before any step runs
      } catch {
        throw fail('ECORRUPT', `journey: corrupt checkpoint for ${name}`);
      }
    }
    if (row) tx(d, runId, '', 'resume');
    for (const [ord, [name]] of plan.entries()) {
      if (Object.hasOwn(results, name)) continue;
      tx(d, runId, name, 'start', 'UPDATE steps SET status = ?, started_at = ? WHERE run_id = ? AND ord = ?', 'running', NOW(), runId, ord);
      // A step runs outside any transaction and may await for a long time; its own
      // error propagates untouched to the caller.
      const value = (await steps[ord][1](results)) ?? null;
      let text;
      try {
        text = JSON.stringify(value);
      } catch {
        text = undefined;
      }
      if (text === undefined) throw fail('ESERIALIZE', `journey: step ${name} returned a non-serializable value`);
      tx(d, runId, name, 'finish', 'UPDATE steps SET status = ?, result = ?, ended_at = ? WHERE run_id = ? AND ord = ?', 'done', text, NOW(), runId, ord);
      results[name] = JSON.parse(text);
    }
    tx(d, runId, '', 'finish');
    return results;
  } finally {
    d.close();
    release();
  }
}

export async function history(directory, runId) {
  if (!validId(runId)) throw new TypeError('history: unsafe runId');
  const d = openDb(join(directory, '.journeys'), runId);
  try {
    return d.prepare('SELECT step, kind, at FROM events WHERE run_id = ? ORDER BY seq').all(runId)
      .map(({ step, kind, at }) => ({ step, kind, at }));
  } finally {
    d.close();
  }
}
