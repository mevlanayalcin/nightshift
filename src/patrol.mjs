// Six-hour quality patrol. Synthetic property cases and live Sonar evidence stay separate.
import { createHash } from 'node:crypto';
import { statfsSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { exercise } from './matrix.mjs';
import { readPage } from './core.mjs';
import { eligibleIssue } from './shift.mjs';
import { journey } from './durable.mjs';
import { proposalAdapter } from './proposal.mjs';
import * as omega from './omega.mjs';

const PROJECT = 'nightshift-dev';
const PERIOD = 600_000;
const LAST = 37;
const CAP = 7000000; // microdollars, reserved before dispatch, below $10 daily ceiling
const check = (ok, code) => { if (!ok) throw Object.assign(new Error(code), { code }); };
const log = (event, data) => console.log(JSON.stringify({ at: new Date().toISOString(), event, ...data }));
const hash = data => createHash('sha256').update(data).digest('hex');

async function read(path) {
  const response = await fetch('http://127.0.0.1:19000/api/' + path, {
    signal: AbortSignal.timeout(10000), redirect: 'error',
    headers: { authorization: 'Bearer ' + process.env.SONAR_TOKEN },
  });
  check(response.ok, 'ESONAR');
  return response.json();
}

export async function observe(revision, get = read) {
  const analysis = async () => (await get('project_analyses/search?project=' + PROJECT + '&ps=1')).analyses[0];
  const first = await analysis();
  check(first?.revision === revision, 'EREVISION');
  const page = readPage(await get('issues/search?componentKeys=' + PROJECT + '&resolved=false&ps=500'));
  const gate = (await get('qualitygates/project_status?projectKey=' + PROJECT)).projectStatus.status;
  check(page.complete && ['OK','ERROR'].includes(gate), 'EPAGE');
  const last = await analysis();
  check(first.key && last.key === first.key, 'EDRIFT');
  const prefix = PROJECT + ':';
  const eligible = page.issues.filter(i => i.component?.startsWith(prefix))
    .map(i => eligibleIssue({ ...i, component: i.component.slice(prefix.length) })).filter(Boolean);
  return { analysis: hash(first.key), gate, open: page.total, eligible };
}

async function snapshot(revision) {
  try { return await observe(revision); }
  catch {
    log('sonar-retry', {});
    await pause(5000);
    try { return await observe(revision); }
    catch { throw Object.assign(new Error('ESONAR'), { code: 'ESONAR' }); }
  }
}

export function batch(index, offset, deep, run = exercise) {
  const first = index * 1000000 + offset + 1;
  const digest = createHash('sha256');
  const count = deep ? 24 : 12;
  let keys = 0;
  for (let i = first; i < first + count; i++) {
    const size = deep ? 500 : 1 + (i * 127 % 500);
    const result = run(i, size);
    digest.update(result.digest);
    keys += result.keys;
  }
  return { first, count, keys, digest: digest.digest('hex') };
}

async function sweep(index, until, deep, directory) {
  const digest = createHash('sha256');
  let cases = 0, keys = 0, batches = 0;
  do {
    const disk = statfsSync(directory);
    check(disk.bavail * disk.bsize > 1073741824, 'EDISK');
    check(cases < 999960, 'ERANGE');
    let row;
    try { row = batch(index, cases, deep); }
    catch {
      log('failed-batch', { index, offset: cases, deep });
      check(false, 'EINVARIANT');
    }
    digest.update(row.digest);
    keys += row.keys;
    cases += row.count;
    batches++;
    if (batches % 30 === 1) log('synthetic-progress', { index, batches, cases, keys, deep, last: row });
    const left = until - Date.now();
    if (left > 0) await pause(Math.min(left, 2000));
  } while (Date.now() < until);
  return { cases, keys, batches, deep, digest: digest.digest('hex') };
}

export function allowance(prior, reserve) {
  const next = prior + reserve;
  check(Number.isSafeInteger(next) && prior >= 0 && reserve > 0 && next <= CAP, 'EBUDGET');
  return next;
}

export function meter(prior, emit = log) {
  let reserved = prior;
  return async (role, fn) => {
    const limit = role === 'proposal' ? 1000000 : 100000;
    reserved = allowance(reserved, limit);
    emit('reserved', { role, microUsd: reserved });
    const result = await fn();
    const { inputTokens, outputTokens } = result.usage;
    check([inputTokens, outputTokens].every(n => Number.isSafeInteger(n) && n >= 0), 'EUSAGE');
    const used = Math.ceil(inputTokens * 0.3 + outputTokens * 1.2);
    check(used <= limit && result.costUsd >= 0 && result.costUsd * 1e6 <= limit, 'EBUDGET');
    emit('usage', { role, inputTokens, outputTokens, microUsd: used });
    return { value: result.value, sha: result.sha, reserved, used };
  };
}

async function propose(live, charge, adapters) {
  const pick = await charge('scout', () => adapters.scout(live.eligible));
  const issue = live.eligible.find(i => i.key === pick.value);
  check(issue, 'EPICK');
  const patch = await charge('proposal', () => adapters.fix(issue));
  check(/^[0-9a-f]{64}$/.test(patch.sha), 'EPATCH');
  return { sha: patch.sha, used: pick.used + patch.used };
}

export async function review(live, prior, charge, adapters) {
  const patch = !prior.patch && live.eligible.length ? await propose(live, charge, adapters) : null;
  const failing = live.open ? ['OPEN_FINDINGS'] : [];
  const out = await charge('reviewer', () => adapters.reviewer({
    testsPassed: true, gateOk: live.gate === 'OK', failing,
  }));
  const clear = out.value === 'READY' && !live.open && live.gate === 'OK';
  return {
    qa: clear ? 'PASS' : 'HOLD', patch: patch?.sha ?? prior.patch ?? null,
    used: prior.used + (patch?.used ?? 0) + out.used, reserved: out.reserved,
  };
}

export function plan(directory, revision, adapters) {
  const steps = [['origin-' + revision, async () => ({ start: Date.now() }), 'retrySafe']];
  for (let index = 0; index <= LAST; index++) {
    const prior = r => r['round-' + (index - 1)] ?? { used: 0, reserved: 0, cases: 0, keys: 0 };
    steps.push(['matrix-' + index, async r => {
      const until = r['origin-' + revision].start + PERIOD * index;
      const result = await sweep(index, until, prior(r).qa === 'HOLD', directory);
      log('synthetic-checks', { index, ...result });
      return result;
    }, 'retrySafe']);
    steps.push(['round-' + index, async r => {
      const prev = prior(r);
      const tested = r['matrix-' + index];
      check(tested.cases > 0, 'ENOCASES');
      const live = await adapters.snapshot(revision);
      const decision = await review(live, prev, meter(prev.reserved), adapters);
      const result = { ...decision, analysis: live.analysis, gate: live.gate, open: live.open,
        eligible: live.eligible.length, cases: prev.cases + tested.cases, keys: prev.keys + tested.keys };
      log('local-review', { index, ...result });
      return result;
    }]);
  }
  steps.push(['handoff', async r => {
    const end = r['round-' + LAST];
    const durationMs = Date.now() - r['origin-' + revision].start;
    check(durationMs >= PERIOD * LAST, 'ETIME');
    const response = await meter(end.reserved)('editor', () => adapters.editor({
      testsPassed: end.cases, testsFailed: 0, issues: end.open, durationMs,
    }));
    return { ...end, durationMs, summary: response.value, used: end.used + response.used, reserved: response.reserved };
  }]);
  return steps;
}

async function main() {
  const [directory, revision] = process.argv.slice(2);
  check(directory && /^[a-f0-9]{40}$/.test(revision) && process.env.SONAR_TOKEN && process.env.ADAPTION_API_KEY, 'EARGS');
  log('start', { revision, scope: 'local-qa', periods: LAST, periodMs: PERIOD, budgetMicroUsd: CAP });
  const fix = proposalAdapter({ root: process.cwd(), directory: join(directory, 'proposal'),
    tirion: join(process.env.HOME, '.local/bin/tirion'), env: process.env });
  const result = await journey(directory, 'patrol', plan(directory, revision, { ...omega, snapshot, fix }));
  const { summary, ...facts } = result.handoff;
  log('complete', { revision, ...facts, summaryDigest: hash(summary) });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    const code = /^[A-Z][A-Z0-9_]{1,31}$/.test(err?.code) ? err.code : 'EPATROL';
    log('stop', { code });
    process.exitCode = 1;
  });
}
