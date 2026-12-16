// Night shift: one durable, resumable repair attempt over trusted adapters.
// Every untrusted field is re-validated here; adapters never reach the model directly.
import { journey } from './durable.mjs';
import * as omega from './omega.mjs';

// Eligible rules only: Sonar's JavaScript/TypeScript analyzers on src/ files.
const RULE_RE = /^(javascript|typescript):S[0-9]{1,6}$/;
const SRC_RE = /^src\/[A-Za-z0-9][A-Za-z0-9._/@-]*\.(m?js|cjs|jsx|ts|tsx)$/;
const REVISION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const GATE_RE = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,63}$/;
const SHA_RE = /^[0-9a-f]{7,64}$/;
const SHA_ANY_ALGO_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{6,127}$/;
const KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SAFE_RULES = new Set(['OK', 'ERROR', 'WARN', 'NONE', 'FAILED']);

const fail = (message) => Object.assign(new Error(message), { code: 'EBADADAPTER' });
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const safeText = (v) => typeof v === 'string' && SAFE_RULES.has(v.toUpperCase()) ? v.toUpperCase() : null;
const amount = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 1e9 ? v : null);
const count = (v) => (Number.isInteger(v) && v >= 0 && v < 1e9 ? v : null);
const asSha = (v) => (typeof v === 'string' && SHA_RE.test(v) ? v : null);
const asKey = (v) => (typeof v === 'string' && KEY_RE.test(v) ? v : null);
const asRevision = (v) => (typeof v === 'string' && REVISION_RE.test(v) ? v : null);

export function eligibleRule(rule) {
  return typeof rule === 'string' && RULE_RE.test(rule);
}

/** src/ paths only: no absolute paths, no traversal, no backslashes. */
export function eligibleComponent(component) {
  if (typeof component !== 'string' || !SRC_RE.test(component) || component.includes('..')) return false;
  return !component.split('/').some((seg) => seg === '' || seg === '.' || seg === '..');
}

/** Strict, allow-listed issue. Unknown fields are dropped, never forwarded. */
export function eligibleIssue(raw) {
  if (!isObj(raw)) return null;
  const key = asKey(raw.key);
  const rule = eligibleRule(raw.rule) ? raw.rule : null;
  const component = eligibleComponent(raw.component) ? raw.component : null;
  const line = count(raw.line);
  const severity = typeof raw.severity === 'string' ? raw.severity.toUpperCase() : '';
  if (!key || !rule || !component || line === null || line < 1 || !severity) return null;
  return { key, rule, severity, line, component };
}

/** Snapshot adapter output: {issues, gate, revision} with one exact revision. */
export function readSnapshot(raw, source) {
  if (!isObj(raw) || !Array.isArray(raw.issues)) throw fail('shift: snapshot must be {issues:[],gate,revision}');
  const revision = typeof raw.revision === 'string' && SHA_ANY_ALGO_RE.test(raw.revision)
    && raw.revision.includes(source.slice(0, 7)) ? raw.revision : null;
  if (!revision || revision !== source) throw fail('shift: snapshot revision does not match source (fail closed)');
  const gate = safeText(raw.gate);
  if (!gate) throw fail('shift: snapshot gate must be a known verdict');
  const seen = new Set();
  const issues = [];
  for (const r of raw.issues) {
    const issue = eligibleIssue(r);
    if (!issue || seen.has(issue.key)) continue;
    seen.add(issue.key);
    issues.push(issue);
  }
  return { issues, gate, revision };
}

/** Fix adapter output: never raw code, only a boolean, a sha and metered cost. */
export function readFix(raw) {
  if (!isObj(raw) || typeof raw.changed !== 'boolean') throw fail('shift: fix must return {changed,sha,costUsd,usage}');
  const sha = asSha(raw.sha);
  if (!sha) throw fail('shift: fix must return a patch sha');
  // Allow-list only: a fix carrying code, a diff or extra fields is refused whole.
  const allowed = ['changed', 'sha', 'costUsd', 'usage'];
  if (Object.keys(raw).some((k) => !allowed.includes(k))) throw fail('shift: fix must not return raw code or extra fields');
  return { changed: raw.changed, sha, costUsd: amount(raw.costUsd), usage: isObj(raw.usage) ? raw.usage : null };
}

const DIGEST_RE = /^[0-9a-f]{64}$/;
const FIXED_STATUSES = new Set(['RESOLVED', 'CLOSED']);

/**
 * Verify adapter output: a real execution result, or the run stops. fixed is true only when
 * the adapter's fresh issue query names the same key with a resolved status and FIXED
 * resolution; anything the adapter says about the issue is otherwise dropped.
 */
export function readVerify(raw, issueKey) {
  const gate = safeText(raw?.gate);
  const sha = asSha(raw?.sha);
  const key = asKey(issueKey);
  const found = isObj(raw?.issue) ? raw.issue : null;
  const status = FIXED_STATUSES.has(found?.status) ? found.status : null;
  const resolution = found?.resolution === 'FIXED' ? 'FIXED' : null;
  const fixed = key !== null && found?.key === key && status !== null && resolution !== null;
  return {
    testsPassed: raw?.testsPassed === true,
    gate,
    gateOk: gate === 'OK',
    sha,
    digestOk: sha !== null && DIGEST_RE.test(sha),
    issueKey: key,
    issueStatus: status,
    issueResolution: resolution,
    fixed,
  };
}

/** Scout adapter output: a pick that must be one of the offered issue keys. */
export function readScout(raw, issues) {
  if (!isObj(raw) || !issues.some((i) => i.key === raw.value)) throw fail('shift: scout must return one offered key');
  return { value: raw.value, usage: isObj(raw.usage) ? raw.usage : null, costUsd: amount(raw.costUsd) };
}

/**
 * Run one night-shift journey. Skipped steps are recorded (not executed) when the
 * snapshot has no eligible issue; verify still runs so the gate is always re-read.
 */
export async function shift({ directory, runId, source, adapters } = {}) {
  if (typeof directory !== 'string' || !directory) throw new TypeError('shift: directory required');
  const revision = asRevision(source);
  if (!revision) throw new TypeError('shift: source must be a fixed revision string');
  if (!isObj(adapters) || typeof adapters.snapshot !== 'function' || typeof adapters.fix !== 'function'
    || typeof adapters.verify !== 'function') {
    throw new TypeError('shift: adapters must provide snapshot(), fix(), verify()');
  }
  const scout = adapters.scout ?? omega.scout;
  const reviewer = adapters.reviewer ?? omega.reviewer;
  const editor = adapters.editor ?? omega.editor;
  for (const [name, fn] of Object.entries({ scout, reviewer, editor })) {
    if (typeof fn !== 'function') throw new TypeError(`shift: adapters.${name} must be a function`);
  }

  const results = await journey(directory, runId, [
    [`v2-${revision}`, async () => readSnapshot(await adapters.snapshot(), revision), 'retrySafe'],
    ['snapshot', async (r) => {
      const snap = r[`v2-${revision}`];
      if (!snap || !Array.isArray(snap.issues)) throw fail('shift: snapshot step result missing');
      return { revision: snap.revision, gate: snap.gate, issues: snap.issues, eligible: snap.issues.length };
    }],
    ['scout', async (r) => {
      const issues = r.snapshot.issues;
      if (!issues.length) return { skipped: true, reason: 'no eligible issue in snapshot' };
      return readScout(await scout(issues), issues);
    }],
    ['fix', async (r) => {
      if (r.scout.skipped) return { skipped: true, reason: 'no eligible issue; scout and fix skipped' };
      const picked = r.snapshot.issues.find((i) => i.key === r.scout.value);
      return readFix(await adapters.fix(picked));
    }],
    ['verify', async (r) => {
      const patchSha = r.fix.changed === true ? r.fix.sha : null;
      // A patch exists only when the fix changed something; the picked key travels with it
      // so the adapter can re-read that one issue. No patch keeps the old null call.
      const issueKey = patchSha === null ? null : r.scout.value;
      const patch = patchSha === null ? null : { sha: patchSha, issueKey };
      return readVerify(await adapters.verify(patch), issueKey);
    }],
    ['reviewer', async (r) => {
      const fix = r.fix;
      const v = r.verify;
      const picked = r.scout.skipped === true ? null : r.scout.value;
      const failing = r.snapshot.issues.filter((i) => i.rule !== null).map((i) => i.key);
      const changed = fix.skipped !== true && fix.changed === true;
      const gateOk = v.gateOk === true && r.snapshot.gate === 'OK';
      const shaOk = v.sha !== null && v.sha === fix.sha && v.sha !== revision;
      const proven = changed && v.testsPassed && gateOk && shaOk && v.fixed === true && v.digestOk === true;
      // Proven removes only the fixed key; every other finding stays reported.
      const remaining = proven ? failing.filter((k) => k !== picked) : failing;
      const request = { testsPassed: v.testsPassed, gateOk, fixed: v.fixed === true, failing: remaining };
      const out = await reviewer(request);
      const requested = isObj(out) && out.value === 'READY' ? 'READY' : 'HOLD';
      const settled = proven && remaining.length === 0;
      return { request, requested, costUsd: amount(out?.costUsd), usage: out?.usage, verdict: settled && requested === 'READY' ? 'READY' : 'HOLD' };
    }],
    ['editor', async (r) => {
      const counters = {
        issues: r.snapshot.issues.length,
        testsPassed: r.verify.testsPassed === true ? 1 : 0,
        testsFailed: r.verify.testsPassed === true ? 0 : 1,
        filesChanged: r.fix.changed === true ? 1 : 0,
      };
      const out = await editor(counters);
      return { counters, costUsd: amount(out?.costUsd), usage: out?.usage, summary: isObj(out) && typeof out.value === 'string' ? out.value : null };
    }],
  ]);

  const { snapshot, scout: scouted, fix, verify, reviewer: review, editor: handoff } = results;
  const costs = [scouted.costUsd, fix.costUsd, review.costUsd, handoff.costUsd]
    .filter((c) => c !== null && c !== undefined);
  return {
    runId,
    revision,
    skipped: [scouted, fix].filter((s) => s.skipped === true).map((s) => s.reason),
    issues: snapshot.eligible,
    scout: scouted.skipped === true ? null : scouted.value,
    fix: fix.skipped === true ? null : { changed: fix.changed, sha: fix.sha },
    verify: {
      testsPassed: verify.testsPassed, gate: verify.gate, sha: verify.sha,
      issueKey: verify.issueKey, issueStatus: verify.issueStatus,
      issueResolution: verify.issueResolution, fixed: verify.fixed,
    },
    reviewer: { requested: review.requested, verdict: review.verdict },
    editor: handoff.summary,
    costUsd: costs.length === (fix.skipped ? 2 : 4) ? Number(costs.reduce((a, b) => a + b, 0).toFixed(10)) : null,
  };
}
