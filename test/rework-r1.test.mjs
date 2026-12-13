import { config as testConfig } from '../src/config.mjs';
testConfig.llm.backend = 'off'; // Tests must never invoke a real CLI.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { Store } from "../src/store.mjs";
import {
  collect,
  digest,
  ack,
  alerts,
  sourceStatus,
} from "../src/pipeline.mjs";
import { config, sources } from "../src/config.mjs";
import { mergeItems } from "../src/normalize.mjs";
const now = "2026-11-16T01:00:00Z",
  date = "2026-11-16",
  next = "2026-11-17T01:00:00Z";
const sample = {
  source: "openai",
  direction: "hardcore",
  official: false,
  title: "Orion reasoning model benchmark",
  url: "https://example.test/orion",
  publishedAt: now,
  heat: {},
  content: "Release notes",
};
const fake = async () => ({
  score: 9,
  reason: "证据充分",
  summary: "项目已公开发布",
});
function setup(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "news-r1-")),
    store = new Store(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store };
}
const run = (store, rows, opts = {}) =>
  collect({
    store,
    now,
    prepare: true,
    sourceList: [{ id: "test" }],
    collector: async () => rows,
    scorer: fake,
    fetcher: async () => {
      throw Error("network forbidden");
    },
    ...opts,
  });
test("R01 killed collector releases lock; live collector excludes peers", async (t) => {
  const { dir, store } = setup(t);
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import {lock} from './src/store.mjs';lock(process.argv[1]);console.log('ready');setInterval(()=>{},1000);`,
      dir,
    ],
    { cwd: new URL("..", import.meta.url), stdio: ["ignore", "pipe", "pipe"] },
  );
  const exit = once(child, "exit");
  try {
    await once(child.stdout, "data");
    await assert.rejects(run(store, []), /locked/);
  } finally {
    child.kill("SIGKILL");
    await exit;
  }
  await run(store, []);
  await run(store, []);
});
test("R02 default production REST budget leaves summaries and every direction", async (t) => {
  const { store } = setup(t);
  const dirs = ["hardcore", "tools"];
  const rows = dirs.flatMap((direction) =>
    Array.from({ length: config.gemini.scoringByDirection[direction] + 5 }, (_, index) => ({
      ...sample,
      title: `Candidate ${direction} ${index}`,
      url: `https://example.test/${direction}/${index}`,
      direction,
      official: false,
    })),
  );
  let scores = 0,
    summaries = 0;
  await run(store, rows, {
    scorer: undefined,
    cfg: {...config,llm:{...config.llm,backend:"gemini-api"}},
    credentials: { gemini: "FAKE" },
    sourceList: Array.from({ length: Math.ceil(rows.length / 30) }, (_, index) => ({ id: String(index) })),
    collector: async (s) => rows.slice(Number(s.id) * 30, (Number(s.id) + 1) * 30),
    fetcher: async (_u, o) => {
      const b = JSON.parse(o.body);
      const summary =
        b.systemInstruction.parts[0].text.includes("此条已按配额入选");
      summary ? summaries++ : scores++;
      return Response.json({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    score: 9,
                    reason: "证据充分",
                    summary: summary ? "项目发布" : "",
                  }),
                },
              ],
            },
          },
        ],
      });
    },
  });
  assert.deepEqual(
    Object.values(digest(store, date).groups).map((v) => v.length),
    [8, 6],
  );
  assert.equal(summaries, 14);
  assert.equal(scores, config.gemini.scoringDailyLimit);
  assert.deepEqual(alerts(store).alerts, []);
});
test("R03 all historical source URLs inherit pushed state despite changed title", async (t) => {
  const { store } = setup(t);
  await run(store, [
    sample,
    { ...sample, official: true, url: "https://official.test/orion" },
  ]);
  const old = digest(store, date).groups.hardcore[0];
  ack(store, old.id);
  await run(store, [{ ...sample, title: "独家拆解开源推理性能" }], {
    now: next,
  });
  assert.equal(digest(store, "2026-11-17").groups.hardcore.length, 0);
  assert.equal(store.items().length, 1);
  assert.equal(alerts(store).alerts.length, 0);
});
test("R04 similar template with distinct models must stay separate", () => {
  assert.equal(
    mergeItems(
      [
        { ...sample, title: "Acme releases new open source AI model Orion" },
        {
          ...sample,
          title: "Acme releases new open source AI model Vega",
          url: "https://example.test/vega",
        },
      ],
      config,
    ).length,
    2,
  );
});
test("R05 current growth rechecked with cached contributor and release counts", async (t) => {
  const { store } = setup(t);
  let calls = 0;
  const row = {
    ...sample,
    direction: "tools",
    repo: "example/test",
    url: "https://github.com/example/test",
  };
  for (const [time, stars] of [
    [now, 100],
    [next, 150],
    ["2026-11-17T09:00:00Z", 1500],
  ])
    await run(store, [{ ...row, heat: { stars } }], {
      now: time,
      fetcher: async (u) => {
        calls++;
        return Response.json(
          u.includes("contributors") ? [{ login: "x" }] : [],
        );
      },
    });
  assert.equal(digest(store, "2026-11-17").groups.tools.length, 0);
  assert.equal(store.items()[0].heat.dailyGrowth, 1400);
  assert.ok(store.items()[0].suspicious.length);
  assert.equal(calls, 4);
});
test("R08 missing link AND missing HN ID cannot reach scoring", async (t) => {
  const { store } = setup(t);
  let calls = 0;
  await collect({
    store,
    now,
    prepare: true,
    sourceList: [sources.find((s) => s.id === "show-hn")],
    scorer: async () => {
      calls++;
      return fake();
    },
    fetcher: async () =>
      Response.json({
        hits: [{ title: "Show HN: New AI inference platform", points: 500 }],
      }),
  });
  assert.equal(calls, 0);
  assert.equal(store.items().length, 0);
});
test("R09 ack during scoring keeps the sent item and leaves no event alert", async (t) => {
  const { store, dir } = setup(t);
  await run(store, [sample], {
    scorer: async (item, { phase }) => {
      assert.equal(phase, "score");
      const writer = new Store(dir);
      try {
        ack(writer, item.id, now);
      } finally {
        writer.close();
      }
      return fake();
    },
  });
  const [saved] = store.items();
  assert.equal(saved.pushedAt, now);
  assert.deepEqual([saved.content, saved.score, saved.summary], [sample.content, null, null]);
  assert.equal(alerts(store).alerts.length, 0);
});
test("R10 HN news and engineering both enter hardcore by default", async (t) => {
  const { store } = setup(t);
  const s = sources.find((s) => s.id === "hn");
  await collect({
    store,
    now,
    prepare: true,
    sourceList: [s],
    scorer: fake,
    fetcher: async () =>
      Response.json({
        hits: [
          {
            title: "Acme launches new AI model Orion",
            created_at: now,
            url: "https://example.test/a",
            points: 200,
          },
          {
            title: "Detailed AI inference kernel benchmark implementation",
            created_at: now,
            url: "https://example.test/b",
            points: 200,
          },
        ],
      }),
  });
  const d = digest(store, date);
  assert.equal(d.groups.hardcore.length, 2);
  assert.equal(d.groups.tools.length, 0);
  assert.equal(
    new Set(d.groups.hardcore.map((i) => i.id)).size,
    2,
  );
});

test("R08 explicit fabricated HN fallback link cannot be scored", async (t) => {
  const { store } = setup(t);
  let calls = 0;
  await run(
    store,
    [{ ...sample, url: "https://news.ycombinator.com/item?id=undefined" }],
    {
      scorer: async () => {
        calls++;
        return fake();
      },
    },
  );
  assert.equal(calls, 0);
  assert.equal(store.items().length, 0);
});

test("PR-02 Grok builders can recommend tools and discover rejects an obsolete direction", async (t) => {
  const { store } = setup(t);
  const sourceList = sources.filter(({ id }) => id.startsWith("x-grok-"));
  const result = await collect({
    store, now, sourceList,
    collector: async (source) => [{
      ...sample, source: source.id, direction: source.direction, heat: { likes: 30 },
      title: source.id, url: source.id.endsWith("builders")
        ? "https://x.com/bcherny/status/12345" : "https://x.com/example/status/67890",
    }],
    scorer: async (item) => ({
      score: 8, reason: "证据充分", direction: item.source.endsWith("builders") ? "tools" : "frontier",
    }),
    fetcher: async () => { throw Error("network forbidden"); },
  });
  assert.equal(result.succeeded, 2);
  const directions = Object.fromEntries(store.items().map(({ source, direction }) => [source, direction]));
  assert.deepEqual(directions, { "x-grok-builders": "tools", "x-grok-discover": "hardcore" });
});
