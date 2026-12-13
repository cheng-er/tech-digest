import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { config, dateAt, sources } from "../src/config.mjs";
import { Store } from "../src/store.mjs";
import { ack, alerts, collect, defaultCollector, digest } from "../src/pipeline.mjs";
import { collectDiscover as collectGrok } from "../src/collectors/x-grok.mjs";
import { publishedItem } from "../src/attribution.mjs";
import { createXBodySupplement } from "../src/x-body.mjs";

const now = "2026-11-19T00:00:00Z";
const later = "2026-11-19T00:30:00Z";
const source = (id) => sources.find((entry) => entry.id === id) ??
  { id, type: "juya", url: "https://example.test/legacy-issue", direction: "hardcore", maxAgeHours: 30 };
const postUrl = (id, handle = "tester") => `https://x.com/${handle}/status/${id}`;
const post = (id, extra = {}) => ({ id, url: postUrl(id), author: { screen_name: "tester" },
  text: `Original post ${id}`, likes: 100, retweets: 2, replies: 1, ...extra });
const article = (title, ...blocks) => ({ title, content: { blocks: blocks.map((text) => ({ text })) } });
const response = (tweet) => Response.json({ code: 200, tweet });
const clue = (id, sourceId = "juya", publishedAt = now, url = postUrl(id)) => ({
  source: sourceId, title: `Clue ${id}`, url, publishedAt, direction: "hardcore",
  content: "", scoreContext: `Digest excerpt ${id}`, heat: {}, official: false,
  sources: [{ id: sourceId, url }, { id: sourceId, url: source(sourceId).url, discovery: true }],
});

function setup(t) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "news-x-body-"));
  const store = new Store(dir);
  const cfg = structuredClone(config);
  const scored = [];
  const scorer = async (item, { phase }) => {
    if (phase === "score") scored.push(item);
    return { score: 9, reason: "核验原文", summary: "资讯摘要" };
  };
  cfg.x.body = { enabled: true, minContentChars: 80, maxRequests: 20, maxConcurrent: config.x.body.maxConcurrent, cacheHours: 168, retryHours: 6 };
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store, cfg, scored, scorer, now, prepare: true };
}

async function grokPost(t, details) {
  const { store, cfg } = setup(t);
  const time = "2026-11-16T07:00:00+08:00";
  cfg.x.grok.executable = process.execPath;
  Object.assign(cfg.x.grok.discover, { args: [fileURLToPath(new URL("./fixtures/fake-grok.mjs", import.meta.url)), "normal"] });
  const rows = await collectGrok(source("x-grok-discover"), { store, cfg, now: time, date: dateAt(time),
    fetcher: async () => response(post("12345", { created_at: "2026-11-15T20:30:00Z", ...details })) });
  assert.equal(rows.length, 1);
  return rows[0];
}

test("XB-01 verified X article uses its own title and keeps base text and blocks", async (t) => {
  const item = await grokPost(t, { article: article("Real article title", "First block", "Last block") });
  assert.equal(item.title, "Real article title");
  assert.equal(item.content, "Original post 12345\nFirst block\nLast block");
});

test("XB-02 quoted article retains author, title and blocks after the full primary post", async (t) => {
  const text = "P".repeat(5700);
  const quote = post("77777", { author: { screen_name: "quoted" }, text: "Quoted note",
    article: article("Quote article title", "Quote block", "Q".repeat(2000) + "not retained") });
  const item = await grokPost(t, { text, quote });
  assert.equal(item.url, postUrl("12345"));
  assert.equal(item.author, "tester");
  assert.equal(item.content.slice(0, text.length), text);
  assert.match(item.content.slice(text.length), /@quoted[\s\S]*Quote article title[\s\S]*Quoted note[\s\S]*Quote block/);
  assert.equal(item.content.length, 6000);
  assert.doesNotMatch(item.content, /not retained/);
});

test("XB-03 verified X adds structured card metadata but ignores type-only cards", async (t) => {
  const card = { title: "Project readme", description: "Card description", url: "https://github.com/tester/demo" };
  assert.equal((await grokPost(t, { twitter_card: "summary_large_image" })).content, "Original post 12345");
  for (const details of [{ twitter_card: "summary_large_image", card }, { twitter_card: card }]) {
    const { content, xPostEvidence } = await grokPost(t, details);
    assert.ok(content.includes(card.title) && content.includes(card.description) && content.includes(card.url));
    assert.deepEqual(xPostEvidence[0].externalLinks, [card.url]);
  }
});

test("XB-04 short clue scores original body, caches by ID and defers over-cap posts", async (t) => {
  const run = setup(t);
  run.cfg.x.body.maxRequests = 1;
  const first = clue("12345"), second = clue("67890", "ainews");
  const requests = [];
  const fetcher = async (url) => {
    assert.match(url, /^https:\/\/api\.fxtwitter\.com\/status\//);
    const id = url.split("/").at(-1);
    requests.push(id);
    return response(post(id, { card: { url: `https://example.com/posts/${id}` } }));
  };
  const collector = (definition) => definition.id === "juya"
    ? [{ ...first, url: first.url + "?ref_src=test" }] : [second];
  const input = { ...run, sourceList: [source("juya"), source("ainews")], collector, fetcher };
  await collect(input);
  assert.deepEqual(requests, ["12345"]);
  const firstScored = run.scored.find((item) => item.url === first.url);
  assert.equal(firstScored.content, "Original post 12345\n\n链接卡片：\nhttps://example.com/posts/12345");
  assert.deepEqual(firstScored.xPostEvidence[0].externalLinks, ["https://example.com/posts/12345"]);
  assert.equal(run.scored.find((item) => item.url === second.url).content, "Digest excerpt 67890");
  assert.equal(run.store.get("source:ainews").xBody.deferred, 1);
  run.scored.length = 0;
  await collect({ ...input, now: later });
  assert.deepEqual(requests, ["12345", "67890"]);
  assert.deepEqual(run.scored.map(({ content }) => content), ["Original post 67890\n\n链接卡片：\nhttps://example.com/posts/67890"]);
  assert.deepEqual(run.store.get("x-body-cache")["12345"].body.xPostEvidence, firstScored.xPostEvidence);
  assert.equal(run.store.get("source:juya").xBody.cacheHits, 1);
});

test("CAL 降低正文上限后重用已有 FX 缓存并按当前配置截断", async (t) => {
  const run = setup(t);
  run.cfg.x.body.maxContentChars = 10_000;
  const content = "已缓存的 X 正文".repeat(2_000);
  run.store.set("x-body-cache", { "12345": { body: { handle: "tester", content }, expiresAt: Date.parse(later) } });
  const rows = [clue("12345")];
  const supplement = createXBodySupplement({ ...run, fxRequests: new Map(),
    fetcher: () => assert.fail("有可用缓存时不应发起请求") });
  const metrics = await supplement.enrich(source("juya"), rows);
  assert.equal(metrics.cacheHits, 1);
  assert.equal(metrics.requested, 0);
  assert.equal(rows[0].content, content.slice(0, 10_000));
});

test("XB-05 missing, timed out, mismatched and deleted FX posts keep candidates and back off", async (t) => {
  const run = setup(t);
  const rows = ["1", "2", "3", "4", "5"].map((id) => clue(id));
  const requests = [];
  let active = 0, peak = 0;
  const fetcher = async (url) => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setImmediate(resolve));
    active--;
    const id = url.split("/").at(-1);
    requests.push(id);
    if (id === "1") return new Response(null, { status: 404 });
    if (id === "2") throw new DOMException("timeout", "TimeoutError");
    if (id === "3") return response(post(id, { author: { screen_name: "other" }, url: postUrl(id, "other") }));
    if (id === "4") return Response.json({ code: 404, tweet: null });
    return response(post("9999"));
  };
  const input = { ...run, sourceList: [source("juya")], collector: () => rows, fetcher };
  const first = await collect(input);
  assert.deepEqual(requests, rows.map((row) => row.url.split("/").at(-1)));
  assert.equal(peak, run.cfg.x.body.maxConcurrent);
  assert.equal(first.failed, 0);
  assert.equal(run.store.get("source:juya").xBody.failed, rows.length);
  assert.equal(run.store.get("source:juya").status, "正常");
  assert.equal(digest(run.store, first.date, run.cfg, now).groups.hardcore.length, rows.length);
  for (const row of rows) {
    const saved = run.store.items().find((item) => item.url === row.url);
    const expected = publishedItem(row);
    assert.deepEqual([saved.url, saved.source, saved.sources, saved.content],
      [expected.url, expected.source, expected.sources, row.content]);
  }
  await collect({ ...input, now: later });
  assert.equal(requests.length, rows.length);
  assert.equal(run.store.get("source:juya").xBody.cacheHits, rows.length);
});

test("XB-06 FX times never replace existing publication evidence or revive old clues", async (t) => {
  const run = setup(t);
  const old = "2026-11-15T00:00:00Z";
  const fresh = clue("1"), stale = clue("2", "juya", old);
  const requested = [];
  const result = await collect({ ...run, sourceList: [source("juya")], collector: () => [fresh, stale],
    fetcher: async (url) => {
      const id = url.split("/").at(-1);
      requested.push(id);
      return response(post(id, { created_at: id === "1" ? old : now }));
    } });
  assert.deepEqual(requested, ["1"]);
  assert.equal(result.collected, 1);
  assert.deepEqual(run.store.items().map(({ publishedAt, content }) => [publishedAt, content]), [[now, "Original post 1"]]);
  assert.equal(run.store.get("freshness:juya").seen[fresh.url].publishedAt, now);
  assert.equal(run.store.get("freshness:juya").seen[stale.url].publishedAt, old);
});

for (const scenario of ["changed discovery channel", "tracking query"]) {
  test(`XB-R01 recovers and rescores the same post once with ${scenario}`, async (t) => {
    const run = setup(t);
    const original = clue("12345");
    const next = scenario === "changed discovery channel"
      ? clue("12345", "ainews") : clue("12345", "juya", now, `${original.url}?s=20`);
    const full = "Original post 12345";
    let requests = 0;
    const fetcher = async () => ++requests === 1 ? new Response(null, { status: 404 }) : response(post("12345"));
    const scorer = async (item, { phase }) => {
      if (phase === "score") run.scored.push(item.content);
      return { score: item.content === full ? 9 : 2, reason: "核验原文", summary: "资讯摘要" };
    };
    const collectAt = (now, row) => {
      const section = row.source === "juya" ? { juyaSection: "https://daily.juya.uk/issues/replay#1" }
        : { ainewsSection: "https://latent.space/p/replay#point-one" };
      const scoped = { ...row, sources: row.sources.map((entry) => ({ ...entry, ...section })) };
      return collect({ ...run, now, sourceList: [source(row.source)], collector: () => [scoped], fetcher, scorer });
    };
    await collectAt(now, original);
    const [initial] = run.store.items();
    assert.equal(initial.content, "");
    assert.equal(initial.score, 2);
    for (const timestamp of [later, "2026-11-19T05:30:00Z"]) await collectAt(timestamp, original);
    assert.equal(requests, 1);
    await collectAt("2026-11-19T06:00:00Z", next);
    assert.equal(run.store.get(`source:${next.source}`).xBody.succeeded, 1);
    assert.deepEqual(run.store.items().map(({ id, source, url, content, score }) => [id, source, url, content, score]),
      [[initial.id, initial.source, initial.url, full, 9]]);
    assert.deepEqual(run.store.items()[0].sources.filter(({ representative }) => representative),
      initial.sources.filter(({ representative }) => representative));
    await collectAt("2026-11-19T06:30:00Z", next);
    assert.equal(requests, 2);
    assert.deepEqual(run.scored, [original.scoreContext, full]);
  });
}

for (const [scenario, id, handle] of [["different post ID", "67890", "tester"], ["incompatible author", "12345", "other"]]) {
  test(`XB-R01 does not copy an FX body through shared evidence with ${scenario}`, async (t) => {
    const run = setup(t);
    const original = clue("12345");
    const next = { ...clue(id, "juya", now, postUrl(id, handle)), title: original.title };
    next.sources.push({ id: "juya", url: original.url });
    const input = { ...run, sourceList: [source("juya")],
      scorer: async (item, context) => ({ ...await run.scorer(item, context), score: 2 }) };
    await collect({ ...input, collector: () => [original], fetcher: async () => new Response(null, { status: 404 }) });
    const [initial] = run.store.items();
    await collect({ ...input, now: "2026-11-19T06:00:00Z", collector: () => [next],
      fetcher: async () => response(post(id, { url: next.url, author: { screen_name: handle } })) });
    assert.equal(run.store.get("source:juya").xBody.succeeded, 1);
    assert.deepEqual(run.store.items().map(({ id, url, content, score }) => [id, url, content, score]),
      [[initial.id, initial.url, "", 2]]);
    assert.equal(run.scored.length, 1);
  });
}

test("XB-R01 does not write back, rescore or resend an acknowledged post", async (t) => {
  const run = setup(t);
  const original = clue("12345");
  await collect({ ...run, sourceList: [source("juya")], collector: () => [original],
    fetcher: async () => new Response(null, { status: 404 }) });
  const [selected] = digest(run.store, dateAt(now), run.cfg, now).groups.hardcore;
  ack(run.store, selected.id, now);
  const next = clue("12345", "ainews", now, `${original.url}?s=20`);
  const recovered = "2026-11-19T06:00:00Z";
  await collect({ ...run, now: recovered, sourceList: [source("ainews")], collector: () => [next],
    fetcher: async () => response(post("12345")) });
  assert.equal(run.store.get("source:ainews").xBody.succeeded, 1);
  assert.deepEqual(run.store.items().map(({ id, content, pushedAt }) => [id, content, pushedAt]), [[selected.id, "", now]]);
  assert.equal(run.scored.length, 1);
  assert.deepEqual(alerts(run.store, run.cfg, recovered).alerts.filter(({ type }) => type === "event"), []);
});

test("XB-R01 production FX supplementation caps concurrency at two", () => {
  assert.equal(config.x.body.maxConcurrent, 2);
});

test("XB-R02 author mismatch retries after six hours without evicting another author's success", async (t) => {
  const run = setup(t);
  const expected = clue("12345"), other = clue("12345", "juya", now, postUrl("12345", "other"));
  const original = "Verified body from other";
  let requests = 0;
  const fetcher = async () => ++requests === 1
    ? response(post("12345", { url: other.url, author: { screen_name: "other" }, text: original }))
    : response(post("12345"));
  const collectAt = async (now, row) => {
    await collect({ ...run, now, sourceList: [source("juya")], collector: () => [row], fetcher,
      scorer: async (item, context) => ({ ...await run.scorer(item, context), score: 2 }) });
    return run.store.get("source:juya").xBody;
  };
  assert.equal((await collectAt(now, expected)).failed, 1);
  assert.equal((await collectAt(later, other)).succeeded, 1);
  assert.equal((await collectAt("2026-11-19T05:30:00Z", expected)).failed, 1);
  assert.equal(requests, 1);
  const recovered = await collectAt("2026-11-19T06:00:00Z", expected);
  assert.deepEqual([recovered.requested, recovered.succeeded], [1, 1]);
  const retained = await collectAt("2026-11-19T06:30:00Z", other);
  assert.deepEqual([retained.requested, retained.cacheHits, retained.succeeded], [0, 1, 1]);
  assert.equal(requests, 2);
  assert.equal(run.store.items()[0].content, "Original post 12345");
});

test("XB-07 list post and enriched clue keep the same single event representative", async (t) => {
  const original = setup(t), enriched = setup(t);
  original.cfg.x.body.enabled = false;
  const lead = clue("12345", "juya", now, postUrl("12345") + "?s=20");
  const listed = { source: "x-grok-builders", direction: "hardcore", official: true, heat: { likes: 100 },
    title: "List item title", url: postUrl("12345"), content: "List item body", publishedAt: now, metricsFetchedAt: now };
  let requests = 0;
  for (const run of [original, enriched]) {
    const result = await collect({ ...run, sourceList: [source("juya"), source("x-grok-builders")],
      collector: (definition) => definition.id === "juya" ? [lead] : [listed],
      fetcher: async () => { requests++; return response(post("12345")); } });
    assert.equal(result.merged, 1);
    assert.equal(digest(run.store, result.date, run.cfg, now).groups.hardcore.length, 1);
  }
  assert.equal(requests, 1);
  assert.deepEqual(enriched.store.items(), original.store.items());
  assert.ok(enriched.store.items()[0].sources.some((entry) => entry.id === "juya" && entry.discovery));
});

test("XB-08 local digest reads enriched content under its persisted item ID", async (t) => {
  const run = setup(t);
  const timestamp = new Date().toISOString();
  const result = await collect({ ...run, now: timestamp, sourceList: [source("juya")],
    collector: () => [clue("12345", "juya", timestamp)], fetcher: async () => response(post("12345")) });
  const [item] = digest(run.store, result.date, run.cfg, timestamp).groups.hardcore;
  assert.equal(item.id, run.store.items()[0].id);
  assert.equal(item.content, "Original post 12345");
  assert.deepEqual(alerts(run.store, run.cfg, timestamp).alerts, []);
});

test("XB-09 follow-builders supplements the original article and quoted note without changing feed placement", async (t) => {
  const run = setup(t);
  const builder = source("x-builders");
  const feed = { generatedAt: now, x: [{ tweets: [
    { id: "12345", text: "Incomplete quote commentary, kept for the existing eligibility check. https://t.co/link",
      createdAt: now, url: postUrl("12345"), likes: 100, retweets: 2, replies: 1, isQuote: true, quotedTweetId: "67890" },
    { id: "12346", text: "Article link https://t.co/article", createdAt: now, url: postUrl("12346"),
      likes: 100, retweets: 2, replies: 1, isQuote: false },
  ] }] };
  await collect({ ...run, sourceList: [builder], collector: defaultCollector,
    fetcher: async (url) => url === builder.url ? Response.json(feed) : url.endsWith("/12345")
      ? response(post("12345", { quote: post("67890", { text: "Full quoted note" }) }))
      : response(post("12346", { article: article("Full article title", "Full article block") })) });
  const byUrl = new Map(run.scored.map((item) => [item.url, item]));
  assert.match(byUrl.get(postUrl("12345")).content, /Full quoted note/);
  assert.equal(byUrl.get(postUrl("12345")).xPostEvidence[0].quotedId, "67890");
  assert.match(byUrl.get(postUrl("12346")).content, /Full article title[\s\S]*Full article block/);
  assert.equal(byUrl.get(postUrl("12346")).title, feed.x[0].tweets[1].text);
  assert.equal(byUrl.get(postUrl("12346")).source, "x");
  assert.ok(byUrl.get(postUrl("12346")).sources.some((entry) => entry.id === builder.id && entry.discovery));
});
