import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { config, sources } from "../src/config.mjs";
import { collect } from "../src/pipeline.mjs";
import { Store } from "../src/store.mjs";

const now = "2026-12-05T08:00:00.000Z";
const hour = 3600000;
const at = (hours) => new Date(Date.parse(now) + hours * hour).toISOString();

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "news-score-defer-"));
  const store = new Store(dir);
  const cfg = structuredClone(config);
  cfg.llm.backend = "off";
  cfg.x.backend = "off";
  cfg.articleBody.perHostMinIntervalMs = 0;
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function run(rows, time = now, responses = new Map()) {
    const scored = [];
    const requested = [];
    const { date } = await collect({
      store, cfg, now: time,
      sourceList: [...new Set(rows.map(({ source }) => source))]
        .map((id) => sources.find((source) => source.id === id)),
      collector: ({ id }) => structuredClone(rows.filter(({ source }) => source === id)),
      fetcher: async (input) => {
        const url = String(input);
        requested.push(url);
        assert.ok(responses.has(url), `unexpected offline request: ${url}`);
        return responses.get(url)();
      },
      scorer: async (item, { phase }) => {
        if (phase === "score") scored.push(item);
        return { score: 8, reason: "测试评分依据", summary: "测试新闻摘要" };
      },
    });
    assert.ok(requested.every((url) => responses.has(url)), "all requests must use an offline fixture");
    return { scored, requested, date };
  }

  return {
    store, cfg, run,
    item: (url) => store.items().find((item) => item.url === url),
    stats: () => {
      const { scoringDeferred, scoringForced } = store.get("lastCollect");
      return [scoringDeferred, scoringForced];
    },
  };
}

function hnRow(extra = {}) {
  return {
    source: "hn", direction: "hardcore", official: false,
    url: "https://inference.example.test/memory",
    title: "AI inference memory experiments", content: "Hacker News feed description.",
    publishedAt: now, heat: { points: 250 }, ...extra,
  };
}

test("score deferral: HN comments over budget skip scoring until the next round, while the official blog scores", async (t) => {
  const { store, cfg, run, item, stats } = setup(t);
  const hn = hnRow({ hnId: "700" });
  const official = {
    source: "anthropic-engineering", direction: "hardcore", official: true,
    url: "https://www.anthropic.com/research/fixture-blog",
    title: "Official training release", content: "Official publisher feed text.",
    publishedAt: now,
  };
  cfg.articleBody.maxRequests = 1;
  const excerpt = "The measured memory use fell when the inference engine reused these allocation buffers.";
  const first = await run([hn, official], now, new Map([[hn.url, () => new Response(
    `<article><p>${excerpt}</p></article>`, { headers: { "content-type": "text/html" } },
  )]]));
  assert.deepEqual(first.requested, [hn.url]);
  assert.deepEqual(first.scored.map(({ source, content }) => [source, content]), [[official.source, official.content]]);
  assert.equal(store.get(`gemini-score:${first.date}`), 1);
  assert.equal(store.get("source:hn").articleBody.deferred, 1);
  assert.equal(item(hn.url).score, null);
  assert.match(item(hn.url).content, /原文摘录：\nThe measured memory use/);
  assert.deepEqual(item(hn.url).articleBodyDeferral, { rounds: 1, firstDeferredAt: now });
  assert.deepEqual(stats(), [1, 0]);

  cfg.articleBody.maxRequests = 2;
  const story = "https://hacker-news.firebaseio.com/v0/item/700.json";
  const comment = "https://hacker-news.firebaseio.com/v0/item/701.json";
  const second = await run([hn, official], at(1), new Map([
    [story, () => Response.json({ kids: [701] })],
    [comment, () => Response.json({ type: "comment", text: "The results reproduced on my workstation." })],
  ]));
  assert.deepEqual(second.requested, [story, comment]);
  assert.deepEqual(second.scored.map(({ url }) => url), [hn.url]);
  assert.match(second.scored[0].content, /原文摘录：\nThe measured memory use/);
  assert.match(second.scored[0].content, /高赞评论：\n.*The results reproduced/);
  assert.equal(item(hn.url).score, 8);
  assert.equal(item(hn.url).articleBodyDeferral, undefined);
  assert.equal(store.get(`gemini-score:${second.date}`), 2);
  assert.deepEqual(stats(), [0, 0]);
});

test("score deferral: GitHub READMEs delayed by the host cap wait without changing repository scoring", async (t) => {
  const { store, cfg, run, item, stats } = setup(t);
  cfg.articleBody.perHostMaxRequests = 1;
  const repos = ["fixture/ai-tensor", "fixture/ai-runtime"];
  const rows = repos.map((repo) => ({
    repo, source: "github-trending", direction: "tools", official: false,
    url: `https://github.com/${repo}`, title: repo,
    content: `AI project ${repo}`, heat: { stars: 500, starsToday: 120 },
  }));
  const raw = (repo) => `https://raw.githubusercontent.com/${repo}/HEAD/README.md`;
  const responses = new Map();
  for (const repo of repos) {
    responses.set(raw(repo), () => new Response(`# Installation\n\nThe ${repo} project ships reproducible benchmarks for inference.`));
    responses.set(`https://api.github.com/repos/${repo}/contributors?per_page=100&anon=false`, () => Response.json([{}, {}, {}]));
    responses.set(`https://api.github.com/repos/${repo}/releases?per_page=5`, () => Response.json([{}]));
  }
  const first = await run(rows, now, responses);
  assert.deepEqual(first.requested.filter((url) => url.includes("/README.md")), [raw(repos[0])]);
  assert.deepEqual(first.scored.map(({ repo }) => repo), [repos[0]]);
  assert.match(first.scored[0].content, /fixture\/ai-tensor project ships reproducible benchmarks/);
  assert.equal(first.scored[0].evidenceStatus, "verified");
  assert.equal(store.get("source:github-trending").articleBody.deferred, 1);
  assert.deepEqual(item(rows[1].url).articleBodyDeferral, { rounds: 1, firstDeferredAt: now });
  assert.deepEqual(stats(), [1, 0]);

  const second = await run(rows, at(1), responses);
  assert.deepEqual(second.requested, [raw(repos[1])]);
  assert.deepEqual(second.scored.map(({ repo }) => repo), [repos[1]]);
  assert.match(second.scored[0].content, /fixture\/ai-runtime project ships reproducible benchmarks/);
  assert.equal(second.scored[0].evidenceStatus, "verified");
  assert.equal(item(rows[1].url).articleBodyDeferral, undefined);
  assert.deepEqual(stats(), [0, 0]);
});

test("score deferral: cross-source re-collection only defers a representative with the same normalized URL", async (t) => {
  const { store, cfg, run, item, stats } = setup(t);
  cfg.articleBody.maxRequests = 0;
  const same = hnRow();
  const different = hnRow({ title: "New AI compiler tooling", url: "https://compiler.example.test/tooling" });
  for (const row of [same, different]) {
    store.save({
      ...row, id: row.url, firstSeen: at(-1), lastSeen: at(-1),
      score: null, status: "未评分", suspicious: [],
    });
  }

  const { scored, requested } = await run([
    { ...same, source: "show-hn", url: `${same.url}?utm_source=show-hn` },
    { ...different, source: "show-hn", url: "https://reports.example.test/compiler" },
  ]);
  assert.deepEqual(requested, []);
  assert.equal(store.get("source:show-hn").articleBody.deferred, 2);
  assert.deepEqual(scored.map(({ url }) => url), [different.url]);
  assert.equal(item(same.url).source, "hn");
  assert.deepEqual(item(same.url).articleBodyDeferral, { rounds: 1, firstDeferredAt: now });
  assert.equal(item(different.url).articleBodyDeferral, undefined);
  assert.deepEqual(stats(), [1, 0]);
});

for (const { rounds, overridden } of [{ rounds: 3, overridden: false }, { rounds: 2, overridden: true }]) {
  test(`score deferral: ${overridden ? "configured" : "default"} ${rounds}-round limit prevents starvation`, async (t) => {
    const { store, cfg, run, item, stats } = setup(t);
    if (overridden) cfg.articleBody.scoringMaxDeferredRounds = rounds;
    else assert.equal(cfg.articleBody.scoringMaxDeferredRounds, rounds);
    cfg.articleBody.maxRequests = 0;
    const row = hnRow();

    for (let round = 1; round <= rounds; round++) {
      const { scored, requested, date } = await run([row], at(round - 1));
      assert.deepEqual(requested, []);
      assert.equal(store.get("source:hn").articleBody.deferred, 1);
      if (round < rounds) {
        assert.deepEqual(scored, []);
        assert.equal(store.get(`gemini-score:${date}`, 0), 0);
        assert.deepEqual(item(row.url).articleBodyDeferral, { rounds: round, firstDeferredAt: now });
        assert.deepEqual(stats(), [1, 0]);
      } else {
        assert.deepEqual(scored.map(({ content }) => content), [row.content]);
        assert.equal(store.get(`gemini-score:${date}`), 1);
        assert.equal(item(row.url).score, 8);
        assert.deepEqual(stats(), [0, 1]);
      }
    }
  });
}

for (const { hours, overridden } of [{ hours: 24, overridden: false }, { hours: 6, overridden: true }]) {
  test(`score deferral: ${overridden ? "configured" : "default"} ${hours}-hour age uses firstSeen and prevents starvation`, async (t) => {
    const { store, cfg, run, item, stats } = setup(t);
    if (overridden) cfg.articleBody.scoringMaxDeferredHours = hours;
    else assert.equal(cfg.articleBody.scoringMaxDeferredHours, hours);
    cfg.articleBody.maxRequests = 0;
    const row = hnRow();
    const firstSeen = at(1 - hours);
    store.save({
      ...row, id: "previous-hn-sighting", firstSeen, lastSeen: firstSeen,
      score: null, status: "未评分", suspicious: [],
    });

    assert.deepEqual((await run([row])).scored, []);
    assert.deepEqual(item(row.url).articleBodyDeferral, { rounds: 1, firstDeferredAt: now });
    assert.deepEqual(stats(), [1, 0]);
    const { scored, requested, date } = await run([row], at(2));
    assert.deepEqual(requested, []);
    assert.equal(store.get("source:hn").articleBody.deferred, 1);
    assert.deepEqual(scored.map(({ firstSeen }) => firstSeen), [firstSeen]);
    assert.equal(store.get(`gemini-score:${date}`), 1);
    assert.equal(item(row.url).score, 8);
    assert.deepEqual(stats(), [0, 1]);
  });
}

test("score deferral: an intervening round without the item resets the streak", async (t) => {
  const { cfg, run, item, stats } = setup(t);
  cfg.articleBody.maxRequests = 0;
  cfg.articleBody.scoringMaxDeferredRounds = 2;
  const row = hnRow();

  assert.deepEqual((await run([row])).scored, []);
  await run([], at(1));
  assert.deepEqual((await run([row], at(2))).scored, []);
  assert.deepEqual(item(row.url).articleBodyDeferral, { rounds: 1, firstDeferredAt: now });
  assert.deepEqual(stats(), [1, 0]);
  assert.equal((await run([row], at(3))).scored.length, 1);
  assert.deepEqual(stats(), [0, 1]);
});

test("score deferral: reaching the starvation limit counts only when a score slot is reserved", async (t) => {
  const { cfg, run, store, stats } = setup(t);
  cfg.articleBody.maxRequests = 0;
  cfg.articleBody.scoringMaxDeferredRounds = 1;
  cfg.gemini.scoringDailyLimit = 0;
  const row = hnRow();

  const skipped = await run([row]);
  assert.deepEqual(skipped.scored, []);
  assert.equal(store.get(`gemini-score:${skipped.date}`, 0), 0);
  assert.deepEqual(stats(), [0, 0]);

  cfg.gemini.scoringDailyLimit = 1;
  const accepted = await run([row], at(1));
  assert.equal(accepted.scored.length, 1);
  assert.equal(store.get(`gemini-score:${accepted.date}`), 1);
  assert.deepEqual(stats(), [0, 1]);
});
