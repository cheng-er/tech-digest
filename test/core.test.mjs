import { config as testConfig } from '../src/config.mjs';
testConfig.llm.backend = 'off'; // Tests must never invoke a real CLI.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeUrl, sameEvent, mergeItems } from "../src/normalize.mjs";
import { Store, lock } from "../src/store.mjs";
import {
  collect,
  digest,
  alerts,
  ack,
  sourceStatus,
  passesHeat,
} from "../src/pipeline.mjs";
import { config, sources } from "../src/config.mjs";
const item = (i = 0) => ({
  title: `Novel AI model architecture benchmark ${i}`,
  url: `https://example.com/${i}`,
  direction: "hardcore",
  source: "test",
  official: false,
  heat: { points: 200 },
  content: "A new architecture with reproducible benchmarks.",
  publishedAt: "2026-11-16T00:00:00Z",
});
function env(fn) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "news-test-"));
    const store = new Store(dir);
    try {
      await fn(store, dir);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}
const fake = async () => ({
  score: 9,
  reason: "提供可复现的实现证据",
  summary: "发布新的模型实现与基准。",
});
test("URL tracking normalization and unsafe links", () => {
  assert.equal(
    normalizeUrl("https://EXAMPLE.com/a/?utm_source=x&b=2&a=1#x"),
    "https://example.com/a?a=1&b=2",
  );
  assert.equal(normalizeUrl("javascript:alert(1)"), null);
});
test("cross-source same event prefers official and retains links", () => {
  const a = item();
  const b = {
    ...a,
    url: "https://official.com/launch",
    official: true,
    source: "official",
    title: "Novel AI model architecture benchmark 0 released",
  };
  assert.ok(sameEvent(a, b, config));
  const out = mergeItems([a, b], config);
  assert.equal(out.length, 1);
  assert.equal(out[0].url, b.url);
  assert.equal(out[0].sources.length, 2);
});
test("different model versions are separate events", () =>
  assert.equal(
    sameEvent(
      { ...item(), title: "Introducing Gemini 3.7 Flash" },
      { ...item(1), title: "Introducing Gemini 3.8 Flash" },
      config,
    ),
    false,
  ));
test("heat thresholds before Gemini", () => {
  assert.equal(
    passesHeat(
      { ...item(), heat: { points: 99 } },
      { threshold: { points: 100 } },
    ),
    false,
  );
  assert.equal(passesHeat(item(), { threshold: { points: 100 } }), true);
});
test(
  "isolated source failure, absent Gemini and X",
  env(async (s) => {
    const out = await collect({
      store: s,
      sourceList: [
        { id: "bad" },
        { id: "ok", direction: "hardcore", threshold: {} },
      ],
      collector: async (x) => {
        if (x.id === "bad") throw Error("offline");
        return [item()];
      },
      credentials: {},
      now: "2026-11-16T08:00:00Z",
    });
    assert.equal(out.failed, 1);
    assert.equal(digest(s, "2026-11-16").unscored.length, 1);
    assert.equal(digest(s, "2026-11-16").groups.hardcore.length, 0);
    assert.equal(sourceStatus(s, [{ id: "x", type: "x" }])[0].status, "未配置");
  }),
);
test(
  "daily quotas, no new event alerts, ack and cross-day pushed dedup",
  env(async (s) => {
    const list = Array.from({ length: 12 }, (_, i) => ({
      ...item(i),
      title: `Unique ${i} ${String.fromCharCode(65 + i).repeat(12)}`,
    }));
    await collect({
      store: s,
      sourceList: [{ id: "test", threshold: {} }],
      collector: async () => list,
      scorer: fake,
      prepare: true,
      credentials: {},
      now: "2026-11-16T08:00:00Z",
    });
    const d = digest(s, "2026-11-16");
    assert.equal(d.groups.hardcore.length, 8);
    assert.deepEqual(alerts(s).alerts, []);
    const id = d.groups.hardcore[0].id;
    ack(s, id);
    assert.equal(digest(s, "2026-11-16").groups.hardcore.length, 7);
    assert.ok(s.items().find((i) => i.id === id).pushedAt);
    await collect({
      store: s,
      sourceList: [{ id: "test", threshold: {} }],
      collector: async () => list,
      scorer: fake,
      prepare: true,
      credentials: {},
      now: "2026-11-17T08:00:00Z",
    });
    assert.ok(
      !digest(s, "2026-11-17").groups.hardcore.some((x) => x.id === id),
    );
  }),
);
test(
  "exclusive lock releases on failure",
  env(async (s, dir) => {
    const release = lock(dir);
    assert.throws(() => lock(dir), /locked/);
    release();
    lock(dir)();
  }),
);
test(
  "Gemini cap, low score and suspicious projects excluded",
  env(async (s) => {
    const cfg = structuredClone(config);
    cfg.gemini.scoringDailyLimit = 1;
    let calls = 0;
    await collect({
      store: s,
      cfg,
      sourceList: [{ id: "test", threshold: {} }],
      collector: async () => [
        item(),
        { ...item(1), title: "Entirely different evidence" },
        {
          ...item(2),
          title: "Dubious tool repository",
          direction: "tools",
          suspicious: ["star spike"],
        },
      ],
      scorer: async () => {
        calls++;
        return { score: 6, reason: "证据不足", summary: "不应存摘要" };
      },
      credentials: {},
      now: "2026-11-16T08:00:00Z",
    });
    assert.equal(calls, 1);
    assert.equal(digest(s, "2026-11-16").groups.hardcore.length, 0);
    assert.equal(s.items()[0].summary, null);
  }),
);

test(
  "all direction quotas and exact score boundaries",
  env(async (s) => {
    let ix = 0;
    const rows = [];
    for (const direction of ["hardcore", "tools"])
      for (let n = 0; n < 10; n++) {
        const id = ix++;
        rows.push({
          ...item(id),
          direction,
          title: `${direction} ${String.fromCharCode(65 + n).repeat(12)}`,
          content: "7",
        });
      }
    rows.push({ ...item(99), title: "Low scoring outlier", content: "6.99" });
    rows.push({ ...item(100), title: "Major boundary release", content: "9" });
    await collect({
      store: s,
      sourceList: [{ id: "test", threshold: {} }],
      collector: async () => rows,
      prepare: true,
      scorer: async (i) => ({
        score: Number(i.content),
        reason: "依据公开证据",
        summary: "提供公开实现。",
      }),
      credentials: {},
      now: "2026-11-16T00:00:00Z",
    });
    const d = digest(s, "2026-11-16");
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(d.groups).map(([k, v]) => [k, v.length]),
      ),
      { hardcore: 8, tools: 6 },
    );
    assert.deepEqual(alerts(s).alerts, []);
    assert.ok(
      Object.values(d.groups)
        .flat()
        .every((i) => i.score >= 7 && i.summary.includes(i.url)),
    );
  }),
);
test(
  "official remains representative across runs and change refreshes summary",
  env(async (s) => {
    const run = async (rows) =>
      collect({
        store: s,
        sourceList: [{ id: "test", threshold: {} }],
        collector: async () => rows,
        scorer: fake,
      prepare: true,
        credentials: {},
        now: "2026-11-16T00:00:00Z",
      });
    const a = item();
    await run([a]);
    const id = s.items()[0].id;
    const official = {
      ...a,
      source: "official",
      official: true,
      url: "https://official.org/model",
    };
    await run([official]);
    assert.equal(s.items()[0].id, id);
    assert.equal(s.items()[0].url, official.url);
    assert.ok(s.items()[0].summary.includes(official.url));
    await run([a]);
    assert.equal(s.items()[0].url, official.url);
  }),
);

test("Chinese identical event title merges despite different links", () =>
  assert.ok(
    sameEvent(
      { ...item(), title: "发布全新开源推理模型" },
      { ...item(1), title: "发布全新开源推理模型" },
      config,
    ),
  ));
test(
  "a stale collect write cannot erase a concurrent acknowledgement",
  env(async (s) => {
    const i = {
      ...item(),
      id: "stable",
      date: "2026-11-16",
      sources: [],
      suspicious: [],
      score: 9,
      summary: "已核实摘要",
    };
    s.save(i);
    ack(s, i.id);
    const source = { id: "hn", url: i.url };
    s.save({ ...i, summary: "stale", score: 1, content: "stale", sources: [source] });
    const [saved] = s.items();
    assert.ok(saved.pushedAt);
    assert.deepEqual([saved.content, saved.score, saved.summary, saved.sources],
      [i.content, i.score, i.summary, [source]]);
  }),
);
