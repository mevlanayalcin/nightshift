// Bind one Omega journey to two stable analyses of the same local Sonar project.
// The operator owns the isolated checkout and testing. Never run proposed code here.
import { createHash } from 'node:crypto';
import { shift } from './shift.mjs';
import { readPage } from './core.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function requireProof(ok) {
  if (!ok) throw Object.assign(new Error('Local proof mismatch'), { code: 'EPROOF' });
}
async function get(path) {
  const response = await fetch('http://127.0.0.1:19000/api/' + path, {
    headers: { authorization: 'Bearer ' + process.env.SONAR_TOKEN },
    redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  requireProof(response.ok);
  return response.json();
}

export async function sample(project, read = get, issueKey = null) {
  requireProof(/^nightshift-[a-z0-9-]{1,55}$/.test(project));
  const latest = async () => (await read('project_analyses/search?project=' + project + '&ps=1')).analyses[0];
  const before = await latest();
  const prefix = project + ':';
  const base = 'issues/search?componentKeys=' + project + '&ps=500';
  const page = readPage(await read(base + '&resolved=false'));
  requireProof(page.complete && page.issues.every(i => i.component?.startsWith(prefix)));
  const issues = page.issues.map(i => ({ ...i, component: i.component.slice(prefix.length) }));
  const gate = (await read('qualitygates/project_status?projectKey=' + project)).projectStatus.status;
  let issue = null;
  if (issueKey) {
    const details = await read(base + '&issues=' + encodeURIComponent(issueKey));
    requireProof(details.issues.length === 1 && details.issues[0].key === issueKey);
    const item = details.issues[0];
    requireProof(item.component.startsWith(prefix));
    issue = { key: item.key, status: item.status, resolution: item.resolution };
  }
  const after = await latest();
  requireProof(before.key && before.key === after.key && before.revision === after.revision);
  return { issues, gate, revision: before.revision, analysis: before.key, issue };
}

export function evaluate(base, patch, test, after) {
  requireProof(base.analysis !== after.analysis && after.revision === patch.sha.slice(0, 40));
  requireProof(test.source === base.revision && test.sha === patch.sha && digest(test.diff) === patch.sha);
  requireProof(test.issueKey === patch.issueKey && after.issue?.key === patch.issueKey);
  const passed = Number.isSafeInteger(test.passed) && test.passed > 0 &&
    test.failed === 0 && test.skipped === 0 && test.passed === test.total && test.exitCode === 0;
  return { sha: patch.sha, issue: after.issue, testsPassed: passed,
    gate: after.issues.length === 0 ? after.gate : 'ERROR' };
}

// A patch must be explicitly selected by the operator. Its complete SHA-256 is
// checked locally, while Sonar tracks its 40-character analysis revision.
export async function bridge({ directory, runId, project, source, propose, validate, read, agents = {} }) {
  const baseline = await sample(project, read);
  requireProof(baseline.revision === source);
  const snapshot = async () => baseline;
  const fix = async issue => {
    const result = await propose(issue);
    requireProof(result.changed && /^[a-f0-9]{64}$/.test(result.sha));
    return result;
  };
  const verify = async patch => {
    if (!patch) return { testsPassed: false, gate: baseline.gate, sha: null };
    const test = await validate({ ...patch });
    const after = await sample(project, read, patch.issueKey);
    return evaluate(baseline, patch, test, after);
  };
  return shift({ directory, runId, source, adapters: { ...agents, snapshot, fix, verify } });
}
