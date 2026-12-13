import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { config, dateAt } from "../src/config.mjs";
import { gemini } from "../src/gemini.mjs";
import * as eventGroups from "../src/event-groups.mjs";
import { ack, alerts, collect, digest } from "../src/pipeline.mjs";
import { Store } from "../src/store.mjs";

const now = "2026-11-20T03:31:32.959Z";
const tomorrow = "2026-11-21T03:31:32.959Z";
const date = dateAt(now);
const fixture = JSON.parse(readFileSync(new URL("./fixtures/event-groups.json", import.meta.url), "utf8"));
const genie = fixture.slice(0, 4);
const genieIds = genie.map(({ id }) => id);
const genieRep = genie[1].id;
const backfill = fixture.slice(4);
const backfillIds = backfill.map(({ id }) => id);
const source = { id: "eg-feed", direction: "hardcore" };

function row(id, fields = {}) {
  const url = `https://example.org/news/${id}`;
  return {
    id, url, title: id, content: id, source: source.id, direction: "hardcore",
    firstSeen: now, lastSeen: now, publishedAt: now, date, score: 9, summary: "已核实摘要", reason: "公开证据充分",
    suspicious: [], status: "已评分", sources: [{ id: source.id, url }], ...fields,
  };
}

function setup(t, options = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "news-groups-"));
  const store = new Store(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const cfg = { ...config,
    llm: { ...config.llm, agy: { ...config.llm.agy, executable: process.execPath } },
    eventGroups: { enabled: true, scoreMargin: 1, maxCandidates: 40, maxGroupSize: 6,
      maxPublicationGapHours: 72, dailyLimit: 4 }, ...options };
  const summarized = [];
  const run = (groups, fields = {}) => collect({
    store, cfg, now, sourceList: [], prepare: true,
    scorer: async (item, { phase }) => {
      if (phase === "summary") summarized.push(item.id);
      return { score: 8, reason: "独立公开消息", summary: "已生成入选摘要" };
    },
    fetcher: async (url) => assert.fail(`Unexpected live request: ${url}`),
    grouper: typeof groups === "function" ? groups : async () => JSON.stringify(groups),
    ...fields,
  });
  const hardcore = (day = date, at = now) => digest(store, day, cfg, at).groups.hardcore;
  const put = (...items) => items.forEach((item) => store.save(item));
  return { dir, store, cfg, run, hardcore, put, summarized };
}

function seedPreview(put, withSummary) {
  put(...genie.map(({ id, ...fields }) => row(id, fields)),
    ...backfill.map(({ id, ...fields }) => row(id, { ...fields, summary: withSummary ? "已核实摘要" : null })),
    ...Array.from({ length: 4 }, (_, index) => row(`other-${index}`, { score: 8.5 })));
}

test("EG-01 Genie 4 真实四条只出官方代表，两条递补回到前沿", async (t) => {
  const { run, put, hardcore } = setup(t);
  seedPreview(put, true);
  assert.equal(hardcore().filter(({ id }) => genieIds.includes(id)).length, 4);
  await run([genieIds]);
  const visible = hardcore();
  assert.deepEqual(visible.filter(({ id }) => genieIds.includes(id)).map(({ id }) => id), [genieRep]);
  assert.deepEqual(visible.find(({ id }) => id === genieRep).mergedIds, genieIds.filter((id) => id !== genieRep).sort());
  assert.ok(backfillIds.every((id) => visible.some((item) => item.id === id)));
});

test("EG-02 丢弃未知、重复、单成员、超限和跨窗组，保留合法跨方向组", async (t) => {
  const { run, put, cfg, store } = setup(t);
  cfg.quotas = { hardcore: 40, tools: 6 };
  const oversized = Array.from({ length: 7 }, (_, index) => `large-${index}`);
  const rejected = ["unknown", "repeat-a", "repeat-b", "overlap-a", "overlap-b",
    "overlap-c", "single", ...oversized, "dated-a", "dated-b", "undated", "dated-c"];
  put(...rejected.map((id) => row(id, id === "dated-a" ? { publishedAt: "2026-11-17T03:31:32.958Z" } :
    id === "undated" ? { publishedAt: null } : {})),
    row("valid-a", { official: true }), row("valid-b", { official: true, direction: "tools" }),
    row("valid-c", { direction: "tools", publishedAt: "2026-11-17T03:31:32.959Z" }));
  await run([["unknown", "not-in-store"], ["repeat-a", "repeat-a", "repeat-b"],
    ["overlap-a", "overlap-b"], ["overlap-b", "overlap-c"], ["single"], oversized,
    ["dated-a", "dated-b"], ["undated", "dated-c"], ["valid-c", "valid-b", "valid-a"]]);
  const visible = Object.values(digest(store, date, cfg, now).groups).flat();
  assert.deepEqual(visible.map(({ id }) => id).sort(), [...rejected, "valid-a"].sort());
  assert.deepEqual(visible.find(({ id }) => id === "valid-a").mergedIds, ["valid-b", "valid-c"]);
});

test("EG-03 模型异常与非 JSON 都撤下旧归并、恢复原早报并记失败", async (t) => {
  const { run, put, cfg, store, hardcore } = setup(t);
  put(row("first"), row("second"));
  await run([["first", "second"]]);
  for (const [index, fail] of [
    async () => { throw Error("simulated model error"); }, async () => "not JSON",
  ].entries()) {
    put(row(`candidate-${index}`));
    await run(fail);
    const merged = digest(store, date, cfg, now);
    assert.deepEqual(merged, digest(store, date, { ...cfg, eventGroups: { enabled: false } }, now));
    assert.equal(hardcore().length, index + 3);
    assert.equal(store.get(`event-groups:${date}`)?.status, "failed");
    assert.equal(store.get(`event-groups:${date}`)?.dailyCalls, index + 2);
  }
});

test("EG-04 同批候选复用、新候选重算，分数门槛与日调用上限生效", async (t) => {
  const { run, put, cfg, store, hardcore } = setup(t);
  cfg.eventGroups.dailyLimit = 2;
  cfg.eventGroups.maxCandidates = 3;
  put(row("first"), row("second"), row("below", { score: 5.9 }));
  const calls = [];
  const model = async (items) => {
    calls.push(items.map(({ id }) => id));
    return JSON.stringify([["first", "second"]]);
  };
  await run(model);
  await run(model);
  assert.deepEqual(calls, [["first", "second"]]);
  put(row("new", { score: 6 }));
  await run(model);
  assert.deepEqual(calls, [["first", "second"], ["first", "second", "new"]]);
  put(row("another", { score: 8 }));
  await run(model);
  assert.equal(calls.length, 2);
  assert.equal(store.get(`event-groups:${date}`)?.status, "daily-limit");
  assert.deepEqual(hardcore().map(({ id }) => id), ["first", "another"]);
});

test("EG-05 逐个确认卡片条目及组员后跨天不再投递", async (t) => {
  const { run, put, cfg, store, hardcore } = setup(t);
  put(row("first"), row("second", { score: 8 }), row("outside"), row("outside-alias"));
  store.linkAliases("second", [{ id: "outside-alias" }]);
  await run([["first", "second"]]);
  const card = hardcore().find(({ id }) => id === "first");
  assert.deepEqual(card.mergedIds, ["second"]);
  for (const id of [card.id, ...card.mergedIds]) ack(store, id, now);
  ack(store, "first", tomorrow);
  assert.deepEqual(Object.fromEntries(store.items().map(({ id, pushedAt }) => [id, pushedAt])),
    { first: now, second: now, outside: undefined, "outside-alias": now });
  for (const item of store.items()) put({ ...item, date: dateAt(tomorrow) });
  await run([], { now: tomorrow });
  assert.deepEqual(hardcore(dateAt(tomorrow), tomorrow).map(({ id }) => id), ["outside"]);
  assert.deepEqual(alerts(store, cfg, tomorrow).alerts, []);
});

test("EG-06 已推条目不发给模型，后续同文及独立新报道仍按原规则", async (t) => {
  const { run, put, hardcore, store } = setup(t);
  put(row("sent", { pushedAt: now, title: "Company publishes new model weights" }), row("unrelated"));
  const followup = row("next", { title: "The model adds support for mobile devices" });
  const modelInputs = [];
  await run(async (items) => {
    modelInputs.push(items.map(({ url }) => url));
    return JSON.stringify([["sent", "unrelated"]]);
  }, { sourceList: [source], collector: () => [
    row("reprint", { title: "Company publishes new model weights" }), followup,
  ] });
  assert.deepEqual(modelInputs, [["https://example.org/news/unrelated", followup.url]]);
  assert.ok(!store.items().some(({ url }) => url.endsWith("/reprint")));
  assert.ok(hardcore().some(({ url }) => url === followup.url));
  assert.ok(hardcore().some(({ id }) => id === "unrelated"));
});

test("EG-07 旧提醒投影到同一代表且 ID 一致，和晚报读取一致", async (t) => {
  const { run, put, cfg, store, hardcore } = setup(t);
  put(row("leader", { official: true }), row("member"));
  store.addAlert({ id: "member", type: "event", item: row("member") }, date);
  await run([["leader", "member"]]);
  const direct = alerts(store, cfg, now).alerts;
  assert.deepEqual(direct.map(({ id, item }) => [id, item.id, item.mergedIds]),
    [["leader", "leader", ["member"]]]);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS total FROM alerts").get().total, 1);
  assert.deepEqual(hardcore().map(({ id, mergedIds }) => [id, mergedIds]), [["leader", ["member"]]]);
});

test("EG-08 归并和确认不改分数、来源、方向或别名", async (t) => {
  const { run, put, store, hardcore } = setup(t);
  put(row("first"), row("second", { score: 8, direction: "tools" }), row("alias"));
  store.linkAliases("second", [{ id: "alias" }]);
  const before = store.items();
  const aliases = store.eventAliases();
  await run([["first", "second"]]);
  assert.deepEqual(hardcore()[0].mergedIds, ["second"]);
  assert.deepEqual(store.items(), before);
  ack(store, "first", now);
  assert.deepEqual(store.items().map(({ pushedAt, ...fields }) => fields), before);
  assert.deepEqual(store.eventAliases(), aliases);
});

test("EG-09 同轮仅给递补候选补摘要，保留摘要日额度并进入早报", async (t) => {
  const { run, put, store, summarized, hardcore } = setup(t);
  seedPreview(put, false);
  store.set(`gemini-summary:${date}`, 16);
  await run([genieIds]);
  assert.deepEqual(summarized, backfillIds);
  assert.ok(backfillIds.every((id) => hardcore().some((item) => item.id === id && item.summary)));
  assert.equal(store.get(`gemini-summary:${date}`), 18);
});

const pushedIds = (store) => store.items().filter(({ pushedAt }) => pushedAt).map(({ id }) => id).sort();

test("R1 同日提醒和跨日预览不改变正式卡片的确认范围", async (t) => {
  const { run, put, store, cfg, hardcore } = setup(t);
  put(row("A", { score: 10 }), row("B"));
  await run([["A", "B"]]);
  assert.deepEqual(hardcore().find(({ id }) => id === "A").mergedIds, ["B"]);
  assert.deepEqual(alerts(store, cfg, now).alerts, []);
  put(row("C"));
  await run([["A", "C"]]);
  assert.deepEqual(hardcore().find(({ id }) => id === "A").mergedIds, ["C"]);
  put(row("A", { score: 10, date: dateAt(tomorrow) }), row("C", { date: dateAt(tomorrow) }));
  await run([["A", "C"]], { now: tomorrow });
  const official = hardcore(dateAt(tomorrow), tomorrow)[0];
  assert.deepEqual(official.mergedIds, ["C"]);
  for (const id of [official.id, ...official.mergedIds]) ack(store, id, tomorrow);
  assert.deepEqual(pushedIds(store), ["A", "C"]);
});

test("R2 卡片代表和组员分别走原有的别名确认逻辑", async (t) => {
  const { run, put, store, hardcore } = setup(t);
  put(row("A", { score: 10 }), row("B"), row("legacy-A"), row("legacy-B"));
  store.linkAliases("A", [{ id: "legacy-A" }]);
  store.linkAliases("B", [{ id: "legacy-B" }]);
  await run([["A", "B"]]);
  const card = hardcore()[0];
  assert.deepEqual(card.mergedIds, ["B"]);
  const cardIds = [card.id, ...card.mergedIds];
  for (const id of cardIds) ack(store, id, now);
  const expected = ["A", "B", "legacy-A", "legacy-B"];
  assert.deepEqual(pushedIds(store), expected);
  assert.ok(store.items().filter(({ id }) => expected.includes(id)).every(({ pushedAt }) => pushedAt === now));
  for (const id of cardIds) ack(store, id, tomorrow);
  assert.deepEqual(pushedIds(store), expected);
});

test("R3 读出按时窗和摘要选最高分合格组员，提醒同步换代表", async (t) => {
  const { run, put, cfg, store, hardcore } = setup(t);
  const news = (id, fields = {}) => row(id, { source: "simonw", ...fields });
  const later = "2026-11-20T04:31:32.959Z";
  put(news("A", { score: 10, publishedAt: "2026-11-17T04:00:00.000Z" }),
    news("B", { score: 9.5 }), news("C"), news("D", { score: 8.5 }));
  await run([["A", "B", "C", "D"]]);
  assert.deepEqual(hardcore().map(({ id }) => id), ["A"]);
  store.addAlert({ id: "C", type: "event", item: news("C") }, date);
  put(news("B", { score: 9.5, summary: null }));
  assert.deepEqual(hardcore(date, later).map(({ id }) => id), ["C"]);
  assert.deepEqual(alerts(store, cfg, later).alerts.map(({ id, item }) => [id, item.id]), [["C", "C"]]);
  put(news("D", { score: 8.5, summary: null }));
  assert.deepEqual(hardcore(date, later).map(({ id, mergedIds }) => [id, mergedIds]), [["C", ["A", "B", "D"]]]);
  assert.deepEqual(alerts(store, cfg, later).alerts.map(({ id, item }) => [id, item.mergedIds]),
    [["C", ["A", "B", "D"]]]);
  assert.deepEqual(hardcore(date, "2026-11-24T04:00:00.000Z"), []);
});

test("R4 后端停用或证据改变后，读端不用旧组；新摘要不改变指纹", async (t) => {
  const { run, put, cfg, store, hardcore } = setup(t, { quotas: { hardcore: 2, tools: 6 } });
  put(row("A", { score: 10, summary: null }), row("B"), row("C", { score: 8, summary: null }));
  await run([["A", "B"]]);
  const visible = (settings) => digest(store, date, settings, now);
  const disabled = { ...cfg, eventGroups: { enabled: false } };
  assert.deepEqual(hardcore().map(({ id }) => id), ["A", "C"]);
  assert.deepEqual(visible({ ...cfg, llm: { ...cfg.llm, backend: "off" } }), visible(disabled));
  const agy = { ...cfg.llm.agy, executable: path.join(store.dir, "missing-agy") };
  assert.deepEqual(visible({ ...cfg, llm: { ...cfg.llm, agy } }), visible(disabled));
  put(row("B", { title: "Independent follow-up" }));
  assert.deepEqual(visible(cfg), visible(disabled));
  assert.deepEqual(alerts(store, cfg, now), alerts(store, disabled, now));
});

test("R9 Gemini 只在评分请求的返回结构声明 caps", async () => {
  const schemaFor = async (phase) => {
    let schema;
    await gemini({ direction: "tools", title: "Fixture" }, {
      phase, cfg: config, credentials: { gemini: "offline" },
      fetcher: async (_url, options) => {
        schema = JSON.parse(options.body).generationConfig.responseSchema;
        return Response.json({ candidates: [{ content: { parts: [{ text: "{}" }] } }] });
      },
    });
    return Object.keys(schema.properties).sort();
  };
  assert.deepEqual(await schemaFor("summary"), ["direction", "reason", "score", "summary"]);
  assert.deepEqual(await schemaFor("score"), ["caps", "direction", "reason", "score", "summary"]);
});

test("R2-A 早报和提醒输出当前未推组员，旧代表已推后不留在组里", async (t) => {
  const { run, put, cfg, store, hardcore } = setup(t);
  put(row("A", { score: 10 }), row("B", { score: 9.5 }), row("C"));
  store.addAlert({ id: "C", type: "event", item: row("C") }, date);
  await run([["A", "B", "C"]]);
  assert.deepEqual(hardcore().map(({ id, mergedIds }) => [id, mergedIds]), [["A", ["B", "C"]]]);
  assert.deepEqual(alerts(store, cfg, now).alerts.map(({ item }) => item.mergedIds), [["B", "C"]]);
  ack(store, "A", now);
  assert.deepEqual(hardcore().map(({ id, mergedIds }) => [id, mergedIds]), [["B", ["C"]]]);
  assert.deepEqual(alerts(store, cfg, now).alerts.map(({ id, item }) => [id, item.mergedIds]), [["B", ["C"]]]);
});

test("R2-B 读取不写库，代表 ack 只走旧别名，不隐式确认归并成员", async (t) => {
  const { run, put, cfg, store, hardcore } = setup(t);
  put(row("A", { score: 10 }), row("B"), row("legacy-A"));
  store.linkAliases("A", [{ id: "legacy-A" }]);
  await run([["A", "B"]]);
  const changes = () => store.db.prepare("SELECT total_changes() AS count").get().count;
  const before = changes();
  assert.deepEqual(hardcore().map(({ id }) => id), ["A"]);
  assert.deepEqual(alerts(store, cfg, now).alerts, []);
  assert.equal(changes(), before);
  ack(store, "A", now);
  assert.deepEqual(pushedIds(store), ["A", "legacy-A"]);
});

test("R2-D 无关提醒确认及日上限不拆组，只按成员证据退组且新 ID 才重算", async (t) => {
  const { run, put, cfg, store, hardcore } = setup(t);
  cfg.eventGroups.dailyLimit = 2;
  put(row("X", { score: 10 }), row("A", { score: 9.5 }), row("B"), row("C"));
  let calls = 0;
  const model = async () => {
    calls++;
    return JSON.stringify([["A", "B", "C"]]);
  };
  await run(model);
  assert.deepEqual(alerts(store, cfg, now).alerts, []);
  ack(store, "X", now);
  assert.deepEqual(hardcore().map(({ id }) => id), ["A"]);
  put(row("B", { content: "Different release" }));
  await run(model);
  assert.equal(calls, 1);
  assert.deepEqual(hardcore().map(({ id, mergedIds }) => [id, mergedIds]), [["A", ["C"]], ["B", undefined]]);
  put(row("D", { score: 7 }));
  await run(model);
  assert.equal(calls, 2);
  put(row("E", { score: 7 }));
  await run(model);
  assert.equal(calls, 2);
  assert.equal(store.get(`event-groups:${date}`).status, "daily-limit");
  assert.deepEqual(hardcore().map(({ id }) => id), ["A", "D", "E"]);
  put(row("B", { content: "Different release", direction: "tools" }));
  put(row("C", { summary: null }));
  assert.deepEqual(hardcore().map(({ id, mergedIds }) => [id, mergedIds]),
    [["A", ["C"]], ["D", undefined], ["E", undefined]]);
});

test("R2-E PATH 找不到裸程序时不调模型，读端等同关闭归并", async (t) => {
  const { run, put, cfg, store, hardcore } = setup(t);
  put(row("A"), row("B"));
  await run([["A", "B"]]);
  assert.deepEqual(hardcore().map(({ id }) => id), ["A"]);
  cfg.llm = { ...cfg.llm, agy: { ...cfg.llm.agy, executable: "not-on-path-news-agy-29a1b" } };
  const disabled = { ...cfg, eventGroups: { enabled: false } };
  assert.deepEqual(digest(store, date, cfg, now), digest(store, date, disabled, now));
  put(row("C"));
  let calls = 0;
  await run(async () => { calls++; return "[]"; });
  assert.equal(calls, 0);
});

test("R2-F 提示区分同一次发布的转述和 IPO 不同公告，默认 48 小时", () => {
  const prompt = eventGroups.eventGroupPrompt?.([]) ?? "";
  assert.match(prompt, /算同一件事：同一次发布或公告，在不同渠道、不同账号上的报道或转述。/);
  assert.match(prompt, /不算同一件事：同一主题下的后续进展、不同日期的不同公告、评论或声明。例如「完成 IPO 定价」和「CEO 关于 IPO 的声明」不合并。/);
  const published = genie.map(({ publishedAt }) => Date.parse(publishedAt));
  assert.equal(config.eventGroups.maxPublicationGapHours, 48);
  assert.ok(Math.max(...published) - Math.min(...published) <= 48 * 3600000);
});

test("R3-P6 无摘要或不可单独投递的同组报道随实际卡片确认，不再重出", async (t) => {
  const { run, put, cfg, store, summarized } = setup(t);
  put(row("A", { score: 10, summary: null }), row("B", { summary: null }),
    row("C", { score: 6.5, summary: null }));
  await run([["A", "B", "C"]]);
  assert.deepEqual(summarized, ["A"]);
  const [first] = digest(store, date, cfg, now).groups.hardcore;
  const ids = [first.id, ...first.mergedIds];
  for (const id of ids) ack(store, id, now);
  await run([["A", "B", "C"]]);
  assert.deepEqual(digest(store, date, cfg, now).groups.hardcore, []);
  assert.deepEqual(alerts(store, cfg, now).alerts, []);
  assert.deepEqual(ids, ["A", "B", "C"]);
  assert.deepEqual(pushedIds(store), ids);
});

test("R3-P7 时间校正参与指纹，当前跨度超限时整组失效", async (t) => {
  const { run, put, cfg, hardcore } = setup(t);
  cfg.eventGroups.maxPublicationGapHours = 48;
  const news = (id, fields = {}) => row(id, { source: "simonw", ...fields });
  const hoursAgo = (hours) => new Date(Date.parse(now) - hours * 3600000).toISOString();
  put(news("A", { score: 10 }), news("B"), news("C"));
  let calls = 0;
  const model = async () => { calls++; return '[["A","B","C"]]'; };
  await run(model);
  const display = () => hardcore().map(({ id, mergedIds }) => [id, mergedIds]);
  assert.deepEqual(display(), [["A", ["B", "C"]]]);
  put(news("C", { publishedAt: hoursAgo(60) }));
  await run(model);
  assert.deepEqual(display(), [["A", undefined], ["B", undefined], ["C", undefined]]);
  put(news("C", { publishedAt: hoursAgo(24) }));
  assert.deepEqual(display(), [["A", ["B"]], ["C", undefined]]);
  assert.equal(calls, 1);
});
