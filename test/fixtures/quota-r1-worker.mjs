import {fileURLToPath} from 'node:url';
import {config} from '../../src/config.mjs';
import {collect} from '../../src/pipeline.mjs';
import {Store} from '../../src/store.mjs';
const [dir,mode]=process.argv.slice(2), cfg=structuredClone(config);
cfg.llm.backend='agy';cfg.x.backend='off';cfg.gemini.scoringDailyLimit=6;cfg.gemini.summaryDailyLimit=6;
cfg.llm.agy.scoreBatchSize=2;cfg.llm.agy.summaryBatchSize=2;
cfg.llm.agy.executable=process.execPath;cfg.llm.agy.args=[fileURLToPath(new URL('./agy-r1.mjs',import.meta.url)),mode];
const store=new Store(dir);
try {
 await collect({store,prepare:true,cfg,now:'2026-11-16T08:00:00Z',sourceList:[{id:'fixture'}],collector:async()=>Array.from({length:6},(_,i)=>({source:'fixture',direction:'hardcore',title:'Candidate '+i,url:'https://example.test/quota/'+i,content:'公开证据'})),fetcher:async()=>{throw Error('offline-only');}});
}finally{store.close();}
