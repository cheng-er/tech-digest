import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { config, dateAt } from "../src/config.mjs";
import { itemId } from "../src/normalize.mjs";
import { ack, alerts, collect, digest } from "../src/pipeline.mjs";
import { Store } from "../src/store.mjs";
import historicalSources from "./fixtures/historical-sources.json" with { type: "json" };
import { publicCollect } from "../src/collectors/shared.mjs";

const juya = historicalSources.juya;
const now = "2026-11-19T03:00:00.000Z";
const date = dateAt(now);
const ipo = "https://ipo.anthropic.com/us";
const oldIpo = "Anthropic 路演披露 Claude 三日适配AMD 芯片";
const newIpo = "Amodei 称算力是最深商业困境";
const neon = "https://blog.google/innovation-and-ai/models-and-research/gemini-models/introducing-gemini-4-neon";
const modelCard = "https://storage.googleapis.com/deepmind-media/Model-Cards/Gemini-4-Neon-Model-Card.pdf";
const chatgpt = "https://help.openai.com/en/articles/6825453-chatgpt-release-notes";

const realIssue = (day) => gunzipSync(readFileSync(new URL(`./fixtures/juya-${day}.xml.gz`, import.meta.url))).toString("utf8");
const section = (number, title, links) => `<h3>${title} <code>#${number}</code></h3>` +
  "<p>相关链接：</p><ul>" + links.map((url) => `<li><a href="${url}">原址</a></li>`).join("") + "</ul>";
const issue = (publishedAt, ...sections) =>
  `<rss><channel><item><link>https://daily.juya.uk/issues/${publishedAt.slice(0,10)}/</link>` +
  `<pubDate>${publishedAt}</pubDate><content:encoded><![CDATA[${sections.join("")}]]>` +
  "</content:encoded></item></channel></rss>";

function fixture(t, score = 9) {
  const dir = mkdtempSync(path.join(tmpdir(), "news-fresh-r2-"));
  const store = new Store(dir), cfg = structuredClone(config), scored = [];
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const scorer = async (item, { phase }) => {
    if (phase === "score") scored.push(item.title);
    return { score, reason: "核验原文", summary: "新闻摘要" };
  };
  const run = (body, reference = now) => collect({
    store, cfg, now: reference, scorer, sourceList: [juya], collector: publicCollect, fetcher: async () => new Response(body),
  });
  return { store, cfg, scored, run };
}

function scoredItem(url, title, score, source = "google-blog", reference = "2026-11-19T00:30:00.000Z") {
  return {
    id: itemId(url), url, title, source, official: true, direction: "hardcore", heat: {},
    publishedAt: reference, firstSeen: reference, lastSeen: reference, date: dateAt(reference),
    score, reason: "核验原文", summary: "新闻摘要", status: "已评分", suspicious: [], sources: [{ id: source, url }],
  };
}

test("NF-01 full archived Juya issues keep both Anthropic IPO events and score the later one", async (t) => {
  const { store, run, scored } = fixture(t);
  const first = "2026-11-12T03:00:00.000Z", second = "2026-11-14T03:00:00.000Z";
  await run(realIssue("2026-11-12"), first);
  const old = store.items().find((i) => i.url === ipo && i.title === oldIpo);
  assert.ok(old);
  ack(store, old.id, first);
  await run(realIssue("2026-11-14"), second);
  const result = store.items().filter((i) => i.url === ipo && [oldIpo, newIpo].includes(i.title));
  assert.equal(result.length, 2);
  assert.equal(result.find((i) => i.title === oldIpo).pushedAt, first);
  assert.notEqual(result.find((i) => i.title === newIpo).id, old.id);
  assert.ok(scored.includes(newIpo));
});

test("NF-01 section links remain scoped after joining a publisher and across sections of one issue", async (t) => {
  const { store, run, scored } = fixture(t);
  const official = "https://anthropic.com/news/inference-benchmark";
  const shared = "https://ipo.anthropic.com/us";
  const publisher = scoredItem(official, "Technical benchmark details", 9, "anthropic");
  store.save(publisher);
  await run(issue("2026-11-19T00:39:58Z", section(1, oldIpo, [shared, official + "?ref=juya"])));
  assert.equal(store.items().length, 1);
  assert.ok(store.items()[0].sources.some((s) => s.url === shared));
  ack(store, publisher.id, now);
  const edition = issue("2026-11-19T00:39:58Z",
    section(2, newIpo, [shared]), section(3, "另一场路演讨论了新产品", [shared]));
  await run(edition);
  await run(edition);
  assert.equal(store.items().length, 3);
  assert.deepEqual(scored.sort(), [newIpo, "另一场路演讨论了新产品"].sort());
});

test("NF-06 one pending event survives reconciliation and either historical ID acknowledges it", async (t) => {
  for (const score of [8, 9]) {
    for (const ackAlias of [false, true]) {
      const { store, cfg, run } = fixture(t, score);
      cfg.alertScore = score;
      const rows = [scoredItem(neon, "Original Google announcement", score),
        scoredItem(modelCard, "Model measurement card", score, "deepmind")];
      for (const row of rows) {
        store.save(row);
        store.addAlert({ id: row.id, type: "event", item: row }, date);
      }
      const evidence = issue("2026-11-19T00:39:58Z", section(1, "Google 发布 Gemini 4 Neon", [neon, modelCard]));
      await run(evidence);
      const selection = digest(store, date, cfg).groups.hardcore;
      assert.equal(selection.length, 1);
      assert.equal(alerts(store, cfg).alerts.length, 1);
      assert.equal(alerts(store).alerts.length, score === 9 ? 1 : 0);
      const representative = selection[0].id;
      const historicalAlias = rows.find((i) => i.id !== representative).id;
      assert.equal(ack(store, ackAlias ? historicalAlias : representative, now).acked, true);
      assert.deepEqual(digest(store, date, cfg).groups.hardcore, []);
      assert.deepEqual(alerts(store, cfg).alerts, []);
      assert.ok(rows.every((row) => store.items().find((i) => i.id === row.id).pushedAt === now));
      await run(evidence);
      assert.deepEqual(digest(store, date, cfg).groups.hardcore, []);
    }
  }
});

test("NF-07 ChatGPT voice transcription keeps its own first observation separate from the page", async (t) => {
  const { store, run } = fixture(t);
  const oldTime = "2026-11-11T03:05:17.000Z", newTime = "2026-11-19T01:39:58.000Z";
  const newTitle = "ChatGPT 语音实时转文字，移除 10 分钟录音上限";
  await run(issue("2026-11-11T02:05:17Z",
    section(1, "OpenAI 宣布将停用 ChatGPT 两版旧语音", [chatgpt])), oldTime);
  ack(store, store.items()[0].id, oldTime);
  const nextIssue = issue("2026-11-19T00:39:58Z", section(7, newTitle, [chatgpt]));
  await run(nextIssue, newTime);
  await run(nextIssue, now);
  assert.equal(store.items().find((i) => i.title === newTitle).firstSeen, newTime);
  assert.equal(store.get("freshness:juya").seen[chatgpt].firstSeen, oldTime);
});
