import { config as testConfig } from '../src/config.mjs';
testConfig.llm.backend = 'off'; // Tests must never invoke a real CLI.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {tmpdir} from "node:os";

import { config, sources } from "../src/config.mjs";
import { Store } from "../src/store.mjs";
import { collect, digest, ack, alerts } from "../src/pipeline.mjs";
import { childEnvironment, GROK_ENV_KEYS } from "../src/collectors/x-grok.mjs";
import { mergeItems } from "../src/normalize.mjs";

const fixture = fileURLToPath(new URL("./fixtures/grok-r2.mjs", import.meta.url));
const job = tmpdir();
const repo = fileURLToPath(new URL("../", import.meta.url));
const x = sources.find((entry) => entry.id === "x-grok-discover");
const rss = sources.find((entry) => entry.id === "lobsters-ai");
const date = "2026-11-16";
const now = date + "T07:00:00+08:00";
const fxUrl = "https://api.fxtwitter.com/tester/status/12345";
const rssResponse = '<rss><channel><item><title>Independent source</title><link>https://example.test/rss</link></item></channel></rss>';

function setup(t, mode = "valid") {
  const dir = fs.mkdtempSync(path.join(job, "sol-r1-state-extra-"));
  const store = new Store(dir);
  t.after(() => {store.close();fs.rmSync(dir,{recursive:true,force:true})});
  const cfg = structuredClone(config);
  cfg.x.grok.executable = process.execPath;
  cfg.x.grok.discover.args = [fixture, mode, ...cfg.x.grok.discover.args];
  if (mode === "timeout") cfg.x.grok.discover.timeoutMs = 350;
  return { dir, store, cfg, now, sourceList: [x] };
}

function fxResponse(overrides = {}) {
  return Response.json({ code: 200, tweet: {
    id: "12345",
    url: "https://x.com/tester/status/12345",
    author: { screen_name: "tester" },
    text: "Original X benchmark from FxTwitter",
    created_timestamp: Date.parse("2026-11-15T20:30:00Z") / 1000,
    likes: 75, retweets: 4, replies: 2, views: 1000,
    ...overrides,
  } });
}

function runCli(dir, ...args) {
  const child = spawnSync(process.execPath, ["bin/news.mjs", ...args], {
    cwd: repo, env: { ...process.env, TECH_DIGEST_STATE: dir, TECH_DIGEST_PUBLIC_ONLY: "1", NODE_OPTIONS: "" },
    encoding: "utf8",
  });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

function getX(dir) {
  return runCli(dir, "sources", "--json").sources.find((entry) => entry.id === "x-grok-discover");
}

test("S04 restricted argv and environment, public verification and metrics", async (t) => {
  const ctx = setup(t, "prose");
  const { dir, store } = ctx;
  process.env.SOL_R1_GROK_ENV_CANARY = "synthetic-fixture-only";
  t.after(() => delete process.env.SOL_R1_GROK_ENV_CANARY);
  const phases = [];
  const fetches = [];
  const first = await collect({ ...ctx, prepare: true,
    fetcher: async (url) => { fetches.push(url); return fxResponse(); },
    scorer: async (item, scoring) => {
      phases.push(scoring.phase);
      assert.equal(item.heat.likes, 75);
      assert.equal(item.content, "Original X benchmark from FxTwitter");
      assert.equal(item.author, "tester");
      assert.equal(item.publishedAt, "2026-11-15T20:30:00.000Z");
      return { score: 9, reason: "有原文", summary: scoring.phase === "summary" ? "独立摘要" : "评分阶段弃用文本" };
    },
  });
  assert.equal(first.failed, 0);
  assert.deepEqual(phases, ["score", "summary"]);
  const workNames = fs.readdirSync(dir).filter((name) => name.startsWith("grok-"));
  assert.equal(workNames.length, 1);
  const work = path.join(dir, workNames[0]);
  const invocation = JSON.parse(fs.readFileSync(path.join(work, "invocation.json"), "utf8"));
  assert.equal(invocation.cwd.toLowerCase(), work.toLowerCase());
  assert.equal(invocation.inheritedFixture,undefined);
  assert.equal(invocation.args[invocation.args.indexOf('--permission-mode')+1],'dontAsk');
  assert.ok(!invocation.args.includes('--tools'));
  const removed = invocation.args[invocation.args.indexOf('--disallowed-tools') + 1].split(',');
  for (const name of ['read_file','run_terminal_command','search_replace','list_dir','grep','write','web_search','web_fetch']) assert.ok(removed.includes(name));
  assert.ok(!removed.includes('search_tool') && !removed.includes('use_tool'));
  assert.ok(!invocation.envKeys.some(k=>k.startsWith('SOL_R1_')));
  const denied = invocation.args.flatMap((arg, index, args) => arg === '--deny' ? [args[index + 1]] : []);
  assert.deepEqual(denied, ['Bash', 'Edit', 'MCPTool', 'WebFetch']);
  assert.equal(invocation.args[invocation.args.indexOf('--allow') + 1], 'Read');
  const artificialEnvironment = Object.fromEntries([...GROK_ENV_KEYS, 'SOL_SECRET', 'NODE_OPTIONS', 'XAI_API_KEY'].map(k => [k, 'fixture-only']));
  assert.deepEqual(Object.keys(childEnvironment(artificialEnvironment)), GROK_ENV_KEYS);
  t.diagnostic(JSON.stringify({ ...invocation, promptInsideState: true }));
  const cached = await collect({ ...ctx, fetcher: async (url) => { fetches.push(url); return fxResponse(); } });
  assert.equal(cached.failed, 0);
  assert.deepEqual(fetches, [fxUrl]);
  assert.equal(store.get("grok-discover-runs:" + date), 1);
  const health = getX(dir);
  assert.deepEqual(Object.keys(health.grok).sort(), "at durationMs totalCostUsd discovered accepted dropped status".split(" ").sort());
  assert.ok(Number.isFinite(Date.parse(health.grok.at)));
  assert.ok(health.grok.durationMs > 0);
  assert.deepEqual({ ...health.grok, at: null, durationMs: null },
    { at: null, durationMs: null, totalCostUsd: 0.123456, discovered: 1, accepted: 1, dropped: 0, status: "正常" });
  const [item] = runCli(dir, "digest", "--date", date, "--json").groups.hardcore;
  assert.equal(item.summary, "独立摘要\n原文：https://x.com/tester/status/12345");
  assert.ok(item.metricsFetchedAt);
});

test("Grok 开关、未装、未登录、坏外层、超时均与其他信源隔离", async (t) => {
  for (const [mode, expected, failures] of [
    ["off", "已停用", 0], ["public-only", "未配置", 0], ["absent", "未配置", 0],
    ["login", "未配置", 0], ["bad-outer", "失败", 1], ["timeout", "失败", 1], ["after", "等待窗口", 0],
  ]) {
    const ctx = setup(t, mode);
    const { cfg, store } = ctx;
    if (mode === "off") cfg.x.grok.discover.enabled = false;
    if (mode === "public-only") ctx.publicOnly = true;
    if (mode === "absent") cfg.x.grok.executable = path.join(ctx.dir, "nonexistent-grok.exe");
    if (mode === "after") {
      cfg.x.grok.discover.beforeTime = "08:00";
      ctx.now = date + "T08:01:00+08:00";
    }
    const out = await collect({ ...ctx, sourceList: [x, rss], fetcher: async (url) => {
      assert.equal(url, rss.url);
      return new Response(rssResponse);
    } });
    assert.equal(out.failed, failures, mode);
    assert.equal(out.counts[rss.id], 1, mode);
    assert.equal(store.get("source:" + rss.id).status, "正常", mode);
    const source = store.get("source:x-grok-discover");
    assert.equal(source.status, expected, mode);
    if (mode === "bad-outer") assert.equal(source.grok.error, "Grok invalid JSON");
    if (mode === "timeout") {
      assert.equal(source.grok.error, "Grok timeout");
      assert.ok(source.grok.durationMs >= 300 && source.grok.durationMs < 5000);
    }
    t.diagnostic(JSON.stringify({ mode, x: source.status, failed: out.failed, grok: source.grok ?? null }));
  }
});

test("FxTwitter 取不到即丢弃，非法 URL 不发请求", async (t) => {
  const ctx = setup(t, "multiple");
  const requested = [];
  const out = await collect({ ...ctx, fetcher: async (url) => {
    requested.push(url);
    if (url === fxUrl) return fxResponse();
    return new Response("", { status: 404 });
  } });
  assert.equal(out.failed, 0);
  assert.deepEqual(requested, [fxUrl, "https://api.fxtwitter.com/other/status/12346"]);
  const { accepted, dropped, discovered } = getX(ctx.dir).grok;
  assert.deepEqual({ discovered, accepted, dropped }, { discovered: 3, accepted: 1, dropped: 2 });
});

test("S01 混合数组的非字符串 URL 必须只丢弃该条", async (t) => {
  const ctx = setup(t, "mixed");
  const out = await collect({ ...ctx, fetcher: async () => fxResponse() });
  const health = getX(ctx.dir);
  t.diagnostic(JSON.stringify({ result: out, status: health.status, metrics: health.grok }));
  assert.deepEqual([out.failed, health.grok.discovered, health.grok.accepted, health.grok.dropped], [0, 2, 1, 1]);
});

test("S02 坏内层 JSON 后的工具名数组不能伪装成成功输出", async (t) => {
  const ctx = setup(t, "broken-inner");
  const out = await collect({ ...ctx, fetcher: async () => assert.fail("Unexpected Fx request") });
  const health = getX(ctx.dir);
  t.diagnostic(JSON.stringify({ result: out, status: health.status, metrics: health.grok }));
  assert.equal(out.failed, 1);
  assert.equal(health.status, "失败");
});

test("S03 同帖次日复核后，JSON 必须使用同一最新快照的正文和计数", async (t) => {
  const ctx = setup(t);
  await collect({ ...ctx, fetcher: async () => fxResponse() });
  const date2 = "2026-11-17";
  const updated = { text: "Original X benchmark with an author's visible correction", likes: 82, retweets: 3 };
  await collect({ ...ctx, now: date2 + "T07:00:00+08:00", fetcher: async () => fxResponse(updated) });
  const [row] = digest(ctx.store, date2).unscored;
  const [snapshot] = ctx.store.get("grok-discover-items:" + date2);
  t.diagnostic(JSON.stringify({
    digest: { content: row.content, heat: row.heat, fetchedAt: row.metricsFetchedAt },
    latestFx: { content: snapshot.content, heat: snapshot.heat, fetchedAt: snapshot.metricsFetchedAt },
  }));
  assert.deepEqual(
    { content: row.content, heat: row.heat, fetchedAt: row.metricsFetchedAt },
    { content: snapshot.content, heat: snapshot.heat, fetchedAt: snapshot.metricsFetchedAt },
  );
});

test("S05 已确认事件次日发现新来源，后天仅从新来源采到时仍须去重", async (t) => {
  const { store } = setup(t);
  const source = { id: "anthropic-engineering", type: "fixture" };
  const original = { source: source.id, direction: "hardcore", official: true,
    title: "Acme Orion open model release", url: "https://www.anthropic.com/research/acme-orion",
    publishedAt: now, heat: {}, content: "Release notes" };
  const community = { ...original, official: false, source: "hn", url: "https://community.example.test/discussion" };
  let calls = 0;
  const scorer = async () => { calls++; return { score: 9, reason: "有原文", summary: "有新品发布" }; };
  const run = (rows, when) => collect({ store, now: when, prepare: true, sourceList: [source], scorer, collector: async () => rows });
  await run([original], now);
  const [sent] = digest(store, date).groups.hardcore;
  ack(store, sent.id, now);
  const acknowledged = store.items().find(i => i.id === sent.id);
  await run([original, community], "2026-11-17T07:00:00+08:00");
  await run([{ ...community, title: "A technical walkthrough of the Acme reasoning benchmark" }], "2026-11-18T07:00:00+08:00");
  const picked = digest(store, "2026-11-18").groups.hardcore;
  t.diagnostic(JSON.stringify({ sent: sent.id, repeated: picked.map((row) => ({ id: row.id, url: row.url })),
    alerts: alerts(store).alerts.map((entry) => entry.id) }));
  assert.deepEqual(picked.map((row) => row.url), []);
  assert.deepEqual(alerts(store).alerts, []);
  assert.equal(calls, 2);
  const historical = store.items().find(i => i.id === sent.id);
  assert.deepEqual({ ...historical, sources: [] }, { ...acknowledged, sources: [] });
  assert.ok(historical.sources.some(s => s.url === community.url));
});

test("S06 Grok 的 48 小时发现窗口以 FxTwitter 实际发帖时刻核对", async (t) => {
  const ctx = setup(t);
  const timestamp = (Date.parse(now) - 60 * 3600000) / 1000;
  const out = await collect({ ...ctx, fetcher: async () => fxResponse({ created_timestamp: timestamp }) });
  const { grok } = getX(ctx.dir);
  t.diagnostic(JSON.stringify({ actualAgeHours: 60, result: out, grok }));
  assert.deepEqual([out.collected, grok.accepted, grok.dropped], [0, 0, 1]);
});


test("S01 arbitrary malformed entries are dropped individually", async t => {
  const c = setup(t, "bad-types");
  const out = await collect({...c, fetcher: async () => fxResponse()});
  const g = getX(c.dir).grok;
  assert.deepEqual([out.failed, g.discovered, g.accepted, g.dropped], [0, 7, 1, 6]);
});

test("S02 valid empty result stays healthy with zero counts", async t => {
  const c = setup(t, "empty");
  const out = await collect({...c, fetcher: async () => assert.fail("no request")});
  const g = getX(c.dir).grok;
  assert.deepEqual([out.failed, g.discovered, g.accepted, g.dropped], [0, 0, 0, 0]);
});

test("S06 boundary and future timestamps share one reference instant", async t => {
  for (const age of [48, 48.01, -0.01]) {
    const c = setup(t);
    await collect({...c, fetcher: async () => fxResponse({created_timestamp: (Date.parse(now) - age * 3600000) / 1000})});
    const g = getX(c.dir).grok;
    assert.equal(g.accepted, age === 48 ? 1 : 0);
    assert.equal(g.dropped, age === 48 ? 0 : 1);
  }
});

test("S03 only substantive body changes invalidate prior score and summary", async t => {
  const c = setup(t);
  let scoreCalls = 0, summaryCalls = 0;
  const scorer = async (i, ctx) => {
    ctx.phase === "summary" ? summaryCalls++ : scoreCalls++;
    return {score: 8, reason: "有原文", summary: ctx.phase === "summary" ? "根据修订正文摘要" : ""};
  };
  await collect({...c, prepare: true, scorer, fetcher: async () => fxResponse()});
  await collect({...c, prepare: true, now: "2026-11-17T07:00:00+08:00", scorer,
    fetcher: async () => fxResponse({likes: 82, retweets: 3})});
  assert.deepEqual([scoreCalls, summaryCalls], [1, 1]);
  await collect({...c, prepare: true, now: "2026-11-18T07:00:00+08:00", scorer,
    fetcher: async () => fxResponse({text: "The author corrected the original experimental result",
      created_timestamp: Date.parse("2026-11-17T20:00:00Z") / 1000})});
  assert.deepEqual([scoreCalls, summaryCalls], [2, 2]);
});


test("S03 verified post snapshot replaces author, URL and publication as one observation", () => {
  const previous = { source: 'x-grok-discover', title: 'Old', url: 'https://x.com/old/status/123', author: 'old',
    content: 'Old body', official: false, heat: {likes: 100, reposts: 20}, publishedAt: '2026-11-15T01:00:00Z', metricsFetchedAt: '2026-11-16T01:00:00Z' };
  const latest = { ...previous, title: 'New', url: 'https://x.com/new/status/123', author: 'new',
    content: 'New body', heat: {likes: 80, reposts: 10}, publishedAt: '2026-11-15T02:00:00Z', metricsFetchedAt: '2026-11-17T01:00:00Z' };
  for (const order of [[previous, latest], [latest, previous]]) {
    const [merged] = mergeItems(order, config);
    for (const key of ['title','url','author','content','heat','publishedAt','metricsFetchedAt']) assert.deepEqual(merged[key], latest[key]);
    assert.equal(merged.sources.length, 2);
  }
});


test("S03 digest uses the latest verified body and drops an item below the selection score", async t => {
  const c = setup(t);
  const row = {source:'x-grok-discover', direction:'hardcore', official:false, title:'Initial verified body',
    content:'Initial verified body', url:'https://x.com/tester/status/12345', author:'tester',
    publishedAt:'2026-11-15T20:30:00Z', metricsFetchedAt:'2026-11-16T00:00:00Z', heat:{likes:75,reposts:4}};
  let current = row, score = 9;
  const run = () => collect({...c, prepare:true, collector:async()=>[current], scorer:async()=>({score, reason:'有原文', summary:'根据当前正文重写'})});
  await run();
  current = {...row, title:'Corrected verified body',content:'Corrected verified body',heat:{likes:80,reposts:3},metricsFetchedAt:'2026-11-16T00:01:00Z'};
  await run();
  const [picked] = digest(c.store, date).groups.hardcore;
  assert.equal(picked.content, current.content);
  assert.deepEqual(picked.heat, current.heat);
  score = 6;
  current = {...current,content:'Withdrawn claim',metricsFetchedAt:'2026-11-16T00:02:00Z'};
  await run();
  assert.deepEqual(digest(c.store, date).groups.hardcore, []);
  assert.deepEqual(alerts(c.store).alerts, []);
});
