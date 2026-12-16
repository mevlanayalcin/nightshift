import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { proposalAdapter } from '../src/proposal.mjs';

const issue = { rule: 'javascript:S4036', line: 2, component: 'src/check.mjs', key: 'private-id', message: 'private-message' };
const before = 'function f() {\n  return 1;\n}\n';
const expectedError = { code: 'EBADPROPOSAL', message: 'Tirion proposal refused' };

function setup(t, opts = {}) {
  const base = mkdtempSync(join(tmpdir(), 'ns-proposal-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'tree');
  const directory = join(base, 'draft');
  const file = join(root, issue.component);
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(file, opts.source ?? before);
  const calls = [];
  const fix = proposalAdapter({
    root, directory, tirion: '/usr/local/bin/tirion',
    env: { HOME: base, PATH: '/usr/bin', ADAPTION_API_KEY: 'mock', UNRELATED: 'private' },
    async invoke(bin, argv, options) {
      calls.push({ bin, argv, options });
      if (opts.stale) writeFileSync(file, 'file changed\n');
      return { stdout: JSON.stringify({
        outcome: { status: 'completed' }, effective_model: 'deepseek-v4.1-flash-1017',
        tools: { calls: 0 }, usage: { turn: { input_tokens: 100, output_tokens: 5 } },
        final_text: JSON.stringify({ replacement: '  return 2;' }), ...opts.override,
      }) };
    },
  });
  return { directory, file, root, fix, calls };
}

test('one exclusive private patch, no source mutation and minimal model context', async t => {
  const { directory, file, fix, calls } = setup(t);
  const result = await fix(issue);
  assert.equal(result.changed, true);
  assert.deepEqual(result.usage, { inputTokens: 100, outputTokens: 5 });
  assert.equal(result.costUsd, 0.000036);
  const path = join(directory, result.sha + '.diff');
  const data = readFileSync(path, 'utf8');
  assert.equal(createHash('sha256').update(data).digest('hex'), result.sha);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.match(data, /-  return 1;\n\+  return 2;/);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal(calls[0].options.env.UNRELATED, undefined);
  assert.equal(calls[0].options.shell, false);
  assert.doesNotMatch(calls[0].argv.at(-1), /private-|check\.mjs/);
  await assert.rejects(fix(issue), expectedError);
  assert.equal(calls.length, 1);
});

test('traversal, symlink, credentials and private messages never reach a provider', async t => {
  const { root, file, fix, calls } = setup(t, { source: 'const password = "example";\n' + before });
  symlinkSync(file, join(root, 'src/link.mjs'));
  for (const component of ['src/../other.mjs', 'src/link.mjs', issue.component]) {
    await assert.rejects(fix({ ...issue, component }), expectedError);
  }
  assert.equal(calls.length, 0);
});

test('untrusted envelopes, stale edits and multiline output fail closed', async t => {
  for (const override of [
    { tools: { calls: 1 } }, { final_text: 'not json' }, { effective_model: 'other' },
    { usage: null }, { outcome: { status: 'cancelled' } },
    { final_text: JSON.stringify({ replacement: '  return 1;' }) },
    { final_text: JSON.stringify({ replacement: '  return 2;\nanything' }) },
  ]) {
    await assert.rejects(setup(t, { override }).fix(issue), expectedError);
  }
  await assert.rejects(setup(t, { stale: true }).fix(issue), expectedError);
});
