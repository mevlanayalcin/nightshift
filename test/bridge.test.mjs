import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { sample, bridge, evaluate } from '../src/bridge.mjs';

const source = 'b'.repeat(40), diff = 'test-only bytes';
const sha = createHash('sha256').update(diff).digest('hex');
const patch = {sha,issueKey:'A'};
const stats = {source,diff,...patch,passed:6,total:6,failed:0,skipped:0,exitCode:0};
const base = {analysis:'one',revision:source};
const issue = {key:'A',status:'CLOSED',resolution:'FIXED'};
const end = {analysis:'two',revision:sha.slice(0,40),gate:'OK',issues:[],issue};

test('local bridge binds both snapshots, exact patch and selected issue', () => {
  assert.equal(evaluate(base,patch,stats,end).testsPassed,true);
  for(const invalid of [{source:'other'},{diff:'altered'},{sha:'bad'},{issueKey:'B'}]) {
    assert.throws(()=>evaluate(base,patch,{...stats,...invalid},end),{code:'EPROOF'});
  }
  for(const invalid of [{analysis:'one'},{revision:source},{issue:{key:'B'}}]) {
    assert.throws(()=>evaluate(base,patch,stats,{...end,...invalid}),{code:'EPROOF'});
  }
  for(const invalid of [{passed:0},{skipped:1},{failed:1},{exitCode:1},{total:9}]) {
    assert.equal(evaluate(base,patch,{...stats,...invalid},end).testsPassed,false);
  }
  assert.equal(evaluate(base,patch,stats,{...end,issues:[issue]}).gate,'ERROR');
});

function fixture() {
  const state = {after:false, drift:false, reads:0};
  const row = {key:'A',component:'nightshift-unit:src/a.mjs',line:2,severity:'MAJOR',rule:'javascript:S1234'};
  state.read = async path => {
    if(path.startsWith('project_analyses/')) {
      const a=state.after?end:base;
      return { analyses:[{key:state.drift?String(++state.reads):a.analysis,revision:a.revision}] };
    }
    if(path.startsWith('qualitygates/')) return {projectStatus:{status:'OK'}};
    if(path.includes('&issues=')) return {issues:[{...row,...issue}]};
    return state.after?{total:0,issues:[]}:{total:1,issues:[row]};
  };
  return state;
}
test('an analysis change during reads is rejected', async () => {
  const f=fixture();
  f.drift=true;
  await assert.rejects(sample('nightshift-unit',f.read),{code:'EPROOF'});
  await assert.rejects(sample('other',f.read),{code:'EPROOF'});
});
test('a verified change travels from scout to proposal to review', async () => {
  const directory=mkdtempSync(join(tmpdir(),'bridge-'));
  const f=fixture(), seen=[];
  try {
    const output=await bridge({directory,runId:'unit',source,project:'nightshift-unit',read:f.read,
      propose:async i=>{seen.push(i.component);return {changed:true,sha};},
      validate:async p=>{assert.deepEqual(p,patch);f.after=true;return stats;},
      agents:{scout:async rows=>({value:rows[0].key}),reviewer:async r=>({value:r.fixed?'READY':'HOLD'}),editor:async()=>({value:'ok'})}});
    assert.deepEqual(seen,['src/a.mjs']);
    assert.equal(output.reviewer.verdict,'READY');
    assert.equal(output.verify.fixed,true);
  } finally {rmSync(directory,{recursive:true,force:true});}
});
