import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildersAccounts, config, sources } from "../src/config.mjs";
import { collectBuilders, collectDiscover, validateCandidate } from "../src/collectors/x-grok.mjs";
import { collect, defaultCollector, sourceStatus } from "../src/pipeline.mjs";
import { Store } from "../src/store.mjs";

const now = "2026-12-06T23:00:00+08:00";
const date = "2026-12-06";
const fixture = fileURLToPath(new URL("./fixtures/fake-grok.mjs", import.meta.url));
const tracks = ["builders", "discover"];
const routeId = (track) => "x-grok-" + track;
const source = (track) => sources.find((s) => s.id === routeId(track));
const json = (entries) => JSON.stringify({ text: JSON.stringify(entries) });

function candidate(handle, id) {
  return {
    url: `https://x.com/${handle}/status/${id}`,
    author: `@${handle}`,
    posted_at: "2026-12-06T06:00:00Z",
    likes: 90,
    reposts: null,
    replies: null,
    views: null,
  };
}

test("TD1 Grok discovery candidates require post evidence without a model-written summary", () => {
  const entry = candidate("bcherny", "12345");
  assert.deepEqual(validateCandidate(entry), { url: entry.url, handle: "bcherny", id: "12345" });
  assert.equal(validateCandidate({ ...entry, author: "@tester" }), null);
});

function setup(t) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "td1-grok-"));
  const store = new Store(dir);
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const cfg = structuredClone(config);
  cfg.llm.backend = "off";
  cfg.x.grok.executable = process.execPath;
  return { store, cfg, now, date };
}

function fxPost(url, overrides = {}) {
  const match = /^https:\/\/api\.fxtwitter\.com\/([a-z0-9_]+)\/status\/(\d+)$/i.exec(url);
  assert.ok(match, "Only the offline FxTwitter fixture may be called");
  const [, handle, id] = match;
  return Response.json({
    code: 200,
    tweet: {
      id, author: { screen_name: handle }, text: "AI agent engineering benchmark",
      likes: 75, retweets: 2, replies: 1,
      created_timestamp: Date.parse(now) / 1000 - 3600,
      ...overrides,
    },
  });
}

function publicFixtureUrl(s) {
  return s.id === "anthropic-engineering" ? "https://anthropic.com/research/agent-routing" :
    "https://collection-fixture.test/agents/" + s.id;
}

function collectFixtureSource(s, ctx) {
  if (tracks.some((track) => s.id === routeId(track))) return defaultCollector(s, ctx);
  return [{
    source: s.id, direction: s.direction, url: publicFixtureUrl(s), publishedAt: now,
    title: "AI agent engineering " + s.id.replaceAll("-", ""), content: "Technical fixture for " + s.id,
    heat: s.threshold ?? {},
  }];
}

test("TD1 production prompts have the exact fixed builders queries and discovery floors", async (t) => {
  const ctx = setup(t);
  const builders = "bcherny _catwu alexalbert__ addyosmani jarredsumner embirico OfficialLoganK _mohansolo karpathy mitchellh mitsuhiko GeoffreyHuntley thorstenball dexhorthy zeeg HamelHusain poteto mattpocockuk ggerganov awnihannun mvanhorn PawelHuryn akshay_pachaar 9hills KobinFlow chasen_liao".split(" ");
  assert.deepEqual(buildersAccounts.map((entry) => entry.handle), builders);
  assert.equal(buildersAccounts.find(({ handle }) => handle === "_catwu").affiliation, "OpenAI");
  assert.deepEqual(buildersAccounts.find(({ handle }) => handle === "mattpocockuk"),
    { handle: "mattpocockuk", enabled: false, note: "paused X until 2027-01-01" });
  assert.deepEqual(buildersAccounts.find(({ handle }) => handle === "GeoffreyHuntley").excludePatterns, [
    "\\bbags\\.fm\\b", "\\bcreator\\s+coin\\b",
    "\\b(?:memecoin|airdrop|token\\s+launch)\\b", "\\$[A-Z]{2,8}\\b",
  ]);
  assert.deepEqual(buildersAccounts.filter((entry) => entry.lang === "zh").map((entry) => entry.handle),
    ["9hills", "KobinFlow", "chasen_liao"]);
  const prompts = [];
  const grokRunner = (exe, args, cwd, timeoutMs) => {
    assert.equal(exe, process.execPath);
    assert.equal(path.dirname(args.at(-1)), cwd);
    assert.deepEqual(fs.readdirSync(cwd), ["prompt.txt"]);
    prompts.push({ text: fs.readFileSync(args.at(-1), "utf8"), args, timeoutMs });
    return json([]);
  };
  await collectBuilders(source("builders"), { ...ctx, grokRunner });
  await collectDiscover(source("discover"), { ...ctx, grokRunner });
  const [fixed, discover] = prompts;
  assert.equal(fixed.timeoutMs, 300000);
  assert.deepEqual(fixed.args.slice(0, 5), ["--output-format", "json", "--no-subagents", "--max-turns", "3"]);
  assert.match(fixed.text, /limit 10 and mode Top/);
  assert.match(fixed.text, /Do not modify the queries, run other searches, or fetch threads/);
  const queries = fixed.text.split("\n").filter((line) => line.startsWith("(from:"));
  assert.equal(queries.length, 2);
  for (const query of queries) {
    assert.ok(query.length <= 450);
    assert.match(query, /^\(from:[A-Za-z0-9_]+(?: OR from:[A-Za-z0-9_]+)*\) since:2026-12-04 min_faves:30 -filter:replies$/);
  }
  assert.deepEqual(queries.flatMap((query) => [...query.matchAll(/from:([\w_]+)/g)].map((match) => match[1])),
    builders.filter((handle) => handle !== "mattpocockuk"));
  assert.equal(discover.timeoutMs, 600000);
  assert.deepEqual(discover.args.slice(0, 5), ["--output-format", "json", "--no-subagents", "--max-turns", "6"]);
  assert.match(discover.text, /x_keyword_search call must include since:2026-12-04, min_faves:30, and -filter:replies, with limit=10/);
  assert.match(discover.text, /x_semantic_search only to identify search angles/);
  assert.match(discover.text, /at least 30 observed likes/);
  assert.match(discover.text, /up to 20 substantive technical posts/);
  assert.doesNotMatch(fixed.text + discover.text, /\{\{|summary_zh/);
});

test("TD1 builders only persist FxTwitter-verified allowlisted authors", async (t) => {
  const ctx = setup(t);
  const requested = [];
  const grokRunner = () => json([candidate("bcherny", "12345"), candidate("outsider", "12346")]);
  const fetcher = async (url) => {
    requested.push(url);
    return url.endsWith("12345") ? fxPost(url, { author: { screen_name: "BCHERNY" } }) : fxPost(url);
  };
  const result = await collect({ ...ctx, sourceList: [source("builders")], grokRunner, fetcher });
  assert.equal(result.collected, 1);
  assert.deepEqual(ctx.store.items().map((item) => item.author), ["BCHERNY"]);
  assert.deepEqual(requested.map((url) => new URL(url).pathname),
    ["/bcherny/status/12345", "/outsider/status/12346"]);
  const { grok } = sourceStatus(ctx.store, [source("builders")])[0];
  assert.deepEqual([grok.accepted, grok.dropped], [1, 1]);
});

test("TD3 Grok builders reject paused authors and configured post text or expanded links", async (t) => {
  const ctx = setup(t);
  const handle = "gEoFFreyHuntley";
  const candidates = ["12346", "12347", "12348", "12349", "12350"].map((id) => candidate(handle, id));
  const posts = {
    "12346": {
      text: "AI agent engineering benchmark https://t.co/opaque",
      raw_text: { facets: [{ type: "url", original: "https://t.co/opaque", replacement: "https://BAGS.FM/promo" }] },
    },
    "12347": { text: "AI agents. Introducing a CREATOR   Coin." },
    "12348": { text: "AI agents. Buy $HUNT today." },
    "12350": { text: "Engineering benchmark. ".repeat(300) + "Token launch." },
  };
  const result = await collect({
    ...ctx, sourceList: [source("builders")],
    grokRunner: () => json([candidate("mattpocockuk", "12345"), ...candidates]),
    fetcher: async (url) => fxPost(url, posts[url.split("/").at(-1)]),
  });
  assert.equal(result.collected, 1);
  assert.deepEqual(ctx.store.items().map(({ url }) => url), ["https://x.com/" + handle + "/status/12349"]);
  const { grok } = sourceStatus(ctx.store, [source("builders")])[0];
  assert.deepEqual([grok.discovered, grok.accepted, grok.dropped], [6, 1, 5]);
});

test("TD3 Grok builders recheck cached posts against the current account rules", async (t) => {
  const ctx = setup(t);
  ctx.store.set("grok-builders-runs:" + date, ctx.cfg.x.grok.builders.dailyLimit);
  const accepted = { author: "GeoffreyHuntley", content: "AI agent engineering benchmark" };
  ctx.store.set("grok-builders-items:" + date, [
    accepted,
    { ...accepted, author: "mattpocockuk" },
    { ...accepted, content: "AI agents. Buy $hunt." },
    { ...accepted, xPostEvidence: [{ externalLinks: ["https://BAGS.FM/promo"] }] },
  ]);
  let launches = 0;
  const cached = { ...ctx, grokRunner: () => { launches++; return json([]); } };
  assert.deepEqual(await collectBuilders(source("builders"), cached), [accepted]);
  assert.equal(cached.reused, true);
  assert.equal(launches, 0);
});

test("TD1 independent daily limits reuse both cached tracks without relaunching", async (t) => {
  const ctx = setup(t);
  const launches = [];
  const grokRunner = (_exe, _args, cwd) => {
    const builders = path.basename(cwd).startsWith("grok-builders-");
    launches.push(builders ? "builders" : "discover");
    return json([builders ? candidate("bcherny", "12346") : candidate("tester", "12345")]);
  };
  const run = () => collect({ ...ctx, sourceList: tracks.map(source), grokRunner, fetcher: async (url) => fxPost(url) });
  const first = await run();
  assert.deepEqual(first.counts, { "x-grok-builders": 1, "x-grok-discover": 1 });
  const second = await run();
  assert.deepEqual(second.counts, first.counts);
  assert.equal(second.succeeded, 0);
  assert.deepEqual(launches, tracks);
  for (const track of tracks) assert.equal(ctx.store.get("grok-" + track + "-runs:" + date), 1);
});

test("TD1 failed FxTwitter request in builders can be retried by discovery", async (t) => {
  const ctx = setup(t);
  const grokRunner = () => json([candidate("bcherny", "12345")]);
  const fxRequests = new Map();
  let requests = 0;
  const fetcher = async (url) => ++requests === 1 ? new Response(null, { status: 503 }) : fxPost(url);
  const context = { ...ctx, grokRunner, fxRequests, fetcher };
  assert.deepEqual(await collectBuilders(source("builders"), context), []);
  const rows = await collectDiscover(source("discover"), context);
  assert.equal(requests, 2);
  assert.equal(rows[0]?.author, "bcherny");
});

test("TD1 Grok error envelopes cannot turn an embedded empty array into success", async (t) => {
  const ctx = setup(t);
  const failed = { ...ctx, grokRunner: () => JSON.stringify({ is_error: true, text: "Subscription expired []" }) };
  await assert.rejects(collectDiscover(source("discover"), failed), /Subscription expired/);
  assert.equal(failed.metrics.status, "失败");
  assert.equal(ctx.store.get("grok-discover-items:" + date), null);
});

test("TD1 optional afterTime and beforeTime apply only to the explicitly configured track", async (t) => {
  const ctx = setup(t);
  ctx.cfg.x.grok.builders.afterTime = "23:30";
  ctx.cfg.x.grok.builders.beforeTime = "23:50";
  const launches = [];
  const grokRunner = (_exe, _args, cwd) => {
    launches.push(path.basename(cwd));
    return json([]);
  };
  for (const time of ["23:00", "23:50"]) {
    const outside = { ...ctx, grokRunner, now: date + "T" + time + ":00+08:00" };
    assert.deepEqual(await collectBuilders(source("builders"), outside), []);
    assert.equal(outside.status, "等待窗口");
  }
  assert.deepEqual(launches, []);
  await collectDiscover(source("discover"), { ...ctx, grokRunner });
  await collectBuilders(source("builders"), { ...ctx, grokRunner, now: date + "T23:30:00+08:00" });
  assert.deepEqual(launches.map((dir) => dir.split("-").slice(0, 2).join("-")), ["grok-discover", "grok-builders"]);
});

test("TD1 public-only env takes precedence and disabled tracks never launch", async (t) => {
  const ctx = setup(t);
  const saved = [process.env.TECH_DIGEST_PUBLIC_ONLY, process.env.NEWS_HOME_PUBLIC_ONLY];
  t.after(() => {
    ["TECH_DIGEST_PUBLIC_ONLY", "NEWS_HOME_PUBLIC_ONLY"].forEach((key, i) => {
      if (saved[i] === undefined) delete process.env[key];
      else process.env[key] = saved[i];
    });
  });
  const launches = [];
  const run = () => collect({
    ...ctx, sourceList: tracks.map(source),
    grokRunner: (_exe, _args, cwd) => {
      launches.push(path.basename(cwd));
      return json([]);
    },
  });
  process.env.TECH_DIGEST_PUBLIC_ONLY = "1";
  process.env.NEWS_HOME_PUBLIC_ONLY = "0";
  await run();
  assert.deepEqual(sourceStatus(ctx.store, tracks.map(source)).map((s) => s.status), ["未配置", "未配置"]);
  assert.deepEqual(launches, []);
  assert.deepEqual(tracks.map((track) => ctx.store.get("grok-" + track + "-runs:" + date, 0)), [0, 0]);

  delete process.env.TECH_DIGEST_PUBLIC_ONLY;
  process.env.NEWS_HOME_PUBLIC_ONLY = "1";
  await run();
  assert.deepEqual(sourceStatus(ctx.store, tracks.map(source)).map((s) => s.status), ["未配置", "未配置"]);
  assert.deepEqual(launches, []);

  process.env.TECH_DIGEST_PUBLIC_ONLY = "0";
  ctx.cfg.x.grok.enabled = false;
  await run();
  assert.deepEqual(sourceStatus(ctx.store, tracks.map(source)).map((s) => s.status), ["已停用", "已停用"]);
  assert.deepEqual(launches, []);

  ctx.cfg.x.grok.enabled = true;
  ctx.cfg.x.grok.builders.enabled = false;
  await run();
  assert.deepEqual(sourceStatus(ctx.store, tracks.map(source)).map((s) => s.status), ["已停用", "正常"]);
  assert.equal(launches.length, 1);
  assert.match(launches[0], /^grok-discover-/);
});

for (const [track, mode, error] of [
  ["builders", "missing", null],
  ["discover", "login", null],
  ["builders", "stderr", /Subscription expired/i],
  ["discover", "bad", /Grok invalid JSON/],
  ["builders", "timeout", /Grok timeout/],
]) {
  test("TD1 " + track + " " + mode + " leaves the other track and all 20 public sources healthy", async (t) => {
    const ctx = setup(t);
    ctx.cfg.articleBody.enabled = false;
    const healthy = track === "builders" ? "discover" : "builders";
    const grok = ctx.cfg.x.grok;
    grok[healthy].args = [fixture, healthy === "builders" ? "builders" : "normal"];
    grok[track].args = [fixture, mode, "Subscription expired"];
    if (mode === "missing") grok[track].executable = path.join(ctx.store.dir, "missing-grok.exe");
    if (mode === "timeout") grok[track].timeoutMs = 100;
    const report = await collect({ ...ctx, collector: collectFixtureSource, fetcher: async (url) => fxPost(url) });
    const health = sourceStatus(ctx.store);
    assert.equal(report.failed, error ? 1 : 0);
    assert.equal(report.succeeded, 21);
    assert.equal(report.counts[routeId(healthy)], 1);
    const items = ctx.store.items();
    const publicUrls = sources.filter((entry) => !tracks.some((part) => entry.id === routeId(part)))
      .map(publicFixtureUrl);
    assert.equal(items.length, 21);
    assert.ok(items.some((item) => item.source === routeId(healthy)));
    assert.deepEqual(items.filter((item) => item.source !== routeId(healthy)).map((item) => item.url).sort(),
      publicUrls.sort());
    const failing = health.find((entry) => entry.id === routeId(track));
    assert.equal(failing.status, error ? "失败" : "未配置");
    if (error) assert.match(failing.grok.error, error);
    assert.deepEqual(health.filter((entry) => entry.id !== failing.id).map((entry) => entry.status), Array(21).fill("正常"));
  });
}

for (const unsafe of [
  String.raw`config="C:\secret-user\private.json"`,
  "config=(/home/secret-user/private.json)",
  "config=/home/secret-user/private.json",
  String.raw`data=\\private-host\share\secret-user\private.json`,
]) {
  test("TD1 Grok stderr strips paths adjacent to punctuation and network-share names " + unsafe.split("=")[0], async (t) => {
    const ctx = setup(t);
    ctx.cfg.x.grok.discover.args = [fixture, "stderr", "Subscription expired " + unsafe];
    const direct = { ...ctx };
    await assert.rejects(collectDiscover(source("discover"), direct), /Subscription expired/);
    assert.match(direct.metrics.error, /\[redacted\]/);
    assert.doesNotMatch(direct.metrics.error, /secret-user|private-host|private\.json/);
  });
}
