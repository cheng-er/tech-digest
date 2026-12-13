import { config as testConfig } from '../src/config.mjs';
testConfig.llm.backend = 'off'; // Tests must never invoke a real CLI.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { Store } from "../src/store.mjs";
import { config, sources } from "../src/config.mjs";
function setup(t, mode) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "news-grok-")),
    store = new Store(dir),
    cfg = structuredClone(config);
  cfg.x.grok.executable = process.execPath;
  Object.assign(cfg.x.grok.discover, {
    args: [
      fileURLToPath(new URL("./fixtures/fake-grok.mjs", import.meta.url)),
      mode,
    ],
    dailyLimit: 1,
    timeoutMs: mode === "timeout" ? 100 : 5000,
    beforeTime: "08:00",
    fxEndpoint: "https://api.fxtwitter.com",
    promptFile: "config/grok-prompt.txt",
  });
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    store,
    cfg,
    date: "2026-11-16",
    now: "2026-11-16T23:00:00+08:00",
    status: "正常",
    credentials: {},
    fetcher: async () =>
      Response.json({
        code: 200,
        tweet: {
          id: "12345",
          url: "https://x.com/tester/status/12345",
          author: { screen_name: "tester" },
          text: "Verified original benchmark implementation",
          created_at: "Sun Nov 15 20:30:00 +0000 2026",
          created_timestamp: Date.parse("2026-11-15T20:30:00Z") / 1000,
          likes: 75,
          retweets: 4,
          replies: 2,
          views: 1000,
        },
      }),
  };
}
for (const mode of ["normal", "prose", "badlink", "bad", "timeout", "login"])
  test("Grok fake executable " + mode, async (t) => {
    const ctx = setup(t, mode);
    ctx.now = "2026-11-16T07:00:00+08:00";
    const { collect } = await import("../src/collectors/x-grok-discover.mjs");
    if (["bad", "timeout"].includes(mode)) {
      await assert.rejects(
        collect(
          sources.find((s) => s.id === "x-grok-discover"),
          ctx,
        ),
      );
      assert.equal(ctx.store.get("grok-discover-runs:2026-11-16"), 1);
      assert.ok(ctx.store.get("grok-discover-run:2026-11-16:1").durationMs > 0);
    } else {
      const out = await collect(
        sources.find((s) => s.id === "x-grok-discover"),
        ctx,
      );
      if (["normal", "prose"].includes(mode)) {
        assert.equal(out.length, 1);
        assert.equal(out[0].heat.likes, 75);
        assert.ok(!JSON.stringify(out).includes("假的摘要"));
        assert.equal(
          out[0].content,
          "Verified original benchmark implementation",
        );
        assert.ok(out[0].metricsFetchedAt);
        assert.equal(ctx.metrics.totalCostUsd, 1.25);
        assert.equal(ctx.metrics.dropped, 0);
        const second = await collect(
          sources.find((s) => s.id === "x-grok-discover"),
          ctx,
        );
        assert.equal(second.length, 1);
        assert.equal(ctx.store.get("grok-discover-runs:2026-11-16"), 1);
      } else if (mode === "login") {
        assert.equal(ctx.status, "未配置");
        assert.equal(out.length, 0);
      } else {
        assert.equal(out.length, 0);
        assert.equal(ctx.metrics.dropped, 1);
      }
    }
  });
test("Grok missing executable is unconfigured, after cutoff does not launch", async (t) => {
  const c = setup(t, "normal");
  const { collect } = await import("../src/collectors/x-grok-discover.mjs");
  c.cfg.x.grok.executable = "C:/does-not-exist/news-grok.exe";
  c.now = "2026-11-16T07:00:00+08:00";
  assert.deepEqual(
    await collect(
      sources.find((s) => s.id === "x-grok-discover"),
      c,
    ),
    [],
  );
  assert.equal(c.status, "未配置");
  c.cfg.x.grok.executable = process.execPath;
  c.now = "2026-11-16T09:00:00+08:00";
  await collect(
    sources.find((s) => s.id === "x-grok-discover"),
    c,
  );
  assert.equal(c.store.get("grok-discover-runs:2026-11-16", 0), 0);
});
test("Grok rejects FxTwitter failures or mismatched identity", async (t) => {
  const c = setup(t, "normal");
  c.now = "2026-11-16T07:00:00+08:00";
  c.fetcher = async () =>
    Response.json({
      code: 200,
      tweet: { id: "999", author: { screen_name: "imposter" } },
    });
  const { collect } = await import("../src/collectors/x-grok-discover.mjs");
  assert.deepEqual(
    await collect(
      sources.find((s) => s.id === "x-grok-discover"),
      c,
    ),
    [],
  );
  assert.equal(c.metrics.dropped, 1);
});

test("array extraction respects quoted brackets and escaped quotes", async () => {
  const { extractArray } = await import("../src/collectors/x-grok.mjs");
  const data = [{ url: 'https://x.com/a/status/123', text: 'quote " then [ bracket \\ slash' }];
  assert.deepEqual(
    extractArray("prose [not json] " + JSON.stringify(data) + " footer"),
    data,
  );
});
test("off and public-only backends never launch Grok", async (t) => {
  const c = setup(t, "normal");
  c.publicOnly = true;
  c.now = "2026-11-16T07:00:00+08:00";
  const { collect } = await import("../src/collectors/x-grok-discover.mjs");
  await collect(
    sources.find((s) => s.id === "x-grok-discover"),
    c,
  );
  assert.equal(c.store.get("grok-discover-runs:" + c.date, 0), 0);
  c.publicOnly = false;
  c.cfg.x.grok.discover.enabled = false;
  await collect(
    sources.find((s) => s.id === "x-grok-discover"),
    c,
  );
  assert.equal(c.status, "已停用");
});

test("prose arrays do not hide post JSON", async () => {
  const { extractArray } = await import("../src/collectors/x-grok.mjs");
  assert.deepEqual(
    extractArray(
      'notes [1,2] then [{"url":"https://x.com/a/status/123"}] footer',
    ),
    [{ url: "https://x.com/a/status/123" }],
  );
});
test("Grok pipeline health exposes metrics and verified item fields", async (t) => {
  const c = setup(t, "normal");
  c.now = "2026-11-16T07:00:00+08:00";
  const { collect, sourceStatus, digest } = await import("../src/pipeline.mjs");
  await collect({ ...c, sourceList: [sources.find((s) => s.id === "x-grok-discover")] });
  const status = sourceStatus(c.store, [{ id: "x-grok-discover" }])[0];
  assert.equal(status.grok.accepted, 1);
  assert.equal(status.grok.totalCostUsd, 1.25);
  const item = digest(c.store, c.date).unscored[0];
  assert.equal(item.author, "tester");
  assert.ok(item.metricsFetchedAt);
});
