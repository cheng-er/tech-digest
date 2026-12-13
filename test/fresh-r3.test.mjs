import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { config, dateAt } from "../src/config.mjs";
import { itemId, sameEvent } from "../src/normalize.mjs";
import { ack, alerts, collect, digest } from "../src/pipeline.mjs";
import { Store } from "../src/store.mjs";
import historicalSources from "./fixtures/historical-sources.json" with { type: "json" };
import { publicCollect } from "../src/collectors/shared.mjs";

const google = historicalSources["google-blog"];
const deepmind = historicalSources["deepmind"];
const juya = historicalSources["juya"];
const announcement = "https://blog.google/innovation-and-ai/models-and-research/gemini-models/introducing-gemini-4-neon";
const secondary = "https://deepmind.google/blog/introducing-gemini-4-neon";
const modelCard = "https://storage.googleapis.com/deepmind-media/Model-Cards/Gemini-4-Neon-Model-Card.pdf";
const november = "2026-11-19T03:00:00.000Z";
const realPublication = "2026-11-18T21:35:43.000Z";
const realEdition = "2026-11-19T00:39:58.000Z";

function fixture(t, score = () => 9) {
  const dir = mkdtempSync(path.join(tmpdir(), "news-fresh-r3-"));
  const store = new Store(dir), scored = [];
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const scorer = async (i, { phase }) => {
    if (phase === "score") scored.push(i.url);
    return { score: score(i), reason: "核验原文", summary: "新闻摘要" };
  };
  return { dir, store, scored, scorer };
}

const officialItem = (source, url, title, publishedAt) => ({
  source: source.id, direction: source.direction, official: true, title, url, publishedAt, heat: {}, content: "",
});

const issue = (when, ...links) => `<rss><channel><item><link>https://daily.juya.uk/issues/${when.slice(0,10)}/</link>` +
  `<pubDate>${when}</pubDate><content:encoded><![CDATA[<h3>Google 发布 Gemini 4 Neon <code>#1</code></h3>` +
  "<p>相关链接：</p><ul>" + links.map((url) => `<li><a href="${url}">原址</a></li>`).join("") +
  "</ul>]]></content:encoded></item></channel></rss>";

test("NF-08 historical 9/10 alerts reconcile to one representative and either ID can be acknowledged", async (t) => {
  const control = "https://blog.google/products/another-release";
  const { store, scorer } = fixture(t, (i) => i.url === announcement ? 10 : i.url === modelCard ? 9 : 8);
  const now = november, day = dateAt(now);
  const high = itemId(announcement), low = itemId(modelCard), ordinary = itemId(control);
  assert.ok(low < high);

  await collect({ store, scorer, now, prepare: true, sourceList: [google], collector: () => [
    officialItem(google, announcement, "Google announces Gemini 4 Neon", now),
    officialItem(google, modelCard, "Technical model card", now),
    officialItem(google, control, "Separate report for the digest", now),
  ] });
  assert.deepEqual(alerts(store).alerts, []);
  for (const item of store.items().filter(({ score }) => score >= 9))
    store.addAlert({ id: item.id, type: "event", item }, day);

  function checkDelivery(expected) {
    const pending = alerts(store).alerts;
    const daily = digest(store, day);
    assert.deepEqual(pending.map((a) => [a.id, a.item.id]), expected.map((id) => [id, id]));
    assert.deepEqual(new Set(daily.groups.hardcore.map((i) => i.id)), new Set([...expected, ordinary]));
  }

  checkDelivery([low, high]);
  await collect({ store, scorer, now, prepare: true, sourceList: [juya], collector: publicCollect,
    fetcher: async () => new Response(issue(now, announcement, modelCard)) });
  checkDelivery([high]);
  ack(store, low, now);
  checkDelivery([]);
});

test("NF-09 same-slug Google sister publications and the Juya edition yield one pending event", async (t) => {
  const { store, scorer } = fixture(t);
  const item = officialItem(deepmind, secondary, "Introducing Gemini 4 Neon", realPublication);
  const blog = officialItem(google, announcement, "Meet the frontier reasoning model", realEdition);
  await collect({ store, scorer, now: november, prepare: true, sourceList: [deepmind, google],
    collector: (s) => [s === deepmind ? item : blog] });
  assert.equal(store.items().length, 1);
  await collect({ store, scorer, now: november, sourceList: [juya], collector: publicCollect,
    fetcher: async () => new Response(issue(realEdition, announcement, modelCard)) });
  assert.equal(store.items().length, 1);
  assert.equal(digest(store, dateAt(november)).groups.hardcore.length, 1);
  assert.equal(alerts(store).alerts.length, 0);
  assert.ok(store.items()[0].sources.some((s) => s.url === announcement));
});

test("NF-09 an acknowledged DeepMind release stays sent when Juya links to the sister site", async (t) => {
  const { store, scorer, scored } = fixture(t);
  await collect({ store, scorer, now: november, sourceList: [deepmind],
    collector: () => [officialItem(deepmind, secondary, "Introducing Gemini 4 Neon", realPublication)] });
  const [sent] = store.items();
  ack(store, sent.id, november);
  await collect({ store, scorer, now: november, sourceList: [juya], collector: publicCollect,
    fetcher: async () => new Response(issue(realEdition, announcement, modelCard)) });
  const [current] = store.items();
  assert.equal(store.items().length, 1);
  assert.equal(current.id, sent.id);
  assert.equal(current.pushedAt, november);
  assert.ok(current.sources.some((s) => s.url === announcement) && current.sources.some((s) => s.discovery));
  assert.deepEqual(scored, [secondary]);
  assert.deepEqual(digest(store, dateAt(november)).groups.hardcore, []);
  assert.deepEqual(alerts(store).alerts, []);
});

test("NF-09 sibling slug comparison rejects different slugs, groups, short slugs and expired publication gaps", () => {
  const left = officialItem(deepmind, secondary, "Official research introduction", realPublication);
  const right = officialItem(google, announcement, "产品团队完整发布内容", realEdition);
  const candidate = (a, b, cfg = config) => sameEvent({ ...left, ...a }, { ...right, ...b }, cfg);
  assert.equal(candidate({}, { url: announcement + "-for-cyber" }), false);
  const siblingGroups = structuredClone(config);
  siblingGroups.officialSisterSites ??= { domainGroups: [] };
  siblingGroups.officialSisterSites.domainGroups.push(["openai.com", "help.openai.com"]);
  assert.equal(candidate({}, { url: "https://openai.com/news/introducing-gemini-4-neon" }, siblingGroups), false);
  assert.equal(candidate({ url: "https://deepmind.google/blog/gemini-4" },
    { url: "https://blog.google/ai/gemini-4" }), false);
  assert.equal(candidate({}, { url: "https://deepmind.google/other/introducing-gemini-4-neon" }), false);
  const boundary = Date.parse(realPublication) + 72 * 3600000;
  assert.equal(candidate({}, { publishedAt: new Date(boundary + 1).toISOString() }), false);
  assert.equal(candidate({}, { publishedAt: null }), false);
  assert.equal(candidate({}, {
    url: "https://developers.googleblog.com/en/introducing-gemini-4-neon?ref=dev",
    publishedAt: new Date(boundary).toISOString(),
  }), true);
});
