import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { config, sources } from "../src/config.mjs";
import { itemId } from "../src/normalize.mjs";
import { alerts, collect, digest } from "../src/pipeline.mjs";
import { Store } from "../src/store.mjs";
import { formatFxPost } from "../src/x-body.mjs";

const now = "2026-12-05T08:00:00.000Z";
const later = "2026-12-05T08:05:00.000Z";
const external = "https://papers.example.test/memory";
const excerpt = "The measured memory use fell when the inference engine reused these allocation buffers.";
const html = (body = `<article><p>${excerpt}</p></article>`) =>
  new Response(body, { headers: { "content-type": "text/html" } });

function post(id, content, { source = "x-grok-builders", title = `Inference release ${id}`, links } = {}) {
  return {
    url: `https://x.com/i/status/${id}`, title, content, source,
    direction: "hardcore", official: false,
    publishedAt: now, metricsFetchedAt: now, heat: { likes: 100 },
    xPostEvidence: [{ id, publishedAt: now, ...(links && { externalLinks: links }) }],
  };
}

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "news-article-body-x-"));
  const store = new Store(dir);
  const cfg = structuredClone(config);
  cfg.llm.backend = "off";
  cfg.x.body.enabled = false;
  cfg.articleBody.perHostMinIntervalMs = 0;
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function run(rows, responses = {}, time = now, { prepare = false } = {}) {
    const requested = [];
    const scored = [];
    await collect({
      store, cfg, now: time, prepare,
      sourceList: sources.filter((source) => rows.some((row) => row.source === source.id)),
      collector: ({ id }) => structuredClone(rows.filter((row) => row.source === id)),
      fetcher: async (input) => {
        const url = String(input);
        requested.push(url);
        assert.ok(Object.hasOwn(responses, url), `unexpected offline request: ${url}`);
        return responses[url]();
      },
      scorer: async (row, { phase }) => {
        if (phase === "score") scored.push(row);
        return { score: 8, reason: "测试评分依据", summary: "测试新闻摘要" };
      },
    });
    assert.ok(requested.every((url) => Object.hasOwn(responses, url)), JSON.stringify(requested));
    return { requested, scored };
  }
  return { store, cfg, run, item: (url) => store.items().find((row) => row.url === url) };
}

test("X article body uses the first expanded external entity and the GitHub README in scoring", async (t) => {
  const { run, item } = setup(t);
  const repo = "https://github.com/tester/inference";
  const readme = "https://raw.githubusercontent.com/tester/inference/HEAD/README.md";
  const row = post("101", `${"🔥".repeat(279)} https://t.co/internal https://t.co/repo ${external}`, {
    source: "x-grok-discover",
    links: ["https://mobile.twitter.com/tester/status/999", repo, external],
  });
  row.scoreContext = "Stale card context";
  const { requested, scored } = await run([row], { [readme]: () => new Response(`# Inference\n\n${excerpt}`) });
  assert.deepEqual(requested, [readme]);
  assert.equal(scored[0].content, `${row.content}\n\n原文摘录：\n# Inference\n\n${excerpt}`);
  assert.equal(item(row.url).content, scored[0].content);
  assert.deepEqual(item(row.url).xPostEvidence, row.xPostEvidence);
});

test("short follow-builders posts use their first external article in scoring", async (t) => {
  const { run, item } = setup(t);
  const content = `Inference benchmark https://x.com/example/status/999 ${external} https://other.example.test/report`;
  const row = post("106", content, { source: "x-builders" });
  const { requested, scored } = await run([row], { [external]: () => html() });
  assert.deepEqual(requested, [external]);
  assert.equal(scored[0].content, `${content}\n\n原文摘录：\n${excerpt}`);
  assert.equal(item(row.url).content, scored[0].content);
});

function followBuildersFixture(cfg, handle, id) {
  const source = sources.find(({ id }) => id === "x-builders");
  const url = `https://x.com/${handle}/status/${id}`;
  const fxUrl = `${cfg.x.grok.fxEndpoint}/status/${id}`;
  const shortlink = "https://t.co/fixture";
  const fallback = `Measured inference benchmark ${shortlink}`;
  const feed = () => Response.json({
    generatedAt: now,
    x: [{ tweets: [{ id, url, text: fallback, createdAt: now, likes: 90, retweets: 4, replies: 1 }] }],
  });
  const fx = (link, text = fallback) => () => Response.json({
    code: 200,
    tweet: {
      id, url, text, author: { screen_name: handle }, created_at: now,
      raw_text: { facets: [{ type: "url", original: shortlink, replacement: link }] },
    },
  });
  return { source, url, fxUrl, feed, fx, fallback, shortlink };
}

async function collectWithFixtures(store, cfg, source, responses, time = now) {
  const requested = [], scored = [];
  await collect({
    store, cfg, sourceList: [source], now: time, publicOnly: source.id === "x-builders",
    grokRunner: async () => assert.fail("Unexpected Grok process"),
    fetcher: async (input) => {
      const url = String(input);
      requested.push(url);
      return responses[url]();
    },
    scorer: async (row, { phase }) => {
      if (phase === "score") scored.push(row);
      return { score: 8, reason: "测试评分依据", summary: "测试新闻摘要" };
    },
  });
  return { requested, scored };
}

test("follow-builders keeps the excerpt when Fx refreshes a short post and discards it when the article changes", async (t) => {
  const { store, cfg, item } = setup(t);
  cfg.x.body.enabled = true;
  cfg.x.body.cacheHours = 0.01;
  const { source, url, fxUrl, feed, fx, fallback, shortlink } = followBuildersFixture(cfg, "GeoffreyHuntley", "107");
  const first = await collectWithFixtures(store, cfg, source, {
    [source.url]: feed, [fxUrl]: fx(external), [external]: () => html(),
  });
  const assembled = `${fallback}\n\n原文摘录：\n${excerpt}`;
  assert.deepEqual(first.requested, [source.url, fxUrl, external]);
  assert.equal(first.scored[0].content, assembled);

  const same = await collectWithFixtures(store, cfg, source, { [source.url]: feed }, "2026-12-05T08:00:01.000Z");
  assert.deepEqual(same.requested, [source.url]);
  assert.equal(item(url).content, assembled);
  assert.equal(item(url).score, 8);
  assert.deepEqual(same.scored, []);

  const revisedText = `Revised inference benchmark with more details ${shortlink}`;
  const edited = await collectWithFixtures(store, cfg, source, {
    [source.url]: feed, [fxUrl]: fx(external, revisedText),
  }, later);
  const revisedBody = `${revisedText}\n\n原文摘录：\n${excerpt}`;
  assert.deepEqual(edited.requested, [source.url, fxUrl]);
  assert.equal(edited.scored[0].content, revisedBody);
  assert.equal(item(url).content, revisedBody);

  const linked = await collectWithFixtures(store, cfg, source, {
    [source.url]: feed, [fxUrl]: fx("https://papers.example.test/other", revisedText),
  }, "2026-12-05T08:10:00.000Z");
  assert.deepEqual(linked.requested, [source.url, fxUrl]);
  assert.equal(linked.scored[0].content, revisedText);
  assert.equal(item(url).content, revisedText);
});

test("follow-builders drops an excluded external domain disclosed only by Fx before fetching or scoring", async (t) => {
  const { store, cfg } = setup(t);
  cfg.x.body.enabled = true;
  const { source, fxUrl, feed, fx } = followBuildersFixture(cfg, "GEOffreyHuntley", "108");
  const excluded = "https://bags.fm/promo";
  const { requested, scored } = await collectWithFixtures(store, cfg, source, {
    [source.url]: feed, [fxUrl]: fx(excluded), [excluded]: () => html(),
  });
  assert.deepEqual(requested, [source.url, fxUrl]);
  assert.deepEqual(scored, []);
  assert.deepEqual(store.items(), []);
});

test("deferred Grok builder posts are rechecked before resuming article collection", async (t) => {
  const { store, cfg, item } = setup(t);
  const source = sources.find(({ id }) => id === "x-grok-builders");
  const date = "2026-12-05";
  store.set(`grok-builders-runs:${date}`, cfg.x.grok.builders.dailyLimit);
  const fixtures = [
    ["109", "mattpocockuk", "Technical benchmark", "https://papers.example.test/paused"],
    ["110", "GeoffreyHuntley", "Creator Coin update", "https://papers.example.test/promo"],
    ["111", "GeoffreyHuntley", "Inference benchmark", external],
  ].map(([id, author, title, link]) => ({
    ...post(id, title), author, url: `https://x.com/${author}/status/${id}`,
    content: `${title} ${link}`, id, score: null, status: "未评分", date, firstSeen: now, lastSeen: now,
    articleBodyDeferral: { rounds: 1, firstDeferredAt: now },
  }));
  for (const row of fixtures) store.save(row);
  const { requested, scored } = await collectWithFixtures(store, cfg, source, {
    "https://papers.example.test/paused": () => html(),
    "https://papers.example.test/promo": () => html(),
    [external]: () => html(),
  }, later);
  assert.deepEqual(requested, [external]);
  assert.deepEqual(scored.map(({ url }) => url), [fixtures[2].url]);
  for (const row of fixtures.slice(0, 2)) {
    assert.equal(item(row.url).lastSeen, now);
    assert.equal(item(row.url).score, null);
  }
});

test("X article body leaves 280-character posts and posts with only X links or unexpanded shortlinks alone", async (t) => {
  const { run, item } = setup(t);
  const rows = [
    post("201", `${"字".repeat(280)} ${external}`),
    post("202", "补充 https://www.x.com/tester https://t.co/unknown", {
      links: ["https://mobile.x.com/i/status/999", "https://twitter.com/intent/tweet"],
    }),
  ];
  const { requested } = await run(rows);
  assert.deepEqual(requested, []);
  assert.deepEqual(rows.map((row) => item(row.url).content), rows.map((row) => row.content));
});

test("X article body counts the author's words without including quoted prose or the card description", async (t) => {
  const { run, item } = setup(t);
  const row = {
    ...post("301", ""),
    ...formatFxPost({
      id: "301", text: `我验证了这些结果 ${external}`, created_at: now,
      quote: { id: "302", text: "长".repeat(300) },
      card: { description: "长".repeat(300), url: external },
    }),
  };
  const { requested } = await run([row], { [external]: () => html() });
  assert.deepEqual(requested, [external]);
  assert.equal(item(row.url).content, `${row.content}\n\n原文摘录：\n${excerpt}`);
});

test("X article body rejects a login page or an unsafe redirect without fetching a second link", async (t) => {
  const { store, run, item } = setup(t);
  const redirect = "https://papers.example.test/redirect";
  const laterLink = "https://papers.example.test/later";
  const rows = [post("401", `详情 ${external} ${laterLink}`), post("402", `来源 ${redirect} ${laterLink}`)];
  const { requested } = await run(rows, {
    [external]: () => html("<main><p>Sign in to continue</p><form><input></form></main>"),
    [redirect]: () => Response.redirect("http://127.0.0.1/hidden"),
  });
  assert.deepEqual(requested.sort(), [external, redirect].sort());
  assert.equal(store.get("source:x-grok-builders").articleBody.failed, 2);
  assert.deepEqual(rows.map((row) => item(row.url).content), rows.map((row) => row.content));
});

test("X article body defers scoring on budget exhaustion and retries on the next round", async (t) => {
  const { store, cfg, run, item } = setup(t);
  const row = { ...post("501", `原文在这里 ${external}`), author: "karpathy" };
  cfg.articleBody.maxRequests = 0;
  const first = await run([row]);
  assert.deepEqual(first.scored, []);
  assert.equal(store.get("source:x-grok-builders").articleBody.deferred, 1);
  assert.deepEqual(item(row.url).articleBodyDeferral, { rounds: 1, firstDeferredAt: now });

  cfg.articleBody.maxRequests = 1;
  const second = await run([post("502", "另一条新帖")], { [external]: () => html() }, later);
  assert.deepEqual(second.requested, [external]);
  assert.equal(second.scored.find(({ url }) => url === row.url).content, `${row.content}\n\n原文摘录：\n${excerpt}`);
  assert.equal(item(row.url).score, 8);
  assert.equal(item(row.url).articleBodyDeferral, undefined);
});

for (const scenario of [
  { name: "shared quote in one batch", ids: ["81131", "81132"], quotes: ["81901", "81901"],
    bodies: ["New inference benchmark published", "Open source decoding toolkit available"] },
  { name: "shared quote across rounds", ids: ["81131", "81132"], quotes: ["81901", "81901"], historical: true,
    bodies: ["New inference benchmark published", "Open source decoding toolkit available"] },
  { name: "identical titles with different quotes", ids: ["81141", "81142"], quotes: ["81901", "81902"],
    title: "New AI release with public benchmarks", bodies: ["World model architecture publication", "Accessible image converter released"] },
]) {
  test(`X article body keeps scoring and delivery separate with ${scenario.name} and one shared external article`, async (t) => {
    const { store, cfg, run, item } = setup(t);
    const link = "https://example.test/releases/benchmarks";
    const rows = scenario.ids.map((id, index) => {
      const text = `${scenario.bodies[index]} ${link}`;
      const fx = formatFxPost({ id, text, created_at: now, quote: { id: scenario.quotes[index] } });
      return { ...post(id, text, { source: "x-grok-discover" }), ...fx,
        url: `https://x.com/${index ? "second" : "first"}/status/${id}`,
        ...(scenario.title && { title: scenario.title }) };
    });
    const responses = { [link]: () => html() };
    const rounds = scenario.historical
      ? [await run([rows[0]], responses), await run([rows[1]], responses, later, { prepare: true })]
      : [await run(rows, responses, later, { prepare: true })];
    assert.deepEqual(rounds.flatMap(({ requested }) => requested), [link]);
    const urls = rows.map(({ url }) => url).sort();
    const date = store.get("lastCollect").date;
    assert.deepEqual(rounds.flatMap(({ scored }) => scored).map(({ url }) => url).sort(), urls);
    assert.equal(store.get(`gemini-score:${date}`), 2);
    assert.equal(store.get("lastCollect").scoringDeduplicated, 0);
    assert.deepEqual(digest(store, date, cfg, later).groups.hardcore.map(({ url }) => url).sort(), urls);
    assert.deepEqual(alerts(store, cfg, later).alerts, []);
    for (const row of rows) {
      assert.equal(item(row.url).content, `${row.content}\n\n原文摘录：\n${excerpt}`);
      assert.equal(item(row.url).scoreMergedIds, undefined);
    }
  });
}

test("X article body skips pushed and scored posts before requesting their external articles", async (t) => {
  const { store, run, item } = setup(t);
  const pushed = post("701", `既有推送 ${external}`);
  const scored = post("702", "既有评分 https://papers.example.test/scored");
  for (const row of [pushed, scored]) {
    store.save({ ...row, id: itemId(row.url), firstSeen: now, lastSeen: now, date: "2026-12-05",
      ...(row === pushed ? { pushedAt: now, status: "未评分", score: null }
        : { status: "已评分", score: 8, reason: "既有评分" }) });
  }
  const result = await run([pushed, scored], {}, later);
  assert.deepEqual(result.requested, []);
  assert.deepEqual(result.scored, []);
  assert.equal(item(pushed.url).content, pushed.content);
  assert.equal(item(scored.url).content, scored.content);
  assert.equal(item(scored.url).score, 8);
});

test("X article body keeps the scored excerpt when a verified observation repeats the same post text", async (t) => {
  const { run, item } = setup(t);
  const row = post("801", `原文在这里 ${external}`);
  await run([row], { [external]: () => html() });
  const first = item(row.url);
  const second = await run([{ ...row, metricsFetchedAt: later, heat: { likes: 104 } }], {}, later);
  assert.deepEqual(second.requested, []);
  assert.deepEqual(second.scored, []);
  assert.equal(item(row.url).content, first.content);
  assert.equal(item(row.url).reason, first.reason);
});
