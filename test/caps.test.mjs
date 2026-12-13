import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { config, sources } from "../src/config.mjs";
import { capScore, createLlm, loadScoreCaps, validEntry } from "../src/llm.mjs";
import { collect, digest } from "../src/pipeline.mjs";
import { Store } from "../src/store.mjs";

const now = "2026-11-20T00:30:00.000Z";
const source = (id) => sources.find((entry) => entry.id === id);
const rubric = (name) => readFileSync(new URL(`../config/rubrics/${name}.md`, import.meta.url), "utf8");

function row(id, sourceId, direction, extra = {}) {
  return { source: sourceId, direction, official: false, title: `AI agent item ${id}`, url: `https://example.test/${id}`,
    publishedAt: now, heat: sourceId === "show-hn" || sourceId === "hn" ? { points: 300 } : {}, content: `Content ${id}`,
    ...extra };
}

function setup(t, respond) {
  const dir = mkdtempSync(path.join(tmpdir(), "news-caps-"));
  const store = new Store(dir);
  const cfg = structuredClone(config);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const scorer = respond && (async (entry, { phase }) => phase === "summary"
    ? { summary: "按配额写的摘要。" }
    : respond(entry));
  const run = (rows, at = now) => collect({ store, cfg, now: at, scorer, prepare: true,
    sourceList: [...new Set(rows.map((r) => r.source))].map(source),
    collector: (definition) => rows.filter((r) => r.source === definition.id),
    fetcher: async (url) => assert.fail(`Unexpected live request: ${url}`) });
  const find = (url) => store.items().find((i) => i.url === url);
  return { dir, store, cfg, run, find };
}

test("CP-00 细则上限条款与配置表编号、分数线一致", () => {
  const table = loadScoreCaps();
  assert.deepEqual(Object.keys(table).sort(), ["hardcore", "tools"]);
  for (const [direction, caps] of Object.entries(table)) {
    const text = rubric(direction);
    for (const [id, max] of Object.entries(caps)) {
      const clause = text.split("\n").find((line) => line.includes(`${id}：`) || line.includes(`${id}:`));
      assert.ok(clause, `${direction} 细则缺少条款 ${id}`);
      assert.match(clause, new RegExp(`不超过 ${max} 分`), `${id} 的分数线应为 ${max}`);
    }
  }
  assert.deepEqual(table.hardcore, { H1: 5, H2: 3, H3: 4 });
  assert.deepEqual(table.tools, { T1: 5, T2: 5, T3: 4, T4: 5, T5: 4, T6: 5 });
});

test("CP-01 工具 7 分加 caps T2 落库为 5 分，并记下原始分与条款", async (t) => {
  const { run, find, store, cfg } = setup(t, () => ({ score: 7, reason: "老项目缺少近期实质更新", caps: ["T2"] }));
  const tool = row("cli-anything", "show-hn", "tools");
  const { date } = await run([tool]);
  const saved = find(tool.url);
  assert.equal(saved.score, 5);
  assert.equal(saved.rawScore, 7);
  assert.deepEqual(saved.scoreCaps, ["T2"]);
  assert.equal(saved.status, "已评分");
  assert.equal(digest(store, date, cfg, now).groups.tools.length, 0, "封顶后低于入选线，不进早报");
  assert.equal(store.get("llm-last").caps.capped, 1);
});

test("CP-02 多个条款取最小上限；模型分本就更低时保留模型分", async (t) => {
  const answers = {
    "https://example.test/multi": { score: 8, reason: "演示项目且领域无关", caps: ["T1", "T3", "T2"] },
    "https://example.test/low": { score: 3, reason: "只有演示", caps: ["T1"] },
    "https://example.test/research": { score: 8, reason: "研究型，且是营销稿", caps: ["H1", "H2"] },
  };
  const { run, find } = setup(t, (entry) => answers[entry.url]);
  await run([row("multi", "show-hn", "tools"), row("low", "show-hn", "tools"), row("research", "simonw", "hardcore")]);
  assert.equal(find("https://example.test/multi").score, 4);
  assert.deepEqual(find("https://example.test/multi").scoreCaps, ["T1", "T2", "T3"]);
  assert.equal(find("https://example.test/multi").rawScore, 8);
  assert.equal(find("https://example.test/low").score, 3);
  assert.equal(find("https://example.test/low").rawScore, 3);
  assert.equal(find("https://example.test/research").score, 3);
  assert.deepEqual(find("https://example.test/research").scoreCaps, ["H1", "H2"]);
  // Pure helper: same rule, independent of the pipeline.
  const metrics = {};
  assert.deepEqual(capScore({ score: 9, caps: ["t5", " T4 "] }, "tools", loadScoreCaps(), metrics),
    { score: 4, rawScore: 9, caps: ["T4", "T5"] });
});

test("CP-03 未知编号忽略并记入指标；caps 格式错误按无上限处理，不让响应无效", async (t) => {
  const answers = {
    "https://example.test/unknown": { score: 8, reason: "有新版本", caps: ["T9", "H1", "T2"] },
    "https://example.test/string": { score: 8, reason: "格式不对", caps: "T2" },
    "https://example.test/object": { score: 7, reason: "格式不对", caps: { T2: true } },
    "https://example.test/mixed": { score: 8, reason: "混入非字符串", caps: [5, null, "T1"] },
    "https://example.test/missing": { score: 8, reason: "没返回 caps" },
  };
  const { run, find, store } = setup(t, (entry) => answers[entry.url]);
  await run(Object.keys(answers).map((url) => row(url.split("/").pop(), "show-hn", "tools")));
  const unknown = find("https://example.test/unknown");
  assert.equal(unknown.score, 5);
  assert.deepEqual(unknown.scoreCaps, ["T2"], "跨栏的 H1 与不存在的 T9 都不生效");
  for (const name of ["string", "object", "missing"]) {
    const saved = find(`https://example.test/${name}`);
    assert.equal(saved.status, "已评分", name);
    assert.equal(saved.score, answers[`https://example.test/${name}`].score, name);
    assert.equal(saved.rawScore, undefined, name);
    assert.equal(saved.scoreCaps, undefined, name);
  }
  assert.equal(find("https://example.test/mixed").score, 5);
  const metrics = store.get("llm-last").caps;
  assert.deepEqual(metrics.unknown, { T9: 1, H1: 1, "(非字符串)": 2 });
  assert.equal(metrics.invalid, 2);
  assert.equal(metrics.capped, 2);
  assert.equal(validEntry({ score: 7, reason: "中文理由", caps: "bad" }, "score"), true);
  assert.equal(validEntry({ score: 7, reason: "中文理由", caps: [1, 2] }, "score"), true);
});

test("CP-04 HN 应用最终合法栏目的封顶，拒绝退役栏目的建议", async (t) => {
  const { run, find } = setup(t, (entry) => entry.url.endsWith("/hn")
    ? { score: 8, reason: "缺少硬核证据", caps: ["H1"], direction: "frontier" }
    : { score: 8, reason: "工具证据不足", caps: ["T2"], direction: "tools" });
  await run([row("hn", "hn", "hardcore"), row("hn-tool", "hn", "hardcore")]);
  const hard = find("https://example.test/hn");
  const tool = find("https://example.test/hn-tool");
  assert.deepEqual([hard.direction, hard.score, hard.scoreCaps], ["hardcore", 5, ["H1"]]);
  assert.deepEqual([tool.direction, tool.score, tool.scoreCaps], ["tools", 5, ["T2"]]);
});

test("CP-05 旧库条目没有新字段读写正常，本地 digest() 读取正常；重评后旧字段清掉", async (t) => {
  let answer = { score: 9, reason: "老版本落库" };
  const { run, find, store, cfg } = setup(t, () => answer);
  const legacy = row("legacy", "simonw", "hardcore");
  const capped = row("capped", "show-hn", "tools");
  const { date } = await run([legacy]);
  // Simulate a pre-caps database row: no rawScore/scoreCaps at all.
  const stored = find(legacy.url);
  assert.equal("rawScore" in stored, false);
  store.save(stored);
  answer = { score: 9, reason: "领域工具但真实可用", caps: ["T3"] };
  await run([legacy, capped]);
  assert.equal(find(legacy.url).score, 9, "已评分的旧条目不重评");
  assert.equal(find(capped.url).score, 4);
  const local = digest(store, date, cfg, now);
  assert.deepEqual(local.groups.hardcore.map((i) => i.url), [legacy.url]);
  assert.equal(local.groups.hardcore[0].rawScore, undefined);
  assert.equal(local.groups.tools.length, 0);
  assert.equal(local.groups.hardcore[0].score, 9);

  // A re-score without caps clears stale cap fields instead of leaving a mismatched rawScore.
  const old = find(capped.url);
  store.save({ ...old, score: null, status: "未评分" });
  answer = { score: 6, reason: "重新评分" };
  await run([capped]);
  const rescored = find(capped.url);
  assert.equal(rescored.score, 6);
  assert.equal("rawScore" in rescored, false);
  assert.equal("scoreCaps" in rescored, false);
});

test("CP-06 评分提示要求返回 caps，并写明认定上限就必须列出编号", async () => {
  const llmSource = readFileSync(new URL("../src/llm.mjs", import.meta.url), "utf8");
  const geminiSource = readFileSync(new URL("../src/gemini.mjs", import.meta.url), "utf8");
  for (const text of [llmSource, geminiSource]) {
    assert.match(text, /caps/);
    assert.match(text, /理由里只要认定了某个上限条件，就必须在caps里列出对应编号/);
  }
  assert.match(geminiSource, /caps:\s*\{\s*type:\s*"ARRAY"/);
  const llm = createLlm({ cfg: { llm: { backend: "off" } }, now, store: { set() {} }, credentials: {} });
  assert.deepEqual(llm.cap({ score: 7, caps: ["T2"] }, "tools"), { score: 5, rawScore: 7, caps: ["T2"] });
});

test("CP-07 工具 7 分加 caps T6 落库 5 分；提示要求证据不足时逐条对照条款", async (t) => {
  const { run, find } = setup(t, () => ({ score: 7, reason: "只有标语和网站链接，看不到具体功能", caps: ["T6"] }));
  const tool = row("slogan-only", "show-hn", "tools");
  await run([tool]);
  const saved = find(tool.url);
  assert.equal(saved.score, 5);
  assert.equal(saved.rawScore, 7);
  assert.deepEqual(saved.scoreCaps, ["T6"]);
  assert.match(rubric("tools"), /- T6：只有标语、简介或网站链接，看不到具体功能、用法或真实使用情况，不超过 5 分。/);
  const sentence = "理由里写了「证据不足」「缺乏……」「看不到……」时，必须逐条对照本栏条款，判断是否触发T1/T6/T2";
  const llmSource = readFileSync(new URL("../src/llm.mjs", import.meta.url), "utf8");
  const geminiSource = readFileSync(new URL("../src/gemini.mjs", import.meta.url), "utf8");
  assert.ok(llmSource.includes(`${sentence}（硬核栏按细则给中间分并写明缺什么），触发就列进caps`));
  assert.ok(geminiSource.includes(`${sentence}（硬核栏对照H1），触发就列进caps`));
});

test("CP-08 只在送评时隐藏输入方向为硬核的条目热度", async (t) => {
  const { cfg, store } = setup(t);
  cfg.llm.backend = "agy";
  cfg.llm.agy.executable = process.execPath;
  cfg.llm.agy.args = ["--input-type=module", "-e", String.raw`
    let input = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) input += chunk;
    const prompt = JSON.parse(input).message.content;
    const items = JSON.parse(prompt.split("\n条目：")[1]);
    const directions = { hn: "tools", "tool-related": "hardcore" };
    const rows = items.map(item => ({
      ...item, direction: directions[item.id] ?? item.direction,
      score: 8, reason: "有效理由", summary: "有效摘要"
    }));
    console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: JSON.stringify(rows) } }));
  `, "--"];
  const llm = createLlm({ cfg, store, now, credentials: {} });
  const items = [
    { ...row("hardcore", "simonw", "hardcore", { heat: { likes: 100, bookmarks: 20, views: 3000, followers: 400 } }), id: "hardcore" },
    { ...row("hn", "hn", "hardcore"), id: "hn" },
    { ...row("tool-related", "github-new", "tools", { heat: { stars: 200 } }), id: "tool-related" },
    { ...row("tools", "show-hn", "tools"), id: "tools" },
  ];
  const originalHeat = new Map(items.map(({ id, heat }) => [id, structuredClone(heat)]));

  const scored = await llm.batch(items, "score");
  assert.equal(scored.size, items.length);
  assert.equal(scored.get("hn").direction, "tools");
  assert.equal(scored.get("tool-related").direction, "hardcore");
  for (const item of items) {
    const input = scored.get(item.id);
    if (item.direction === "hardcore") {
      assert.equal(Object.hasOwn(input, "heat"), false, `${item.id} 的送评条目应省略 heat`);
    } else {
      assert.deepEqual(input.heat, originalHeat.get(item.id), `${item.id} 的送评条目应保留 heat`);
    }
  }

  const summaries = await llm.batch(items, "summary");
  assert.equal(summaries.size, items.length);
  for (const item of items) assert.deepEqual(summaries.get(item.id).heat, originalHeat.get(item.id));
});

async function collectH3(t, score) {
  const { cfg, run, find } = setup(t);
  cfg.llm.backend = "agy";
  cfg.llm.agy.executable = process.execPath;
  cfg.llm.agy.args = ["--input-type=module", "-e", String.raw`
    import assert from "node:assert/strict";

    let input = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) input += chunk;
    const prompt = JSON.parse(input).message.content;
    const [instructions, entries] = prompt.split("\n条目：");
    const rubrics = JSON.parse(instructions.split("\n细则：")[1]);
    assert.equal(rubrics.hardcore, process.argv[2]);
    const rows = JSON.parse(entries).map(({ id }) => ({
      id, score: Number(process.argv[1]), reason: "正文为推广引流", caps: ["H3"]
    }));
    console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: JSON.stringify(rows) } }));
  `, "--", String(score), rubric("hardcore")];
  const item = row("promo-template", "simonw", "hardcore");
  await run([item]);
  return find(item.url);
}

test("CP-09 技术栏 7 分加 caps H3 落库为 4 分，并记下原始分与条款", async (t) => {
  const saved = await collectH3(t, 7);
  assert.equal(saved.score, 4);
  assert.equal(saved.rawScore, 7);
  assert.deepEqual(saved.scoreCaps, ["H3"]);
});

test("CP-10 技术栏 3 分加 caps H3 落库仍为 3 分", async (t) => {
  const saved = await collectH3(t, 3);
  assert.equal(saved.score, 3);
  assert.equal(saved.rawScore, 3);
  assert.deepEqual(saved.scoreCaps, ["H3"]);
});

test("CP-11 技术栏细则保留模型评测和榜单的主题与判分标准", () => {
  const lines = rubric("hardcore").split("\n");
  assert.ok(lines.includes("看什么主题：智能体（AI agent）的搭建、编排、使用、评测，大模型的评测、实测对比和榜单解读，以及和智能体相关的 AI 技术。"), "技术栏细则缺少完整的主题行");
  assert.ok(lines.includes("- 模型评测和榜单：给出测试任务、数据、成本或对比过程的，算第 1 类（有实际技术价值）；只报一个分数、名次或一句感受的，按 H2「没有实际内容的新闻转述」处理，不超过 3 分。"), "技术栏细则缺少完整的模型评测和榜单判分行");
});
