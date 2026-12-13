// R4-N5：跨日重采后，条目已归入新一天；昨天未发出的提醒不得再带着它确认。
// 用例取自独立验收探针 astra-r3-new.mjs 的 N5、N5b（复验 3 的 Major）。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { config, dateAt } from "../src/config.mjs";
import { ack, alerts, collect, digest } from "../src/pipeline.mjs";
import { Store } from "../src/store.mjs";

const itemIds = (item) => [item.id, ...(item.mergedIds ?? [])];
const first = "2026-11-19T23:50:00.000Z", second = "2026-11-21T00:05:00.000Z", day = dateAt(first);

function rig(t) {
  const s = new Store(mkdtempSync(path.join(tmpdir(), "news-rollover-"))), cfg = structuredClone(config);
  t.after(() => s.close());
  cfg.llm.agy.executable = process.execPath;
  cfg.quotas.hardcore = 1;
  const source = { id: "sample-feed", direction: "hardcore" };
  const row = (id, score, extra = {}) => ({
    id, title: "Release " + id, url: "https://example.org/item/" + id, score, content: "Bulletin about " + id,
    firstSeen: first, lastSeen: first, publishedAt: first, date: day, source: source.id, direction: "hardcore",
    sources: [{ id: source.id, url: "https://example.org/item/" + id }], suspicious: [], heat: {},
    status: "已评分", reason: "有明确进展", summary: score === 10 ? "代表的摘要" : null, ...extra,
  });
  const run = (groups, at = first, rows = []) => collect({
    store: s, cfg, now: at, prepare: true, sourceList: rows.length ? [source] : [], collector: () => rows,
    scorer: async (i, { phase }) => phase === "score" ? { score: 7, reason: "本轮评分" } : { summary: "本轮摘要" },
    grouper: async () => JSON.stringify(groups), fetcher: () => { throw Error("offline"); },
  });
  const pick = (at = first) => digest(s, dateAt(at), cfg, at);
  return { s, cfg, row, run, pick };
}

test("R4-N5 跨日重采并归入今天新组的条目，不由昨天的待发提醒确认", async (t) => {
  const { s, cfg, row, run, pick } = rig(t);
  s.save(row("A", 10)); s.save(row("B", 8));
  s.addAlert({ id: "A", type: "event", item: row("A", 10) }, day);
  await run([["A", "B"]]);
  const yesterday = s.items().find((i) => i.id === "B");
  s.save(row("C", 7, { date: dateAt(second) }));
  await run([["B", "C"]], second, [yesterday]);
  assert.equal(s.items().find((i) => i.id === "B").date, dateAt(second));
  const todayBefore = pick(second).groups.hardcore.flatMap(itemIds);
  const pending = alerts(s, cfg, second).alerts.find((a) => a.id === "A");
  assert.ok(pending);
  const ids = itemIds(pending.item);
  assert.deepEqual(ids, ["A"]);
  for (const id of ids) ack(s, id, second);
  assert.equal(todayBefore[0], "B");
  assert.deepEqual(pick(second).groups.hardcore.flatMap(itemIds), todayBefore);
});

test("R4-N5b 次日仍无摘要、当日归并为空时，旧提醒也不确认它", async (t) => {
  const { s, cfg, row, run, pick } = rig(t);
  s.save(row("A", 10)); s.save(row("B", 8));
  s.addAlert({ id: "A", type: "event", item: row("A", 10) }, day);
  await run([["A", "B"]]);
  const prior = s.items().find((i) => i.id === "B");
  s.save(row("C", 9, { date: dateAt(second) }));
  await run([], second, [prior]);
  assert.deepEqual(pick(second).groups.hardcore.flatMap(itemIds), ["C"]);
  const { item } = alerts(s, cfg, second).alerts.find((a) => a.id === "A");
  for (const id of itemIds(item)) ack(s, id, second);
  assert.deepEqual(s.items().filter((i) => i.pushedAt).map((i) => i.id).sort(), ["A"]);
});
