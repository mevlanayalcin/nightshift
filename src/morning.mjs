import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { verifyLog } from './evidence.mjs';

export function report(bytes, expected) {
  const proof = verifyLog(bytes, expected);
  const data = JSON.stringify(proof).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026');
  const template = readFileSync(new URL('./morning.html', import.meta.url), 'utf8');
  return template.replace('__LEDGER_DATA__', () => data);
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  const [path, sha, out] = process.argv.slice(2);
  try {
    if (!path || !sha || !out || process.argv.length !== 5) throw new Error('Invalid arguments');
    const html = report(readFileSync(path),sha);
    writeFileSync(out,html,{flag:'wx',mode:0o600});
  } catch {
    process.stderr.write('Report refused. Check log, SHA-256 and unused output path.\n');
    process.exitCode = 2;
  }
}
