import { config as testConfig } from '../src/config.mjs';
testConfig.llm.backend = 'off'; // Tests must never invoke a real CLI.
﻿import test from 'node:test';
import assert from 'node:assert/strict';
import { extractArray } from '../src/collectors/x-grok.mjs';
test('S09 bracketed field explanation before valid post array', () => {
  const posts = [{url:'https://x.com/tester/status/12345', notes:[]}];
  assert.deepEqual(extractArray('[Required fields: "url": ...]\n' + JSON.stringify(posts)), posts);
});
import fs from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {config} from '../src/config.mjs';
import {Store} from '../src/store.mjs';
import {createLlm} from '../src/llm.mjs';
import {collect,digest,sourceStatus} from '../src/pipeline.mjs';
import {credentials} from '../src/credentials.mjs';
function setup(t, mode='normal') {
  const dir=fs.mkdtempSync(path.join(tmpdir(),'news-agy-test-')), store=new Store(dir), cfg=structuredClone(config);
  cfg.llm.backend='agy'; cfg.llm.agy.executable=process.execPath;
  cfg.llm.agy.args=[fileURLToPath(new URL('./fixtures/agy.mjs',import.meta.url)),mode]; cfg.llm.agy.timeoutMs=mode==='timeout'?200:4000;
  t.after(()=>{store.close();fs.rmSync(dir,{recursive:true,force:true});});
  const ctx={store,cfg,credentials:{},now:'2026-11-16T08:00:00Z',date:'2026-11-16'};
  return {...ctx,dir,ctx};
}
const rows=Array.from({length:5},(_,n)=>({id:'id'+n,direction:'hardcore',title:'Unique '+n,content:'data',url:'https://example.test/'+n}));
test('agy stdin transports long prompts, validates IDs and exposes accounting',async t=>{
  const c=setup(t), llm=createLlm(c.ctx);
  const out=await llm.batch(rows.map(r=>({...r,content:'无意义正文'.repeat(6000)})),'score');
  assert.equal(out.size,5); assert.equal(llm.metrics.calls,1);assert.equal(llm.metrics.usage.total_tokens,30);
  assert.equal(llm.metrics.models['gemini-4-hydrogen-medium'],5);
  assert.equal(digest(c.store,c.date,c.cfg).llm.calls,1);
});
for(const mode of ['bad-outer','status','timeout','exit','bad-inner']) test('agy '+mode+' falls back and exhausts safely',async t=>{
  const c=setup(t,mode),llm=createLlm(c.ctx);
  assert.equal((await llm.batch(rows,'score')).size,0);
  assert.equal(llm.metrics.calls,2);assert.equal(llm.metrics.fallback,true);assert.equal(llm.metrics.dropped,5);
  assert.equal(llm.metrics.lastModel,'claude-opus-5-5-medium');assert.ok(llm.metrics.fallbackReason);
});
test('agy partial batch maps by ID, drops missing/unknown/invalid rows independently',async t=>{
  const c=setup(t,'partial'),llm=createLlm(c.ctx),out=await llm.batch(rows,'score');
  assert.deepEqual([...out.keys()],['id1','id4']);assert.equal(llm.metrics.dropped,4);assert.equal(llm.metrics.calls,1);
});
test('agy circuit skips first model after two failures; phases have separate model orders',async t=>{
  const c=setup(t,'fallback'),llm=createLlm(c.ctx);
  for(let n=0;n<3;n++) assert.equal((await llm.batch(rows,'score')).size,5);
  assert.equal(llm.metrics.calls,5);assert.equal(llm.metrics.models['gemini-4-hydrogen-medium'],10);
  c.cfg.llm.agy.summaryModels=['summary-model'];
  await llm.batch(rows,'summary');assert.equal(llm.metrics.lastModel,'summary-model');
});
test('agy pipeline batches quotas by items; off and all-failed remain unscored',async t=>{
  for(const mode of ['normal','status','off']) {
    const c=setup(t,mode);if(mode==='off') c.cfg.llm.backend='off';
    c.cfg.gemini.scoringDailyLimit=4;c.cfg.gemini.summaryDailyLimit=2;
    c.cfg.llm.agy.scoreBatchSize=3;c.cfg.llm.agy.summaryBatchSize=2;
    await collect({...c,prepare:true,sourceList:[{id:'test'}],collector:async()=>rows.map((r,n)=>({...r,source:'test',title:'Unique '+String.fromCharCode(65+n).repeat(15)}))});
    const d=digest(c.store,c.date,c.cfg),m=c.store.get('llm-last');
    if(mode==='normal') {assert.equal(m.calls,3);assert.equal(d.groups.hardcore.length,2);assert.equal(c.store.get('gemini-score:'+c.date),4);assert.equal(c.store.get('gemini-summary:'+c.date),2);}
    else {assert.equal(d.unscored.length,5);assert.equal(d.groups.hardcore.length,0);}
  }
});
test('Gemini credentials are ignored outside gemini-api backend', t=>{
  const c=setup(t);fs.writeFileSync(path.join(c.dir,'gemini-api.json'),'invalid');
  for(const backend of ['agy','off']) assert.doesNotThrow(()=>credentials({dir:c.dir,backend}));
  assert.throws(()=>credentials({dir:c.dir,backend:'gemini-api'}),/Invalid gemini/);
});

test('invalid LLM configuration rejects zero batches and empty model lists', t=>{
  const c=setup(t);
  c.cfg.llm.agy.scoreBatchSize=0;
  assert.throws(()=>createLlm(c.ctx),/scoreBatchSize/);
  c.cfg.llm.agy.scoreBatchSize=10;c.cfg.llm.agy.summaryModels=[];
  assert.throws(()=>createLlm(c.ctx),/summaryModels/);
});
