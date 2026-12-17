import { report } from '../src/morning.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { verifyLog } from '../src/evidence.mjs';

const hash = b => createHash('sha256').update(b).digest('hex');
// Synthetic unit data. Never persisted or used for the delivered report.
function fixture() {
  const rows = [], revision = 'b'.repeat(40), digest = 'a'.repeat(64);
  let t = 0, calls = 0;
  const emit = (event, fields) => rows.push({event, at:new Date(t).toISOString(), ...fields});
  const account = role => {
    emit('reserved',{role,microUsd:++calls * 100000});
    emit('usage',{role,microUsd:3,inputTokens:10,outputTokens:0});
  };
  emit('controller-start',{revision,status:0});
  emit('start',{revision,periods:37,periodMs:600000,budgetMicroUsd:7000000,scope:'local-qa'});
  const state = () => ({patch:null,qa:'PASS',gate:'OK',analysis:digest,open:0,eligible:0,used:calls*3,reserved:calls*100000});
  for(let index=0;index<=37;index++){
    t=index*600000;
    const batch={index,deep:false,batches:1,cases:12,keys:60,digest};
    emit('synthetic-progress',{...batch,last:{count:12,digest}});
    emit('synthetic-checks',batch);
    if(index===1) emit('sonar-retry',{});
    account('reviewer');
    emit('local-review',{...state(),index,cases:12*(index+1),keys:60*(index+1)});
  }
  account('editor');
  emit('complete',{revision,...state(),cases:456,keys:2280,durationMs:t,summaryDigest:digest});
  emit('controller-exit',{revision,status:0});
  return rows;
}
const pack = rows=>Buffer.from(rows.map(r=>JSON.stringify(r)).join('\n'));
test('counts the synthetic stream once and maps each review to its input line',()=>{
  const rows=fixture(), bytes=pack(rows);
  const r=verifyLog(bytes,hash(bytes));
  assert.deepEqual([r.rounds.length,r.calls,r.keys,r.cases,r.used],[38,39,2280,456,117]);
  for(const round of r.rounds) assert.equal(rows[round.line-1].index,round.index);
});
test('rejects missing records, forged totals, invalid decisions and wrong digest',()=>{
  const b=pack(fixture());
  assert.throws(()=>verifyLog(b,'e'.repeat(64)),/SHA-256/);
  const empty=Buffer.alloc(0);
  assert.throws(()=>verifyLog(empty,hash(empty)));
  for(const change of [
    r=>r.pop(), r=>r.splice(10,1),r=>r.push(r.at(-1)),r=>r.at(-1).status=1,
    r=>r.at(-2).cases++,r=>r.at(-2).durationMs=20,r=>r[4].microUsd=1,
    r=>r[5].inputTokens=-1,r=>r[6].open=1,r=>r[6].index=2,
    r=>r[6].analysis='<bad>',r=>r[6].qa='READY',r=>delete r[6].patch,
    r=>r[3].keys=0,r=>r[2].cases++,r=>r[1].scope='cloud',r=>r[2].at='missing',
  ]) {
    const rows=fixture();change(rows);
    const bytes=pack(rows);
    assert.throws(()=>verifyLog(bytes,hash(bytes)));
  }
});
test('offline report exposes only typed evidence and refuses a partial stream',()=>{
  const rows=fixture();
  rows[1].message='</script><img src="not-a-real-site">';
  const bytes=pack(rows);
  const html=report(bytes,hash(bytes));
  assert.ok(html.includes(hash(bytes)));
  assert.ok(!html.includes('not-a-real-site'));
  assert.ok(!html.includes('__LEDGER_DATA__'));
  assert.ok(!html.includes('script src='));
  assert.ok(html.includes('<h1 id="headline">Morning report</h1>'));
  assert.ok(!html.includes('unsafe-inline'));
  assert.ok(!html.includes('__SCRIPT_HASH__'));
  assert.ok(!html.includes('__STYLE_HASH__'));
  const csp = html.match(/content="([^"]*default-src[^"]*)"/)[1];
  const script = html.slice(html.indexOf('<script>') + '<script>'.length);
  const scriptBody = script.slice(0, script.indexOf('</script>'));
  const style = html.slice(html.indexOf('<style>') + '<style>'.length);
  const styleBody = style.slice(0, style.indexOf('</style>'));
  const b64 = value => 'sha256-' + createHash('sha256').update(value, 'utf8').digest('base64');
  const cspValue = /script-src ([^;]+)/.exec(csp)[1].trim().replaceAll("'", '');
  const styleValue = /style-src ([^;]+)/.exec(csp)[1].trim().replaceAll("'", '');
  assert.equal(cspValue, b64(scriptBody));
  assert.equal(styleValue, b64(styleBody));
  assert.throws(()=>report(bytes,'f'.repeat(64)));
  const cut=pack(rows.slice(0,-2));
  assert.throws(()=>report(cut,hash(cut)));
});
