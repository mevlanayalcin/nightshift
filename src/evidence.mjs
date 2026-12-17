// Parse only the documented local patrol format. No log string becomes markup.
import { createHash } from 'node:crypto';
const HEX = /^[a-f0-9]{64}$/;
function need(ok, field) {
  if (!ok) throw new Error('Invalid patrol evidence (' + field + ')');
}
function integer(n) { return Number.isSafeInteger(n) && n >= 0; }
function reader(bytes) {
  const lines = bytes.toString('utf8').trimEnd().split('\n');
  let at = 0, last = 0;
  const next = () => lines[at] && JSON.parse(lines[at]).event;
  function take(name) {
    const row = JSON.parse(lines[at++]);
    need(row.event === name, name);
    const time = Date.parse(row.at);
    need(time >= last && new Date(time).toISOString() === row.at, 'UTC order');
    last = time;
    return { ...row, line: at };
  }
  return { next, take, peekRole: () => JSON.parse(lines[at]).role, done: () => at === lines.length };
}
function account(stream, totals, role) {
  const reservation = stream.take('reserved');
  const call = stream.take('usage');
  need(call.role === role && reservation.role === role, 'agent sequence');
  const limit = role === 'proposal' ? 1_000_000 : 100_000;
  totals.reserved += limit;
  need(reservation.microUsd === totals.reserved && totals.reserved <= totals.cap, 'budget');
  need(integer(call.inputTokens) && integer(call.outputTokens), 'tokens');
  const charge = Math.ceil(call.inputTokens * 0.3 + call.outputTokens * 1.2);
  need(call.microUsd === charge && charge <= limit, 'usage');
  totals.used += charge;
  totals.calls++;
  return call.line;
}
function workload(stream, totals, index) {
  const first = stream.take('synthetic-progress');
  need(first.index === index && first.batches === 1, 'first batch');
  const per = first.deep ? 24 : 12;
  let current = first;
  for (;;) {
    need(current.index === index && current.deep === first.deep && current.cases === per * current.batches, 'progress');
    need(HEX.test(current.last.digest) && current.last.count === per && integer(current.keys), 'batch');
    if (stream.next() !== 'synthetic-progress') break;
    const next = stream.take('synthetic-progress');
    need(next.batches === current.batches + 30 && next.keys > current.keys, 'missing batch');
    current = next;
  }
  const row = stream.take('synthetic-checks');
  need(row.index === index && row.deep === first.deep && typeof row.deep === 'boolean', 'mode');
  need(integer(row.batches) && row.batches >= current.batches && row.batches < current.batches + 30, 'batch count');
  need(row.cases === row.batches * per && HEX.test(row.digest), 'cases');
  need(integer(row.keys) && row.keys >= current.keys && row.keys >= row.cases, 'keys');
  totals.cases += row.cases;
  totals.keys += row.keys;
  return row;
}
function checkTotals(row, t) {
  for (const field of ['used','reserved','cases','keys']) need(t[field] === row[field], field);
}
function round(stream, t, index) {
  const batch = workload(stream, t, index);
  if (stream.next() === 'sonar-retry') stream.take('sonar-retry');
  const proposed = stream.next() === 'reserved' && stream.peekRole() === 'scout';
  if (proposed) {
    account(stream, t, 'scout');
    account(stream, t, 'proposal');
  }
  const usage = account(stream, t, 'reviewer');
  const row = stream.take('local-review');
  checkTotals(row, t);
  need(row.index === index && ['PASS','HOLD'].includes(row.qa), 'review');
  need(['OK','ERROR'].includes(row.gate) && HEX.test(row.analysis), 'Sonar');
  need(integer(row.open) && integer(row.eligible) && row.eligible <= row.open, 'issues');
  if (row.qa === 'PASS') need(row.open === 0 && row.gate === 'OK', 'false pass');
  if (proposed) need(!t.patch && row.eligible > 0 && HEX.test(row.patch), 'proposal');
  else need(t.patch === row.patch, 'change');
  t.patch = row.patch;
  return { index, line: row.line, at: row.at, gate: row.gate, qa: row.qa, open: row.open,
    eligible: row.eligible, analysis: row.analysis, patch: row.patch, usage, batchLine: batch.line,
    count: batch.cases, cases: row.cases, keys: row.keys, used: row.used };
}

export function verifyLog(bytes, expected) {
  const sha = createHash('sha256').update(bytes).digest('hex');
  need(sha === expected && bytes.length > 0, 'SHA-256');
  const stream = reader(bytes);
  const head = stream.take('controller-start');
  const start = stream.take('start');
  const revision = start.revision;
  need(/^[a-f0-9]{40}$/.test(revision) && head.revision === revision && head.status === 0, 'revision');
  need(start.periods === 37 && start.periodMs === 600000 && start.scope === 'local-qa', 'scope');
  need(start.budgetMicroUsd === 7000000, 'ceiling');
  const totals = { cases: 0, keys: 0, calls: 0, used: 0, reserved: 0, cap: start.budgetMicroUsd, patch: null };
  const rounds = Array.from({length: start.periods + 1}, (_, i) => round(stream, totals, i));
  const last = rounds.at(-1);
  const editorLine = account(stream, totals, 'editor');
  const end = stream.take('complete');
  const exit = stream.take('controller-exit');
  need(stream.done() && exit.status === 0 && exit.revision === revision && end.revision === revision, 'completion');
  checkTotals(end, totals);
  for (const name of ['qa','open','eligible','analysis','gate','patch']) need(end[name] === last[name], name);
  const ms = Date.parse(end.at) - Date.parse(start.at);
  need(HEX.test(end.summaryDigest) && integer(end.durationMs), 'handoff');
  need(end.durationMs >= start.periods * start.periodMs && ms >= end.durationMs, 'duration');
  return { revision, sha, start: start.at, end: end.at, ms, rounds, calls: totals.calls,
    used: end.used, editorLine, endLine: end.line, startLine: start.line, cases: end.cases, keys: end.keys };
}
