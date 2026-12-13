import { config as testConfig } from "../src/config.mjs";
testConfig.llm.backend = "off"; // Tests must never invoke a real CLI.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { config, sources } from "../src/config.mjs";
import { Store } from "../src/store.mjs";
import { ack, collect } from "../src/pipeline.mjs";
import { parse } from "../src/parsers.mjs";
import {
  cleanReadme,
  createArticleBodySupplement,
  extractArticleText,
  githubRepoFromUrl,
  isSafeArticleUrl,
} from "../src/article-body.mjs";

const now = "2026-12-05T08:00:00Z";
const later = "2026-12-05T08:05:00Z";
const afterRetry = "2026-12-05T14:05:00Z";
const after30Days = "2027-01-05T08:05:00Z";

const fixtureDir = new URL("./fixtures/article-body/", import.meta.url);
const realArticleHtml = fs.readFileSync(new URL("article-1.html", fixtureDir), "utf8");
const realReadme1 = fs.readFileSync(new URL("readme-1.md", fixtureDir), "utf8");
const realReadme2 = fs.readFileSync(new URL("readme-2.md", fixtureDir), "utf8");
const realHnItems = JSON.parse(fs.readFileSync(new URL("hn-items.json", fixtureDir), "utf8"));

const source = (id) => sources.find((entry) => entry.id === id);

function setup(t) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "news-article-body-"));
  const store = new Store(dir);
  const cfg = structuredClone(config);
  cfg.llm.backend = "off";
  cfg.articleBody.perHostMinIntervalMs = 0;
  const scored = [];
  const scorer = async (item, { phase }) => {
    if (phase === "score") scored.push(structuredClone(item));
    return { score: 8, reason: "测试评分", summary: "测试摘要" };
  };
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store, cfg, scored, scorer, now };
}

function hnRow(extra = {}) {
  return {
    source: "hn",
    direction: "hardcore",
    official: false,
    title: "My OpenAI Dot made a discovery without me asking",
    url: "https://echo.ls/dots-cwc",
    publishedAt: now,
    heat: { points: 250, comments: 42 },
    content: "My OpenAI Dot made a discovery without me asking",
    hnId: "50762625",
    ...extra,
  };
}

function ghRow(sourceId, repo, extra = {}) {
  return {
    source: sourceId,
    direction: "tools",
    official: false,
    title: repo,
    url: `https://github.com/${repo}`,
    publishedAt: sourceId === "github-trending" ? null : now,
    heat: { stars: 900, starsToday: 120 },
    content: `Short description for AI tool ${repo}`,
    repo,
    ...extra,
  };
}

function ghMetaResponse(url) {
  if (url.includes("/contributors")) return Response.json([{ id: 1 }, { id: 2 }, { id: 3 }]);
  if (url.includes("/releases")) return Response.json([{ id: 1 }]);
  return null;
}

test("AB-01 (D1/D2/D7) HN parser preserves hnId; collect enriches article + top 5 comments (skipping dead/deleted) before scoring; non-target & filtered rows untouched", async (t) => {
  const parsed = parse(source("hn"), {
    hits: [
      { objectID: "50762625", title: "AI model discovery", url: "https://echo.ls/dots-cwc", points: 250, num_comments: 42, created_at: now },
      { objectID: "bad-id", title: "AI fallback without numeric id", url: "https://example.test/no-id", points: 200, created_at: now },
    ],
  });
  assert.equal(parsed[0].hnId, "50762625");
  assert.equal("hnId" in parsed[1], false);

  const run = setup(t);
  const longComment = "C".repeat(360);
  const hnFixtures = {
    ...realHnItems,
    "50762625": {
      ...realHnItems["50762625"],
      kids: [999001, 999002, 50763484, 50763782, 50764306, 50764777, 999003, 50766786],
    },
    "999001": { id: 999001, type: "comment", deleted: true, text: "Deleted comment should not appear" },
    "999002": { id: 999002, type: "comment", dead: true, text: "Dead comment should not appear" },
    "999003": { id: 999003, type: "comment", text: longComment },
  };
  const requested = [];
  const fetcher = async (url) => {
    requested.push(String(url));
    if (url === "https://echo.ls/dots-cwc") {
      return new Response(realArticleHtml, { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (url === "https://example.test/legacy-no-hnid") {
      return new Response(realArticleHtml, { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    const hnMatch = String(url).match(/^https:\/\/hacker-news\.firebaseio\.com\/v0\/item\/(\d+)\.json$/);
    if (hnMatch && hnFixtures[hnMatch[1]]) {
      return Response.json(hnFixtures[hnMatch[1]]);
    }
    return new Response("not found", { status: 404 });
  };

  const rowsBySource = {
    hn: [
      hnRow(),
      // Below heat threshold: must NOT be fetched.
      hnRow({ title: "AI low heat story", url: "https://example.test/low-heat", heat: { points: 10 }, hnId: "111" }),
      // Legacy row without hnId: fetches external article only, never HN comments.
      hnRow({ title: "AI legacy article without hnId", url: "https://example.test/legacy-no-hnid", hnId: undefined }),
    ],
    "anthropic-engineering": [
      { source: "anthropic-engineering", direction: "hardcore", official: true, title: "Anthropic engineering post", url: "https://www.anthropic.com/engineering/test", publishedAt: now, heat: {}, content: "Official short text" },
    ],
  };

  await collect({
    ...run,
    sourceList: [source("hn"), source("anthropic-engineering")],
    collector: (s) => rowsBySource[s.id] ?? [],
    fetcher,
  });

  // Filtered-out row and non-target source were never requested.
  assert.ok(!requested.includes("https://example.test/low-heat"));
  assert.ok(!requested.includes("https://www.anthropic.com/engineering/test"));
  assert.equal(run.store.get("source:anthropic-engineering").articleBody, undefined);

  const enriched = run.scored.find((item) => item.url === "https://echo.ls/dots-cwc");
  assert.ok(enriched, "enriched item reached scorer");
  assert.equal(enriched.hnId, "50762625");
  assert.ok(enriched.content.length <= run.cfg.articleBody.maxContentChars);
  assert.ok(enriched.content.includes("\n\n原文摘录：\n"));
  assert.ok(enriched.content.includes("Since OpenAI unveiled dots in September 2026"));
  assert.ok(enriched.content.includes("\n\n高赞评论：\n"));
  assert.ok(!enriched.content.includes("Deleted comment should not appear"));
  assert.ok(!enriched.content.includes("Dead comment should not appear"));

  const commentLines = enriched.content.split("\n\n高赞评论：\n")[1].split("\n");
  assert.equal(commentLines.length, 5, "at most 5 top-level comments");
  for (const line of commentLines) {
    assert.ok(line.startsWith("- "));
    assert.ok(line.slice(2).length <= 300, `comment exceeded 300 chars: ${line.length}`);
  }
  // 6th valid kid (50766786) must not be fetched once 5 valid comments are collected.
  assert.ok(!requested.includes("https://hacker-news.firebaseio.com/v0/item/50766786.json"));

  // Legacy row without hnId has 原文摘录 but no 高赞评论.
  const legacy = run.scored.find((item) => item.url === "https://example.test/legacy-no-hnid");
  assert.ok(legacy.content.includes("\n\n原文摘录：\n"));
  assert.ok(!legacy.content.includes("高赞评论："));

  // Health metrics shape matches D7 strictly.
  const health = run.store.get("source:hn");
  assert.equal(health.status, "正常");
  assert.deepEqual(Object.keys(health.articleBody).sort(), ["cacheHits", "deferred", "failed", "requested", "succeeded"]);
  assert.equal(health.articleBody.succeeded, 2);
  assert.equal(health.articleBody.failed, 0);
  assert.equal(health.articleBody.deferred, 0);

  // Verify very long article + comments keeps comments intact within maxContentChars.
  const runCap = setup(t);
  runCap.cfg.articleBody.maxContentChars = 1200;
  const bigHtml = `<html><body><article><p>${"Alpha beta gamma delta. ".repeat(200)}</p></article></body></html>`;
  await collect({
    ...runCap,
    sourceList: [source("hn")],
    collector: () => [hnRow({ url: "https://example.test/very-long" })],
    fetcher: async (url) => {
      if (url === "https://example.test/very-long") {
        return new Response(bigHtml, { headers: { "content-type": "text/html" } });
      }
      const m = String(url).match(/\/item\/(\d+)\.json$/);
      if (m && realHnItems[m[1]]) return Response.json(realHnItems[m[1]]);
      return new Response("not found", { status: 404 });
    },
  });
  const cappedItem = runCap.store.items().find((i) => i.url === "https://example.test/very-long");
  assert.ok(cappedItem.content.length <= 1200);
  assert.ok(cappedItem.content.includes("原文摘录：\n"));
  assert.ok(cappedItem.content.includes("高赞评论：\n"));
});

test("AB-02 (D2) GitHub three sources fetch cleaned raw README; HN -> GitHub repo uses README API; Ask HN self-post fetches comments only", async (t) => {
  const run = setup(t);
  const seenRequests = [];
  const fetcher = async (url, init) => {
    const u = String(url);
    const meta = ghMetaResponse(u);
    if (meta) return meta;
    seenRequests.push({ url: u, accept: init?.headers?.Accept, auth: init?.headers?.Authorization });
    if (u === "https://raw.githubusercontent.com/mattpocock/skills/HEAD/README.md") {
      return new Response(realReadme1, { headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    if (u === "https://raw.githubusercontent.com/ravindu644/Droidspaces-OSS/HEAD/README.md") {
      return new Response(realReadme2, { headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    if (u === "https://raw.githubusercontent.com/org/established-ai/HEAD/README.md") {
      return new Response(
        '[![CI](https://img.shields.io/badge/ci-pass-green)](https://ci.example)\n<p align="center"><img src="logo.png"/></p>\n\n# Established AI\n\nUses `Vec<String>` for fast local inference.\n\n\n\nSecond paragraph.',
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }
    const hnMatch = u.match(/^https:\/\/hacker-news\.firebaseio\.com\/v0\/item\/(\d+)\.json$/);
    if (hnMatch && realHnItems[hnMatch[1]]) {
      return Response.json(realHnItems[hnMatch[1]]);
    }
    assert.fail(`Unexpected request: ${u}`);
  };

  const bySource = {
    "github-trending": [ghRow("github-trending", "mattpocock/skills")],
    "github-new": [ghRow("github-new", "ravindu644/Droidspaces-OSS")],
    "github-established": [ghRow("github-established", "org/established-ai")],
    "show-hn": [
      hnRow({
        source: "show-hn",
        direction: "tools",
        title: "Show HN: AI skills repo",
        url: "https://github.com/mattpocock/skills",
        hnId: "50746009",
      }),
    ],
    hn: [
      hnRow({
        title: "Ask HN: Best local AI agent setup?",
        url: "https://news.ycombinator.com/item?id=50762625",
        content: "Looking for practical local agent setups.",
        hnId: "50762625",
      }),
    ],
  };

  await collect({
    ...run,
    credentials: { github: "ghp_test_token" },
    sourceList: ["github-trending", "github-new", "github-established", "show-hn", "hn"].map(source),
    collector: (s) => bySource[s.id] ?? [],
    fetcher,
  });

  // Never fetched github.com HTML webpage or news.ycombinator.com HTML webpage.
  assert.ok(!seenRequests.some((r) => r.url.startsWith("https://github.com/")));
  assert.ok(!seenRequests.some((r) => r.url.startsWith("https://news.ycombinator.com/")));

  // Raw README URL verified (does not hit api.github.com).
  const readmeReq = seenRequests.find((r) => r.url === "https://raw.githubusercontent.com/mattpocock/skills/HEAD/README.md");
  assert.ok(readmeReq, "expected raw.githubusercontent.com README request");
  assert.ok(!seenRequests.some((r) => r.url.startsWith("https://api.github.com/")));

  // Badges & HTML tags stripped, code generics preserved, length capped.
  const est = run.store.items().find((i) => i.repo === "org/established-ai");
  assert.ok(est.content.includes("原文摘录：\n# Established AI"));
  assert.ok(est.content.includes("Vec<String>"));
  assert.ok(!est.content.includes("img.shields.io"));
  assert.ok(!est.content.includes("<img"));
  assert.ok(!est.content.includes("\n\n\n"));

  const trend = run.store.items().find((i) => i.repo === "mattpocock/skills");
  assert.ok(trend.content.length > 800 && trend.content.length <= 4000);
  assert.ok(!trend.content.includes("<picture"));

  const ghNew = run.store.items().find((i) => i.repo === "ravindu644/Droidspaces-OSS");
  assert.ok(ghNew.content.length > 800 && ghNew.content.length <= 4000);
  assert.ok(!ghNew.content.includes("<img"));

  // Ask HN self-post: comments only, no 原文摘录.
  const askHn = run.store.items().find((i) => i.url === "https://news.ycombinator.com/item?id=50762625");
  assert.ok(!askHn.content.includes("原文摘录："));
  assert.ok(askHn.content.includes("\n\n高赞评论：\n"));

  // Unit check: non-homepage GitHub URLs are not treated as repo homepages.
  assert.equal(githubRepoFromUrl("https://github.com/openai/codex"), "openai/codex");
  assert.equal(githubRepoFromUrl("https://github.com/openai/codex/issues/1"), null);
  assert.equal(githubRepoFromUrl("https://github.com/trending/python"), null);
});

test("AB-03 (D2/E5/FailureMode3) HTML extraction strips cookie banners, subscribe modals, nav, footer, scripts, styles, forms and supports fallback structures", () => {
  const noisyHtml = `<!doctype html><html><head><style>.x{color:red}</style><script>alert("xss")</script></head>
  <body class="cookie-consent-enabled">
    <nav><a href="/">Home</a> <a href="/pricing">Pricing</a> <a href="/login">Login</a></nav>
    <div id="onetrust-banner-sdk" class="cookie-banner"><p>We use cookies to personalize content and ads. Accept all cookies or manage consent.</p></div>
    <div class="newsletter-modal"><form><p>Subscribe to our newsletter for weekly updates!</p><input type="email"/><button>Subscribe</button></form></div>
    <aside class="sidebar"><p>Related posts: Buy our course</p></aside>
    <article>
      <h1>Practical KV Cache Quantization</h1>
      <p>We measured 4-bit KV cache quantization across 32k context windows on consumer GPUs and found a 2.8x throughput gain with less than 0.2% perplexity regression.</p>
      <p>The implementation replaces FP16 key-value blocks with per-group INT4 scales stored alongside each attention head.</p>
    </article>
    <footer><p>Copyright 2026 Example Corp. Privacy Policy. All rights reserved.</p></footer>
  </body></html>`;
  const extracted = extractArticleText(noisyHtml);
  assert.ok(extracted.startsWith("Practical KV Cache Quantization"), `unexpected start: ${extracted.slice(0, 80)}`);
  assert.ok(extracted.includes("2.8x throughput gain"));
  assert.ok(!/we use cookies|accept all cookies|subscribe to our newsletter|copyright 2026|alert\("xss"\)|buy our course/i.test(extracted));

  // Fallback 1: arXiv abstract page.
  const arxivHtml = `<html><body><header>arXiv.org</header><blockquote class="abstract"><span class="descriptor">Abstract:</span>We introduce a sparse routing architecture that reduces inference FLOPs by 45 percent while matching dense baseline accuracy on coding benchmarks.</blockquote></body></html>`;
  const arxivText = extractArticleText(arxivHtml);
  assert.ok(arxivText.startsWith("We introduce a sparse routing architecture"));

  // Fallback 2: minimalist essay without <article>/<main>, using <br><br> inside a table cell.
  const plainEssay = `<html><body><table><tr><td>First substantial paragraph explaining why static compilers benefit from intermediate representations.<br><br>Second substantial paragraph detailing register allocation strategies and benchmark latencies in real workloads.</td></tr></table></body></html>`;
  const essayText = extractArticleText(plainEssay);
  assert.ok(essayText.includes("static compilers benefit"));
  assert.ok(essayText.includes("register allocation strategies"));

  // README cleaning edge cases.
  const cleaned = cleanReadme("<!-- hidden -->\n[![Build](https://img.shields.io/a)](https://ci)\n![Logo](logo.png)\n\n# Demo\n\nBody text.\n\n\n\nMore text.");
  assert.equal(cleaned, "# Demo\n\nBody text.\n\nMore text.");
});

test("AB-04 (D4/E1/E4) Pushed items and already-scored uncached items are never fetched or altered, and no item becomes unscored", async (t) => {
  const run = setup(t);
  const pushedHn = hnRow({ title: "AI pushed story", url: "https://example.test/pushed-hn", hnId: "50762625" });
  const pushedOnly = hnRow({ title: "AI pushed legacy ack", url: "https://example.test/pushed-only", hnId: undefined });
  const scoredUncachedHn = hnRow({ title: "AI scored uncached story", url: "https://example.test/scored-uncached", hnId: "50746009" });
  const scoredUncachedGh = ghRow("github-new", "org/scored-uncached-repo");

  // Seed DB directly with pre-existing pushed and scored items (no articleBody cache!).
  const seedRun = setup(t);
  seedRun.cfg.articleBody.enabled = false;
  await collect({
    ...seedRun,
    sourceList: [source("hn"), source("github-new")],
    collector: (s) => (s.id === "hn" ? [pushedHn, pushedOnly, scoredUncachedHn] : [scoredUncachedGh]),
    fetcher: async (url) => ghMetaResponse(String(url)) ?? new Response("not found", { status: 404 }),
  });

  // Copy seeded items into run.store and ack pushed items.
  for (const item of seedRun.store.items()) {
    if (item.url === pushedOnly.url) {
      // Simulate an acked item with pushedAt set regardless of score state to exercise pushedAt guard directly.
      run.store.save({ ...item, score: null, summary: null, status: "未评分" });
    } else {
      run.store.save(item);
    }
  }
  ack(run.store, run.store.items().find((i) => i.url === pushedHn.url).id, now);
  ack(run.store, run.store.items().find((i) => i.url === pushedOnly.url).id, now);

  const beforePushed = structuredClone(run.store.items().find((i) => i.url === pushedHn.url));
  const beforePushedOnly = structuredClone(run.store.items().find((i) => i.url === pushedOnly.url));
  const beforeScoredHn = structuredClone(run.store.items().find((i) => i.url === scoredUncachedHn.url));
  const beforeScoredGh = structuredClone(run.store.items().find((i) => i.url === scoredUncachedGh.url));
  assert.ok(beforePushed.pushedAt);
  assert.ok(beforePushedOnly.pushedAt);
  assert.equal(beforeScoredHn.status, "已评分");
  assert.equal(beforeScoredGh.status, "已评分");

  const articleFetches = [];
  await collect({
    ...run,
    now: later,
    sourceList: [source("hn"), source("github-new")],
    collector: (s) => (s.id === "hn" ? [pushedHn, pushedOnly, scoredUncachedHn] : [scoredUncachedGh]),
    fetcher: async (url) => {
      const u = String(url);
      const meta = ghMetaResponse(u);
      if (meta) return meta;
      articleFetches.push(u);
      if (u.endsWith("/HEAD/README.md")) return new Response(realReadme1, { headers: { "content-type": "text/plain" } });
      const m = u.match(/\/item\/(\d+)\.json$/);
      if (m && realHnItems[m[1]]) return Response.json(realHnItems[m[1]]);
      return new Response(realArticleHtml, { headers: { "content-type": "text/html" } });
    },
  });

  // Zero network requests for pushed or scored-uncached items!
  assert.deepEqual(articleFetches, [], `Expected 0 articleBody fetches for pushed/scored items, got: ${articleFetches}`);

  // All items preserved content, summary, score, status untouched.
  for (const [label, before] of [
    ["pushedHn", beforePushed],
    ["pushedOnly", beforePushedOnly],
    ["scoredUncachedHn", beforeScoredHn],
    ["scoredUncachedGh", beforeScoredGh],
  ]) {
    const after = run.store.items().find((i) => i.id === before.id);
    assert.equal(after.content, before.content, `${label} content mutated`);
    assert.equal(after.summary, before.summary, `${label} summary mutated`);
    assert.equal(after.score, before.score, `${label} score mutated`);
    assert.equal(after.status, before.status, `${label} status mutated`);
    assert.equal(after.pushedAt, before.pushedAt, `${label} pushedAt mutated`);
  }
  assert.equal(run.scored.length, 0, "no item rescored");
});

test("AB-05 (D5/FailureMode1) 30-day cache & 6h failure cache; immediate 2nd run makes 0 requests, preserves enriched body, never shrinks or unscores", async (t) => {
  const run = setup(t);
  const okRow = hnRow({ url: "https://echo.ls/dots-cwc", hnId: "50762625" });
  const failRow = hnRow({ title: "AI broken link", url: "https://example.test/broken-404", hnId: undefined });
  const ghItem = ghRow("github-trending", "mattpocock/skills");

  let failStatus = 404;
  const fetches = [];
  const fetcher = async (url) => {
    const u = String(url);
    const meta = ghMetaResponse(u);
    if (meta) return meta;
    fetches.push(u);
    if (u === "https://echo.ls/dots-cwc") return new Response(realArticleHtml, { headers: { "content-type": "text/html" } });
    if (u === "https://example.test/broken-404") {
      return failStatus === 404
        ? new Response("missing", { status: 404 })
        : new Response(realArticleHtml, { headers: { "content-type": "text/html" } });
    }
    if (u === "https://raw.githubusercontent.com/mattpocock/skills/HEAD/README.md") return new Response(realReadme1, { headers: { "content-type": "text/plain" } });
    const m = u.match(/\/item\/(\d+)\.json$/);
    if (m && realHnItems[m[1]]) return Response.json(realHnItems[m[1]]);
    return new Response("not found", { status: 404 });
  };

  const collector = (s) => (s.id === "hn" ? [okRow, failRow] : [ghItem]);
  const common = { ...run, sourceList: [source("hn"), source("github-trending")], collector, fetcher };

  // Run 1: populates cache & scores items.
  await collect(common);
  const run1Requests = fetches.length;
  assert.ok(run1Requests > 0);
  const okAfter1 = structuredClone(run.store.items().find((i) => i.url === okRow.url));
  const ghAfter1 = structuredClone(run.store.items().find((i) => i.url === ghItem.url));
  assert.ok(okAfter1.content.includes("原文摘录：\n") && okAfter1.content.includes("高赞评论：\n"));
  assert.ok(ghAfter1.content.includes("原文摘录：\n"));
  assert.equal(okAfter1.status, "已评分");
  assert.equal(run.store.get("source:hn").articleBody.failed, 1);

  // Run 2 immediately after: 0 new network requests, identical content, 0 items turned unscored.
  fetches.length = 0;
  run.scored.length = 0;
  await collect({ ...common, now: later });
  assert.equal(fetches.length, 0, `Run 2 must make 0 network requests, got ${fetches}`);
  assert.equal(run.store.get("source:hn").articleBody.requested, 0);
  assert.ok(run.store.get("source:hn").articleBody.cacheHits >= 2);
  assert.equal(run.store.get("source:github-trending").articleBody.requested, 0);
  assert.equal(run.store.get("source:github-trending").articleBody.cacheHits, 1);
  assert.equal(run.store.items().find((i) => i.id === okAfter1.id).content, okAfter1.content);
  assert.equal(run.store.items().find((i) => i.id === okAfter1.id).status, "已评分");
  assert.equal(run.store.items().find((i) => i.id === ghAfter1.id).content, ghAfter1.content);
  assert.equal(run.scored.length, 0);

  // Known Failure Mode 1: re-collecting an already-enriched item (even unscored!) with short content must NOT shrink it.
  const runShrink = setup(t);
  await collect({
    ...runShrink,
    scorer: undefined,
    sourceList: [source("hn")],
    collector: () => [okRow],
    fetcher,
  });
  const enrichedUnscored = runShrink.store.items().find((i) => i.url === okRow.url);
  assert.ok(enrichedUnscored.content.length > 1000);
  runShrink.cfg.articleBody.enabled = false;
  await collect({
    ...runShrink,
    now: later,
    scorer: undefined,
    sourceList: [source("hn")],
    collector: () => [okRow], // raw short content only
    fetcher: async () => assert.fail("should not fetch when disabled"),
  });
  const afterShortReplay = runShrink.store.items().find((i) => i.url === okRow.url);
  assert.equal(afterShortReplay.content, enrichedUnscored.content, "enriched content must not be replaced by short content");

  // Cache TTL check: failure cache expires after retryHours (6h), success cache stays valid until 30 days.
  const runTtl = setup(t);
  fetches.length = 0;
  failStatus = 404;
  await collect({
    ...runTtl,
    scorer: undefined,
    sourceList: [source("hn")],
    collector: () => [okRow, failRow],
    fetcher,
  });
  const cache1 = runTtl.store.get("article-body-cache");
  assert.equal(cache1["https://echo.ls/dots-cwc"].expiresAt, Date.parse(now) + 720 * 3600000);
  assert.equal(cache1["https://example.test/broken-404"].expiresAt, Date.parse(now) + 6 * 3600000);

  // After 6h: broken-404 retries and recovers, echo.ls still hits 30-day cache.
  fetches.length = 0;
  failStatus = 200;
  await collect({
    ...runTtl,
    now: afterRetry,
    scorer: undefined,
    sourceList: [source("hn")],
    collector: () => [okRow, failRow],
    fetcher,
  });
  assert.deepEqual(fetches, ["https://example.test/broken-404"]);
  assert.ok(runTtl.store.items().find((i) => i.url === failRow.url).content.includes("原文摘录：\n"));

  // After 30 days: cache entries expire.
  const expiredSupplement = createArticleBodySupplement({
    store: runTtl.store,
    cfg: runTtl.cfg,
    fetcher: async () => new Response(realArticleHtml, { headers: { "content-type": "text/html" } }),
    credentials: {},
    now: after30Days,
  });
  const testRows = [hnRow({ url: "https://echo.ls/dots-cwc", hnId: undefined })];
  const after30Metrics = await expiredSupplement.enrich(source("hn"), testRows);
  assert.equal(after30Metrics.requested, 1);
});

test("AB-06 (D6/FailureMode2/FailureMode4) Timeout, 404, GitHub 403, non-HTML, >2MB, SSRF URLs, and request budget cap isolate failures cleanly", async (t) => {
  // SSRF / URL safety checks.
  for (const unsafe of [
    "http://localhost/secret",
    "https://sub.localhost/secret",
    "http://127.0.0.1/secret",
    "http://10.0.0.1/internal",
    "http://172.16.0.5/internal",
    "http://192.168.1.1/router",
    "http://169.254.169.254/latest/meta-data/",
    "http://[::1]/secret",
    "http://8.8.8.8/ip-literal",
    "http://intranet/admin",
    "http://printer.local/status",
    "http://svc.internal/metrics",
    "ftp://example.com/file",
    "file:///etc/passwd",
    "javascript:alert(1)",
  ]) {
    assert.equal(isSafeArticleUrl(unsafe), false, `must reject unsafe URL: ${unsafe}`);
  }
  assert.equal(isSafeArticleUrl("https://example.com/post"), true);

  // Failure isolation: timeout, 404, PDF, video, image, >2MB, unsafe host, GitHub 403, plus 1 valid row.
  const run = setup(t);
  run.cfg.articleBody.maxBytes = 10000; // 10KB cap for fast >maxBytes test (default 2MB checked in AB-07)
  const called = [];
  const rows = [
    hnRow({ title: "AI timeout case", url: "https://example.test/timeout", hnId: undefined }),
    hnRow({ title: "AI 404 case", url: "https://example.test/404", hnId: undefined }),
    hnRow({ title: "AI pdf content-type", url: "https://example.test/doc", hnId: undefined }),
    hnRow({ title: "AI video content-type", url: "https://example.test/vid", hnId: undefined }),
    hnRow({ title: "AI image content-type", url: "https://example.test/img", hnId: undefined }),
    hnRow({ title: "AI oversize page", url: "https://example.test/huge", hnId: undefined }),
    hnRow({ title: "AI localhost unsafe", url: "http://127.0.0.1/secret", hnId: undefined }),
    hnRow({ title: "AI valid page", url: "https://echo.ls/dots-cwc", hnId: undefined }),
  ];
  const gh403 = ghRow("github-trending", "org/rate-limited-ai");

  const result = await collect({
    ...run,
    sourceList: [source("hn"), source("github-trending")],
    collector: (s) => (s.id === "hn" ? rows : [gh403]),
    fetcher: async (url) => {
      const u = String(url);
      const meta = ghMetaResponse(u);
      if (meta) return meta;
      called.push(u);
      if (u.endsWith("/timeout")) throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      if (u.endsWith("/404")) return new Response("not found", { status: 404 });
      if (u.endsWith("/doc")) return new Response("%PDF-1.7 binary", { headers: { "content-type": "application/pdf" } });
      if (u.endsWith("/vid")) return new Response("mp4", { headers: { "content-type": "video/mp4" } });
      if (u.endsWith("/img")) return new Response("png", { headers: { "content-type": "image/png" } });
      if (u.endsWith("/huge")) return new Response(`<html><body><article><p>${"x".repeat(12000)}</p></article></body></html>`, { headers: { "content-type": "text/html" } });
      if (u.endsWith("/rate-limited-ai/HEAD/README.md")) return new Response("API rate limit exceeded", { status: 403 });
      if (u === "https://echo.ls/dots-cwc") return new Response(realArticleHtml, { headers: { "content-type": "text/html" } });
      return new Response("not found", { status: 404 });
    },
  });

  // Never called fetcher for localhost/IP literal.
  assert.ok(!called.includes("http://127.0.0.1/secret"));
  // Source status unaffected, all rows stored with original content when failed.
  assert.equal(result.failed, 0);
  assert.equal(run.store.get("source:hn").status, "正常");
  assert.equal(run.store.get("source:github-trending").status, "正常");
  assert.equal(run.store.get("source:hn").articleBody.succeeded, 1);
  assert.equal(run.store.get("source:hn").articleBody.failed, 7);
  assert.equal(run.store.get("source:github-trending").articleBody.failed, 1);
  assert.equal(run.store.items().find((i) => i.url === "https://example.test/doc").content, "My OpenAI Dot made a discovery without me asking");
  assert.equal(run.store.items().find((i) => i.url === "https://github.com/org/rate-limited-ai").content, gh403.content);
  assert.ok(run.store.items().find((i) => i.url === "https://echo.ls/dots-cwc").content.includes("原文摘录：\n"));

  // Budget cap (maxRequests counts HN comment requests too) and deferred tracking.
  const runCap = setup(t);
  runCap.cfg.articleBody.maxRequests = 3;
  const capCalls = [];
  await collect({
    ...runCap,
    scorer: undefined,
    sourceList: [source("hn")],
    collector: () => [
      hnRow({ title: "AI item 1", url: "https://a.example.test/1", hnId: "50762625" }),
      hnRow({ title: "AI item 2", url: "https://b.example.test/2", hnId: undefined }),
      hnRow({ title: "AI item 3", url: "https://c.example.test/3", hnId: undefined }),
      hnRow({ title: "AI item 4", url: "https://d.example.test/4", hnId: undefined }),
    ],
    fetcher: async (url) => {
      capCalls.push(String(url));
      return new Response(realArticleHtml, { headers: { "content-type": "text/html" } });
    },
  });
  assert.equal(capCalls.length, 3, "must strictly obey articleBody.maxRequests");
  assert.equal(runCap.store.get("source:hn").articleBody.requested, 3);
  // Item 1 (article fetched, HN comments deferred) + Item 4 (article deferred) => 2 deferred under G4.
  assert.equal(runCap.store.get("source:hn").articleBody.deferred, 2);

  // Per-host cap (20 default; tested with 2 here).
  const runHost = setup(t);
  runHost.cfg.articleBody.perHostMaxRequests = 2;
  const hostCalls = [];
  await collect({
    ...runHost,
    scorer: undefined,
    sourceList: [source("hn")],
    collector: () => [1, 2, 3].map((n) => hnRow({ title: `AI host item ${n}`, url: `https://same.example.test/${n}`, hnId: undefined })),
    fetcher: async (url) => {
      hostCalls.push(String(url));
      return new Response(realArticleHtml, { headers: { "content-type": "text/html" } });
    },
  });
  assert.equal(hostCalls.length, 2);
  assert.equal(runHost.store.get("source:hn").articleBody.deferred, 1);
});

test("AB-07 (D7) settings defaults and docs/输出字段.md contract match specification", () => {
  assert.equal(config.articleBody.enabled, true);
  assert.equal(config.articleBody.maxContentChars, 4000);
  assert.equal(config.articleBody.maxRequests, 60);
  assert.equal(config.articleBody.timeoutMs, 15000);
  assert.equal(config.articleBody.maxBytes, 2 * 1024 * 1024);
  assert.equal(config.articleBody.cacheHours, 720);
  assert.equal(config.articleBody.hnCommentsLimit, 5);
  assert.equal(config.articleBody.hnCommentMaxChars, 300);
  assert.equal(config.articleBody.perHostMaxRequests, 20);
  assert.equal(config.articleBody.perHostMinIntervalMs, 2000);

  const doc = fs.readFileSync(new URL("../docs/输出字段.md", import.meta.url), "utf8");
  assert.match(doc, /articleBody:\s*\{requested,\s*succeeded,\s*failed,\s*cacheHits,\s*deferred\}/);
  assert.match(doc, /hnId/);
});

const realRawReadme = fs.readFileSync(new URL("raw-readme-sample.md", fixtureDir), "utf8");

test("R1-G1 (D6) Redirects use manual mode, check each hop before requesting, reject unsafe hosts with 0 requests, enforce <=5 hops and budget", async (t) => {
  const unsafeTargets = [
    "http://localhost/secret",
    "http://127.0.0.1/secret",
    "http://10.0.0.1/internal",
    "http://intranet.local/panel",
  ];
  for (const target of unsafeTargets) {
    const run = setup(t);
    const seen = [];
    const entry = hnRow({ title: "AI redirect safety test", url: "https://public.example.test/start", hnId: undefined });
    await collect({
      ...run,
      sourceList: [source("hn")],
      collector: () => [entry],
      fetcher: async (url, init) => {
        seen.push({ url: String(url), redirect: init?.redirect });
        if (String(url) === "https://public.example.test/start") {
          return new Response(null, { status: 302, headers: { location: target } });
        }
        assert.fail(`Unsafe redirect target must never be requested: ${url}`);
      },
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].redirect, "manual");
    const targetHost = new URL(target).hostname;
    assert.equal(seen.filter((s) => new URL(s.url).hostname === targetHost).length, 0);
    assert.equal(run.store.items().find((i) => i.url === entry.url).content, entry.content);
    assert.equal(run.store.get("source:hn").articleBody.failed, 1);
  }

  // Relative redirect followed safely, every hop counted in maxRequests, >5 hops rejected.
  const runValid = setup(t);
  const validSeen = [];
  await collect({
    ...runValid,
    sourceList: [source("hn")],
    collector: () => [hnRow({ title: "AI valid hop chain", url: "https://hop.example.test/a", hnId: undefined })],
    fetcher: async (url, init) => {
      assert.equal(init?.redirect, "manual");
      validSeen.push(String(url));
      if (String(url) === "https://hop.example.test/a") return new Response(null, { status: 301, headers: { location: "/b" } });
      if (String(url) === "https://hop.example.test/b") return new Response(null, { status: 302, headers: { location: "https://final.example.test/post" } });
      return new Response(realArticleHtml, { headers: { "content-type": "text/html" } });
    },
  });
  assert.deepEqual(validSeen, ["https://hop.example.test/a", "https://hop.example.test/b", "https://final.example.test/post"]);
  assert.equal(runValid.store.get("source:hn").articleBody.requested, 3);
  assert.equal(runValid.store.get("source:hn").articleBody.succeeded, 1);

  // >5 hops stops at 5 redirects (6 total requests).
  const runLoop = setup(t);
  let hopCount = 0;
  await collect({
    ...runLoop,
    sourceList: [source("hn")],
    collector: () => [hnRow({ title: "AI too many hops", url: "https://loop.example.test/0", hnId: undefined })],
    fetcher: async (url, init) => {
      assert.equal(init?.redirect, "manual");
      hopCount++;
      return new Response(null, { status: 302, headers: { location: `https://loop.example.test/${hopCount}` } });
    },
  });
  assert.equal(hopCount, 6);
  assert.equal(runLoop.store.get("source:hn").articleBody.failed, 1);
});

test("TD1 collect passes explicit DNS lookup through to external-article enrichment", async (t) => {
  const run = setup(t);
  const row = hnRow({ title: "AI DNS safety test", url: "https://article.example.test/story", hnId: undefined });
  const calls = [];
  await collect({
    ...run,
    sourceList: [source("hn")],
    collector: () => [row],
    lookup: async (host, options) => {
      calls.push(["lookup", host, options]);
      return [{ address: "169.254.169.254", family: 4 }];
    },
    fetcher: async (url) => {
      calls.push(["request", url]);
      return new Response(realArticleHtml, { headers: { "content-type": "text/html" } });
    },
  });
  assert.deepEqual(calls, [["lookup", "article.example.test", { all: true }]]);
  assert.equal(run.store.get("source:hn").articleBody.requested, 0);
  assert.equal(run.store.get("source:hn").articleBody.failed, 1);
  assert.equal(run.scored[0].content, row.content);
});

for (const sourceId of ["lobsters-ai", "mario-zechner"]) {
  test(`TD3 collect enriches ${sourceId} excerpts using the configured Fake-IP opt-in`, async (t) => {
    const run = setup(t);
    const feed = source(sourceId);
    assert.ok(feed, sourceId);
    const url = "https://reader.example.test/story";
    const landing = "https://archive.example.test/story";
    const [row] = parse(feed, `<rss><channel><item>
      <title>AI inference benchmark</title><link>${url}</link>
      <pubDate>${new Date(now).toUTCString()}</pubDate><description>Short technical excerpt.</description>
    </item></channel></rss>`);
    const lookups = [];
    const requests = [];
    await collect({
      ...run,
      sourceList: [feed],
      collector: () => [row],
      lookup: async (host, options) => {
        lookups.push([host, options]);
        return [{ address: host === "reader.example.test" ? "198.18.0.74" : "198.18.0.138", family: 4 }];
      },
      fetcher: async (target) => {
        requests.push(target);
        if (target === url) return new Response(null, { status: 302, headers: { location: landing } });
        return new Response(realArticleHtml, { headers: { "content-type": "text/html" } });
      },
    });
    assert.deepEqual(lookups, [
      ["reader.example.test", { all: true }], ["archive.example.test", { all: true }],
    ]);
    assert.deepEqual(requests, [url, landing]);
    assert.equal(run.store.get(`source:${sourceId}`).articleBody.succeeded, 1);
    assert.match(run.scored[0].content, /^Short technical excerpt\.\n\n原文摘录：\n./);
  });
}

test("TD3 daily collection verifies 30 cold GitHub repositories before exhausting the budget", async (t) => {
  const run = setup(t);
  run.cfg.articleBody.enabled = false;
  const sourceId = "github-trending";
  const rows = Array.from({ length: 31 }, (_, index) =>
    ghRow(sourceId, `inference-org/ai-project-${index + 1}`));
  const requests = [];
  await collect({
    ...run,
    sourceList: [source(sourceId)],
    collector: () => rows,
    fetcher: async (url) => {
      requests.push(url);
      return ghMetaResponse(url);
    },
  });
  const items = run.store.items();
  assert.equal(items.length, 31);
  assert.equal(requests.length, 60);
  assert.equal(run.cfg.github.enrichLimit, 30);
  const verified = items.filter((item) => item.evidenceStatus === "verified");
  assert.equal(verified.length, 30);
  assert.ok(verified.every((item) => item.suspicious.length === 0));
  const [exhausted] = items.filter((item) => item.evidenceStatus === "unverified");
  assert.deepEqual(exhausted.suspicious, ["元数据核查配额耗尽"]);
});

test("R1-G2 (D4/D2) GitHub README uses raw.githubusercontent.com without consuming api.github.com quota for scored rows", async (t) => {
  const run = setup(t);
  const ghSource = { ...source("github-trending"), threshold: {} };
  const newRepo = ghRow("github-trending", "review-owner/new-benchmark");
  const scoredRepo = ghRow("github-trending", "review-owner/known-engine");
  const old = {
    ...scoredRepo,
    id: "scored-quota",
    status: "已评分",
    score: 8,
    summary: "Previous score and summary",
    date: now.slice(0, 10),
    firstSeen: now,
    lastSeen: now,
  };
  run.store.save(old);

  const apiCalls = [];
  const rawCalls = [];
  await collect({
    ...run,
    scorer: undefined,
    sourceList: [ghSource],
    collector: () => [newRepo, scoredRepo],
    fetcher: async (url) => {
      const u = String(url);
      if (u.startsWith("https://raw.githubusercontent.com/")) {
        rawCalls.push(u);
        if (u === "https://raw.githubusercontent.com/review-owner/new-benchmark/HEAD/README.md") {
          return new Response(realRawReadme, { headers: { "content-type": "text/plain; charset=utf-8" } });
        }
        return new Response("not found", { status: 404 });
      }
      if (u.startsWith("https://api.github.com/")) {
        // Baseline needs exactly 4 GitHub API requests (2 repos x contributors+releases); 5th gets 403.
        const status = apiCalls.length < 4 ? 200 : 403;
        apiCalls.push({ url: u, status });
        if (status === 403) return new Response("rate limited", { status: 403 });
        return Response.json([{ id: 1 }, { id: 2 }, { id: 3 }]);
      }
      assert.fail(`Unexpected URL: ${u}`);
    },
  });

  assert.deepEqual(rawCalls, ["https://raw.githubusercontent.com/review-owner/new-benchmark/HEAD/README.md"]);
  assert.equal(apiCalls.length, 4);
  assert.ok(apiCalls.every((c) => c.status === 200));
  const updatedOld = run.store.items().find((i) => i.id === old.id);
  assert.equal(updatedOld.content, old.content);
  assert.equal(updatedOld.summary, old.summary);
  assert.equal(updatedOld.score, old.score);
  assert.equal(updatedOld.status, old.status);
  const savedNew = run.store.items().find((i) => i.repo === "review-owner/new-benchmark");
  assert.ok(savedNew.content.includes("原文摘录：\n# Chrome DevTools for agents"));
});

test("R1-G3 (Merge Integrity) Supplemented body only follows its own normalized URL across official and 8-cell matrix", async (t) => {
  const sampleText = "Benchmarks measured reduced memory use across varied inference workloads. ".repeat(80);
  const sampleHtml = `<article><p>${sampleText}</p></article>`;
  const officialSource = { id: "review-official", official: true, direction: "hardcore", type: "rss" };
  const hnSource = { ...source("hn"), aiOnly: false };

  // 1. Official representative source integrity.
  const runOff = setup(t);
  const oldOfficial = {
    id: "official-root",
    source: officialSource.id,
    official: true,
    direction: "hardcore",
    title: "AI inference library stable release",
    url: "https://review.example/official-canonical",
    publishedAt: now,
    heat: {},
    content: "Canonical publisher content",
    status: "未评分",
    score: null,
    summary: null,
    date: now.slice(0, 10),
    firstSeen: now,
    lastSeen: now,
  };
  runOff.store.save(oldOfficial);
  const secondaryHn = hnRow({
    title: oldOfficial.title,
    url: "https://review.example/secondary-story",
    content: "Brief secondary",
    hnId: undefined,
  });
  await collect({
    ...runOff,
    scorer: undefined,
    sourceList: [hnSource, officialSource],
    collector: (s) => (s.id === "hn" ? [secondaryHn] : []),
    fetcher: async () => new Response(`<article><p>Secondary outlet commentary. ${sampleText}</p></article>`, { headers: { "content-type": "text/html" } }),
  });
  const officialAfter = runOff.store.items().find((i) => i.id === oldOfficial.id);
  assert.equal(officialAfter.url, "https://review.example/official-canonical");
  assert.equal(officialAfter.content, "Canonical publisher content");

  // 2. Full 8-cell matrix (fresh x isOfficial x scored): representative content must never come from a different URL.
  const older = "2026-11-20T08:00:00Z";
  for (const fresh of [true, false]) {
    for (const isOfficial of [true, false]) {
      for (const scored of [true, false]) {
        const runM = setup(t);
        const old = {
          id: "matrix",
          source: "hn",
          direction: "hardcore",
          official: false,
          title: "Matching AI tool release",
          url: "https://review.example/matrix-old",
          publishedAt: fresh ? now : older,
          heat: { points: 300 },
          content: "Stored\n\n原文摘录：\n" + sampleText.slice(0, 1200),
          status: scored ? "已评分" : "未评分",
          score: scored ? 7 : null,
          summary: scored ? "Previous summary" : null,
          date: now.slice(0, 10),
          firstSeen: fresh ? now : older,
          lastSeen: now,
        };
        runM.store.save(old);
        const selected = isOfficial ? officialSource : hnSource;
        const incoming = {
          source: selected.id,
          direction: "hardcore",
          official: isOfficial,
          title: old.title,
          url: "https://review.example/matrix-new",
          publishedAt: now,
          heat: { points: 300 },
          content: "Brief matrix-new",
        };
        await collect({
          ...runM,
          scorer: undefined,
          sourceList: [selected],
          collector: () => [incoming],
          fetcher: async () => new Response(sampleHtml, { headers: { "content-type": "text/html" } }),
        });
        const updated = runM.store.items().find((i) => i.id === old.id);
        if (updated.url === "https://review.example/matrix-new") {
          assert.ok(!updated.content.startsWith("Stored\n\n原文摘录：\n"),
            `stale old-URL excerpt leaked onto new-URL representative (${fresh}/${isOfficial}/${scored})`);
        } else {
          assert.equal(updated.url, "https://review.example/matrix-old");
          assert.ok(updated.content.startsWith("Stored\n\n原文摘录：\n"),
            `old-URL representative should keep its own stored content (${fresh}/${isOfficial}/${scored})`);
        }
      }
    }
  }
});

test("R1-G4 (D6/D7) Partial or zero-remaining HN comments count as deferred, not succeeded, not 30-day cached, and complete on next run", async (t) => {
  const sampleText = "Benchmarks measured reduced memory use across varied inference workloads. ".repeat(40);
  const kidOf = (u) => u.match(/\/item\/(\d+)\.json$/)?.[1];
  const hnFixture = (u) => {
    switch (kidOf(u)) {
      case "700": return Response.json({ kids: [71, 72, 73, 74, 75, 76, 77] });
      case "71": return Response.json({ deleted: true, text: "Removed" });
      case "74": return Response.json({ dead: true, text: "Removed" });
      case undefined: return new Response(`<article><p>${sampleText}</p></article>`, { headers: { "content-type": "text/html" } });
      default: return Response.json({ type: "comment", text: `Comment ${kidOf(u)}` });
    }
  };

  // Scenario A: maxRequests=1 -> article fetched, 0 remaining for comments -> deferred, NOT succeeded, hnKey not cached.
  const runZero = setup(t);
  runZero.cfg.articleBody.maxRequests = 1;
  const itemA = hnRow({ url: "https://review.example/no-comments-budget", hnId: "700" });
  const callsA = [];
  await collect({
    ...runZero,
    scorer: undefined,
    sourceList: [source("hn")],
    collector: () => [itemA],
    fetcher: async (u) => { callsA.push(String(u)); return hnFixture(String(u)); },
  });
  assert.equal(runZero.store.get("source:hn").articleBody.deferred, 1);
  assert.equal(runZero.store.get("source:hn").articleBody.succeeded, 0);
  assert.equal(runZero.store.get("article-body-cache")["https://news.ycombinator.com/item?id=700"], undefined);
  // Next run with enough budget completes comments without re-fetching article.
  callsA.length = 0;
  runZero.cfg.articleBody.maxRequests = 20;
  await collect({
    ...runZero,
    now: later,
    scorer: undefined,
    sourceList: [source("hn")],
    collector: () => [itemA],
    fetcher: async (u) => { callsA.push(String(u)); return hnFixture(String(u)); },
  });
  assert.ok(!callsA.includes("https://review.example/no-comments-budget"), "article must come from cache");
  assert.equal(runZero.store.get("source:hn").articleBody.succeeded, 1);
  assert.equal(runZero.store.get("source:hn").articleBody.deferred, 0);
  const completedA = runZero.store.items().find((i) => i.url === itemA.url);
  assert.ok(completedA.content.includes("原文摘录：\n") && completedA.content.includes("高赞评论：\n"));

  // Scenario B: maxRequests=4 -> partial comments (only 1 comment fetched before cap) -> deferred, NOT succeeded, hnKey not cached.
  const runPartial = setup(t);
  runPartial.cfg.articleBody.maxRequests = 4;
  const itemB = hnRow({ url: "https://review.example/partial", hnId: "700" });
  await collect({
    ...runPartial,
    scorer: undefined,
    sourceList: [source("hn")],
    collector: () => [itemB],
    fetcher: async (u) => hnFixture(String(u)),
  });
  assert.equal(runPartial.store.get("source:hn").articleBody.deferred, 1);
  assert.equal(runPartial.store.get("source:hn").articleBody.succeeded, 0);
  assert.equal(runPartial.store.get("article-body-cache")["https://news.ycombinator.com/item?id=700"], undefined);
  // Next run completes all 5 valid comments (72, 73, 75, 76, 77).
  runPartial.cfg.articleBody.maxRequests = 20;
  await collect({
    ...runPartial,
    now: later,
    scorer: undefined,
    sourceList: [source("hn")],
    collector: () => [itemB],
    fetcher: async (u) => hnFixture(String(u)),
  });
  const completedB = runPartial.store.items().find((i) => i.url === itemB.url);
  assert.equal(runPartial.store.get("source:hn").articleBody.succeeded, 1);
  assert.equal(runPartial.store.get("source:hn").articleBody.deferred, 0);
  const commentsB = completedB.content.split("高赞评论：\n")[1].split("\n");
  assert.equal(commentsB.length, 5);
  assert.ok(commentsB[0].includes("Comment 72") && commentsB[4].includes("Comment 77"));
});

test("R1-G5 (D2) Unicode-safe truncation, assembly priority order, and pre-request skip for near/over-limit original content", async (t) => {
  // 1. Unicode excerpt cut: must be well-formed.
  const runU1 = setup(t);
  const suppU1 = createArticleBodySupplement({
    ...runU1,
    fetcher: async () => new Response(`<article><p>${"😀".repeat(4000)}</p></article>`, { headers: { "content-type": "text/html" } }),
  });
  const rowsU1 = [hnRow({ url: "https://u1.example.test/post", content: "A", hnId: undefined })];
  await suppU1.enrich(source("hn"), rowsU1);
  assert.ok(rowsU1[0].content.length <= 4000);
  assert.equal(rowsU1[0].content.isWellFormed(), true);

  // 2. Unicode comment cut at 300 boundary: must be well-formed.
  const runU2 = setup(t);
  const suppU2 = createArticleBodySupplement({
    ...runU2,
    fetcher: async (u) => {
      if (String(u).endsWith("/701.json")) return Response.json({ kids: [81] });
      if (String(u).endsWith("/81.json")) return Response.json({ type: "comment", text: "a".repeat(299) + "😀" });
      return new Response("<article><p>" + "Solid technical benchmark paragraph. ".repeat(10) + "</p></article>", { headers: { "content-type": "text/html" } });
    },
  });
  const rowsU2 = [hnRow({ url: "https://u2.example.test/post", content: "Brief", hnId: "701" })];
  await suppU2.enrich(source("hn"), rowsU2);
  assert.equal(rowsU2[0].content.isWellFormed(), true);
  const cLine = rowsU2[0].content.split("高赞评论：\n")[1];
  assert.ok(cLine.startsWith("- ") && cLine.slice(2).length <= 300);

  // 3. Long original content (>= limit) & negative limit: skipped BEFORE any request, metrics null, content untouched.
  for (const [label, origContent, limit] of [
    ["over-limit 4100", "文".repeat(4100), 4000],
    ["near-limit 3995", "文".repeat(3995), 4000],
    ["negative limit", "Brief", -1],
  ]) {
    const runSkip = setup(t);
    runSkip.cfg.articleBody.maxContentChars = limit;
    const called = [];
    const suppSkip = createArticleBodySupplement({
      ...runSkip,
      fetcher: async (u) => { called.push(String(u)); return new Response("<article><p>Body</p></article>", { headers: { "content-type": "text/html" } }); },
    });
    const rowsSkip = [hnRow({ url: "https://skip.example.test/post", content: origContent, hnId: "701" })];
    const metrics = await suppSkip.enrich(source("hn"), rowsSkip);
    assert.deepEqual(called, [], `${label}: must make 0 requests`);
    assert.equal(metrics, null, `${label}: metrics must be null`);
    assert.equal(rowsSkip[0].content, origContent, `${label}: original content must stay untouched`);
  }

  // 4. Tight assembly budget: original untouched, excerpt cut first, then drop comments from 5th backwards keeping >=1 complete comment.
  const runTight = setup(t);
  runTight.cfg.articleBody.maxContentChars = 500;
  const suppTight = createArticleBodySupplement({
    ...runTight,
    fetcher: async (u) => {
      const m = String(u).match(/\/item\/(\d+)\.json$/);
      if (m?.[1] === "702") return Response.json({ kids: [1, 2, 3, 4, 5] });
      if (m) return Response.json({ type: "comment", text: `Comment_${m[1]}_` + "X".repeat(120) });
      return new Response("<article><p>" + "Article sentence. ".repeat(80) + "</p></article>", { headers: { "content-type": "text/html" } });
    },
  });
  const rowsTight = [hnRow({ url: "https://tight.example.test/post", content: "Original lead text.", hnId: "702" })];
  const mTight = await suppTight.enrich(source("hn"), rowsTight);
  assert.equal(mTight.succeeded, 1);
  assert.ok(rowsTight[0].content.length <= 500);
  assert.equal(rowsTight[0].content.isWellFormed(), true);
  assert.ok(rowsTight[0].content.startsWith("Original lead text."));
  assert.ok(rowsTight[0].content.includes("原文摘录：\n"));
  assert.ok(rowsTight[0].content.includes("高赞评论：\n- Comment_1_" + "X".repeat(120)), "at least 1 complete comment must remain");
  assert.ok(!rowsTight[0].content.includes("Comment_5_"), "trailing comments dropped from end");
});

test("R1-G6 (D2) arXiv runs common sanitization first and README strips all HTML tags outside fenced code blocks", () => {
  const arxivHtml = "<blockquote class='abstract'><script>DISCARD_SCRIPT</script><nav>DISCARD_NAV</nav><p>We present a sparse attention kernel that reduces memory bandwidth by half across long contexts.</p></blockquote>";
  const arxivText = extractArticleText(arxivHtml);
  assert.ok(!arxivText.includes("DISCARD_SCRIPT"));
  assert.ok(!arxivText.includes("DISCARD_NAV"));
  assert.ok(arxivText.startsWith("We present a sparse attention kernel"));

  const readmeInput = [
    "<article><section>Example documentation for processing large amounts of training data.</section><custom-element>Extra</custom-element></article>",
    "",
    "Uses `Vec<String>` inline.",
    "",
    "```html",
    "<custom-element class=\"demo\">Keep literal code</custom-element>",
    "```",
  ].join("\n");
  const cleaned = cleanReadme(readmeInput);
  assert.ok(!/<article>|<section>|<custom-element>Extra/i.test(cleaned), `unexpected retained HTML: ${cleaned}`);
  assert.ok(cleaned.includes("Example documentation for processing large amounts of training data."));
  assert.ok(cleaned.includes("Extra"));
  assert.ok(cleaned.includes("`Vec<String>`"));
  assert.ok(cleaned.includes('<custom-element class="demo">Keep literal code</custom-element>'), "fenced code block must stay literal");
});

test("R1-G7 (D4/E4) Merge guards in pipeline.mjs protect same-URL stale body and prevent overwriting scored row even if incoming carries body", async (t) => {
  // Merge guard A: stale old item with supplemented body + fresh un-enriched incoming with SAME URL -> keeps old body.
  const runStale = setup(t);
  runStale.cfg.articleBody.enabled = false;
  const oldStale = {
    id: "same-url-stale",
    source: "hn",
    direction: "hardcore",
    official: false,
    title: "AI runtime deep dive",
    url: "https://same.example.test/article",
    publishedAt: "2026-11-20T08:00:00Z",
    heat: { points: 200 },
    content: "Brief\n\n原文摘录：\nPreviously captured detailed article body.",
    status: "未评分",
    score: null,
    summary: null,
    date: "2026-11-20",
    firstSeen: "2026-11-20T08:00:00Z",
    lastSeen: "2026-11-20T08:00:00Z",
  };
  runStale.store.save(oldStale);
  await collect({
    ...runStale,
    scorer: undefined,
    sourceList: [source("hn")],
    collector: () => [hnRow({ title: oldStale.title, url: oldStale.url, content: "Brief", hnId: undefined })],
    fetcher: async () => assert.fail("no fetch when disabled"),
  });
  assert.equal(runStale.store.items().find((i) => i.id === oldStale.id).content, oldStale.content);

  // Merge guard B: scored old item with short content + same-URL incoming already carrying supplemented body -> scored row stays untouched.
  const runScored = setup(t);
  runScored.cfg.articleBody.enabled = false;
  const oldScored = {
    id: "same-url-scored",
    source: "hn",
    direction: "hardcore",
    official: false,
    title: "AI scored item merge guard",
    url: "https://same.example.test/scored",
    publishedAt: now,
    heat: { points: 250 },
    content: "Original scored short content",
    status: "已评分",
    score: 8,
    summary: "Original summary",
    date: now.slice(0, 10),
    firstSeen: now,
    lastSeen: now,
  };
  runScored.store.save(oldScored);
  await collect({
    ...runScored,
    scorer: undefined,
    sourceList: [source("hn")],
    collector: () => [hnRow({
      title: oldScored.title,
      url: oldScored.url,
      content: "Original scored short content\n\n原文摘录：\nInjected long body that must not overwrite scored row",
      hnId: undefined,
    })],
    fetcher: async () => assert.fail("no fetch when disabled"),
  });
  const afterScored = runScored.store.items().find((i) => i.id === oldScored.id);
  assert.equal(afterScored.content, oldScored.content);
  assert.equal(afterScored.score, 8);
  assert.equal(afterScored.summary, "Original summary");
  assert.equal(afterScored.status, "已评分");
});

test("R1-D5 (D5 3-run ruling) Cold store with tight budget: Run 2 fetches only Run 1 deferred items (0 for cached), Run 3 makes 0 requests, 0 shrunk or unscored", async (t) => {
  const run = setup(t);
  run.cfg.articleBody.maxRequests = 2;
  const row1 = hnRow({ title: "AI first cached item", url: "https://d5.example.test/one", hnId: undefined });
  const rowFail = hnRow({ title: "AI failed cached item", url: "https://d5.example.test/fail", hnId: undefined });
  const row2 = hnRow({ title: "AI deferred second item", url: "https://d5.example.test/two", hnId: undefined });

  // Pre-seed one already-scored row to verify 0 scored rows ever become unscored across all 3 runs.
  const scoredRow = hnRow({ title: "AI already scored baseline", url: "https://d5.example.test/scored", hnId: undefined });
  run.store.save({
    ...scoredRow,
    id: "d5-scored-row",
    status: "已评分",
    score: 8,
    summary: "Scored summary",
    date: now.slice(0, 10),
    firstSeen: now,
    lastSeen: now,
  });

  const callsByPhase = { 1: [], 2: [], 3: [] };
  let phase = 1;
  const fetcher = async (u) => {
    callsByPhase[phase].push(String(u));
    if (String(u).endsWith("/fail")) return new Response("missing", { status: 404 });
    return new Response(realArticleHtml, { headers: { "content-type": "text/html" } });
  };
  const common = {
    ...run,
    scorer: undefined,
    sourceList: [source("hn")],
    collector: () => [scoredRow, row1, rowFail, row2],
    fetcher,
  };

  // Run 1 (cold): caches row1 (ok) and rowFail (404 failure cache), defers row2; skips scoredRow.
  phase = 1;
  await collect(common);
  assert.deepEqual(callsByPhase[1], ["https://d5.example.test/one", "https://d5.example.test/fail"]);
  assert.equal(run.store.get("source:hn").articleBody.deferred, 1);
  const len1AfterR1 = run.store.items().find((i) => i.url === row1.url).content.length;

  // Run 2 (immediate): 0 requests for row1, rowFail, scoredRow; ONLY fetches deferred row2.
  phase = 2;
  await collect({ ...common, now: later });
  assert.deepEqual(callsByPhase[2], ["https://d5.example.test/two"]);
  assert.equal(run.store.get("source:hn").articleBody.requested, 1);
  assert.equal(run.store.get("source:hn").articleBody.deferred, 0);
  const len1AfterR2 = run.store.items().find((i) => i.url === row1.url).content.length;
  const len2AfterR2 = run.store.items().find((i) => i.url === row2.url).content.length;
  assert.equal(len1AfterR2, len1AfterR1);
  assert.ok(len2AfterR2 > 1000);

  // Run 3 (immediate): 0 network requests, 0 shrunk, 0 turned unscored.
  phase = 3;
  await collect({ ...common, now: "2026-12-05T08:10:00Z" });
  assert.deepEqual(callsByPhase[3], []);
  assert.equal(run.store.get("source:hn").articleBody.requested, 0);
  assert.equal(run.store.items().find((i) => i.url === row1.url).content.length, len1AfterR1);
  assert.equal(run.store.items().find((i) => i.url === row2.url).content.length, len2AfterR2);
  const scoredAfter = run.store.items().find((i) => i.id === "d5-scored-row");
  assert.equal(scoredAfter.status, "已评分");
  assert.equal(scoredAfter.score, 8);
  assert.equal(scoredAfter.content, scoredRow.content);
});

test("R2-J1 (D4/D5/E4) Same-URL stale cross-source re-collect preserves supplemented body for unscored, scored-uncached, and pushed rows", async (t) => {
  const oldTime = "2026-11-20T08:00:00Z";
  const bodySample = "Operational memory measurements for this inference tool during extended benchmarks. ".repeat(20);
  const storedBody = "Prior release detail\n\n原文摘录：\n" + bodySample.slice(0, 1400);
  const showSource = source("show-hn");

  for (const [label, scored, pushed] of [
    ["unscored", false, false],
    ["scored-uncached", true, false],
    ["pushed", true, true],
  ]) {
    const run = setup(t);
    const entry = hnRow({
      title: "AI model inference tool benchmark",
      url: "https://source.example/same-cross-source",
      content: "Brief",
      hnId: undefined,
    });
    const previous = {
      ...entry,
      id: "stored-j1",
      source: "hn",
      firstSeen: oldTime,
      lastSeen: oldTime,
      publishedAt: oldTime,
      date: oldTime.slice(0, 10),
      content: storedBody,
      status: scored ? "已评分" : "未评分",
      score: scored ? 8 : null,
      summary: scored ? "Prior scored summary" : null,
      ...(pushed ? { pushedAt: oldTime } : {}),
    };
    run.store.save(previous);

    const requests = [];
    await collect({
      ...run,
      scorer: undefined,
      sourceList: [showSource],
      collector: () => [{ ...entry, source: showSource.id, direction: "tools" }],
      fetcher: async (u) => {
        requests.push(String(u));
        return new Response("Not found", { status: 404 });
      },
    });
    const stored = run.store.items().find((i) => i.id === previous.id);
    assert.equal(stored.content.length, storedBody.length, `${label}: supplemented body length must not shrink`);
    assert.equal(stored.content, storedBody, `${label}: supplemented body must stay intact`);
    assert.equal(stored.score, previous.score, `${label}: score must stay unchanged`);
    assert.equal(stored.summary, previous.summary, `${label}: summary must stay unchanged`);
    assert.equal(stored.status, previous.status, `${label}: status must stay unchanged`);
    if (scored || pushed) {
      assert.deepEqual(requests, [], `${label}: must make 0 network requests`);
    }
  }
});

test("R2-J2 (D6) raw.githubusercontent.com is governed by perHostMaxRequests and defers excess READMEs to next run", async (t) => {
  const run = setup(t);
  run.cfg.articleBody.perHostMaxRequests = 1;
  run.cfg.articleBody.maxRequests = 5;
  const ghSource = { ...source("github-trending"), threshold: {} };
  const rows = ["one", "two", "three"].map((name) => ghRow("github-trending", `review/${name}`));
  const rawCalls = [];
  const fetcher = async (u) => {
    const urlStr = String(u);
    const meta = ghMetaResponse(urlStr);
    if (meta) return meta;
    rawCalls.push(urlStr);
    return new Response(realRawReadme, { headers: { "content-type": "text/plain; charset=utf-8" } });
  };

  // Run 1: perHostMaxRequests=1 allows only 1 request to raw.githubusercontent.com; other 2 are deferred.
  await collect({
    ...run,
    scorer: undefined,
    sourceList: [ghSource],
    collector: () => structuredClone(rows),
    fetcher,
  });
  assert.deepEqual(rawCalls, ["https://raw.githubusercontent.com/review/one/HEAD/README.md"]);
  const m1 = run.store.get("source:github-trending").articleBody;
  assert.equal(m1.requested, 1);
  assert.equal(m1.succeeded, 1);
  assert.equal(m1.deferred, 2);

  // Run 2: 0 re-requests for cached repo "one", fetches next deferred repo "two", defers "three".
  rawCalls.length = 0;
  await collect({
    ...run,
    now: later,
    scorer: undefined,
    sourceList: [ghSource],
    collector: () => structuredClone(rows),
    fetcher,
  });
  assert.deepEqual(rawCalls, ["https://raw.githubusercontent.com/review/two/HEAD/README.md"]);
  const m2 = run.store.get("source:github-trending").articleBody;
  assert.equal(m2.requested, 1);
  assert.equal(m2.cacheHits, 1);
  assert.equal(m2.succeeded, 2);
  assert.equal(m2.deferred, 1);
});
