import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { config, dateAt, sources } from "../src/config.mjs";
import { itemId, normalizeUrl } from "../src/normalize.mjs";
import { ack, alerts, collect, defaultCollector, digest } from "../src/pipeline.mjs";
import { Store } from "../src/store.mjs";
import historicalSources from "./fixtures/historical-sources.json" with { type: "json" };
import { publicCollect } from "../src/collectors/shared.mjs";

const juya = historicalSources.juya;
const builders = sources.find((s) => s.id === "x-builders");
const engineering = sources.find((s) => s.id === "anthropic-engineering");
const nov19 = "2026-11-19T03:00:00Z";
const day19 = dateAt(nov19);
const chatgpt = "https://help.openai.com/en/articles/6825453-chatgpt-release-notes";
const antigravity = "https://antigravity.google/docs/models";
const neon = "https://blog.google/innovation-and-ai/models-and-research/gemini-models/introducing-gemini-4-neon";
const modelCard = "https://storage.googleapis.com/deepmind-media/Model-Cards/Gemini-4-Neon-Model-Card.pdf";
const issue = (publishedAt, title, links, ordinal = 1) =>
  `<rss><channel><item><link>https://daily.juya.uk/issues/${publishedAt.slice(0,10)}/</link>` +
  `<pubDate>${publishedAt}</pubDate><content:encoded><![CDATA[<h3>${title} <code>#${ordinal}</code></h3>` +
  '<p>相关链接：</p><ul>' + links.map((url) => `<li><a href="${url}">原址</a></li>`).join("") +
  "</ul>]]></content:encoded></item></channel></rss>";

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "news-fresh-r1-"));
  const store = new Store(dir), cfg = structuredClone(config), scored = [];
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const scorer = async (i, { phase }) => {
    if (phase === "score") scored.push(i.title);
    return { score: 9, reason: "证据充分", summary: "经过评分的摘要" };
  };
  const run = (s, fetcher, now = nov19) => collect({ store, cfg, sourceList: [s], fetcher, now, scorer, prepare: true,
    collector: (source, ctx) => source === juya ? publicCollect(source, ctx) : defaultCollector(source, ctx) });
  const ingest = (publication, title, links, ordinal) => run(juya, () => new Response(issue(publication, title, links, ordinal)),
    new Date(Date.parse(publication) + 3600000).toISOString());
  return { dir, store, cfg, run, ingest, scored };
}

test("NF-01 ChatGPT and Antigravity rolling pages retain two events and merge ref variants", async (t) => {
  const cases = [
    [chatgpt, "2026-11-11T02:05:17Z", "OpenAI 宣布将停用 ChatGPT 两版旧语音",
      "ChatGPT 语音实时转文字，移除 10 分钟录音上限"],
    [antigravity, "2026-11-14T00:29:10Z", "Antigravity 为 Pro 用户开放 Orchestrator",
      "Antigravity Pro 免费试用仅剩 3.8 Flash"],
  ];
  for (const [url, date, oldTitle, newTitle] of cases) {
    const { store, ingest, scored } = fixture(t);
    await ingest(date, oldTitle, [url]);
    const [old] = store.items();
    ack(store, old.id, date);
    await ingest("2026-11-19T00:39:58Z", newTitle, [url]);
    await ingest("2026-11-19T00:39:58Z", newTitle, [url + "?ref=juya"]);
    const found = store.items();
    assert.deepEqual(found.map((i) => i.title).sort(), [oldTitle, newTitle].sort());
    assert.equal(found.find((i) => i.title === oldTitle).pushedAt, date);
    assert.equal(found.find((i) => i.title === newTitle).pushedAt ?? null, null);
    assert.ok(found.every((i) => i.url === url));
    assert.deepEqual(scored, [oldTitle, newTitle]);
  }
});

function scoredItem(url, title, now = nov19) {
  return {
    id: itemId(url), title, url, source: "google-blog", direction: "hardcore", official: true,
    publishedAt: now, firstSeen: now, lastSeen: now, date: dateAt(now),
    score: 9, reason: "证据充分", summary: "已评分的摘要", status: "已评分",
    heat: {}, suspicious: [], sources: [{ id: "google-blog", url }],
  };
}

test("NF-02 acknowledged history suppresses every pending alias in either insertion order", async (t) => {
  for (const reversed of [false, true]) {
    const { store, ingest, scored } = fixture(t);
    const pending = scoredItem(neon, "Original product announcement", "2026-11-19T00:30:00Z");
    const sent = scoredItem(modelCard, "Product team first look", "2026-11-19T00:30:00Z");
    for (const row of reversed ? [sent, pending] : [pending, sent]) store.save(row);
    store.addAlert({ id: pending.id, type: "event", item: pending }, day19);
    const pushedAt = "2026-11-19T01:00:00Z";
    ack(store, sent.id, pushedAt);
    assert.equal(alerts(store).alerts.length, 1);
    await ingest("2026-11-19T00:39:58Z", "Google 发布 Gemini 4 Neon", [neon, modelCard]);
    assert.equal(store.items().length, 2);
    assert.equal(store.items().find((i) => i.id === pending.id).pushedAt, pushedAt);
    assert.equal(digest(store, day19).groups.hardcore.length, 0);
    assert.deepEqual(alerts(store).alerts, []);
    assert.deepEqual(scored, []);
    for (const row of store.items()) assert.ok(row.sources.some((s) => s.url === neon) &&
      row.sources.some((s) => s.url === modelCard) && row.sources.some((s) => s.discovery));
  }
});

test("NF-03 digest retains normalized publishers for discovery items", async (t) => {
  const { store, ingest, run } = fixture(t);
  await ingest("2026-11-19T00:39:58Z", "ChatGPT 语音实时转文字", [chatgpt], 7);
  await ingest("2026-11-19T00:39:58Z", "Antigravity Pro 免费试用仅剩 3.8 Flash", [antigravity], 4);
  const postUrl = "https://x.com/thsottiaux/status/2123113107048501273";
  const postText = "How is 6.2 Sol treating you today?";
  await run(builders, () => Response.json({ generatedAt: nov19, x: [{ tweets: [{
    id: "2123113107048501273", url: postUrl, createdAt: nov19, text: postText,
    likes: 100, retweets: 1, replies: 1, isQuote: false,
  }] }] }));
  const result = digest(store, day19, config, nov19);
  assert.deepEqual(new Map(result.groups.hardcore.map((i) => [i.url, i.source])),
    new Map([[chatgpt, "help.openai.com"], [antigravity, "antigravity.google"], [postUrl, "x"]]));
  for (const row of result.groups.hardcore) {
    assert.ok(row.sources.some((s) => ["juya", "x-builders"].includes(s.id) && s.discovery));
    assert.ok(row.sources.every((s) => !["juya", "x-builders"].includes(s.id) || s.discovery));
    assert.equal(store.items().find((i) => i.id === row.id).source, row.source);
  }
  assert.equal(digest(store, day19, config, "2026-11-20T03:01:00Z").groups.hardcore
    .some((i) => i.url === postUrl), false);
});

function cli(dir, now, ...args) {
  return JSON.parse(execFileSync(process.execPath, ["--import", "./test/fixtures/frozen-clock.mjs",
    "bin/news.mjs", ...args, "--json"], {
    cwd: new URL("../", import.meta.url), encoding: "utf8",
    env: { ...process.env, NEWS_TEST_NOW: now,
      TECH_DIGEST_STATE: dir, TECH_DIGEST_PUBLIC_ONLY: "1", NEWS_HOME_TIMEZONE: config.timezone },
  }));
}

test("NF-04 dated digest and alerts CLI use the live clock at and after the expiry boundary", (t) => {
  const { dir, store } = fixture(t);
  const expiry = "2026-11-19T03:00:00.000Z";
  const after = "2026-11-19T03:00:00.001Z";
  const old = "2026-11-16T03:00:00.000Z";
  const lastSeen = "2026-11-19T02:55:00.000Z";
  const url = "https://simonwillison.net/expiring";
  const row = { ...scoredItem(url, "A release near expiry", old), source: "simonw",
    sources: [{ id: "simonw", url }], lastSeen, date: day19 };
  store.save(row);
  store.set("lastCollect", { at: lastSeen, date: day19 });
  store.addAlert({ id: row.id, type: "event", item: row }, day19);
  assert.equal(cli(dir, expiry, "digest", "--date", day19).groups.hardcore.length, 1);
  assert.equal(cli(dir, expiry, "alerts").alerts.length, 1);
  assert.deepEqual([
    cli(dir, after, "digest", "--date", day19).groups.hardcore.length,
    cli(dir, after, "alerts").alerts.length,
  ], [0, 0]);
  assert.equal(cli(dir, "2026-11-20T03:00:00Z", "digest", "--date", day19).groups.hardcore.length, 1);
});

test("NF-05 a transient article-page failure retries on schedule and qualifies a baseline article", async (t) => {
  const { store, cfg, run, scored } = fixture(t);
  const url = normalizeUrl(new URL("/research/recent-release", engineering.url).href);
  const undated = normalizeUrl(new URL("/research/undated-release", engineering.url).href);
  let dateRequests = 0, undatedRequests = 0;
  const page = (body, status = 200) =>
    new Response(body, { status, headers: { "Content-Type": "text/html" } });
  const fetcher = (address) => {
    if (address === engineering.url) return page(`<a href="${url}">A first-party launch</a><a href="${undated}">Another first-party page</a>`);
    if (address === undated) {
      undatedRequests++;
      return page("<article>No publication date</article>");
    }
    if (++dateRequests === 1) return page("", 503);
    return page('<meta property="article:published_time" content="2026-11-19T02:55:00Z">');
  };
  cfg.html.articleRetryDelaysMinutes = [30, 60];
  assert.equal((await run(engineering, fetcher, nov19)).collected, 0);
  assert.equal((await run(engineering, fetcher, "2026-11-19T03:29:00Z")).collected, 0);
  assert.equal(dateRequests, 1);
  const result = await run(engineering, fetcher, "2026-11-19T03:30:00Z");
  assert.equal(result.collected, 1);
  assert.equal(result.failed, 0);
  assert.equal(dateRequests, 2);
  assert.equal(undatedRequests, 1);
  assert.equal(store.items()[0].publishedAt, "2026-11-19T02:55:00.000Z");
  assert.deepEqual(scored, ["A first-party launch"]);
});
