import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { collectedItem } from "../src/attribution.mjs";
import { config, dateAt, sources } from "../src/config.mjs";
import { itemId, mergeItems, sameEvent } from "../src/normalize.mjs";
import { ack, alerts, collect, digest } from "../src/pipeline.mjs";
import { Store } from "../src/store.mjs";
import { formatFxPost } from "../src/x-body.mjs";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/x-event.json", import.meta.url), "utf8"));
const now = "2026-11-19T23:58:15.064Z";
const genie = "https://ai.studio/genie";
const source = (id) => sources.find((entry) => entry.id === id);

function post(id, text, extra = {}) {
  return { id, url: `https://x.com/tester/status/${id}`, text, created_at: now,
    author: { screen_name: "tester" }, likes: 400, retweets: 20, replies: 5, ...extra };
}

function item(tweet, sourceId = "x-grok-discover") {
  return { ...formatFxPost(tweet), source: sourceId, direction: "hardcore",
    url: tweet.url, official: sourceId === "x-grok-builders", publishedAt: new Date(tweet.created_at).toISOString(),
    heat: { likes: tweet.likes, reposts: tweet.retweets, replies: tweet.replies }, metricsFetchedAt: now };
}

function setup(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "news-x-event-"));
  const store = new Store(dir);
  const cfg = structuredClone(config);
  const scored = [];
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const scorer = async (entry, { phase }) => {
    if (phase === "score") scored.push(entry.url);
    return { score: 9, summary: "已核实原帖", reason: "发布原文" };
  };
  const run = (rows, at = now, options = {}) => collect({ store, cfg, now: at, scorer, prepare: true,
    sourceList: [...new Set(rows.map((row) => row.source))].map(source),
    collector: (definition) => rows.filter((row) => row.source === definition.id),
    fetcher: async (url) => assert.fail(`Unexpected live request: ${url}`), ...options });
  return { dir, store, cfg, run, scored };
}

test("XD-01 Marin Mochi 原帖、引用帖只出一个代表，共引同一帖也合并", async (t) => {
  const { run, store, cfg } = setup(t);
  const [tweet, quote] = fixture.tweets;
  const [original, commentary] = [item(tweet), item(quote)];
  const at = "2026-11-19T20:00:00Z";
  const { date } = await run([original, commentary], at);
  assert.deepEqual(digest(store, date, cfg, at).groups.hardcore.map(({ url }) => url), [original.url]);
  assert.equal(sameEvent(commentary, item(post("67890", "Checkpoint architecture analysis", { quote: tweet })), cfg), true);
  assert.equal(commentary.xPostEvidence[0].quotedId, tweet.id);
  assert.equal(commentary.xPostEvidence[0].externalLinks, undefined);
});

test("XD-02 方案变更：Genie 4 两帖共享外链仍各自投递", async (t) => {
  const { run, store, cfg } = setup(t);
  const [a, b] = fixture.tweets.slice(2);
  const aItem = item({ ...a, text: a.text.replace(genie, "") }, "x-grok-builders");
  const bItem = item(b, "x-grok-builders");
  const { date } = await run([aItem, bItem]);
  const urls = [aItem.url, bItem.url].sort();
  assert.deepEqual(digest(store, date, cfg, now).groups.hardcore.map(({ url }) => url).sort(), urls);
  assert.deepEqual(alerts(store, cfg, now).alerts, []);
  assert.deepEqual(aItem.xPostEvidence[0].externalLinks, [genie]);
  assert.deepEqual(item(a, "x-grok-builders").xPostEvidence[0].externalLinks, [genie]);
  assert.deepEqual(bItem.xPostEvidence[0].externalLinks, [genie]);
  assert.equal(sameEvent(aItem, { ...bItem, url: "https://deepmind.google/blog/genie-4-is-now-available" }, cfg), false);
  cfg.x.eventDedup.enabled = false;
  assert.equal(sameEvent(aItem, bItem, cfg), false);
});

test("XD-03 方案变更：共享具体路径或通用入口均各自保留", () => {
  const pair = (url) => [item(post("12345", `First announcement (${url})`)),
    item(post("12346", `Another subject ${url}`))];
  const shared = ["https://www.ai.studio/?utm_source=foo", "https://github.com/open-athena",
    "https://huggingface.co/open-athena", "https://x.com/tester", "https://twitter.com/tester",
    "https://youtube.com/feed/subscriptions", "https://linkedin.com/company/open-athena"];
  for (const url of shared) assert.equal(mergeItems(pair(url), config).length, 2, url);
  assert.equal(mergeItems(pair("https://github.com/open-athena/mochi"), config).length, 2);
  assert.equal(mergeItems(pair("https://youtube.com/watch?v=12345"), config).length, 2);
});

test("XD-04 方案变更：时窗内的引用匹配，只有共享外链时各自保留", () => {
  const a = post("12345", `API debut ${genie}`);
  const b = (publishedAt, extra = {}) => item(post("12346", "A different post", { created_at: publishedAt, ...extra }));
  const at = (hours) => new Date(Date.parse(now) + hours * 3600000).toISOString();
  const quoted = { quote: a };
  assert.equal(sameEvent(item(a), b(at(72.01), quoted), config), false);
  assert.equal(sameEvent(item(a), b(at(168), quoted), config), false);
  assert.equal(sameEvent(item(a), b(at(72), quoted), config), true);
  assert.equal(sameEvent(item(a), b(at(1), { text: `Try the world model ${genie}/?utm_source=x#new` }), config), false);
  const cfg = structuredClone(config);
  cfg.x.eventDedup.maxPublicationGapHours = 24;
  assert.equal(sameEvent(item(a), b(at(25), quoted), cfg), false);
  const missingFxDate = { ...item(a), ...formatFxPost({ ...a, created_at: null }) };
  assert.equal(missingFxDate.xPostEvidence[0].publishedAt, null);
  assert.equal(sameEvent(missingFxDate, b(at(1), { quote: a }), config), true);
  assert.equal(sameEvent({ ...missingFxDate, publishedAt: null }, b(at(1), { quote: a }), config), false);
});

test("XD-05 方案变更：同一外链各自投递，直接引用已推帖仍继承", async (t) => {
  const { run, store, cfg, scored } = setup(t);
  const quoted = { id: "67890" };
  const [a, b, c, direct] = [item(post("12345", `World model release ${genie}`, { quote: quoted }), "x-grok-builders"),
    item(post("12346", `The interactive demo is ready ${genie}`, { card: { url: `${genie}?utm_source=card` } }), "x-grok-builders"),
    item(post("12347", `Another demo walkthrough ${genie}`, { quote: quoted }), "x-grok-builders"),
    item(post("12348", "Feedback on the published world model", { quote: { id: "12345" } }), "x-grok-builders")];
  const { date } = await run([a]);
  const [before] = digest(store, date, cfg, now).groups.hardcore;
  ack(store, before.id, now);
  // Simulate a delivery snapshot already saved under the former link scheme.
  store.set(`x-delivery:${before.id}`, before.xPostEvidence[0]);
  const pending = { ...before, ...b, id: itemId(b.url), sources: [{ id: b.source, url: b.url }] };
  delete pending.pushedAt;
  store.save(pending);
  store.addAlert({ id: pending.id, type: "event", item: pending }, date);
  await run([b]);
  await run([c, direct]);
  const rows = store.items();
  const sent = rows.find(({ id }) => id === before.id);
  assert.equal(sent.pushedAt, now);
  assert.equal(sent.content, before.content);
  assert.deepEqual(sent.sources.map(({ url }) => url).sort(), [a.url, direct.url]);
  assert.equal(rows.find(({ id }) => id === pending.id).pushedAt, undefined);
  assert.equal(rows.find(({ url }) => url === c.url).pushedAt, undefined);
  const visible = [b.url, c.url];
  assert.deepEqual(digest(store, date, cfg, now).groups.hardcore.map(({ url }) => url).sort(), visible);
  assert.deepEqual(alerts(store, cfg, now).alerts.map(({ item }) => item.url), [b.url]);
  assert.deepEqual(scored, [a.url, c.url]);
});

test("XD-06 方案变更：t.co 照常展开记录，目标相同也各自投递", async (t) => {
  const { run, store, cfg } = setup(t);
  const short = "https://t.co/same";
  const candidate = (id, text, replacement, extra = {}) => item(post(id, `${text} ${short}`, {
    raw_text: { facets: [{ type: "url", original: short, replacement }] }, ...extra }), "x-grok-builders");
  const a = candidate("12345", "Release walkthrough", genie);
  const b = candidate("12346", "Interactive demo", genie + "?utm_source=test");
  const c = candidate("12347", "Different release", "https://ai.studio/other");
  const d = candidate("12348", "Unknown destination", undefined);
  assert.equal(sameEvent(a, c, config), false);
  assert.equal(sameEvent(a, d, config), false);
  assert.equal(sameEvent(a, b, config), false);
  assert.deepEqual(b.xPostEvidence[0].externalLinks, [genie]);
  assert.deepEqual(c.xPostEvidence[0].externalLinks, ["https://ai.studio/other"]);
  assert.equal(d.xPostEvidence, undefined);
  const article = candidate("12349", "X article with embedded link", undefined, { article: {
    content: { entityMap: [null, { value: { type: "LINK", data: { url: genie } } }] },
  } });
  assert.equal(sameEvent(a, article, config), false);
  assert.deepEqual(article.xPostEvidence[0].externalLinks, [genie]);
  const rows = [a, b, c, d, article];
  const { date } = await run(rows);
  const urls = rows.map(({ url }) => url).sort();
  assert.deepEqual(digest(store, date, cfg, now).groups.hardcore.map(({ url }) => url).sort(), urls);
  assert.deepEqual(alerts(store, cfg, now).alerts, []);
});

test("XD-07 v0.5.22 线上副本缺新字段时判重和代表指纹保持一致", () => {
  const rows = fixture.tweets.map((tweet) => item(tweet));
  const legacy = ({ xPostEvidence, ...entry }) => entry;
  const raw = rows.map(legacy);
  assert.equal(mergeItems(raw, config).length, 4);
  assert.equal(mergeItems(rows, config).length, 3);
  if (!process.env.NEWS_XDEDUP_REPLAY_STATE) return;
  const db = new DatabaseSync(path.join(process.env.NEWS_XDEDUP_REPLAY_STATE, "news.sqlite"), { readOnly: true });
  try {
    const candidates = db.prepare("SELECT data FROM items ORDER BY id").all().map(({ data }) => collectedItem(JSON.parse(data)));
    const matches = [];
    for (const [i, a] of candidates.entries()) {
      assert.equal(a.xPostEvidence, undefined);
      for (const b of candidates.slice(i + 1)) if (sameEvent(a, b, config)) matches.push([a.id, b.id]);
    }
    const hash = (x) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
    const representatives = mergeItems(candidates, config).map(({ id, url, source, direction }) => [id, url, source, direction]);
    assert.deepEqual({ n: candidates.length, pairs: matches.length, edgeHash: hash(matches),
      representativeHash: hash(representatives) }, fixture.known);
  } finally {
    db.close();
  }
});

test("XD-08 本地晚报保留引用合并证据且不生成提醒", async (t) => {
  const { run, store, cfg } = setup(t);
  const at = new Date().toISOString();
  const clue = (id, text) => {
    const tweet = post(id, text, { created_at: at });
    return { ...item(tweet, "x-builders"), content: "", sources: [
      { id: "x-builders", url: tweet.url }, { id: "x-builders", url: source("x-builders").url, discovery: true }], tweet };
  };
  const rows = [clue("12345", "Post announcing a release"), clue("12346", "Details from a developer")];
  const { date } = await run(rows.map(({ tweet, ...row }) => row), at, {
    fetcher: async (url) => {
      const { tweet } = rows.find(({ tweet }) => url.endsWith(`/status/${tweet.id}`));
      const quote = tweet.id === "12346" ? { id: "12345" } : undefined;
      return Response.json({ code: 200, tweet: { ...tweet, quote, card: { url: genie } } });
    },
  });
  const [selected] = digest(store, date, cfg, at).groups.hardcore;
  assert.equal(selected.xPostEvidence.length, 2);
  assert.deepEqual(alerts(store, cfg, at).alerts, []);
});

test("XD-R01 方案变更：通用入口和具体内容页均不据外链合并", async (t) => {
  const { run, store, cfg } = setup(t);
  const docs = "https://ai.google.dev/gemini-api/docs";
  const imageEditor = item(post("20301", `Imagen image editing launches ${docs}`), "x-grok-builders");
  const at = new Date(Date.parse(now) + 4 * 3600000).toISOString();
  const voices = item(post("20302", `Speech synthesis gets new voices ${docs}`, { created_at: at }), "x-grok-builders");
  await run([imageEditor]);
  ack(store, itemId(imageEditor.url), now);
  const { date } = await run([voices], at);
  assert.deepEqual(digest(store, date, cfg, at).groups.hardcore.map(({ url }) => url), [voices.url]);
  assert.deepEqual(alerts(store, cfg, at).alerts, []);
  assert.equal(store.items().find(({ url }) => url === voices.url).pushedAt, undefined);

  const pair = (url) => [item(post("20201", `New image editor announced ${url}`)),
    item(post("20202", `Quantization toolkit released ${url}`))];
  const legacyLinks = structuredClone(cfg);
  legacyLinks.x.eventDedup.linkEvidence = true;
  for (const url of ["https://elevenlabs.io/blog", "https://openai.com/index", "https://example.org/news",
    "https://example.org/changelog", "https://arxiv.org/list/cs.AI/recent", "https://platform.openai.com/docs/",
    "https://blog.google/technology/ai", "https://claude.com/product/overview"]) {
    assert.equal(mergeItems(pair(url), cfg).length, 2, url);
    assert.equal(mergeItems(pair(url), legacyLinks).length, 2, url);
  }
  for (const url of ["https://elevenlabs.io/blog/new-voices", "https://openai.com/index/image-editor",
    "https://arxiv.org/abs/2611.10001", "https://github.com/acme/tiny-speech", genie]) {
    assert.equal(mergeItems(pair(url), cfg).length, 2, url);
    assert.equal(mergeItems(pair(url), legacyLinks).length, 1, url);
  }
});

const atHour = (hour) => new Date(Date.parse(now) + hour * 3600000).toISOString();
const paperLink = "https://arxiv.org/abs/2611.10001";
const speechLink = "https://github.com/acme/tiny-speech";
const officialPost = (id, hour, text) => item(post(id, text, { created_at: atHour(hour) }), "x-grok-builders");
const paper = officialPost("10101", 0, `Robot grasping benchmark ${paperLink}`);
const weekly = officialPost("10102", 12, `Weekly highlights: robot manipulation and speech tooling ${paperLink} ${speechLink}`);
const speech = (hour) => officialPost("10103", hour, `Tiny Speech gains an offline decoder ${speechLink}`);

test("XD-R02 已推论文、待发语音解码器和两链接汇总帖按 A→C→B 采集时保持独立", async (t) => {
  const { run, store, cfg } = setup(t);
  await run([paper], atHour(0));
  ack(store, itemId(paper.url), atHour(0));
  await run([speech(13)], atHour(13));
  const { date } = await run([weekly], atHour(14));
  assert.equal(store.items().find(({ url }) => url === speech(13).url).pushedAt, undefined);
  assert.ok(digest(store, date, cfg, atHour(14)).groups.hardcore.some(({ url }) => url === speech(13).url));
  assert.deepEqual(alerts(store, cfg, atHour(14)).alerts, []);
});

test("XD-R02 直接引用待发事件的帖不会从另一已推外链事件传播确认", async (t) => {
  const { run, store, cfg } = setup(t);
  const decoder = speech(13);
  const quote = item(post("10107", `Decoder analysis with a reference to an earlier benchmark ${paperLink}`,
    { created_at: atHour(14), quote: { id: "10103" } }), "x-grok-builders");
  await run([paper], atHour(0));
  ack(store, itemId(paper.url), atHour(0));
  await run([decoder], atHour(13));
  const { date } = await run([quote], atHour(14));
  const pending = store.items().find(({ url }) => url === decoder.url);
  assert.equal(pending.pushedAt, undefined);
  assert.ok(pending.sources.some(({ url }) => url === quote.url));
  assert.equal(store.items().find(({ url }) => url === paper.url).pushedAt, atHour(0));
  assert.deepEqual(digest(store, date, cfg, atHour(14)).groups.hardcore.map(({ url }) => url), [decoder.url]);
  assert.deepEqual(alerts(store, cfg, atHour(14)).alerts, []);
});

test("XD-R02 方案变更：同链接各自保留，80 小时引用不能继承已推状态", async (t) => {
  const { run, store, cfg } = setup(t);
  const followup = officialPost("10102", 12, `Revisiting grasping metrics ${paperLink}`);
  const newResult = item(post("10103", `Fresh data on manipulation experiments ${paperLink}`, {
    created_at: atHour(80), quote: { id: "10101" },
  }), "x-grok-builders");
  const { date: originalDate } = await run([paper, followup], atHour(12));
  const urls = [paper.url, followup.url];
  assert.deepEqual(digest(store, originalDate, cfg, atHour(12)).groups.hardcore.map(({ url }) => url).sort(), urls);
  assert.deepEqual(alerts(store, cfg, atHour(12)).alerts, []);
  ack(store, itemId(paper.url), atHour(12));
  ack(store, itemId(followup.url), atHour(12));
  const { date } = await run([newResult], atHour(80));
  assert.deepEqual(digest(store, date, cfg, atHour(80)).groups.hardcore.map(({ url }) => url), [newResult.url]);
  assert.deepEqual(alerts(store, cfg, atHour(80)).alerts, []);
});

test("XD-R02 已有别名不能绕过所属事件的整组时间窗", async (t) => {
  const { run, store, cfg } = setup(t);
  cfg.x.eventDedup.linkEvidence = true;
  await run([paper], atHour(0));
  const [original] = store.items();
  const followup = officialPost("10102", 12, `Revisiting grasping metrics ${paperLink}`);
  const newResult = officialPost("10103", 80, `Fresh data on manipulation experiments ${paperLink}`);
  const representative = { ...original, ...followup, id: itemId(followup.url),
    sources: [{ id: followup.source, url: followup.url }] };
  store.save(representative);
  store.linkAliases(representative.id, [original]);
  ack(store, representative.id, atHour(12));
  store.set(`x-delivery:${representative.id}`, followup.xPostEvidence[0]);
  const { date } = await run([newResult], atHour(80));
  assert.deepEqual(digest(store, date, cfg, atHour(80)).groups.hardcore.map(({ url }) => url), [newResult.url]);
  assert.deepEqual(alerts(store, cfg, atHour(80)).alerts, []);
});

test("XD-R02 方案变更：默认关闭外链证据，引用不受外链数影响", () => {
  const text = `Weekly highlights ${paperLink} ${speechLink} https://elevenlabs.io/blog`;
  const roundup = officialPost("10104", 12, text);
  assert.equal(sameEvent(paper, roundup, config), false);
  const cfg = structuredClone(config);
  cfg.x.eventDedup.linkEvidence = true;
  assert.equal(sameEvent(paper, roundup, cfg), false);
  cfg.x.eventDedup.maxExternalLinksPerPost = 2;
  assert.equal(sameEvent(paper, roundup, cfg), true);
  const quote = item(post("10104", text, { created_at: atHour(12), quote: { id: "10101" } }), "x-grok-builders");
  assert.equal(sameEvent(paper, quote, config), true);
});

test("XD-R03 方案变更：共享外链时不同批序均保留三个事件", () => {
  const c = speech(16);
  const representatives = (rows) => mergeItems(rows, config).map(({ url }) => url).sort();
  const expected = [paper.url, weekly.url, c.url].sort();
  assert.deepEqual(representatives([paper, weekly, c]), expected);
  assert.deepEqual(representatives([paper, c, weekly]), expected);
  const second = officialPost("10105", 12, `Grasping metrics for new tasks ${paperLink}`);
  const third = officialPost("10106", 16, `Generalization measurements ${paperLink}`);
  assert.deepEqual(representatives([paper, second, third]), [paper.url, second.url, third.url]);
  assert.deepEqual(representatives([third, paper, second]), [paper.url, second.url, third.url]);
});

test("XD-R03 线上 OpenAI 研究数据引用链变更证据后重查，正反批序都留同一代表", () => {
  const rows = fixture.openaiQuotes.map((tweet) => item(tweet, "x-grok-builders"));
  const chronological = rows.toSorted((a, b) => a.publishedAt.localeCompare(b.publishedAt));
  const forward = mergeItems(rows, config);
  assert.equal(forward.length, 1);
  for (const order of [rows.toReversed(), chronological]) {
    assert.deepEqual(mergeItems(order, config).map(({ url }) => url), [forward[0].url]);
  }
  assert.deepEqual(forward[0].xPostEvidence.map(({ id }) => id).sort(), fixture.openaiQuotes.map(({ id }) => id).sort());
});

test("XD-R02 两链接汇总帖先到时，后到的语音解码器仍单独投递", async (t) => {
  const { run, store, cfg } = setup(t);
  await run([weekly], atHour(12));
  await run([paper], atHour(12.5));
  const paperEvent = store.items().find((row) => row.sources.some(({ url }) => url === paper.url));
  assert.ok(paperEvent);
  ack(store, paperEvent.id, atHour(12.5));
  const { date } = await run([speech(13)], atHour(13));
  assert.ok(digest(store, date, cfg, atHour(13)).groups.hardcore.some(({ url }) => url === speech(13).url));
  assert.deepEqual(alerts(store, cfg, atHour(13)).alerts, []);
});

test("XD-R02 已继承的帖改链后仍不能传播已推状态，共引也独立投递", async (t) => {
  const { run, store, cfg } = setup(t);
  const quote = { id: "10109" };
  const original = { ...paper, ...formatFxPost(post("10101", `Robot grasping benchmark ${paperLink}`, { quote })) };
  await run([original]);
  const [sent] = store.items();
  ack(store, sent.id, atHour(0));
  const followup = (link) => item(post("10102", `Follow-up verification ${link}`, {
    created_at: atHour(12), quote: { id: "10101" },
  }), "x-grok-builders");
  const attached = followup(paperLink);
  const pending = { ...sent, ...attached, id: itemId(attached.url), sources: [{ id: attached.source, url: attached.url }] };
  store.save(pending);
  await run([attached], atHour(12));
  assert.equal(store.items().find(({ id }) => id === pending.id).pushedAt, atHour(0));
  await run([followup(speechLink)], atHour(12.5));
  const decoder = speech(13);
  const coquote = item(post("10110", "Independent notes mention the same thread", { created_at: atHour(13), quote }), "x-grok-builders");
  const { date } = await run([decoder, coquote], atHour(13));
  const visible = [decoder.url, coquote.url].sort();
  assert.deepEqual(digest(store, date, cfg, atHour(13)).groups.hardcore.map(({ url }) => url).sort(), visible);
  assert.deepEqual(alerts(store, cfg, atHour(13)).alerts, []);
});

test("XD-R02 同批双链接汇总保持独立，直接引用已推论文的帖仍继承", async (t) => {
  const { run, store, cfg } = setup(t);
  await run([paper], atHour(0));
  const [sent] = store.items();
  ack(store, sent.id, atHour(0));
  const similar = item(post("10111", "Follow-up quoting the published benchmark", { created_at: atHour(13), quote: { id: "10101" } }), "x-grok-builders");
  const { date } = await run([weekly, speech(13), similar], atHour(13));
  const visible = [weekly.url, speech(13).url].sort();
  assert.deepEqual(digest(store, date, cfg, atHour(13)).groups.hardcore.map(({ url }) => url).sort(), visible);
  assert.deepEqual(alerts(store, cfg, atHour(13)).alerts, []);
  const updated = store.items().find(({ id }) => id === sent.id);
  assert.ok(!updated.sources.some(({ url }) => url === weekly.url));
  assert.ok(updated.sources.some(({ url }) => url === similar.url));
});

test("XD-R02 独立发送的双链接帖只让直接引用的后续帖继承", async (t) => {
  const { run, store, cfg } = setup(t);
  await run([weekly], atHour(12));
  ack(store, itemId(weekly.url), atHour(12));
  const note = item(post("10112", "Commentary quoting the delivered weekly highlights",
    { created_at: atHour(13), quote: { id: "10102" } }), "x-grok-builders");
  const { date } = await run([speech(13), note], atHour(13));
  assert.deepEqual(digest(store, date, cfg, atHour(13)).groups.hardcore.map(({ url }) => url), [speech(13).url]);
  assert.deepEqual(alerts(store, cfg, atHour(13)).alerts, []);
});

test("XD-R04 完整 collect 的 ABC 与 ACB 都保留三条独立事件", async (t) => {
  const c = speech(16);
  const urls = [paper.url, weekly.url, c.url].sort();
  for (const rows of [[paper, weekly, c], [paper, c, weekly]]) {
    const { run, store, cfg } = setup(t);
    const { date } = await run(rows, atHour(16));
    assert.deepEqual(digest(store, date, cfg, atHour(16)).groups.hardcore.map(({ url }) => url).sort(), urls);
    assert.deepEqual(alerts(store, cfg, atHour(16)).alerts, []);
    assert.deepEqual(store.items().map(({ url, sources, xPostEvidence, pushedAt }) =>
      [url, sources.map((source) => source.url), xPostEvidence.map(({ id }) => id), pushedAt]).sort(),
    urls.map((url) => [url, [url], [url.split("/").at(-1)], undefined]));
  }
});

test("XD-R05 已推引用帖有无同轮重采，独立同链帖在本轮与下轮均可投递", async (t) => {
  const c = speech(13);
  const quotingWeekly = item(post("10102", weekly.content, { created_at: atHour(12), quote: { id: "10101" } }), "x-grok-builders");
  for (const rows of [[c], [quotingWeekly, c]]) {
    const { run, store, cfg } = setup(t);
    await run([quotingWeekly], atHour(12));
    await run([paper], atHour(12.5));
    const sent = store.items().find((item) => item.sources.some(({ url }) => url === paper.url));
    assert.ok(sent);
    ack(store, sent.id, atHour(12.5));
    for (const [time, incoming] of [[13, rows], [14, [c]]]) {
      const { date } = await run(incoming, atHour(time));
      assert.deepEqual(digest(store, date, cfg, atHour(time)).groups.hardcore.map(({ url }) => url), [c.url]);
      assert.deepEqual(alerts(store, cfg, atHour(time)).alerts, []);
      const history = store.items();
      const prior = history.find(({ id }) => id === sent.id);
      assert.equal(prior.pushedAt, atHour(12.5));
      assert.deepEqual(prior.sources.map(({ url }) => url).sort(), [paper.url, weekly.url].sort());
      assert.deepEqual(prior.xPostEvidence.map(({ id }) => id).sort(), ["10101", "10102"]);
      const decoder = history.find(({ url }) => url === c.url);
      assert.equal(decoder.pushedAt, undefined);
      assert.deepEqual(decoder.sources.map(({ url }) => url), [c.url]);
      assert.deepEqual(decoder.xPostEvidence.map(({ id }) => id), ["10103"]);
    }
  }
});

test("XD-R05 重采已推原帖时，共引第三帖的新帖仍保持独立可投递", async (t) => {
  const { run, store, cfg } = setup(t);
  const cite = (id, time, text) => item(post(id, text,
    { created_at: atHour(time), quote: { id: "30999" } }), "x-grok-builders");
  const original = cite("30101", 0, "Training data size in the new report");
  const independent = cite("30103", 1, "New results on voice synthesis");
  await run([original], atHour(0));
  ack(store, itemId(original.url), atHour(0));
  const { date } = await run([original, independent], atHour(1));
  assert.deepEqual(digest(store, date, cfg, atHour(1)).groups.hardcore.map(({ url }) => url), [independent.url]);
  assert.deepEqual(alerts(store, cfg, atHour(1)).alerts, []);
  const rows = store.items();
  assert.deepEqual(rows.map(({ url, sources, xPostEvidence, pushedAt }) =>
    [url, sources.map((source) => source.url), xPostEvidence.map(({ id }) => id), pushedAt]).sort(), [
    [original.url, [original.url], ["30101"], atHour(0)],
    [independent.url, [independent.url], ["30103"], undefined],
  ]);
});

test("XD-R05 旧库已推原帖本轮补到的外链不会用来确认同批新帖", async (t) => {
  const { run, store, cfg } = setup(t);
  const quote = { id: "30999" };
  const original = item(post("30101", "Training data size in the new report", { quote, created_at: atHour(0) }), "x-grok-builders");
  const refreshed = item(post("30101", `Updated research data reference ${speechLink}`, { quote, created_at: atHour(0) }), "x-grok-builders");
  const independent = item(post("30103", `New results on voice synthesis ${speechLink}`, { quote, created_at: atHour(1) }), "x-grok-builders");
  await run([original], atHour(0));
  const [saved] = store.items();
  store.save({ ...saved, pushedAt: atHour(0) });
  const { date } = await run([refreshed, independent], atHour(1));
  assert.deepEqual(digest(store, date, cfg, atHour(1)).groups.hardcore.map(({ url }) => url), [independent.url]);
  assert.deepEqual(alerts(store, cfg, atHour(1)).alerts, []);
  const prior = store.items().find(({ id }) => id === saved.id);
  assert.deepEqual(prior.sources.map(({ url }) => url), [original.url]);
  assert.deepEqual(prior.xPostEvidence[0].externalLinks, [speechLink]);
  assert.deepEqual(store.items().find(({ url }) => url === independent.url).xPostEvidence.map(({ id }) => id), ["30103"]);
});

const compiler = officialPost("10504", 13, "Compiler team ships a memory profiler");
const scoreR07 = async ({ url }) => ({ score: url === compiler.url ? 8 : 9,
  reason: "发布", summary: "可核实的发布" });

function assertIndependentPoll({ store, cfg }, date, time, expected) {
  const urls = expected.map(({ url }) => url).sort();
  assert.deepEqual(digest(store, date, cfg, time).groups.hardcore.map(({ url }) => url).sort(), urls);
  assert.deepEqual(alerts(store, cfg, time).alerts, []);
  assert.deepEqual([...store.eventAliases()], []);
  assert.deepEqual(store.items().map(({ url, sources, xPostEvidence, pushedAt }) =>
    [url, sources.map((source) => source.url), (xPostEvidence ?? []).map(({ id }) => id), pushedAt]).sort(),
  expected.map(({ url, xPostEvidence }) => [url, [url], (xPostEvidence ?? []).map(({ id }) => id), undefined]).sort());
}

test("XD-R07 同四帖原样重采两轮，各事件与投递状态保持独立", async (t) => {
  const ctx = setup(t);
  const rows = [paper, weekly, speech(13), compiler];
  for (const hour of [13, 13.5]) {
    const time = atHour(hour);
    const { date } = await ctx.run(rows, time, { scorer: scoreR07 });
    assertIndependentPoll(ctx, date, time, rows);
  }
});

test("XD-R07 先入库双链接汇总，下一轮两个独立发布仍各自投递", async (t) => {
  const ctx = setup(t);
  const first = await ctx.run([weekly], atHour(12), { scorer: scoreR07 });
  assertIndependentPoll(ctx, first.date, atHour(12), [weekly]);
  const rows = [paper, speech(13), compiler];
  const second = await ctx.run(rows, atHour(13), { scorer: scoreR07 });
  assertIndependentPoll(ctx, second.date, atHour(13), [weekly, ...rows]);
});

test("XD-R08 OpenAI 存档引用链分轮采入，直接引用不漏一个周期", async (t) => {
  const { run, store, cfg } = setup(t);
  const posts = fixture.openaiQuotes.map((tweet) => ({ ...item(tweet, "x-grok-builders"),
    official: tweet.author.screen_name === "OpenAI", heat: { likes: 450 } }));
  for (const time of ["2026-11-18T23:10:00.000Z", "2026-11-18T23:40:00.000Z", "2026-11-19T00:10:00.000Z",
    "2026-11-19T00:40:00.000Z"]) {
    const received = posts.filter(({ publishedAt }) => publishedAt <= time);
    const { date } = await run(received, time);
    const selected = digest(store, date, cfg, time).groups.hardcore;
    assert.equal(selected.length, 1, time);
    assert.deepEqual(alerts(store, cfg, time).alerts, []);
    assert.deepEqual(selected[0].sources.map(({ url }) => url).sort(), received.map(({ url }) => url).sort());
    assert.equal(store.items().filter(({ id }) => !store.eventAliases().has(id)).length, 1);
  }
});

test("XD-R08 直接引用同批新帖，不会继承另一帖的已推状态", async (t) => {
  const { run, store, cfg } = setup(t);
  const quote = (id, text, quotedId) => item(post(id, text,
    { created_at: atHour(1), quote: { id: quotedId } }), "x-grok-builders");
  const followup = quote("30109", "Details of the published paper", "10101");
  const newPost = quote("30110", "Independent follow-up notes", "30109");
  await run([paper], atHour(0));
  ack(store, itemId(paper.url), atHour(0));
  const { date } = await run([newPost, followup], atHour(1));
  assert.deepEqual(digest(store, date, cfg, atHour(1)).groups.hardcore.map(({ url }) => url), [newPost.url]);
  assert.deepEqual(alerts(store, cfg, atHour(1)).alerts, []);
  const sent = store.items().find(({ url }) => url === paper.url);
  assert.deepEqual(sent.sources.map(({ url }) => url).sort(), [paper.url, followup.url].sort());
});

test("XD-R09 引用论文的帖子所附仓库不能跨接独立发布，重采和确认后均可投递", async (t) => {
  const { run, store, cfg } = setup(t);
  const benchmark = officialPost("51101", 0, `StreamASR publishes a streaming speech recognition benchmark ${paperLink}`);
  const comparison = { ...item(post("51102", `Compared the quoted benchmark using this repository ${speechLink}`,
    { created_at: atHour(0.25), quote: { id: "51101" } }), "x-grok-builders"), official: false };
  const decoder = officialPost("51103", 0.5, `Tiny Speech decoder is available offline ${speechLink}`);
  const rows = [benchmark, comparison, decoder];
  for (const row of rows) assert.equal(row.xPostEvidence[0].externalLinks.length, 1);
  for (const [hour, incoming, confirmed] of [[1, rows, false], [1.5, rows, false], [2, [decoder], true]]) {
    const time = atHour(hour);
    const { date } = await run(incoming, time);
    const visible = confirmed ? [decoder.url] : [benchmark.url, decoder.url];
    assert.deepEqual(digest(store, date, cfg, time).groups.hardcore.map(({ url }) => url).sort(), visible);
    assert.deepEqual(alerts(store, cfg, time).alerts, []);
    assert.deepEqual([...store.eventAliases()], []);
    assert.deepEqual(store.items().map(({ url, sources, xPostEvidence, pushedAt }) =>
      [url, sources.map((source) => source.url).sort(), xPostEvidence.map(({ id }) => id).sort(), pushedAt]).sort(), [
      [benchmark.url, [benchmark.url, comparison.url], ["51101", "51102"], confirmed ? atHour(1.5) : undefined],
      [decoder.url, [decoder.url], ["51103"], undefined],
    ]);
    if (hour === 1.5) ack(store, itemId(benchmark.url), time);
  }
});
