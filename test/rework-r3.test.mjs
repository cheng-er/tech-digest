import { config as testConfig } from '../src/config.mjs';
testConfig.llm.backend = 'off'; // Tests must never invoke a real CLI.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { config, sources } from "../src/config.mjs";
import { Store } from "../src/store.mjs";
import { collect, ack } from "../src/pipeline.mjs";
import { extractArray } from "../src/collectors/x-grok.mjs";

const x = sources.find(s => s.id === "x-grok-discover");
// Heat just above / below the configured X likes threshold (was hard-coded 51 / 49 for a threshold of 50).
const ABOVE = x.threshold.likes + 1, BELOW = x.threshold.likes - 1;
const firstDay = "2026-11-16", secondDay = "2026-11-17";
const firstNow = firstDay + "T07:00:00+08:00", secondNow = secondDay + "T07:00:00+08:00";
const repo = fileURLToPath(new URL("../", import.meta.url));
function setup(t, mode = "valid") {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "news-rework-r3-"));
  const store = new Store(dir), cfg = structuredClone(config);
  cfg.x.grok.executable = process.execPath;
  cfg.x.grok.discover.args = [fileURLToPath(new URL("./fixtures/grok-r2.mjs", import.meta.url)), mode, ...cfg.x.grok.discover.args];
  t.after(() => { store.close(); fs.rmSync(dir, {recursive:true, force:true}); });
  return {dir, store, cfg, sourceList:[x]};
}
function cli(dir, now, ...args) {
  const result = spawnSync(process.execPath, ["--import", "./test/fixtures/frozen-clock.mjs", "bin/news.mjs", ...args], {
    cwd:repo, encoding:"utf8",
    env:{...process.env, NEWS_TEST_NOW:now, TECH_DIGEST_STATE:dir, TECH_DIGEST_PUBLIC_ONLY:"1", NODE_OPTIONS:""},
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}
function fxResponse(text, likes) {
  return Response.json({code:200, tweet:{id:"12345", url:"https://x.com/tester/status/12345",
    author:{screen_name:"tester"}, text, likes, retweets:4, replies:2, views:1000,
    created_timestamp:Date.parse("2026-11-15T20:30:00Z") / 1000}});
}

test("S07 truncated post arrays cannot donate nested empty arrays as healthy results", async t => {
  const c = setup(t, "truncated-inner");
  const result = await collect({...c, now:firstNow, fetcher:async () => assert.fail("No Fx request for damaged JSON")});
  const health = cli(c.dir, firstNow, "sources", "--json").sources.find(s => s.id === "x-grok-discover");
  assert.equal(result.failed, 1);
  assert.equal(health.status, "失败");
  assert.match(health.error, /帖子数组/);
  assert.match(health.grok.error, /帖子数组/);
  assert.equal(c.store.get("grok-discover-runs:" + firstDay), 1);
  for (const input of [
    '[{"url":"https://x.com/tester/status/12345","notes":[]',
    '[{"notes":[],"url":"https://x.com/tester/status/12345"',
    '[{"url":"https://x.com/tester/status/12345","notes":[],BROKEN}]',
    '[null,{"url":"https://x.com/tester/status/12345","notes":[]',
    '[{"url":"https://x.com/tester/status/12345","notes":[]] trailer []',
  ]) assert.throws(() => extractArray(input), /帖子数组/);
  assert.deepEqual(extractArray("[]"), []);
  const post = {url:"https://x.com/tester/status/12345", notes:[]};
  assert.deepEqual(extractArray("Notes [not JSON]\n" + JSON.stringify([post]) + '\nTOOLS: ["x_keyword_search"]'), [post]);
});

test("S08 below-threshold snapshots withdraw pending content while preserving history and quotas", async t => {
  for (const changed of [true, false]) {
    const c = setup(t);
    c.cfg.x.grok.discover.dailyLimit = 2;
    const phases = [];
    const scorer = async (item, {phase}) => {
      phases.push(phase);
      return {score:9, reason:"公开技术证据", summary:"推理基准 " + item.content};
    };
    const initial = "Initial inference benchmark claim";
    const corrected = changed ? "Correction: original inference benchmark did not reproduce" : initial;
    await collect({...c, prepare: true, now:firstNow, scorer, fetcher:async () => fxResponse(initial, ABOVE)});
    const [original] = cli(c.dir, firstNow, "digest", "--date", firstDay, "--json").groups.hardcore;
    const latest = await collect({...c, prepare: true, now:secondNow, scorer, fetcher:async () => fxResponse(corrected, BELOW)});
    const [snapshot] = c.store.get("grok-discover-items:" + secondDay);
    const stored = c.store.items().find(i => i.id === original.id);
    assert.equal(latest.collected, 0);
    for (const field of ["title","url","content","author","publishedAt","heat","metricsFetchedAt"])
      assert.deepEqual(stored[field], snapshot[field], field);
    assert.deepEqual(cli(c.dir, secondNow, "alerts", "--json").alerts, []);
    for (const date of [firstDay, secondDay]) {
      const digest = cli(c.dir, secondNow, "digest", "--date", date, "--json");
      assert.equal(Object.values(digest.groups).flat().length, 0);
      assert.equal(digest.unscored.length, 0);
      assert.equal(digest.excluded.length, 0);
    }
    assert.deepEqual(phases, ["score", "summary"]);
    // Recovering heat must not turn a counter-only change into new scoring work.
    await collect({...c, prepare: true, now:secondDay + "T07:01:00+08:00", scorer, fetcher:async () => fxResponse(corrected, ABOVE)});
    const [recovered] = cli(c.dir, secondDay + "T07:01:00+08:00", "digest", "--date", secondDay, "--json").groups.hardcore;
    assert.equal(recovered.id, original.id);
    assert.equal(recovered.content, corrected);
    assert.equal(recovered.heat.likes, ABOVE);
    assert.equal(phases.length, changed ? 4 : 2);
  }
  const c = setup(t);
  await collect({...c, now:firstNow, scorer:async () => ({score:9, reason:"有原文", summary:"原始摘要"}),
    fetcher:async () => fxResponse("Original confirmed claim", ABOVE)});
  const [item] = c.store.items();
  ack(c.store, item.id, firstNow);
  const confirmed = c.store.items().find(i => i.id === item.id);
  await collect({...c, now:secondNow, scorer:async () => assert.fail("No scoring confirmed items"),
    fetcher:async () => fxResponse("Corrected confirmed claim", BELOW)});
  assert.deepEqual(c.store.items().find(i => i.id === item.id), confirmed);
});

test('S10 independent HN qualification restores withdrawn X event with latest metrics', async t => {
  const c=setup(t);
  const scorer=async()=>({score:9,reason:'有公开证据',summary:'最新技术发布。'});
  await collect({...c,now:firstNow,prepare:true,scorer,fetcher:async()=>fxResponse('Original benchmark', ABOVE)});
  await collect({...c,now:secondNow,scorer,fetcher:async()=>fxResponse('Original benchmark', BELOW)});
  assert.equal(cli(c.dir,secondNow,'digest','--date',secondDay,'--json').groups.hardcore.length,0);
  const old=c.store.items()[0];
  await collect({...c,now:secondNow,prepare:true,scorer,sourceList:[{id:'hn',threshold:{points:100}}],collector:async()=>[{
    ...old,id:undefined,sources:undefined,source:'hn',heat:{points:200},title:'Independent benchmark',publishedAt:secondNow,
  }]});
  const restored=cli(c.dir,secondNow,'digest','--date',secondDay,'--json').groups.hardcore;
  assert.equal(restored.length,1);assert.equal(restored[0].id,old.id);
  assert.equal(restored[0].heat.points,200);
  assert.equal(restored[0].heatIneligible,undefined);
  assert.ok(restored[0].sources.some(s=>s.id==='hn'));
});
