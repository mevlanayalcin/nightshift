import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { verifyLog } from './evidence.mjs';

// Exact source text between the tags, tags and all other content excluded.
const inner = (html, open, close) => {
  const at = html.indexOf(open);
  if (at < 0) throw new Error('Missing element ' + open);
  const from = at + open.length, to = html.indexOf(close, from);
  if (to < 0) throw new Error('Unterminated element ' + open);
  return html.slice(from, to);
};
const sha256 = source => createHash('sha256').update(source, 'utf8').digest('base64');

export function report(bytes, expected) {
  const proof = verifyLog(bytes, expected);
  const data = JSON.stringify(proof).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026');
  const template = readFileSync(new URL('./morning.html', import.meta.url), 'utf8');
  // The inert JSON record holds the data; only the embedded executable script is hashed.
  const script = inner(template, '<script>', '</script>');
  const style = inner(template, '<style>', '</style>');
  return template
    .replace('__SCRIPT_HASH__', () => sha256(script))
    .replace('__STYLE_HASH__', () => sha256(style))
    .replace('__LEDGER_DATA__', () => data);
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
