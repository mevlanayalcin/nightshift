#!/usr/bin/env node
// Local, read-only rehearsal of a night-shift watch: 13 samples over ~60 minutes.
// Not production: the SonarQube host is a fixed loopback URL, nothing is patched,
// and the only durable write is the journey itself. Usage:
//   SONAR_TOKEN=... ADAPTION_API_KEY=... node src/watch.mjs DIRECTORY RUNID
import { setTimeout as sleep } from 'node:timers/promises';
import { journey } from './durable.mjs';
import { scout, reviewer, editor } from './omega.mjs';
import { readPage } from './core.mjs';
import { eligibleRule } from './shift.mjs';

const SONAR = 'http://127.0.0.1:19000'; // fixed: local rehearsal only, never Cloud
const PROJECT = 'nightshift-local';
const SAMPLES = 13; // i = 0..12
const PERIOD_MS = 299000; // last sample at 59m48s
const BUDGET_USD = 0.5;
const TIMEOUT_MS = 7000;
const LABEL = 'local-rehearsal';
const SEVERITIES = new Set(['BLOCKER', 'CRITICAL', 'MAJOR', 'MINOR', 'INFO']);
const ANALYSIS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const GATES = new Set(['OK', 'PASSED', 'PASS', 'FAILED', 'ERROR']);
const KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const RULE_RE = /^(javascript|typescript):S[0-9]{1,6}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const fail = (code, message) => Object.assign(new Error(message), { code });
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const log = (event, step, fields = {}) =>
  process.stdout.write(`${JSON.stringify({ label: LABEL, event, step, at: new Date().toISOString(), ...fields })}\n`);

// Every executed step is wrapped, so a failure prints its own line before propagating.
async function trace(step, fn) {
  log('start', step);
  try {
    const out = await fn();
    log('finish', step, isObj(out) ? Object.fromEntries(Object.entries(out).filter(([, v]) => typeof v !== 'object')) : {});
    return out;
  } catch (err) {
    log('error', step, { error: err?.code ?? err?.name ?? 'Error' });
    throw err;
  }
}

/** One HTTP read with a fixed URL, Bearer token, no redirects, hard timeout. */
async function get(path) {
  const token = process.env.SONAR_TOKEN;
  if (!token) throw fail('ENV', 'watch: SONAR_TOKEN missing');
  let res;
  try {
    res = await fetch(`${SONAR}${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw fail('ENET', `watch: request failed for ${path.split('?')[0]}`);
  }
  if (res.status !== 200) {
    await res.body?.cancel();
    throw fail('ESTATUS', `watch: status ${res.status} from ${path.split('?')[0]}`);
  }
  let body;
  try {
    body = await res.json();
  } catch {
    throw fail('EBODY', `watch: non-JSON body from ${path.split('?')[0]}`);
  }
  if (!isObj(body)) throw fail('EBODY', `watch: unexpected body from ${path.split('?')[0]}`);
  return body;
}

/** Complete page only: partial or paginated results are refused, never sampled. */
function completePage(body) {
  if (!Array.isArray(body.issues)) throw fail('EPAGE', 'watch: issues body has no issues array');
  const paging = body.paging;
  if (!isObj(paging) || paging.pageIndex !== 1 || paging.pageSize !== body.ps) {
    throw fail('EPAGE', 'watch: inconsistent paging');
  }
  const page = readPage(body); // core rejects duplicates and missing keys
  if (!page.complete) throw fail('EPAGE', 'watch: incomplete results (paginated or unknown total)');
  return page;
}

/** Only js/ts issue rows, reduced to the four fields the model may see. */
function candidates(page) {
  const out = [];
  const seen = new Set();
  for (const issue of page.issues) {
    if (!RULE_RE.test(issue.rule ?? '') || !eligibleRule(issue.rule)) continue;
    if (!KEY_RE.test(issue.key) || seen.has(issue.key)) continue;
    if (!Number.isInteger(issue.line) || issue.line < 1) continue;
    seen.add(issue.key);
    out.push({
      key: issue.key,
      rule: issue.rule,
      severity: SEVERITIES.has(issue.severity) ? issue.severity : 'MAJOR',
      line: issue.line,
    });
  }
  return out;
}

function gateOf(body) {
  const status = body.projectStatus?.status;
  return typeof status === 'string' && GATES.has(status) ? status : 'UNKNOWN';
}

function analysisOf(body) {
  const list = body.analyses;
  if (!Array.isArray(list) || !list.length) return null;
  const key = list[0]?.key;
  return typeof key === 'string' && ANALYSIS_RE.test(key) ? key : null;
}

const sum = (values) => values.reduce((a, b) => a + b, 0);
const spent = (results) =>
  Object.values(results).reduce((a, v) => a + (isObj(v) && typeof v.costUsd === 'number' ? v.costUsd : 0), 0);

const meter = (out) => ({
  value: out.value,
  usage: isObj(out.usage) ? { inputTokens: out.usage.inputTokens, outputTokens: out.usage.outputTokens } : null,
  costUsd: typeof out.costUsd === 'number' ? out.costUsd : 0,
});

function sampleStep(i) {
  return [`sample-${i}`, async (results) => {
    const start = results.clock?.start;
    if (!Number.isInteger(start)) throw fail('ECLOCK', 'watch: clock step result missing');
    const due = start + i * PERIOD_MS;
    await sleep(Math.max(0, due - Date.now()));
    const [issuesBody, gateBody, analysesBody] = await Promise.all([
      get(`/api/issues/search?componentKeys=${PROJECT}&resolved=false&ps=500`),
      get(`/api/qualitygates/project_status?projectKey=${PROJECT}`),
      get(`/api/project_analyses/search?project=${PROJECT}&ps=1`),
    ]);
    const page = completePage(issuesBody);
    const found = candidates(page);
    return {
      at: Date.now(),
      start,
      total: page.total,
      eligible: found.length,
      candidates: found,
      analysis: analysisOf(analysesBody),
      gate: gateOf(gateBody),
    };
  }, 'retrySafe'];
}

function triageStep(i) {
  return [`triage-${i}`, async (results) => {
    const sample = results[`sample-${i}`];
    if (!isObj(sample) || !Array.isArray(sample.candidates)) throw fail('ESAMPLE', 'watch: sample result missing');
    const previous = i === 0 ? { analysis: null } : results[`sample-${i - 1}`];
    const changed = i === 0 || sample.analysis !== (previous?.analysis ?? null);
    const reason = !changed ? 'analysis unchanged since previous sample' : sample.candidates.length === 0 ? 'no eligible candidate' : null;
    if (reason) return { skipped: true, reason };
    if (spent(results) > BUDGET_USD) return { skipped: true, reason: 'budget exceeded before model call' };
    const out = meter(await scout(sample.candidates));
    return { skipped: false, value: out.value, usage: out.usage, costUsd: out.costUsd };
  }];
}

function reviewStep(i) {
  return [`review-${i}`, async (results) => {
    const sample = results[`sample-${i}`];
    if (!isObj(sample) || typeof sample.gate !== 'string') throw fail('ESAMPLE', 'watch: sample result missing');
    if (spent(results) > BUDGET_USD) throw fail('EBUDGET', 'watch: budget exceeded before reviewer call');
    // Read-only: no patch can be produced, so the reviewer must hold every cycle.
    const out = meter(await reviewer({ testsPassed: false, gateOk: sample.gate === 'OK', failing: [] }));
    const verdict = out.value === 'READY' ? 'READY' : 'HOLD';
    if (verdict !== 'HOLD') throw fail('EVERDICT', 'watch: reviewer returned READY without a patch');
    return { requested: 'HOLD', verdict, usage: out.usage, costUsd: out.costUsd };
  }];
}

export async function watch(directory, runId) {
  if (typeof directory !== 'string' || !directory) throw new TypeError('watch: directory required');
  for (const name of ['SONAR_TOKEN', 'ADAPTION_API_KEY']) {
    if (!process.env[name]) throw new TypeError(`watch: ${name} is required`);
  }

  const steps = [
    ['clock', async () => ({ start: Date.now() }), 'retrySafe'],
  ];
  for (let i = 0; i < SAMPLES; i++) {
    steps.push(sampleStep(i), triageStep(i), reviewStep(i));
  }
  steps.push(['handoff', async (results) => {
    const last = results[`sample-${SAMPLES - 1}`];
    const clock = results.clock;
    if (!isObj(last) || !isObj(clock) || !Number.isInteger(clock.start)) throw fail('ESAMPLE', 'watch: final sample result missing');
    if (spent(results) > BUDGET_USD) return { skipped: true, reason: 'budget exceeded before editor call' };
    const out = meter(await editor({ issues: last.total, durationMs: last.at - clock.start }));
    return { skipped: false, summary: out.value, usage: out.usage, costUsd: out.costUsd };
  }]);

  // Each step is wrapped so its own start and finish lines are printed when it runs.
  const wrapped = steps.map(([name, fn, mode]) => {
    const step = [name, (results) => trace(name, () => fn(results))];
    if (mode === 'retrySafe') step.push('retrySafe');
    return step;
  });

  const results = await journey(directory, runId, wrapped);

  const samples = Array.from({ length: SAMPLES }, (_, i) => results[`sample-${i}`]).filter(isObj);
  const triaged = Array.from({ length: SAMPLES }, (_, i) => results[`triage-${i}`]).filter(isObj);
  const reviews = Array.from({ length: SAMPLES }, (_, i) => results[`review-${i}`]).filter(isObj);
  return {
    label: LABEL,
    runId,
    samples: samples.length,
    eligible: samples.at(-1)?.eligible ?? 0,
    triaged: triaged.filter((t) => t.skipped === false).length,
    skipped: triaged.filter((t) => t.skipped === true).length,
    holds: reviews.filter((r) => r.verdict === 'HOLD').length,
    gate: samples.at(-1)?.gate ?? 'UNKNOWN',
    costUsd: sum(Object.values(results).map((v) => (isObj(v) && typeof v.costUsd === 'number' ? v.costUsd : 0))),
  };
}

const invokedDirectly = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (invokedDirectly) {
  const [directory, runId] = process.argv.slice(2);
  try {
    if (!directory || !runId || !ID_RE.test(runId)) throw fail('EARGS', 'usage: node src/watch.mjs DIRECTORY RUNID');
    const summary = await watch(directory, runId);
    process.stdout.write(`${JSON.stringify({ ...summary })}\n`);
  } catch (err) {
    // Generic type only: never a message, a path or a raw identifier.
    process.stderr.write(`${JSON.stringify({ label: LABEL, event: 'fatal', error: err?.code ?? err?.name ?? 'Error' })}\n`);
    process.exitCode = 1;
  }
}
