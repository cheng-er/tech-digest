import { config as testConfig } from '../src/config.mjs';
testConfig.llm.backend = 'off'; // Tests must never invoke a real CLI.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Store } from "../src/store.mjs";
import { config } from "../src/config.mjs";
import { collect, digest, prepareDelivery } from "../src/pipeline.mjs";
import { enrich } from "../src/github.mjs";
import { createLlm } from "../src/llm.mjs";
import { gemini } from "../src/gemini.mjs";
import { publicCollect } from "../src/collectors/shared.mjs";
import { credentials } from "../src/credentials.mjs";
function setup() {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "news-guard-"));
  const store = new Store(dir);
  const cfg = structuredClone(config);
  return {
    store,
    dir,
    cfg,
    date: "2026-11-16",
    now: "2026-11-16T00:00:00Z",
    credentials: {},
    cleanup() {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
test("GitHub snapshots compute per-day growth and flag evidence mismatch", async () => {
  const c = setup();
  try {
    c.store.db
      .prepare("INSERT INTO snapshots VALUES(?,?,?)")
      .run("test/repo", "2026-11-15", 100);
    c.fetcher = async (u) =>
      Response.json(u.includes("contributors") ? [{ login: "a" }] : []);
    const i = await enrich(
      { repo: "test/repo", heat: { stars: 2100 }, suspicious: [] },
      c,
    );
    assert.equal(i.heat.dailyGrowth, 2000);
    assert.equal(i.suspicious.length, 1);
    const b = await enrich(
      { repo: "test/repo", heat: { stars: 2200 }, suspicious: [] },
      c,
    );
    assert.equal(b.heat.dailyGrowth, 2100);
  } finally {
    c.cleanup();
  }
});
test("Gemini REST sends rubric and validates transport without real key", async () => {
  const c = setup();
  try {
    c.credentials = { gemini: "FAKE" };
    c.fetcher = async (u, o) => {
      assert.match(u, /gemini-3.8-flash:generateContent$/);
      assert.equal(o.headers["x-goog-api-key"], "FAKE");
      assert.match(o.body, /硬核技术/);
      return Response.json({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    score: 8,
                    summary: "实现新的基准。",
                    reason: "可复现",
                  }),
                },
              ],
            },
          },
        ],
      });
    };
    assert.equal(
      (
        await gemini(
          {
            direction: "hardcore",
            title: "Benchmark",
            url: "https://example.org",
            content: "evidence",
          },
          c,
        )
      ).score,
      8,
    );
  } finally {
    c.cleanup();
  }
});
test("empty HTML is source failure rather than healthy zero", async () => {
  const c = setup();
  try {
    c.fetcher = async () => new Response("<html>JavaScript required</html>");
    await assert.rejects(
      publicCollect(
        {
          type: "html",
          url: "https://example.com/news",
          articlePattern: "/news/",
        },
        c,
      ),
      /HTTP 200/,
    );
  } finally {
    c.cleanup();
  }
});
test("credential existence-only mode does not parse files", () => {
  const c = setup();
  try {
    fs.writeFileSync(path.join(c.dir, "gemini-api.json"), "not-json");
    assert.equal(credentials({ backend: "gemini-api", dir: c.dir, read: false }).geminiExists, true);
    assert.throws(
      () => credentials({ backend: "gemini-api", dir: c.dir }),
      /^Error: Invalid gemini credential file$/,
    );
  } finally {
    c.cleanup();
  }
});
test("CLI JSON contracts, strict arguments and date validation", () => {
  const c = setup();
  c.store.close();
  try {
    const run = (args) =>
      spawnSync(process.execPath, ["bin/news.mjs", ...args], {
        cwd: new URL("..", import.meta.url),
        env: {
          ...process.env,
          NEWS_HOME_STATE: c.dir,
          NEWS_HOME_PUBLIC_ONLY: "1",
          NODE_OPTIONS: "",
        },
        encoding: "utf8",
      });
    for (const [cmd, keys] of [
      [
        "digest",
        [
          "schemaVersion",
          "date",
          "timezone",
          "groups",
          "unscored",
          "excluded",
          "sources",
          "lastCollect",
          "llm",
        ],
      ],
      ["sources", ["schemaVersion", "sources", "llm", "quota"]],
      ["alerts", ["schemaVersion", "alerts"]],
    ]) {
      const r = run([cmd, "--json"]);
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(Object.keys(JSON.parse(r.stdout)).sort(), keys.sort());
      const doc = fs.readFileSync(
        new URL("../docs/输出字段.md", import.meta.url),
        "utf8",
      );
      for (const key of keys) assert.ok(doc.includes("`" + key + "`"));
    }
    for (const args of [
      ["digest", "--date", "2026-02-30"],
      ["collect", "--bogus"],
      ["ack", "missing"],
    ])
      assert.equal(run(args).status, 1);
  } finally {
    fs.rmSync(c.dir, { recursive: true, force: true });
  }
});

test("only quota winners request summaries and summary calls obey daily cap", async () => {
  const c = setup();
  try {
    c.cfg.quotas.hardcore = 1;
    c.cfg.gemini.scoringDailyLimit = 2;
    c.cfg.gemini.summaryDailyLimit = 1;
    const phases = [];
    const rows = [
      {
        title: "Distinct first research release",
        url: "https://example.org/a",
        direction: "hardcore",
        source: "test",
        heat: {},
        content: "a",
        publishedAt: null,
      },
      {
        title: "Unrelated second benchmark package",
        url: "https://example.org/b",
        direction: "hardcore",
        source: "test",
        heat: {},
        content: "b",
        publishedAt: null,
      },
    ];
    const scorer = async (i, ctx) => {
      phases.push(ctx.phase);
      return {
        score: i.content === "a" ? 8 : 7,
        reason: "有公开证据",
        summary: ctx.phase === "summary" ? "公开新的实现。" : "",
      };
    };
    const ctx = { ...c, store: c.store };
    await collect({ ...ctx, sourceList: [{ id: "test" }], collector: async () => rows, scorer });
    assert.deepEqual(phases, ["score", "score"]);
    assert.equal(c.store.get("gemini-summary:" + c.date), null);
    assert.ok(c.store.items().every((item) => item.score >= 7 && item.summary === null));
    await prepareDelivery(ctx, { llm: createLlm(ctx, scorer) });
    assert.deepEqual(phases, ["score", "score", "summary"]);
    assert.equal(c.store.get("gemini-score:" + c.date), 2);
    assert.equal(c.store.get("gemini-summary:" + c.date), 1);
    assert.equal(digest(c.store, c.date, c.cfg).groups.hardcore.length, 1);
    assert.equal(c.store.items().filter((i) => i.summary).length, 1);
  } finally {
    c.cleanup();
  }
});
