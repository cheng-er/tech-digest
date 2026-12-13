import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {spawn,spawnSync,execFile} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {config,dateAt} from '../src/config.mjs';
import {Store} from '../src/store.mjs';
import {collect,digest} from '../src/pipeline.mjs';
import {createLlm} from '../src/llm.mjs';
import {extractArray} from '../src/collectors/x-grok.mjs';
const repo=fileURLToPath(new URL('../',import.meta.url));
const date='2026-11-16',now=date+'T08:00:00Z';
const item=(id='one')=>({id,source:'fixture',direction:'hardcore',title:'Unique '+id,content:'公开证据',url:'https://example.test/'+id});

test('sources exposes remaining daily quotas even after a run with zero calls', t => {
 const c=setup(t);
 const today=dateAt(new Date(),c.cfg.timezone);
 const yesterday=dateAt(Date.now()-86_400_000,c.cfg.timezone);
 c.store.set('gemini-score:'+yesterday,c.cfg.gemini.scoringDailyLimit);
 c.store.set('gemini-summary:'+yesterday,c.cfg.gemini.summaryDailyLimit);
 c.store.set('gemini-score:'+today,3);
 c.store.set('gemini-score:'+today+':hardcore',2);
 c.store.set('gemini-score:'+today+':tools',1);
 c.store.set('gemini-summary:'+today,3);
 c.store.set('llm-last',{calls:0});

 const cli=spawnSync(process.execPath,['bin/news.mjs','sources','--json'],{
  cwd:repo,encoding:'utf8',env:{...process.env,NEWS_HOME_STATE:c.dir,NEWS_HOME_PUBLIC_ONLY:'1'},windowsHide:true,
 });
 assert.equal(cli.status,0,cli.stderr);
 const output=JSON.parse(cli.stdout);
 assert.equal(output.llm.calls,0);
 assert.deepEqual(output.quota,{
  date:today,scoringRemaining:197,scoringByDirectionRemaining:{hardcore:148,tools:49},summaryRemaining:27,
 });
});

function setup(t,mode='valid') {
 const dir=fs.mkdtempSync(path.join(tmpdir(),'news-m11-r1-')),store=new Store(dir),cfg=structuredClone(config);
 cfg.llm.backend='agy';cfg.llm.agy.executable=process.execPath;
 cfg.llm.agy.args=[fileURLToPath(new URL('./fixtures/agy-r1.mjs',import.meta.url)),mode];
 t.after(()=>{store.close();fs.rmSync(dir,{recursive:true,force:true});});
 return {dir,store,cfg,now,credentials:{},fetcher:async()=>assert.fail('No network permitted')};
}
async function activeBatch(dir,phase) {
 for(let n=0;n<240;n++) {
  for(const name of fs.readdirSync(dir).filter(x=>x.startsWith('agy-'))) {
   const file=path.join(dir,name,'invocation.json');
   if(!fs.existsSync(file)) continue;
   let capture;try{capture=JSON.parse(fs.readFileSync(file,'utf8'));}catch{continue;}
   if(capture.summary===(phase==='summary')) return capture;
  }
  await delay(25);
 }
 throw Error('No active '+phase+' batch');
}
for(const phase of ['score','summary']) test('M11-01 '+phase+' interruption leaves unsubmitted batches available on same-day rerun',async t=>{
 const c=setup(t),worker=fileURLToPath(new URL('./fixtures/quota-r1-worker.mjs',import.meta.url));
 const child=spawn(process.execPath,[worker,c.dir,'hold-'+phase],{stdio:['ignore','ignore','pipe'],windowsHide:true});
 let stderr='';child.stderr.on('data',d=>stderr+=d);
 const closed=new Promise((resolve,reject)=>{child.once('close',resolve);child.once('error',reject);});
 let capture,reserved;
 try {capture=await activeBatch(c.dir,phase);reserved=c.store.get('gemini-'+phase+':'+date);}
 finally {
  if(process.platform==='win32') await new Promise(resolve=>execFile('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true},resolve));
  else child.kill('SIGKILL');
  await closed;
 }
 const rerun=spawnSync(process.execPath,[worker,c.dir,'valid'],{encoding:'utf8',timeout:15000,windowsHide:true});
 assert.equal(rerun.status,0,rerun.stderr+stderr);
 const attempts=c.store.get('llm-last').attempts.filter(a=>a.phase===phase);
 t.diagnostic(JSON.stringify({phase,firstBatch:capture.ids.length,reserved,rerunItems:attempts.reduce((n,a)=>n+a.items,0)}));
 assert.equal(capture.ids.length,2);assert.equal(reserved,2);
 assert.equal(attempts.reduce((n,a)=>n+a.items,0),4);
});
test('M11-01 score total and direction reservations roll back together',async t=>{
 const c=setup(t),set=c.store.set.bind(c.store);
 c.store.set=(key,value)=>{if(key==='gemini-score:'+date+':hardcore') throw Error('Synthetic quota write failure');set(key,value);};
 await assert.rejects(collect({...c,sourceList:[{id:'fixture'}],collector:async()=>[item()]}),/Synthetic quota/);
 assert.equal(c.store.get('gemini-score:'+date,0),0);
 assert.equal(c.store.get('gemini-score:'+date+':hardcore',0),0);
});
for(const phase of ['score','summary']) test('M11-02 single '+phase+' model recovers on third batch after two failures',async t=>{
 const c=setup(t,'recover');c.cfg.llm.agy.scoreModels=['single'];c.cfg.llm.agy.summaryModels=['single'];
 const llm=createLlm(c);
 for(let n=1;n<=3;n++) assert.equal((await llm.batch([item('batch-'+n)],phase)).size,n===3?1:0);
 assert.equal(llm.metrics.calls,3);
});
test('M11-03 gemini-api scores and summaries publish model entries and supplied tokens',async t=>{
 const c=setup(t);c.cfg.llm.backend='gemini-api';
 await collect({...c,prepare:true,credentials:{gemini:'SYNTHETIC_KEY'},sourceList:[{id:'fixture'}],collector:async()=>[item()],fetcher:async()=>Response.json({
  candidates:[{content:{parts:[{text:JSON.stringify({score:9,reason:'证据有效',summary:'独立中文摘要'})}]}}],
  usageMetadata:{promptTokenCount:11,candidatesTokenCount:3,totalTokenCount:14,thoughtsTokenCount:2,cachedContentTokenCount:5},
 })});
 const d=digest(c.store,date,c.cfg);
 assert.equal(d.groups.hardcore.length,1);
 const cli=spawnSync(process.execPath,['bin/news.mjs','sources','--json'],{cwd:repo,encoding:'utf8',env:{...process.env,NEWS_HOME_STATE:c.dir,NEWS_HOME_PUBLIC_ONLY:'1'},windowsHide:true});
 assert.equal(cli.status,0,cli.stderr);assert.deepEqual(JSON.parse(cli.stdout).llm,d.llm);
 assert.equal(d.llm.calls,2);assert.deepEqual(d.llm.models,{[c.cfg.gemini.model]:2});assert.equal(d.llm.lastModel,c.cfg.gemini.model);
 assert.deepEqual(d.llm.usage,{input_tokens:22,output_tokens:6,total_tokens:28,thinking_tokens:4,cache_read_tokens:10});
 assert.deepEqual(d.llm.attempts.map(a=>[a.phase,a.items,a.dropped]),[['score',1,0],['summary',1,0]]);
});
test('M11-04 truncated posts after every legal numeric prefix cannot donate nested arrays',()=>{
 for(const prefix of ['-1','-0','1.5','1e3','-2.5E-2','[1,2]','{"note":"unrelated"}']) {
  assert.throws(()=>extractArray('['+prefix+',{"url":"https://x.com/tester/status/12345","notes":[]'),/帖子数组不完整/);
 }
 const post={url:'https://x.com/tester/status/12345',notes:[]};
 assert.deepEqual(extractArray('[Required fields: "url": ...]\n'+JSON.stringify([post])),[post]);
});
test('M11-05 config custom is rejected without an explicit injected scorer',t=>{
 const c=setup(t);c.cfg.llm.backend='custom';
 assert.throws(()=>createLlm(c),/Invalid llm.backend/);
 assert.doesNotThrow(()=>createLlm(c,async()=>({score:8,reason:'测试评分'})));
});

test('M11-01 direction caps still pack eligible items into full scoring batches',async t=>{
 const c=setup(t);c.cfg.gemini.scoringDailyLimit=6;c.cfg.gemini.summaryDailyLimit=0;
 c.cfg.gemini.scoringByDirection={hardcore:2,tools:4};c.cfg.llm.agy.scoreBatchSize=3;
 await collect({...c,sourceList:[{id:'fixture'}],collector:async()=>Array.from({length:10},(_,n)=>({...item(String(n)),direction:n < 5 ? 'hardcore' : 'tools'}))});
 assert.deepEqual(c.store.get('llm-last').attempts.map(a=>a.items),[3,3]);
 assert.deepEqual(['',':hardcore',':tools'].map(s=>c.store.get('gemini-score:'+date+s)),[6,2,4]);
});
test('M11-03 supplied REST usage survives an invalid item response; absent usage stays unknown',async t=>{
 for(const supplied of [true,false]) {
  const c=setup(t);c.cfg.llm.backend='gemini-api';
  await collect({...c,credentials:{gemini:'SYNTHETIC_KEY'},sourceList:[{id:'fixture'}],collector:async()=>[item()],fetcher:async()=>Response.json({
   candidates:[{content:{parts:[{text:'not JSON'}]}}],...(supplied?{usageMetadata:{promptTokenCount:11,candidatesTokenCount:3,totalTokenCount:14}}:{}),
  })});
  const m=c.store.get('llm-last');
  assert.equal(m.calls,1);assert.equal(m.models[c.cfg.gemini.model],1);assert.equal(m.dropped,1);
  assert.deepEqual(m.usage,supplied?{input_tokens:11,output_tokens:3,total_tokens:14}:{});
  assert.equal(m.attempts[0].dropped,1);assert.ok(m.attempts[0].error);
 }
});
