import { config as testConfig } from "../src/config.mjs";
testConfig.llm.backend = "off"; // Tests must never invoke a real CLI.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { config, sources } from "../src/config.mjs";
import { credentials } from "../src/credentials.mjs";
import { collect, digest, sourceStatus } from "../src/pipeline.mjs";
import { parse } from "../src/parsers.mjs";
import { publicCollect } from "../src/collectors/shared.mjs";
import { Store } from "../src/store.mjs";

const fixture = (name) =>
  fs.readFileSync(new URL("./fixtures/" + name, import.meta.url), "utf8");
const source = (id) => sources.find((s) => s.id === id);

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "news-c1-"));
  const store = new Store(dir);
  const cfg = structuredClone(config);
  cfg.llm.backend = "off";
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store, cfg, credentials: {} };
}

test("C1-01 HN and Show HN use Algolia numericFilters with dynamic 48h window and no query=AI", async (t) => {
  const ctx = setup(t);
  for (const [id, tag] of [
    ["hn", "story"],
    ["show-hn", "show_hn"],
  ]) {
    const s = source(id);
    assert.ok(s, `source ${id} exists`);
    assert.equal(s.threshold?.points, 100, `${id} retains local points threshold 100`);
    assert.doesNotMatch(s.url, /[?&]query=AI(?:&|$)/i, `${id} must drop query=AI`);
    assert.match(s.url, /numericFilters=points>=100,created_at_i>/, `${id} must filter points>=100 and created_at_i on server`);
    assert.doesNotMatch(s.url, /created_at_i>\d+/, `${id} must not hardcode unix timestamp`);

    const requested = [];
    for (const now of ["2026-12-05T08:00:00Z", "2026-12-10T12:30:00Z"]) {
      const expectedSince = Math.floor((Date.parse(now) - 48 * 3600000) / 1000);
      await publicCollect(s, {
        ...ctx,
        now,
        fetcher: async (url) => {
          requested.push(url);
          return Response.json({ hits: [] });
        },
      });
      const actual = requested.at(-1);
      const parsed = new URL(actual);
      assert.equal(parsed.searchParams.get("tags"), tag);
      assert.equal(parsed.searchParams.get("query"), null);
      assert.equal(
        parsed.searchParams.get("numericFilters"),
        `points>=100,created_at_i>${expectedSince}`,
        `${id} dynamic timestamp for ${now}`,
      );
    }
    assert.notEqual(requested[0], requested[1], `${id} URL changes when run time changes`);
  }
});

test("C1-02 HN aiKeywordPatterns enforces word boundaries, covers required terms, and keeps local threshold", async (t) => {
  const ctx = setup(t);
  const hn = source("hn");
  assert.ok(hn, "hn source exists");
  assert.ok(Array.isArray(hn.aiKeywordPatterns) && hn.aiKeywordPatterns.length > 0, "hn defines aiKeywordPatterns");

  const realPayload = JSON.parse(fixture("c1-hn-algolia.json"));
  const extraBoundaryHits = [
    // Produces #4: ordinary words containing "ai" substring must NOT match
    {
      objectID: "9000001",
      title: "He said they maintain a wooden boat",
      url: "https://example.test/wooden-boat",
      points: 250,
      num_comments: 40,
      created_at: "2026-12-05T01:00:00Z",
    },
    // Produces #3: AI hit below local points threshold (99 < 100) must still be filtered out
    {
      objectID: "9000002",
      title: "OpenAI releases new Claude and LLM inference benchmark",
      url: "https://example.test/below-threshold",
      points: 99,
      num_comments: 10,
      created_at: "2026-12-05T02:00:00Z",
    },
  ];
  const combined = { hits: [...realPayload.hits, ...extraBoundaryHits] };

  const out = await collect({
    store: ctx.store,
    cfg: ctx.cfg,
    now: "2026-12-05T08:00:00Z",
    publicOnly: true,
    sourceList: [hn],
    fetcher: async () => Response.json(combined),
  });
  assert.equal(out.failed, 0);
  const items = ctx.store.items();
  assert.ok(items.length >= 5, `expected >= 5 AI items, got ${items.length}`);
  assert.ok(items.every((i) => i.heat.points >= 100), "all stored HN items have points >= 100");
  const titles = items.map((i) => i.title);
  assert.ok(titles.some((x) => x.includes("Qwen4-35B-A3B")), "Qwen4 matched");
  assert.ok(titles.some((x) => x.includes("DeepSeek")), "DeepSeek matched");
  assert.ok(titles.some((x) => x.includes("vibe coding")), "vibe coding matched");
  assert.ok(titles.some((x) => x.includes("Measuring model capabilities for pacing the frontier")), "F5: model matched");
  assert.ok(titles.some((x) => x.includes("Prelude 9B open European model")), "F5: open European model matched");
  assert.ok(titles.some((x) => x.includes("How far behind are open-weight models?")), "F5: open-weight models matched");
  assert.ok(titles.some((x) => x.includes("MiniMax-M4, an open-weight, natively multimodal Mixture-of-Experts model")), "F5: MiniMax-M4 matched");
  assert.ok(!titles.some((x) => x.includes("Tailscale")), "Tailscale must not match ai");
  assert.ok(!titles.some((x) => x.includes("Plain Text Accounting")), "Plain must not match ai");
  assert.ok(!titles.some((x) => x.includes("Nixorium")), "daily must not match ai");
  assert.ok(!titles.some((x) => x.includes("wooden boat")), "said/maintain must not match ai");
  assert.ok(!items.some((i) => i.url.includes("below-threshold")), "points=99 filtered locally");

  // Confirm removing aiKeywordPatterns would leak said/maintain (proves test distinguishes new vs old)
  const ctxOld = setup(t);
  const hnWithoutPatterns = { ...hn };
  delete hnWithoutPatterns.aiKeywordPatterns;
  await collect({
    store: ctxOld.store,
    cfg: ctxOld.cfg,
    now: "2026-12-05T08:00:00Z",
    publicOnly: true,
    sourceList: [hnWithoutPatterns],
    fetcher: async () => Response.json({ hits: [extraBoundaryHits[0]] }),
  });
  assert.equal(ctxOld.store.items().length, 1, "without aiKeywordPatterns, legacy substring 'ai' leaks said/maintain");

  // Verify every required C1 + F5 keyword family matches on both hn and show-hn
  const showHn = source("show-hn");
  assert.ok(showHn?.aiKeywordPatterns?.length, "show-hn shares aiKeywordPatterns");
  assert.deepEqual(showHn.aiKeywordPatterns, hn.aiKeywordPatterns, "show-hn uses same keyword patterns as hn");
  const regexes = hn.aiKeywordPatterns.map((p) => new RegExp(p, "iu"));
  const matchesAny = (text) => regexes.some((re) => re.test(text));
  const mustMatch = [
    "AI safety",
    "LLM routing",
    "LLMs at scale",
    "GPT-5 benchmark",
    "Claude Code tips",
    "Anthropic paper",
    "OpenAI API",
    "Gemini Pro",
    "Codex CLI",
    "Cursor rules",
    "Copilot workspace",
    "coding agent",
    "autonomous agents",
    "agentic workflow",
    "MCP server",
    "Llama 4 weights",
    "Mistral release",
    "Qwen3 model",
    "DeepSeek R2",
    "fast inference",
    "transformer architecture",
    "vision transformers",
    "vibe coding in Rust",
    "system prompt engineering",
    "Measuring model capabilities for pacing the frontier",
    "How far behind are open-weight models?",
    "open weight release",
    "open weights checkpoint",
    "video diffusion acceleration",
    "neural network pruning",
    "machine learning systems",
    "新一代人工智能推理框架",
    "开源大模型量化方案",
  ];
  for (const sample of mustMatch) {
    assert.ok(matchesAny(sample), `expected aiKeywordPatterns to match: ${sample}`);
  }
  for (const nonAi of ["He said hello", "We maintain databases", "Tailscale mesh", "Plain text", "daily backup"]) {
    assert.ok(!matchesAny(nonAi), `expected aiKeywordPatterns NOT to match: ${nonAi}`);
  }
});

test("TD1-01 exactly 22 sources are enabled and removed source history remains readable", async (t) => {
  const engineeringBlogs = [
    ["armin-ronacher", "https://lucumr.pocoo.org/feed.atom", true],
    ["jesse-vincent", "https://blog.fsck.com/feed/feed.xml"],
    ["mario-zechner", "https://mariozechner.at/recommended-reading/rss.xml"],
    ["raschka", "https://magazine.sebastianraschka.com/feed"],
    ["interconnects", "https://www.interconnects.ai/feed"],
  ];
  const publicHardcore = [
    "hn", "anthropic-engineering", "simonw", "lobsters-ai",
    "v2ex-claudecode", "v2ex-openai", "ainews", "x-builders",
    ...engineeringBlogs.map(([id]) => id),
  ];
  const publicTools = [
    "show-hn", "github-trending", "github-new", "github-established",
    "gh-release-claude-code", "gh-release-codex", "gh-release-gemini-cli",
  ];
  const grok = ["x-grok-builders", "x-grok-discover"];
  const ids = [...publicHardcore, ...publicTools, ...grok];
  assert.deepEqual(sources.map(({ id }) => id).sort(), [...ids].sort());
  assert.ok(sources.every(({ enabled }) => enabled !== false));
  for (const id of [...publicHardcore, ...grok]) {
    assert.equal(source(id).direction, "hardcore");
    assert.deepEqual(source(id).allowedDirections, ["hardcore", "tools"]);
  }
  for (const id of publicTools) assert.equal(source(id).direction, "tools");
  for (const [id, url, useUpdatedDate] of engineeringBlogs) {
    const blog = source(id);
    assert.equal(blog.type, "rss");
    assert.equal(blog.url, url);
    assert.equal(blog.useUpdatedDate, useUpdatedDate);
    assert.equal(blog.official, false);
    assert.deepEqual(blog.threshold, {});
  }
  for (const id of grok) {
    assert.equal(source(id).type, "x");
    assert.equal(source(id).maxAgeHours, 48);
    assert.deepEqual(source(id).threshold, { likes: 20 });
  }
  assert.equal(source("ainews").maxAgeHours, 30);
  assert.equal(source("x-builders").maxFeedAgeHours, 36);
  assert.equal(source("x-builders").maxAgeHours, 24);
  assert.deepEqual(source("x-builders").threshold, { likes: 50 });

  const ctx = setup(t);
  const now = "2026-12-05T08:00:00Z";
  ctx.store.save({
    id: "qwen-historical-1",
    source: "qwen",
    direction: "hardcore",
    official: true,
    title: "Qwen historical article",
    url: "https://qwen.ai/blog?id=historical",
    sources: [{ id: "qwen", url: "https://qwen.ai/blog?id=historical" }],
    heat: {},
    content: "Historical content",
    publishedAt: "2026-12-05T01:00:00Z",
    suspicious: [],
    firstSeen: now,
    lastSeen: now,
    date: "2026-12-05",
    score: null,
    summary: null,
    reason: null,
    status: "未评分",
  });

  const called = [];
  await collect({
    store: ctx.store,
    cfg: ctx.cfg,
    now,
    publicOnly: true,
    collector: async (s) => {
      called.push(s.id);
      return [];
    },
  });
  assert.deepEqual(called.filter((id) => !grok.includes(id)).sort(), [...publicHardcore, ...publicTools].sort());
  const statuses = sourceStatus(ctx.store);
  assert.deepEqual(statuses.map(({ id }) => id).sort(), [...ids].sort());
  assert.ok(!JSON.stringify(statuses).includes("disabledReason"), "disabledReason never enters CLI status output");

  const d = digest(ctx.store, "2026-12-05", ctx.cfg, now);
  assert.ok(d.unscored.some((i) => i.id === "qwen-historical-1"), "previously stored item from a removed source remains queryable");
});

test("C4-01 ainews uses latent.space/feeds/news.xml and parses recorded real feed", async (t) => {
  const ctx = setup(t);
  const s = source("ainews");
  assert.ok(s, "ainews exists");
  assert.equal(s.url, "https://latent.space/feeds/news.xml");

  const body = fixture("c1-ainews-news.xml");
  const out = await collect({
    store: ctx.store,
    cfg: ctx.cfg,
    now: "2026-12-05T08:00:00Z",
    publicOnly: true,
    sourceList: [s],
    fetcher: async (url) => {
      assert.equal(url, "https://latent.space/feeds/news.xml");
      return new Response(body, { headers: { "content-type": "application/rss+xml; charset=utf-8" } });
    },
  });
  assert.equal(out.failed, 0);
  assert.ok(out.counts.ainews >= 1, `ainews parsed count=${out.counts.ainews}`);
  assert.ok(ctx.store.items().length >= 1, "ainews stored >= 1 items");

  // Boundary: outside 30h maxAgeHours yields 0 collected
  const ctxStale = setup(t);
  const stale = await collect({
    store: ctxStale.store,
    cfg: ctxStale.cfg,
    now: "2026-12-07T00:00:00Z",
    publicOnly: true,
    sourceList: [s],
    fetcher: async () => new Response(body),
  });
  assert.ok(stale.counts.ainews >= 1);
  assert.equal(stale.collected, 0);
});

test("TD1-02 credentials load GitHub optionally and Gemini only on its backend", (t) => {
  const { dir } = setup(t);
  assert.deepEqual(credentials({ dir, backend: "agy" }), { githubExists: false });
  for (const file of ["x-api.json", "twitterapi-io.json", "gemini-api.json"])
    fs.writeFileSync(path.join(dir, file), "invalid JSON");
  fs.writeFileSync(path.join(dir, "github-readonly.json"), JSON.stringify({ token: "fixture-token" }));
  assert.deepEqual(credentials({ dir, backend: "agy" }), { githubExists: true, github: "fixture-token" });
  assert.throws(() => credentials({ dir, backend: "gemini-api" }), /Invalid gemini credential file/);
  fs.writeFileSync(path.join(dir, "gemini-api.json"), JSON.stringify({ apiKey: "fixture-key" }));
  assert.deepEqual(credentials({ dir, backend: "gemini-api" }), {
    githubExists: true, github: "fixture-token", geminiExists: true, gemini: "fixture-key",
  });
});

test("C5-01 GitHub releases Atom feeds parse updated dates, links, and HTML content into tools", async (t) => {
  const cases = [
    ["gh-release-claude-code", "https://github.com/anthropics/claude-code/releases.atom", "c1-gh-release-claude-code.atom"],
    ["gh-release-codex", "https://github.com/openai/codex/releases.atom", "c1-gh-release-codex.atom"],
    ["gh-release-gemini-cli", "https://github.com/google-gemini/gemini-cli/releases.atom", "c1-gh-release-gemini-cli.atom"],
  ];
  for (const [id, expectedUrl, fx] of cases) {
    const s = source(id);
    assert.ok(s, `${id} exists in sources.json`);
    assert.equal(s.url, expectedUrl);
    assert.equal(s.direction, "tools");
    assert.equal(s.official, false, `${id} must not be official to avoid polluting github.com publisherDomains`);

    const ctx = setup(t);
    const body = fixture(fx);
    const out = await collect({
      store: ctx.store,
      cfg: ctx.cfg,
      now: "2026-12-05T08:00:00Z",
      publicOnly: true,
      sourceList: [s],
      fetcher: async (url) => {
        assert.equal(url, expectedUrl);
        return new Response(body, { headers: { "content-type": "application/atom+xml; charset=utf-8" } });
      },
    });
    assert.equal(out.failed, 0, `${id} failed=0`);
    assert.ok(out.counts[id] >= 1, `${id} count >= 1`);
    assert.ok(out.collected >= 1, `${id} collected >= 1 on first run (uses <updated>)`);
    const items = ctx.store.items();
    assert.ok(items.length >= 1, `${id} stored >= 1 items`);
    for (const row of items) {
      assert.match(row.url, /^https:\/\/github\.com\/.+\/releases\/tag\//);
      assert.ok(Number.isFinite(Date.parse(row.publishedAt)), `${id} has valid publishedAt`);
      assert.ok(!row.content.includes("[object Object]"), `${id} decodes HTML content`);
    }

    // Reverse/boundary: releases older than 72h are filtered out
    const ctxOld = setup(t);
    const oldOut = await collect({
      store: ctxOld.store,
      cfg: ctxOld.cfg,
      now: "2026-12-20T08:00:00Z",
      publicOnly: true,
      sourceList: [s],
      fetcher: async () => new Response(body),
    });
    assert.ok(oldOut.counts[id] >= 1);
    assert.equal(oldOut.collected, 0, `${id} filters stale releases beyond 72h`);
  }
});

test("C5-02 V2EX Atom and Lobsters RSS parse recorded feeds with allowedDirections", async (t) => {
  const cases = [
    ["v2ex-claudecode", "https://www.v2ex.com/feed/claudecode.xml", "c1-v2ex-claudecode.xml"],
    ["v2ex-openai", "https://www.v2ex.com/feed/openai.xml", "c1-v2ex-openai.xml"],
    ["lobsters-ai", "https://lobste.rs/t/ai.rss", "c1-lobsters-ai.rss"],
  ];
  for (const [id, expectedUrl, fx] of cases) {
    const s = source(id);
    assert.ok(s, `${id} exists in sources.json`);
    assert.equal(s.url, expectedUrl);
    assert.equal(s.direction, "hardcore");
    assert.deepEqual(s.allowedDirections, ["hardcore", "tools"]);
    assert.equal(s.official, false);

    const ctx = setup(t);
    const body = fixture(fx);
    const out = await collect({
      store: ctx.store,
      cfg: ctx.cfg,
      now: "2026-12-05T08:00:00Z",
      publicOnly: true,
      sourceList: [s],
      fetcher: async (url) => {
        assert.equal(url, expectedUrl);
        return new Response(body);
      },
    });
    assert.equal(out.failed, 0, `${id} failed=0`);
    assert.ok(out.counts[id] >= 1, `${id} count >= 1`);
    assert.ok(out.collected >= 1, `${id} collected >= 1`);
    const items = ctx.store.items();
    assert.ok(items.length >= 1);
    for (const row of items) {
      assert.match(row.url, /^https?:\/\//);
      assert.ok(Number.isFinite(Date.parse(row.publishedAt)), `${id} has valid publishedAt`);
      assert.ok(!row.content.includes("[object Object]"), `${id} content is plain text`);
    }
  }
});

test("C5-03 Anthropic Engineering HTML merges duplicate carousel/list cards, preserves date on 503 detail, and excludes /research/team/", async (t) => {
  const s = source("anthropic-engineering");
  assert.ok(s, "anthropic-engineering exists in sources.json");
  assert.equal(s.type, "html");
  assert.equal(s.url, "https://www.anthropic.com/engineering");
  assert.equal(s.direction, "hardcore");
  assert.deepEqual(s.allowedDirections, ["hardcore", "tools"]);
  assert.equal(s.official, true);

  const html = fixture("c1-anthropic-engineering.html");
  const parsed = parse(s, html);
  assert.equal(parsed.length, 4, `expected 4 deduplicated articles (carousel + list merged), got ${parsed.length}`);
  assert.ok(parsed.every((r) => !r.url.includes("/research/team/")), "team links must be excluded");
  const rustMatches = parsed.filter((r) => r.url.includes("/research/migrating-api-to-rust"));
  assert.equal(rustMatches.length, 1, "duplicate carousel + article card merged into single row");
  assert.equal(rustMatches[0].publishedAt, "2026-11-25T00:00:00.000Z");

  // F1 regression: within 72h of Nov 25, 2026, detail request returns 503 -> first run keeps listing date in store & digest
  const ctxFresh = setup(t);
  const runAt = "2026-11-26T12:00:00Z";
  const detailRequests = [];
  const freshOut = await collect({
    store: ctxFresh.store,
    cfg: ctxFresh.cfg,
    now: runAt,
    publicOnly: true,
    sourceList: [s],
    fetcher: async (url) => {
      if (url === s.url) return new Response(html, { headers: { "content-type": "text/html" } });
      detailRequests.push(url);
      return new Response("temporary error", { status: 503, headers: { "content-type": "text/html" } });
    },
  });
  assert.equal(freshOut.failed, 0);
  assert.equal(freshOut.counts["anthropic-engineering"], 4);
  assert.equal(freshOut.collected, 1);
  assert.equal(detailRequests.length, 0, "all merged cards already have listing dates, no detail fetch needed");
  const storedRust = ctxFresh.store.items().find((i) => i.url.endsWith("/research/migrating-api-to-rust"));
  assert.ok(storedRust, "article stored on first run");
  assert.equal(storedRust.publishedAt, "2026-11-25T00:00:00.000Z");
  const d = digest(ctxFresh.store, "2026-11-26", ctxFresh.cfg, runAt);
  const exposed = d.unscored.find((i) => i.url.endsWith("/research/migrating-api-to-rust"));
  assert.ok(exposed, "article appears in first-run digest");
  assert.equal(exposed.publishedAt, "2026-11-25T00:00:00.000Z");

  // Beyond 72h -> parsed count == 4, collected == 0
  const ctxOld = setup(t);
  const oldOut = await collect({
    store: ctxOld.store,
    cfg: ctxOld.cfg,
    now: "2026-12-05T08:00:00Z",
    publicOnly: true,
    sourceList: [s],
    fetcher: async (url) =>
      url === s.url
        ? new Response(html, { headers: { "content-type": "text/html" } })
        : new Response("temporary error", { status: 503 }),
  });
  assert.equal(oldOut.failed, 0);
  assert.equal(oldOut.counts["anthropic-engineering"], 4);
  assert.equal(oldOut.collected, 0);
});

test("C5-04 new source HTTP errors, non-feed RSS, and empty HTML pages report HTTP status and isolate failures", async (t) => {
  const ctx = setup(t);
  const badHttp = source("v2ex-claudecode");
  const badBody = source("lobsters-ai");
  const badHtml = source("anthropic-engineering");
  const good = source("gh-release-codex");
  assert.ok(badHttp && badBody && badHtml && good, "new sources must exist");

  const goodBody = fixture("c1-gh-release-codex.atom");
  const out = await collect({
    store: ctx.store,
    cfg: ctx.cfg,
    now: "2026-12-05T08:00:00Z",
    publicOnly: true,
    sourceList: [badHttp, badBody, badHtml, good],
    fetcher: async (url) => {
      if (url === badHttp.url) return new Response("rate limited", { status: 429 });
      if (url === badBody.url) return new Response("<html><body>Not a feed</body></html>", { status: 200 });
      if (url === badHtml.url) return new Response("<html><h1>Service temporarily unavailable</h1></html>", { status: 200, headers: { "content-type": "text/html" } });
      return new Response(goodBody);
    },
  });
  assert.equal(out.failed, 3);
  assert.equal(out.succeeded, 1);
  const [h1, h2, h3, h4] = sourceStatus(ctx.store, [badHttp, badBody, badHtml, good]);
  assert.equal(h1.status, "失败");
  assert.match(h1.error, /HTTP 429/);
  assert.equal(h2.status, "失败");
  assert.match(h2.error, /HTTP 200/);
  assert.equal(h3.status, "失败");
  assert.match(h3.error, /HTTP 200/);
  assert.equal(h4.status, "正常");
  assert.ok(h4.count >= 1);
  assert.ok(ctx.store.items().some((i) => i.source === "gh-release-codex"));
});

test("H1-01 HTML card dedup preserves rolling-page versions, distinct titles, and picks latest date on duplicate dates", async (t) => {
  const engineering = source("anthropic-engineering");
  assert.ok(engineering, "engineering source exists");

  // 1. Rolling page with two distinct versions (different #anchors & titles) -> 2 distinct stored events
  const rollingHtml = [
    '<article><time datetime="2026-12-05T06:00:00Z"></time><h3><a href="/research/release-notes#v3">Service Release 3.0.0 adds a dataset export</a></h3></article>',
    '<article><time datetime="2026-12-05T06:00:00Z"></time><h3><a href="/research/release-notes#v2">Service Release 2.0.0 changes regional routing</a></h3></article>',
  ].join("\n");
  assert.equal(parse(engineering, rollingHtml).length, 2, "rolling-page versions are not merged");
  const ctxRolling = setup(t);
  const rollingOut = await collect({
    store: ctxRolling.store,
    cfg: ctxRolling.cfg,
    now: "2026-12-05T08:00:00Z",
    publicOnly: true,
    sourceList: [engineering],
    fetcher: async () => new Response(rollingHtml, { headers: { "content-type": "text/html" } }),
  });
  assert.equal(rollingOut.failed, 0);
  assert.equal(rollingOut.counts["anthropic-engineering"], 2);
  assert.equal(rollingOut.collected, 2);
  const rollingItems = ctxRolling.store.items();
  assert.equal(rollingItems.length, 2, "two distinct rolling-page events stored");
  assert.equal(new Set(rollingItems.map((i) => i.id)).size, 2, "distinct event IDs");

  // 2. Rolling page never merges in html branch even with identical titles
  const rollingSameTitle = [
    '<article><time datetime="2026-12-05T06:00:00Z"></time><h3><a href="/research/release-notes#latest">Service Release 3.0.0 adds a dataset export</a></h3></article>',
    '<article><time datetime="2026-12-05T06:00:00Z"></time><h3><a href="/research/release-notes#archive">Service Release 3.0.0 adds a dataset export</a></h3></article>',
  ].join("\n");
  assert.equal(parse(engineering, rollingSameTitle).length, 2, "rollingPagePatterns skips html-stage merge even for same title");

  // 3. Non-rolling URL with same normalized link but different titles is NOT merged (guards the title-equality condition)
  const distinctTitlesHtml = [
    '<article><time datetime="2026-12-05T06:00:00Z"></time><h3><a href="/research/technical-report#part1">Technical report part one on model inference</a></h3></article>',
    '<article><time datetime="2026-12-05T06:00:00Z"></time><h3><a href="/research/technical-report#part2">Technical report part two on model training</a></h3></article>',
  ].join("\n");
  assert.equal(parse(engineering, distinctTitlesHtml).length, 2, "different titles on same non-rolling URL stay separate");
  assert.equal(
    parse(engineering, rollingHtml, { ...config, rollingPagePatterns: [] }).length,
    2,
    "different titles stay separate even when rollingPagePatterns is empty",
  );

  // 4. Same ordinary URL & same title (trimmed, case-insensitive) with disagreeing dates -> merged keeping latest date in both orders
  const oldCard = '<article><time datetime="2026-11-20T00:00:00Z"></time><h3><a href="/research/technical-report">New technical report on model reliability</a></h3></article>';
  const freshCard = '<article><time datetime="2026-12-05T06:00:00Z"></time><h3><a href="/research/technical-report">  new technical report on model reliability  </a></h3></article>';
  for (const [label, html] of [
    ["old-then-fresh", `${oldCard}\n${freshCard}`],
    ["fresh-then-old", `${freshCard}\n${oldCard}`],
  ]) {
    const parsed = parse(engineering, html);
    assert.equal(parsed.length, 1, `${label}: duplicate cards merged into 1`);
    assert.equal(parsed[0].publishedAt, "2026-12-05T06:00:00.000Z", `${label}: keeps later date`);

    const ctxDup = setup(t);
    const out = await collect({
      store: ctxDup.store,
      cfg: ctxDup.cfg,
      now: "2026-12-05T08:00:00Z",
      publicOnly: true,
      sourceList: [engineering],
      fetcher: async () => new Response(html, { headers: { "content-type": "text/html" } }),
    });
    assert.equal(out.failed, 0, label);
    assert.equal(out.counts["anthropic-engineering"], 1, label);
    assert.equal(out.collected, 1, `${label}: fresh date survives into window`);
    assert.equal(ctxDup.store.items().length, 1, label);
    assert.equal(ctxDup.store.items()[0].publishedAt, "2026-12-05T06:00:00.000Z", label);
  }
});
