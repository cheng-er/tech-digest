import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { activeSources, config } from "../src/config.mjs";
import { renderNewsDigestCard } from "../src/cards.mjs";
import { escapeHtml, renderHtmlPreview, safeHref } from "../src/preview-html.mjs";
import { writeEveningPreview } from "../src/runner.mjs";
import { Store } from "../src/store.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));
const longXTitle = "Another big update coming from China! Running an agent on a laptop or phone forces a trade-off. "
  + "A model that can reason across many steps is usually too large to run fast on that h";

function sources(overrides = {}) {
  return activeSources.map(({ id }) => ({
    id, status: "正常", count: 10, error: null, consecutiveFailures: 0, ...overrides[id],
  }));
}

function sample() {
  return {
    schemaVersion: 1, date: "2026-12-07", timezone: "Asia/Shanghai",
    groups: {
      hardcore: [
        {
          id: "x1", source: "x-grok-builders", direction: "hardcore", title: longXTitle, author: "akshay_pachaar",
          url: "https://x.com/akshay_pachaar/status/2129197875880174051", score: 8,
          heat: { likes: 74, reposts: 11, replies: 20, views: 106897 },
          publishedAt: "2026-12-05T12:55:06.000Z",
          summary: "OpenBMB 发布端侧稀疏 MoE 模型 MiniCPM5-15B-A2.5B。\n原文：https://x.com/akshay_pachaar/status/2129197875880174051",
          reason: "兼具机制讲解与实测验证，给 8 分。",
          sources: [{ id: "x-grok-builders" }, { id: "x-builders" }],
        },
        {
          id: "hn1", source: "hn", direction: "hardcore", title: "My OpenAI Dot made a discovery without me asking",
          url: "https://echo.ls/dots-cwc", score: 7.5, heat: { points: 807, comments: 423 },
          summary: "记录常驻智能体主动追踪论文数据。",
        },
      ],
      tools: [
        {
          id: "gh1", source: "github-trending", direction: "tools", title: "unslothai/unsloth",
          url: "https://github.com/unslothai/unsloth", score: 7,
          heat: { stars: 81525, starsToday: 476 }, summary: "新增终端 `/plugin install <git address>` 插件安装。",
        },
        {
          id: "rel1", source: "gh-release-claude-code", direction: "tools", title: "v2.1.336",
          url: "https://github.com/anthropics/claude-code/releases/tag/v2.1.336", score: 6.5, heat: {},
          summary: "Claude Code 发布 v2.1.336 更新。",
        },
      ],
    },
    sources: sources(),
    llm: { lastModel: "fallback-model", attempts: [{ phase: "score", model: "gemini-4-hydrogen-medium" }] },
    lastCollect: { at: "2026-12-06T16:14:10.355Z" },
  };
}

const hrefs = (html) => [...html.matchAll(/\shref="([^"]*)"/g)].map((m) => m[1]);
const between = (html, tag) => new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(html)[1];
const textOf = (html) => html.replace(/<style>[\s\S]*?<\/style>|<script>[\s\S]*?<\/script>/g, "").replace(/<[^>]+>/g, " ");

test("real-shaped digest renders the masthead, both columns, badges, heat and links", () => {
  const data = sample();
  const card = renderNewsDigestCard(data, { timeZone: "Asia/Shanghai" });
  const html = renderHtmlPreview(data, { card, timeZone: "Asia/Shanghai" });
  assert.match(html, /^<!doctype html>\n<html lang="zh-CN" data-theme="light">/);
  assert.match(html, /<title>AI 硬核技术晚报 · 2026-12-07<\/title>/);
  for (const text of ["硬核技术晚报", "12 月 7 日", "星期一 · 2026", "gemini-4-hydrogen-medium", "12-07 00:14",
    "22/22", "信源正常", "机制拆解", "值得上手的项目与版本发布", "入选理由", "兼具机制讲解与实测验证"]) {
    assert.ok(html.includes(text), text);
  }
  assert.ok(!html.includes("fallback-model"), "the score-phase model wins over lastModel");
  // regression: text cleaning must keep digits (an earlier broken class dropped "0", "2" and "8")
  for (const text of [">v2.1.336</a>", "MiniCPM5-15B-A2.5B", "Claude Code 发布 v2.1.336 更新。", "给 8 分。", "2026-12-07"]) {
    assert.ok(textOf(html).includes(text) || html.includes(text), text);
  }
  // filter bar: all / hardcore / tools with counts
  assert.match(html, /data-filter="all" aria-pressed="true">[^]*?全部<span class="n">4<\/span>/);
  assert.match(html, /data-filter="hardcore" aria-pressed="false">[^]*?硬核技术<span class="n">2<\/span>/);
  assert.match(html, /data-filter="tools" aria-pressed="false">[^]*?工具项目<span class="n">2<\/span>/);
  // score ladder 8.0+ / 7.5 / 7.0 / below
  for (const [tier, score] of [["s-a", "8.0"], ["s-b", "7.5"], ["s-c", "7.0"], ["s-d", "6.5"]]) {
    assert.match(html, new RegExp(`class="score ${tier}"[^>]*><span class="vh">评分 </span>${score.replace(".", "\\.")}<`));
  }
  // heat metrics
  for (const text of ["<b>74</b> 赞", "<b>11</b> 转发", "<b>10.7 万</b> 浏览", "<b>807</b> 分", "<b>423</b> 评论",
    "<b>★ 8.2 万</b>", "<b>+476</b> 今日", "<b>版本发布</b>", "+1 源", "@akshay_pachaar"]) {
    assert.ok(html.includes(text), text);
  }
  // summary drops the trailing 原文 line, `code` spans become <code> with escaped content
  assert.ok(!textOf(html).includes("原文："));
  assert.ok(html.includes("<code>/plugin install &lt;git address&gt;</code>"));
  // long X title: ellipsis on a word boundary, full title in the tooltip
  assert.ok(html.includes(`title="${longXTitle}"`));
  assert.match(html, />Another big update[^<]*forces a trade-off\. A model that can reason across many steps is usually too large to run…</);
  // links: every item has a title link and a 阅读原文 button, opened safely
  for (const item of [...data.groups.hardcore, ...data.groups.tools]) {
    assert.equal(hrefs(html).filter((href) => href === item.url).length, 2, item.url);
  }
  assert.equal((html.match(/target="_blank" rel="noopener noreferrer"/g) ?? []).length, 8);
  assert.ok(html.includes("飞书卡片第 0 档 · 收录 4 条"));
  assert.ok(!/undefined|NaN|\[object Object\]/.test(textOf(html)));
});

test("page is self-contained: no external resources, CSP pins the inline style and script by hash", () => {
  const html = renderHtmlPreview(sample());
  assert.ok(!/<link\b|\ssrc=|@import|url\(|<iframe|<object|<embed|<img/i.test(html));
  assert.equal((html.match(/<style>/g) ?? []).length, 1);
  assert.equal((html.match(/<script\b/g) ?? []).length, 1);
  // only item links are absolute URLs; nothing else points off the page
  const absolute = [...html.matchAll(/https?:\/\/[^\s"'<>]+/g)].map((m) => m[0]);
  const itemUrls = new Set([...sample().groups.hardcore, ...sample().groups.tools].map((item) => item.url));
  assert.deepEqual(absolute.filter((url) => !itemUrls.has(url) && !url.startsWith("https://x.com/akshay_pachaar")), []);
  // the attribute is HTML-escaped; the browser decodes &#39; back to the quote
  const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html)[1].replaceAll("&#39;", "'");
  const sha = (text) => `'sha256-${createHash("sha256").update(text, "utf8").digest("base64")}'`;
  assert.ok(csp.includes("default-src 'none'"));
  assert.ok(csp.includes(`style-src ${sha(between(html, "style"))}`));
  assert.ok(csp.includes(`script-src ${sha(between(html, "script"))}`));
  assert.ok(!csp.includes("unsafe-inline"));
  // theme toggle remembers the choice; system font stacks and tabular numbers
  assert.ok(html.includes('id="theme-toggle"'));
  assert.ok(html.includes('"tech-digest-theme"') && html.includes("localStorage.setItem"));
  assert.ok(html.includes('"PingFang SC"') && html.includes('"Microsoft YaHei UI"') && html.includes("tabular-nums"));
  assert.ok(html.includes("overflow-wrap:anywhere"));
});

test("hostile titles, summaries, sources and errors are escaped; dangerous URLs never become an href", () => {
  const data = sample();
  const [x, hn] = data.groups.hardcore;
  const [tool, release] = data.groups.tools;
  Object.assign(x, {
    title: "<script>alert(1)</script>", summary: "\"><img src=x onerror=alert(1)>", author: "a\"><b>x</b>",
    url: "javascript:alert(1)", reason: "</details><script>alert(2)</script>",
  });
  Object.assign(hn, { url: " JavaScript:alert(document.cookie)", source: "<svg onload=alert(3)>" });
  Object.assign(tool, { url: "data:text/html,<script>alert(4)</script>", title: "' onmouseover='alert(5)" });
  Object.assign(release, { url: "https://user:secret@example.test/a", summary: "`<img src=y onerror=alert(6)>`" });
  data.sources[0] = { id: "hn\"><script>alert(7)</script>", status: "失败", error: "<svg/onload=alert(8)>", count: 0 };
  data.llm = { lastModel: "<b>model</b>" };
  const html = renderHtmlPreview(data);
  assert.equal((html.match(/<script\b/gi) ?? []).length, 1, "only the page's own script");
  assert.ok(!/<img|<svg[\s/]|<b>x|<b>model|onerror=alert\(6\)>`/i.test(html.replace(/<svg class="(?:ic|moon|sun)"/g, "")));
  for (const text of ["&lt;script&gt;alert(1)&lt;/script&gt;", "&quot;&gt;&lt;img src=x onerror=alert(1)&gt;",
    "@a&quot;&gt;&lt;b&gt;x&lt;/b&gt;", "&lt;/details&gt;&lt;script&gt;alert(2)&lt;/script&gt;",
    "&lt;svg onload=alert(3)&gt;", "&#39; onmouseover=&#39;alert(5)", "<code>&lt;img src=y onerror=alert(6)&gt;</code>",
    "&lt;svg/onload=alert(8)&gt;", "&lt;b&gt;model&lt;/b&gt;"]) {
    assert.ok(html.includes(text), text);
  }
  const links = hrefs(html);
  assert.deepEqual(links, [], "no item has a safe URL, so no href at all");
  assert.ok(!/javascript:|data:text/i.test(links.join(" ")));
  assert.equal((html.match(/原文链接不可用/g) ?? []).length, 4);
  // unit level: the guard and the escaper
  for (const bad of ["javascript:alert(1)", " JAVASCRIPT:x", "data:text/html,x", "vbscript:x", "file:///C:/x",
    "//evil.test/x", "/relative", "https://u:p@h.test/", "", null, 42]) {
    assert.equal(safeHref(bad), null, String(bad));
  }
  assert.equal(safeHref(" https://example.test/a?b=1&c=2 "), "https://example.test/a?b=1&c=2");
  assert.equal(escapeHtml(`<a href="x" onclick='y'>&`), "&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;");
});

test("an http link with quotes is attribute-escaped and stays a single attribute", () => {
  const data = sample();
  data.groups.hardcore[0].url = "https://example.test/a\"onmouseover=\"alert(1)";
  const html = renderHtmlPreview(data);
  assert.ok(!html.includes("\"onmouseover=\"alert(1)"));
  assert.ok(hrefs(html).includes("https://example.test/a%22onmouseover=%22alert(1)"));
});

test("empty day and missing sources/llm/heat render the elegant empty state without undefined or NaN", () => {
  for (const data of [
    { date: "2026-12-07", groups: { hardcore: [], tools: [] } },
    { date: "2026-12-07", groups: {} },
    {},
    null,
    undefined,
  ]) {
    const html = renderHtmlPreview(data);
    assert.match(html, /^<!doctype html>/);
    assert.ok(html.includes("今天暂无入选条目"));
    assert.ok(html.includes("本次预览没有信源状态记录"));
    assert.ok(html.includes("未评分"));
    assert.ok(!html.includes('class="filters"'), "no filter bar when nothing is selected");
    assert.ok(!/undefined|NaN|null|\[object Object\]/.test(textOf(html)), JSON.stringify(data));
  }
  assert.ok(renderHtmlPreview({ groups: {} }).includes("日期未知"));
  // items with no heat, score, summary, url or source still render cleanly
  const sparse = renderHtmlPreview({ date: "2026-12-07", groups: { hardcore: [{ title: "Only a title" }], tools: [null, 3] } });
  assert.ok(sparse.includes("Only a title"));
  assert.ok(sparse.includes('class="score s-none"'));
  assert.ok(sparse.includes("暂无中文摘要"));
  assert.ok(sparse.includes("这一栏今天没有入选条目"), "tools column is empty after dropping non-objects");
  assert.ok(!/undefined|NaN|null|\[object Object\]/.test(textOf(sparse)));
  // a bad time zone falls back instead of throwing
  assert.doesNotThrow(() => renderHtmlPreview(sample(), { timeZone: "Not/AZone" }));
});

test("one empty column gets its own quiet empty state while the other renders", () => {
  const data = sample();
  data.groups.tools = [];
  const html = renderHtmlPreview(data);
  assert.equal((html.match(/这一栏今天没有入选条目/g) ?? []).length, 1);
  assert.ok(!html.includes("今天暂无入选条目"));
  assert.match(html, /工具项目<span class="count">0<\/span>/);
});

test("source health panel: 22 sources split into public and Grok tracks, abnormal ones first and open", () => {
  const healthy = renderHtmlPreview(sample());
  assert.equal(activeSources.length, 22);
  assert.match(healthy, /<details class="health">/);
  assert.ok(healthy.includes("22/22 正常"));
  assert.ok(healthy.includes("公开信源<span>20 路</span>"));
  assert.ok(healthy.includes("Grok 双轨<span>2 路</span>"));
  assert.equal((healthy.match(/<li class="pill is-ok"/g) ?? []).length, 22);
  assert.ok(healthy.includes("本轮共抓取 220 条"));
  assert.ok(!healthy.includes("个异常"));

  const data = sample();
  data.sources = sources({
    "github-new": { status: "部分失败", error: "2/6 repos README fetch failed" },
    hn: { status: "失败", error: "HTTP 503", consecutiveFailures: 3, count: 0 },
    "x-grok-discover": { status: "预算到线" },
    simonw: { status: "未采集", count: 0 },
  });
  const html = renderHtmlPreview(data);
  assert.match(html, /<details class="health" open>/);
  assert.ok(html.includes("18/22 正常") && html.includes("3 个异常"));
  assert.equal((html.match(/<li class="pill is-bad"/g) ?? []).length, 3);
  assert.equal((html.match(/<li class="pill is-idle"/g) ?? []).length, 1);
  assert.ok(html.includes("连续 3 次 · HTTP 503") && html.includes("2/6 repos README fetch failed"));
  const pills = [...html.matchAll(/<li class="pill is-(\w+)" title="([^"·]+) ·/g)].map((m) => `${m[1]}:${m[2].trim()}`);
  assert.deepEqual(pills.slice(0, 3), ["bad:hn", "bad:github-new", "idle:simonw"]);
  assert.equal(pills.at(-2), "bad:x-grok-discover");
});

function store(stateDir, fn) {
  const s = new Store(stateDir);
  try { return fn(s); } finally { s.close(); }
}

test("writeEveningPreview writes preview.html next to digest.json, card.json and preview.txt", async (t) => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "tech-digest-td4-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfg = structuredClone(config);
  cfg.llm.backend = "off";
  const now = "2026-12-06T10:45:00.000Z";
  const options = {
    root, cfg, now, env: {}, stateDir: path.join(root, "state"), publicOnly: true,
    overrides: { chatId: "fake-chat" }, noCollect: true, out: path.join(root, "out"),
  };
  const url = "https://example.test/research/<engine>";
  store(options.stateDir, (s) => s.save({
    id: "engine", url, direction: "hardcore", source: "simonw", title: "Measured <b>inference</b>",
    content: "Benchmark", publishedAt: "2026-12-06T09:00:00.000Z", firstSeen: now, lastSeen: now, date: "2026-12-06",
    score: 9, summary: "使用同一组样本复现推理延迟。", reason: "有可复现基准", suspicious: [], heat: { points: 725 },
    status: "已评分", sources: [{ id: "simonw", url }],
  }));
  const result = await writeEveningPreview(options);
  assert.deepEqual(Object.keys(result).sort(), ["counts", "date", "layoutTier", "ok"]);
  assert.deepEqual(fs.readdirSync(options.out).sort(), ["card.json", "digest.json", "preview.html", "preview.txt"]);
  const html = fs.readFileSync(path.join(options.out, "preview.html"), "utf8");
  assert.match(html, /^<!doctype html>/);
  assert.ok(html.includes("Measured &lt;b&gt;inference&lt;/b&gt;"));
  assert.ok(html.includes("使用同一组样本复现推理延迟。"));
  assert.ok(html.includes('href="https://example.test/research/%3Cengine%3E"'));
  assert.ok(html.includes("<b>725</b> 分"));
  assert.ok(html.includes("飞书卡片第 0 档 · 收录 1 条"));
});

test("CLI offline preview writes the four preview files", (t) => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "tech-digest-td4-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const out = path.join(root, "out");
  const child = spawnSync(process.execPath, [
    "--import", "./test/fixtures/frozen-clock.mjs", "bin/tech-digest.mjs",
    "preview", "--no-collect", "--state-dir", path.join(root, "state"), "--out", out,
  ], {
    cwd: repo, encoding: "utf8", timeout: 12000, windowsHide: true,
    env: { ...process.env, NODE_OPTIONS: "", NEWS_TEST_NOW: "2026-12-06T10:45:00.000Z", TECH_DIGEST_PUBLIC_ONLY: "1" },
  });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(fs.readdirSync(out).sort(), ["card.json", "digest.json", "preview.html", "preview.txt"]);
  const html = fs.readFileSync(path.join(out, "preview.html"), "utf8");
  assert.ok(html.includes("今天暂无入选条目") && html.includes("22/22 正常") === false);
});
