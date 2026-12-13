import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { config, dateAt, sources } from "../src/config.mjs";
import { itemId, normalizeUrl, sameEvent } from "../src/normalize.mjs";
import { ack, alerts, collect, defaultCollector, digest } from "../src/pipeline.mjs";
import { Store } from "../src/store.mjs";
import historicalSources from "./fixtures/historical-sources.json" with { type: "json" };
import { publicCollect } from "../src/collectors/shared.mjs";

const now = "2026-11-19T00:00:00Z";
const later = "2026-11-19T01:00:00Z";
const html = sources.find((s) => s.id === "anthropic-engineering");
const rss = sources.find((s) => s.id === "simonw");
const articleUrl = (n) => normalizeUrl(new URL(`/research/model-${n}`, html.url).href);
const listing = (total) => Array.from({ length: total }, (_, n) =>
  `<article><a href="${articleUrl(n)}">Anthropic model number ${n}</a></article>`,
).join("");
const page = (body, status = 200, type = "text/html") =>
  new Response(body, { status, headers: { "Content-Type": type } });
const feed = (entries) => `<rss><channel>${entries.join("")}</channel></rss>`;
const entry = (title, url, date, body = "") =>
  `<item><title>${title}</title><link>${url}</link><pubDate>${date}</pubDate>${body}</item>`;

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "news-fresh-"));
  const store = new Store(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const cfg = structuredClone(config);
  const scored = [];
  const scorer = async (i, { phase }) => {
    if (phase === "score") scored.push(i.url);
    return { score: 9, reason: "来源可核实", summary: "发布了模型" };
  };
  const run = (s, fetcher, time = now) => collect({
    store, cfg, scorer, sourceList: Array.isArray(s) ? s : [s], fetcher, now: time, prepare: true,
    collector: (source, ctx) => historicalSources[source.id] ? publicCollect(source, ctx) : defaultCollector(source, ctx),
  });
  const group = (time = now) => digest(store, dateAt(time, cfg.timezone), cfg).groups.hardcore;
  return { store, cfg, run, scored, group };
}

const htmlFetch = (total, article = () => page("", 404)) =>
  (url) => url === html.url ? page(listing(total)) : article(url);

test("F-A1 first HTML collection baselines twenty undated articles permanently", async (t) => {
  const { run, store, scored, group } = fixture(t);
  const fetcher = htmlFetch(20);
  for (const time of [now, later, "2026-11-20T00:00:00Z"]) {
    const result = await run(html, fetcher, time);
    assert.equal(result.counts[html.id], 20);
    assert.equal(result.collected, 0);
    assert.equal(group(time).length, 0);
    assert.equal(alerts(store).alerts.length, 0);
  }
  assert.deepEqual(scored, []);
});

test("F-A2 later undated article ages from first sighting and obeys the source window", async (t) => {
  const { run, store, scored, group } = fixture(t);
  const source = { ...html, maxAgeHours: 2 };
  await run(source, htmlFetch(1));
  await run(source, htmlFetch(2), later);
  const [fresh] = group(later);
  assert.equal(fresh.url, articleUrl(1));
  assert.equal(fresh.publishedAt, null);
  assert.equal(fresh.firstSeen, later);
  const result = await run(source, htmlFetch(2), "2026-11-19T03:01:00Z");
  assert.equal(result.collected, 0);
  assert.deepEqual(scored, [articleUrl(1)]);
  assert.equal(store.items().find((i) => i.url === articleUrl(1)).firstSeen, later);
});

test("F-A3 article publication metadata rejects a newly found sixty-day-old link", async (t) => {
  const { run, scored } = fixture(t);
  await run(html, htmlFetch(1));
  const result = await run(html, htmlFetch(2, () => page(
    '<meta property="article:published_time" content="2026-09-20T00:00:00Z">',
  )), later);
  assert.equal(result.collected, 0);
  assert.deepEqual(scored, []);
});

test("F-A4 upgrade suppresses the original thirty undated rows and accepts later arrivals", async (t) => {
  const { run, store, scored, group } = fixture(t);
  for (let n = 0; n < 30; n++) {
    const url = articleUrl(n);
    store.save({
      id: itemId(url), url, title: "Anthropic model number " + n,
      source: html.id, sources: [{ id: html.id, url }], direction: "hardcore",
      firstSeen: "2026-11-18T00:00:00Z", lastSeen: now, date: dateAt(now),
      score: n === 0 ? 9 : null, summary: n === 0 ? "旧摘要" : null,
      suspicious: [], publishedAt: null,
    });
  }
  store.set("source:" + html.id, { id: html.id, lastSuccess: now, consecutiveFailures: 0 });
  store.addAlert({ id: itemId(articleUrl(0)), type: "event" }, dateAt(now));
  assert.equal(group().length, 0);
  assert.equal(alerts(store).alerts.length, 0);
  // Old collectors capped stored items, so another listing link may predate the upgrade.
  assert.equal((await run(html, htmlFetch(31))).collected, 0);
  await run(html, htmlFetch(32), later);
  assert.deepEqual(group().map((i) => i.url), [articleUrl(31)]);
  assert.deepEqual(scored, [articleUrl(31)]);
});

test("Atom updated without published cannot bypass an undated source baseline", async (t) => {
  const { run, scored } = fixture(t);
  const response = page(`<feed><entry><title>Older model on an updated feed</title>
    <link href="https://simonwillison.net/previous-model"/>
    <updated>2026-11-18T23:00:00Z</updated></entry></feed>`);
  assert.equal((await run(rss, () => response)).collected, 0);
  assert.deepEqual(scored, []);
});

test("F-A5 timeouts, 404s and non-HTML article bodies leave the listing healthy", async (t) => {
  const { run, store, scored } = fixture(t);
  await run(html, htmlFetch(1));
  const tried = [];
  const result = await run(html, htmlFetch(4, (url) => {
    const n = Number(url.split("-").at(-1));
    if (n === 0) return page("", 404);
    tried.push(n);
    if (n === 1) throw new DOMException("Timed out", "TimeoutError");
    if (n === 2) return page("", 404);
    return page('<meta property="article:published_time" content="2020-01-01">', 200, "text/plain");
  }), later);
  assert.deepEqual(tried.sort(), [1, 2, 3]);
  assert.equal(result.succeeded, 1);
  assert.equal(result.failed, 0);
  assert.equal(store.get("source:" + html.id).error, null);
  assert.deepEqual(scored.sort(), [1, 2, 3].map(articleUrl));
});

test("F-A6 stops article page requests at the per-source limit", async (t) => {
  const { run, scored } = fixture(t);
  const source = { ...html, articlePageLimit: 2 };
  await run(source, htmlFetch(1));
  const tried = [];
  await run(source, htmlFetch(5, (url) => {
    tried.push(url);
    return page("", 404);
  }), later);
  assert.deepEqual(tried, [articleUrl(1), articleUrl(2)]);
  assert.deepEqual(scored.sort(), [1, 2, 3, 4].map(articleUrl));
});

test("F-A7 filters index slugs and generic titles before producing rows", async (t) => {
  const { run } = fixture(t);
  const result = await run(html, (url) => url !== html.url ? page("", 404) : page(
    listing(1) + '<a href="/research/announcements">Company announcements</a>' +
    '<a href="/research/about-our-work">Announcements</a>' +
    '<a href="/research/category/ai">Artificial intelligence reports</a>',
  ));
  assert.equal(result.counts[html.id], 1);
});

test("F-A8 dated RSS still scores and enters the digest on the first run", async (t) => {
  const { run, group } = fixture(t);
  const url = "https://simonwillison.net/new-model";
  const result = await run(rss, () => page(feed([entry(
    "Simon Willison shares a new model", url, "Wed, 18 Nov 2026 04:00:00 GMT",
  )])));
  assert.equal(result.collected, 1);
  assert.equal(group()[0]?.url, url);
  assert.equal(group()[0]?.publishedAt, "Wed, 18 Nov 2026 04:00:00 GMT");
});

test("F-B1 official Google Blog and DeepMind RSS reports merge on shared evidence", async (t) => {
  const { run, group } = fixture(t);
  const google = historicalSources["google-blog"];
  const deepmind = historicalSources.deepmind;
  assert.equal(google?.url, "https://blog.google/technology/ai/rss/");
  assert.equal(google?.official, true);
  const url = "https://deepmind.google/blog/model-orion";
  const published = "Wed, 18 Nov 2026 04:00:00 GMT";
  const result = await run([deepmind, google], (feedUrl) => page(feed([
    feedUrl === google.url
      ? entry("A new generation of Gemini models", url + "?ref=google-blog", published)
      : entry("Demonstrating reasoning through Orion", url, published),
  ])));
  assert.equal(result.collected, 2);
  assert.equal(result.merged, 1);
  const [item] = group();
  assert.equal(item.official, true);
  assert.deepEqual(item.sources.map((s) => s.id), ["deepmind", "google-blog"]);
});

const juya = historicalSources.juya;
const builders = sources.find((s) => s.id === "x-builders");
const issue = "https://daily.juya.uk/issues/2026-11-19/";
const published = "Wed, 18 Nov 2026 23:00:00 GMT";
const edition = (sections, date = published, url = issue) =>
  entry("AI 早报", url, date, `<content:encoded><![CDATA[${sections}]]></content:encoded>`);
const section = (n, urls) =>
  `<h3>模型 ${n} 的发布公告 <code>#${n}</code></h3><blockquote>编辑整理的原文摘录</blockquote>` +
  '<p>相关链接：</p><ul>' + urls.map((url) => `<li><a href="${url}">出处</a></li>`).join("") + "</ul>";
const post = {
  id: "12345", text: "A sufficiently detailed launch announcement",
  createdAt: "2026-11-18T23:30:00Z", url: "https://x.com/provider/status/12345",
  likes: 200, retweets: 7, replies: 4, isQuote: false,
};
const builderFeed = (posts, generatedAt = "2026-11-18T23:45:00Z") =>
  Response.json({ generatedAt, lookbackHours: 24, x: [{ handle: "provider", tweets: posts }] });

test("F-C2 a tracked variant of an acknowledged event only adds Juya evidence", async (t) => {
  const { run, store, group, scored } = fixture(t);
  const url = "https://simonwillison.net/same-event";
  await run(rss, () => page(feed([entry("Official model release notes", url, published)])));
  const [sent] = group();
  ack(store, sent.id, now);
  await run(juya, () => page(feed([edition(section(1, [url + "?ref=juya"] ))])), later);
  assert.deepEqual(scored, [url]);
  assert.equal(group().length, 0);
  assert.equal((store.items())[0].sources.some((s) => s.id === "juya"), true);
  assert.equal(store.items().length, 1);
});

test("F-C6 rejects a follow-builders snapshot older than thirty-six hours", async (t) => {
  const { run, store } = fixture(t);
  const result = await run(builders, () => builderFeed([post], "2026-11-17T11:59:00Z"));
  assert.equal(result.failed, 1);
  assert.equal(store.get("source:x-builders").error, "Source feed is stale");
  assert.deepEqual(store.items(), []);
});

test("F-C7 discards link-only quotes and retains likes, reposts and replies", async (t) => {
  const { run, store } = fixture(t);
  const result = await run(builders, () => builderFeed([
    { ...post, id: "98765", url: "https://x.com/provider/status/98765", text: "https://t.co/xyz", isQuote: true },
    { ...post, id: "98766", url: "https://x.com/provider/status/98766", likes: 0 },
    post,
  ]));
  assert.equal(result.collected, 1);
  const [row] = store.items();
  assert.equal(row.url, post.url);
  assert.equal(row.publishedAt, post.createdAt);
  assert.deepEqual(row.heat, { likes: 200, reposts: 7, replies: 4 });
});

test("F-C8 follow-builders and Grok merge matching post IDs and use the verified snapshot", async (t) => {
  const { store, cfg } = fixture(t);
  cfg.llm.backend = "off";
  const x = sources.find((s) => s.id === "x-grok-discover");
  const verified = {
    source: x.id, direction: "hardcore", title: "Verified by the Grok collector",
    url: "https://x.com/Provider/status/12345", publishedAt: post.createdAt,
    heat: { likes: 100 }, content: "Verified original text", metricsFetchedAt: now,
  };
  const result = await collect({
    store, cfg, now, sourceList: [builders, x], fetcher: async () => builderFeed([post]),
    collector: (s, ctx) => s === x ? [verified] : defaultCollector(s, ctx),
  });
  assert.equal(result.collected, 2);
  assert.equal(result.merged, 1);
  const [row] = store.items();
  assert.equal(row.content, verified.content);
  assert.equal(row.heat.likes, 100);
  assert.deepEqual(new Set(row.sources.map((s) => s.id)), new Set(["x-builders", x.id, "x"]));
});

const secondSource = (id) => sources.find((source) => source.id === id) ?? historicalSources[id];
const ainewsIssue = "https://www.latent.space/p/ainews-nov-19";
const firstParty = "https://openai.com/index/new-image-model";
const originalPost = "https://x.com/OpenAI/status/2009431";
const wrapped = (markup) => "<content:encoded><![CDATA[" + markup + "]]></content:encoded>";
const points = (markup) => `<h2>AI Twitter Recap</h2><ul>${markup}</ul>`;
const point = (title, urls) => `<li><strong>${title}:</strong> ${title} in detail. Newsletter narration ${urls.map((url) => `<a href="${url}">reference</a>`).join(" ")}</li>`;
const ainewsEdition = (markup, { title = "[AINews] This edition", url = ainewsIssue, date = "2026-11-18T23:00:00Z" } = {}) =>
  entry(title, url, date, wrapped(markup));

test("F-F1 AINews selects only the newest tagged edition and excludes it after 30 hours", async (t) => {
  const { run, store } = fixture(t);
  const newer = ainewsEdition(points(point("Unrelated podcast", ["https://example.com/podcast"])), {
    title: "An ordinary post", url: "https://www.latent.space/p/podcast", date: "2026-11-18T23:30:00Z",
  });
  const latest = ainewsEdition(points(point("Image launch", [firstParty])));
  const older = ainewsEdition(points(point("Old release", ["https://example.com/older"])), {
    url: "https://www.latent.space/p/older", date: "2026-11-17T23:00:00Z",
  });
  const fetcher = () => page(feed([older, newer, latest]));
  const source = secondSource("ainews");
  assert.ok(source);
  assert.equal((await run(source, fetcher)).collected, 1);
  assert.deepEqual(store.items().map(({ url }) => url), [firstParty]);
  assert.equal((await run(source, fetcher, "2026-11-20T05:00:01Z")).collected, 0);
});

test("F-F2 AINews prefers the official original and retains independent links plus discovery attribution", async (t) => {
  const { run, group } = fixture(t);
  const source = secondSource("ainews");
  assert.ok(source);
  await run(source, () => page(feed([ainewsEdition(points(point("Image launch", [originalPost, firstParty])))])));
  const [row] = group();
  assert.equal(row.title, "Image launch in detail");
  assert.equal(row.url, firstParty);
  assert.equal(row.source, "openai.com");
  assert.ok(row.sources.some(({ id, url, discovery }) => id === "ainews" && url === normalizeUrl(ainewsIssue) && discovery));
  assert.ok(row.sources.some(({ id, url, discovery }) => id === "x" && url === originalPost && !discovery));
  assert.ok(!JSON.stringify(row).includes("Newsletter narration"));
});

test("F-F3 a shared original only adds AINews evidence to an acknowledged Juya event", async (t) => {
  const { run, store, group } = fixture(t);
  const juya = secondSource("juya");
  await run(juya, () => page(feed([entry("Juya", "https://daily.juya.uk/edition/100", now, wrapped(
    `<h3>完全不同的标题 #1</h3><p>相关链接：<a href="${firstParty}">原文</a></p>`,
  ))])));
  const [prior] = group();
  ack(store, prior.id, now);
  const source = secondSource("ainews");
  assert.ok(source);
  assert.equal((await run(source, () => page(feed([ainewsEdition(points(point("Image launch", [firstParty])))])), later)).collected, 1);
  const rows = store.items();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].pushedAt, now);
  assert.ok(rows[0].sources.some(({ id, discovery }) => id === "ainews" && discovery));
  assert.deepEqual(alerts(store).alerts, []);
});

test("F-F4 an AINews edition without attributable points reports No articles parsed", async (t) => {
  const { run, store } = fixture(t);
  const source = secondSource("ainews");
  assert.ok(source);
  const output = await run(source, () => page(feed([ainewsEdition("<p>No attributable items</p>")])));
  assert.equal(output.failed, 1);
  assert.equal(store.get("source:ainews").error, "No articles parsed");
  assert.equal(store.items().length, 0);
});

test("F-F7 Simon Willison Atom uses published rather than updated for maxAgeHours", async (t) => {
  const { run, store } = fixture(t);
  const source = secondSource("simonw");
  assert.ok(source);
  const atom = `<feed xmlns="http://www.w3.org/2005/Atom">${[now, "2024-11-19T00:00:00Z"].map((date, index) =>
    `<entry><title>Engineering entry ${index}</title><link href="https://simonwillison.net/${index}/"/><published>${date}</published><updated>${now}</updated></entry>`).join("")}</feed>`;
  assert.equal((await run(source, () => page(atom))).collected, 1);
  assert.deepEqual(store.items().map(({ publishedAt, direction }) => [publishedAt, direction]), [[now, "hardcore"]]);
});

test("F-F8 TestingCatalog and an official report merge only on shared evidence in this fixture", async (t) => {
  const source = secondSource("testingcatalog");
  assert.ok(source);
  const article = "https://www.testingcatalog.com/experimental-images/";
  for (const linked of [false, true, "article page"]) {
    const { run, store } = fixture(t);
    const link = `<a href="${firstParty}?utm_source=testingcatalog">Publisher announcement</a>`;
    const requests = [];
    const result = await run([historicalSources.openai, source], (url) => {
      requests.push(url);
      if (url === source.url) return page(feed([entry("New controls spotted in the app", article, now,
        linked === "article page" ? "<description>Excerpt only</description>"
          : wrapped(linked ? link : "<p>A round of image generation updates.</p>"))]));
      if (url === historicalSources.openai.url) return page(feed([entry("Introducing a new image model", firstParty, now)]));
      assert.equal(url, article);
      return page(`<main><article>${link}</article></main>`);
    });
    assert.equal(requests.length, linked === "article page" ? 3 : 2);
    assert.equal(result.collected, 2);
    assert.equal(result.merged, linked ? 1 : 2);
    if (linked) {
      const [row] = store.items();
      assert.equal(row.url, firstParty);
      assert.equal(row.source, "openai");
      assert.ok(row.sources.some(({ id, url }) => id === "testingcatalog" && url.includes("/experimental-images")));
    }
  }
  const { run, store } = fixture(t);
  const otherArticle = "https://www.testingcatalog.com/a-different-story/";
  const fetchedPages = [];
  let inFlight = 0, peak = 0;
  await run(source, async (url) => {
    if (url === source.url) return page(feed([
      entry("Image controls spotted in the app", article, now),
      entry("A new Microsoft voice assistant", otherArticle, now),
    ]));
    fetchedPages.push(url);
    peak = Math.max(peak, ++inFlight);
    await new Promise(setImmediate);
    inFlight--;
    return page("<main><article>Reporting with no first-party link.</article></main>");
  });
  assert.deepEqual(fetchedPages, [article, otherArticle]);
  assert.equal(peak, 1);
  assert.deepEqual(store.get("source:testingcatalog").articleEvidence, { requested: 2, failed: 0 });
});

test("F-F9 discovery regression: AINews sections sharing a title and link stay separate across points and editions", async (t) => {
  const { run, store } = fixture(t);
  const source = secondSource("ainews");
  assert.ok(source);
  const item = point("Image launch", [firstParty]);
  await run(source, () => page(feed([ainewsEdition(points(item) + `<h3>Another section</h3><ul>${item}</ul>`)])));
  await run(source, () => page(feed([ainewsEdition(points(item), { url: ainewsIssue + "-extra", date: later })])), later);
  assert.equal(store.items().length, 3);
  assert.equal(new Set(store.items().map(({ id }) => id)).size, 3);
});

test("TD1 scoring and summary quotas match the two digest directions", () => {
  assert.deepEqual(config.gemini.scoringByDirection, { hardcore: 150, tools: 50 });
  assert.equal(config.gemini.scoringDailyLimit, 200);
  assert.equal(config.gemini.summaryDailyLimit, 30);
});

const vibeReport = "https://www.testingcatalog.com/icymi-mistral-launches-vibe-desktop-for-macos-and-windows/";
const large4 = "https://mistral.ai/news/mistral-large-4-oss";
const vibeTitle = "ICYMI: Mistral launches Vibe desktop for macOS and Windows";
const neonReport = "https://www.testingcatalog.com/google-launches-gemini-4-neon-on-gemini-antigravity-and-apis/";
const neon = "https://blog.google/innovation-and-ai/models-and-research/gemini-models/introducing-gemini-4-neon";
const neonTitle = "Google launches Gemini 4 Neon on Gemini, Antigravity, and APIs";
const articleBody = (links) => `<main><article>${links.map((url) => `<a href="${url}">source</a>`).join(" ")}</article></main>`;

test("S2-01 a linked Large 4 release is background, but Neon merges with its real official release", async (t) => {
  const source = secondSource("testingcatalog");
  const google = secondSource("google-blog");
  const { run, store, group } = fixture(t);
  const prior = { id: itemId(large4), title: "Introducing Mistral Large 4", source: "mistral", official: true,
    direction: "hardcore", url: large4, firstSeen: "2026-10-29T00:00:00Z", publishedAt: "2026-10-29T00:00:00Z",
    date: dateAt(now), pushedAt: now, sources: [] };
  store.save(prior);
  const result = await run([google, source], (url) => {
    if (url === source.url) return page(feed([entry(vibeTitle, vibeReport, now), entry(neonTitle, neonReport, now)]));
    if (url === google.url) return page(feed([entry("Introducing Gemini 4 Neon", neon, now)]));
    return page(articleBody(url === vibeReport ? ["https://mistral.ai/pricing", "https://mistral.ai/products/vibe", large4] : [neon]));
  });
  assert.equal(result.merged, 2);
  assert.deepEqual(group().map(({ url }) => normalizeUrl(url)).sort(), [neon, normalizeUrl(vibeReport)].sort());
  const vibe = group().find(({ title }) => title === vibeTitle);
  assert.ok(vibe.sources.some(({ url, reference }) => url === large4 && reference));
  assert.equal(store.items().find(({ id }) => id === prior.id).pushedAt, now);
});

test("S2-02 matches the real Tencent Hy4 repository to its publisher but still prefers a configured official blog", async (t) => {
  const { run, group, store } = fixture(t);
  const github = "https://github.com/Tencent-Hunyuan/Hy4-flash";
  const thirdParty = "https://x.com/vllm_project/status/2122917809948852559";
  const unrelatedRepo = "https://github.com/unrelated/other-project";
  const source = secondSource("ainews");
  const title = "Tencent releases Hy4 Flash weights";
  const issue = normalizeUrl(ainewsIssue);
  const legacySection = issue + "#1";
  const legacyId = itemId(legacySection);
  store.save({ source: "ainews", id: legacyId, direction: "hardcore", url: thirdParty, title,
    score: null, status: "未评分", firstSeen: now, lastSeen: now, publishedAt: now, date: dateAt(now), suspicious: [],
    sources: [thirdParty, unrelatedRepo, github].map((url) => ({ id: "ainews", url, ainewsSection: legacySection }))
      .concat({ id: "ainews", url: issue, discovery: true, ainewsSection: legacySection }),
  });
  const markup = points(point(title, [thirdParty, unrelatedRepo, github]) +
    point("Google launches Gemini 4 Neon", [thirdParty, neon]));
  await run(source, () => page(feed([ainewsEdition(markup)])));
  const hy4 = group().find(({ title }) => title.includes("Hy4"));
  assert.equal(hy4.url, github);
  assert.equal(hy4.id, legacyId);
  assert.equal(hy4.source, "Tencent-Hunyuan");
  assert.ok(hy4.sources.some(({ url }) => url === thirdParty));
  assert.ok(group().some(({ url, source }) => url === neon && source === "blog.google"));
});

test("S2-03 inserting a point at the front of the same issue delivers only the new point, including legacy ack", async (t) => {
  const source = secondSource("ainews");
  const first = point("First independent launch", [firstParty]);
  const added = point("New independent event", [neon]);
  for (const legacy of [false, true]) {
    const { run, store, group } = fixture(t);
    await run(source, () => page(feed([ainewsEdition(points(first))])));
    let [original] = group();
    if (legacy) {
      const oldSection = normalizeUrl(ainewsIssue) + "#1";
      store.db.prepare("DELETE FROM items WHERE id=?").run(original.id);
      original = { ...original, id: itemId(oldSection),
        sources: original.sources.map((evidence) => ({ ...evidence, ainewsSection: oldSection })) };
      store.save(original);
    }
    ack(store, original.id, now);
    await run(source, () => page(feed([ainewsEdition(points(added + first))])), later);
    assert.deepEqual(group(later).map(({ title }) => title), ["New independent event in detail"]);
    assert.equal(store.items().length, 2);
    assert.equal(store.items().find(({ id }) => id === original.id).pushedAt, now);
  }
});

test("S2-05 verified Neon is attributed to Google without a second feed; exclusive reporting keeps its own URL", async (t) => {
  const source = secondSource("testingcatalog");
  const { run, group, store } = fixture(t);
  await run(source, (url) => {
    if (url === source.url) return page(feed([entry(vibeTitle, vibeReport, now), entry(neonTitle, neonReport, now)]));
    if (url === neon) return page('<meta property="article:published_time" content="' + now + '">');
    return page(articleBody(url === neonReport ? [neon] : []));
  });
  const officialRow = group().find(({ title }) => title === neonTitle);
  assert.equal(officialRow.url, neon);
  assert.equal(officialRow.source, "blog.google");
  assert.ok(officialRow.sources.some(({ id, url, discovery }) => id === source.id && url === normalizeUrl(neonReport) && discovery));
  const exclusive = group().find(({ title }) => title === vibeTitle);
  assert.equal(exclusive.source, source.id);
  assert.equal(exclusive.url, normalizeUrl(vibeReport));
  assert.ok(!exclusive.sources.some(({ discovery }) => discovery));
  const saved = store.items().find(({ id }) => id === officialRow.id);
  store.save({ ...saved, source: "google-blog", official: true, sources: [
    { id: source.id, url: normalizeUrl(neonReport) },
    { id: source.id, url: neon },
    { id: source.id, url: normalizeUrl(neonReport), discovery: true },
  ] });
  const migrated = group().find(({ id }) => id === saved.id);
  assert.deepEqual(migrated.sources.filter(({ id }) => id === source.id),
    [{ id: source.id, url: normalizeUrl(neonReport), discovery: true }]);
  assert.ok(migrated.sources.some(({ id, url }) => id === "blog.google" && url === neon));
});

test("S2-08 AINews ranks publisher-owned GitHub, HF models and branded sites above third-party links", async (t) => {
  const source = secondSource("ainews");
  const tencent = "Tencent releases Hy4 Flash weights";
  const github = "https://github.com/Tencent-Hunyuan/Hy4-flash";
  const hf = "https://huggingface.co/Tencent-Hunyuan/Hy4-flash";
  const mirror = "https://huggingface.co/community-models/Hy4-flash-GGUF";
  const thirdParty = "https://x.com/vllm_project/status/2122917809948852559";
  const cursor = "https://cursor.com/blog/cursor-bench";
  for (const [title, evidence, url, publisher] of [
    [tencent, [mirror, thirdParty, github], github, "Tencent-Hunyuan"],
    [tencent, [thirdParty, hf], hf, "Tencent-Hunyuan"],
    ["Cursor publishes CursorBench 4.1", [thirdParty, cursor], cursor, "cursor.com"],
  ]) {
    const { run, group } = fixture(t);
    await run(source, () => page(feed([ainewsEdition(points(point(title, evidence)))])));
    const [row] = group();
    assert.equal(row.url, url);
    assert.equal(row.source, publisher);
  }
  const { run, group } = fixture(t);
  const hfBlog = "https://huggingface.co/blog/launch";
  await run(source, () => page(feed([ainewsEdition(points(point("New Hugging Face announcement", [hfBlog])))])));
  assert.equal(group()[0].source, "huggingface.co");
});

test("S2-11 same-model coverage stays independent beyond 72h; same-day Neon merges and undated originals are references", async (t) => {
  const source = secondSource("testingcatalog"), google = secondSource("google-blog");
  const { run, store, group } = fixture(t);
  const prior = { id: itemId(large4), title: "Introducing Mistral Large 4 OSS", source: "mistral", official: true,
    direction: "hardcore", url: large4, firstSeen: "2026-10-29T00:00:00Z", publishedAt: "2026-10-29T00:00:00Z",
    date: dateAt(now), pushedAt: now, sources: [] };
  store.save(prior);
  const unknownReport = "https://www.testingcatalog.com/new-features/";
  const unknownArticle = "https://openai.com/index/no-known-date";
  const seen = [];
  const output = await run([source, google], (url) => {
    seen.push(url);
    if (url === source.url) return page(feed([
      entry("Vibe desktop adds support for Mistral Large 4 OSS", vibeReport, now),
      entry(neonTitle, neonReport, now),
      entry("OpenAI previews a separate feature", unknownReport, now),
    ]));
    if (url === google.url) return page(feed([entry("Introducing Gemini 4 Neon", neon, now)]));
    if (url === vibeReport) return page(articleBody([large4]));
    if (url === neonReport) return page(articleBody([neon]));
    if (url === unknownReport) return page(articleBody([unknownArticle]));
    if (url === unknownArticle) return page("<article>No publication metadata.</article>");
    assert.fail("Unexpected fetch " + url);
  });
  assert.equal(output.merged, 3);
  const rows = group();
  assert.deepEqual(rows.map(({ url }) => url).sort(), [normalizeUrl(vibeReport), neon, normalizeUrl(unknownReport)].sort());
  assert.ok(rows.find(({ url }) => url === normalizeUrl(vibeReport)).sources.some(({ url, reference }) => url === large4 && reference));
  assert.ok(rows.find(({ url }) => url === normalizeUrl(unknownReport)).sources.some(({ url, reference }) => url === unknownArticle && reference));
  assert.ok(!seen.includes(large4), "use stored official publication date");
  assert.ok(!seen.includes(neon), "use this run's official feed date");
  assert.equal(store.items().find(({ id }) => id === prior.id).pushedAt, now);

  for (const seconds of [0, 1]) {
    const { run, group } = fixture(t);
    const posted = new Date(Date.parse(now) - (72 * 3600 + seconds) * 1000).toISOString();
    await run(source, (url) => {
      if (url === source.url) return page(feed([entry("A new setting reached the app", neonReport, now, wrapped(articleBody([neon])))]));
      assert.equal(url, neon);
      return page('<meta property="article:published_time" content="' + posted + '">');
    });
    assert.equal(group()[0].url, seconds === 0 ? neon : normalizeUrl(neonReport));
  }
});

test("S2-12 OpenRouter sends only the official event on the first run despite an unavailable article date", async (t) => {
  const ordered = [historicalSources.testingcatalog, historicalSources["hf-blog"]];
  assert.deepEqual(ordered.map(({ id }) => id), ["testingcatalog", "hf-blog"]);
  const [reportSource, officialSource] = ordered;
  const officialUrl = "https://huggingface.co/blog/openrouter";
  const reportUrl = "https://testingcatalog.com/hugging-face-moves-inference-providers-routing-to-openrouter";
  const officialFeed = feed([entry("Hugging Face and OpenRouter join forces to make open-weight models easy to run",
    officialUrl, "Mon, 16 Nov 2026 00:00:00 GMT")]);
  const reportFeed = feed([entry("Hugging Face moves Inference Providers routing to OpenRouter",
    reportUrl, "Tue, 17 Nov 2026 11:53:40 +0000")]);
  const body = (name) => gunzipSync(readFileSync(new URL("./fixtures/" + name, import.meta.url))).toString("utf8");
  const officialBody = body("openrouter-hf.html.gz"), reportBody = body("openrouter-testingcatalog.html.gz");
  const at = "2026-11-17T12:03:40.000Z";
  const { run, store, cfg, group } = fixture(t);
  const requests = [];
  let dateAttempts = 0;
  const output = await run(ordered, (url) => {
    requests.push(url);
    if (url === officialSource.url) return page(officialFeed, 200, "application/rss+xml");
    if (url === reportSource.url) return page(reportFeed, 200, "application/rss+xml");
    if (url === reportUrl) return page(reportBody);
    if (url === officialUrl) {
      dateAttempts++;
      return dateAttempts === 1 ? page("Temporary unavailable", 503) : page(officialBody);
    }
    assert.fail("Unexpected fetch " + url);
  }, at);
  assert.equal(output.succeeded, 2);
  assert.equal(output.merged, 1);
  assert.equal(store.items().length, 1);
  const officialId = itemId(officialUrl);
  assert.deepEqual(group(at).map(({ id, source, url }) => [id, source, url]), [[officialId, "hf-blog", officialUrl]]);
  assert.deepEqual(alerts(store, cfg, at).alerts, []);
  assert.ok(group(at)[0].sources.some(({ id, url, discovery }) => id === "testingcatalog" && url === reportUrl && discovery));
  assert.deepEqual(requests, [officialSource.url, reportSource.url, reportUrl]);
  assert.equal(dateAttempts, 0);
});

test("S2-12 official and other sources keep their relative configuration order", async (t) => {
  const selected = ["hn", "anthropic-engineering", "simonw", "show-hn"].map(secondSource);
  const { store, cfg } = fixture(t);
  const queried = [];
  await collect({ store, cfg: { ...cfg, llm: { ...cfg.llm, backend: "off" } }, sourceList: selected, now,
    collector: (source) => { queried.push(source.id); return []; } });
  assert.deepEqual(queried, ["anthropic-engineering", "hn", "simonw", "show-hn"]);
  assert.deepEqual(selected.map(({ id }) => id), ["hn", "anthropic-engineering", "simonw", "show-hn"]);
});

test("CF1 an AI News X point keeps its baseline ID and exact scoring excerpt across collections", async (t) => {
  const { store, cfg } = fixture(t);
  cfg.x.body.enabled = false;
  cfg.articleBody.enabled = false;
  cfg.gemini.summaryDailyLimit = 0;
  const calls = [];
  const scorer = async ({ title, content }, { phase }) => {
    calls.push({ phase, title, content });
    return { score: 9, reason: "离线评分依据", summary: "实测显示推理提速。" };
  };
  const source = secondSource("ainews");
  const url = "https://x.com/rasbt/status/2128932614069444731";
  const issue = "https://example.test/issue";
  const run = (time, observation) => collect({ store, cfg, scorer, now: time, sourceList: [source],
    prepare: true, fetcher: async (requested) => {
      assert.equal(requested, source.url);
      return page(feed([ainewsEdition(`<ul><li><strong>Architecture:</strong> ${observation}. More details <a href="${url}">source</a></li></ul>`, { url: issue })]));
    } });
  const original = "Measurements confirm a speedup";
  const context = `Architecture: ${original}. More details source`;
  await run(now, original);
  const [scored] = store.items();
  assert.equal(scored.id, "40515b32b838261fb60c");
  assert.equal(scored.sources[0].ainewsSection, issue + "#point-b2596ae7903b8b2ca47f");
  assert.equal(scored.title, original);
  const other = { source: "hn", url: "https://example.test/unrelated", title: original };
  assert.equal(sameEvent(scored, other, cfg), false);
  assert.equal(sameEvent(scored, { ...other, title: "Architecture" }, cfg), true);
  assert.deepEqual(calls, [{ phase: "score", title: "Architecture", content: context }]);
  assert.equal(scored.summary, null);
  assert.equal(scored.content, "");
  cfg.gemini.summaryDailyLimit = 1;
  await run(later, "The digest has since been edited");
  assert.equal(store.items()[0].summaryContext, undefined);
  await run(later, "Yet another edit");
  assert.deepEqual(calls.map(({ phase, content }) => [phase, content]), [["score", context], ["summary", context]]);
  const rows = store.items();
  assert.deepEqual(rows.map(({ id }) => id), [scored.id]);
  assert.equal(rows[0].summaryContext, undefined);
  const { groups } = digest(store, dateAt(later), cfg);
  assert.deepEqual(groups.hardcore.map(({ id }) => id), [scored.id]);
  const [item] = groups.hardcore;
  assert.equal(item.title, original);
  assert.match(item.summary, /实测显示推理提速/);
  assert.equal(item.source, "x");
  assert.equal(item.score, 9);
});
