import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs, UsageError } from '../src/report.mjs';
import { cli, tempDir, writeJson } from './helpers.mjs';
import { rmSync } from 'node:fs';

test('explicit boolean options preserve false, including separated values', () => {
  const options = ['--before=a', '--after=b'];
  for (const key of ['strict','json','help','version']) {
    const flag = '--' + key;
    assert.equal(parseArgs(options)[key], false);
    assert.equal(parseArgs([...options, flag])[key], true);
    for (const value of ['true','false']) {
      assert.equal(parseArgs([...options, flag + '=' + value])[key], value === 'true');
      assert.equal(parseArgs([flag, value, ...options])[key], value === 'true');
    }
    for (const bad of ['0','False','', 'yes']) {
      assert.throws(() => parseArgs([...options, flag + '=' + bad]), UsageError);
    }
  }
  assert.throws(() => parseArgs(['-h','--help']), UsageError);
  assert.throws(() => parseArgs(['-V','--version']), UsageError);
});

test('a partial page stays visible in Markdown with explicit strict=false', () => {
  const d = tempDir();
  try {
    const file = writeJson(d, 'page.json', { issues: [], total: 1, p: 1, ps: 1 });
    const args = ['--before', file, '--after', file];
    for (const [flags, code] of [[[],0],[['--strict'],4],[['--strict=true'],4],[['--strict=false'],0],[['--strict','false'],0]]) {
      const r = cli([...args, '--json=false', ...flags]);
      assert.equal(r.code, code);
      assert.match(r.stdout, /^# Dawn Ledger/);
      assert.match(r.stdout, /not exhaustive/);
    }
    assert.equal(cli([...args, '--strict=maybe']).code, 2);
  } finally { rmSync(d, {recursive:true,force:true}); }
});
