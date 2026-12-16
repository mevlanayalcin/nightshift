// Test helpers. Fixtures are synthetic: never real SonarQube output.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));

/** One issue shaped like api/issues/search. Message text is synthetic filler. */
export function issue(over = {}) {
  return {
    key: 'KEY-1',
    rule: 'squid:S001',
    severity: 'MAJOR',
    type: 'CODE_SMELL',
    component: 'src/a.js',
    line: 10,
    message: 'Synthetic message one',
    status: 'OPEN',
    creationDate: '2026-01-01T00:00:00+0000',
    ...over,
  };
}

/** A snapshot envelope as returned by api/issues/search. */
export function snapshot(issues, over = {}) {
  return { total: issues.length, p: 1, ps: 100, issues, ...over };
}

export function tempDir() {
  return mkdtempSync(join(tmpdir(), 'dawn-ledger-'));
}

export function writeJson(dir, name, value) {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(value));
  return path;
}

/** Spawn the real CLI: no shell, no network, bounded time. */
export function cli(args) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 30000, shell: false });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}
