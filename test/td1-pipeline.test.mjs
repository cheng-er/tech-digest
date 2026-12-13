import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { config, dateAt, sources } from "../src/config.mjs";
import { publicCollect } from "../src/collectors/shared.mjs";
import { collect, prepareDelivery } from "../src/pipeline.mjs";
import { cleanupTempDirs, lock, Store } from "../src/store.mjs";
import historicalSources from "./fixtures/historical-sources.json" with { type: "json" };

const now = "2026-12-06T12:00:00.000Z";
const publishedAt = "2026-12-06T11:00:00.000Z";
const date = dateAt(now, "Asia/Shanghai");
const dayMs = 86400000;
const repo = fileURLToPath(new URL("../", import.meta.url));

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "tech-digest-td1-pipeline-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function tempStore(t) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "tech-digest-td1-pipeline-"));
  const store = new Store(dir);
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return store;
}

function touchAged(dir, name, days, directory = true) {
  const target = path.join(dir, name);
  if (directory) {
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, "kept-or-removed.txt"), name);
  } else {
    fs.writeFileSync(target, name);
  }
  const age = new Date(Date.parse(now) - days * dayMs);
  fs.utimesSync(target, age, age);
}

function settings() {
  const cfg = structuredClone(config);
  cfg.timezone = "Asia/Shanghai";
  cfg.llm.backend = "off";
  cfg.articleBody.enabled = false;
  cfg.x.body.enabled = false;
  return cfg;
}

function candidate(direction, index, score = 10 - index / 10) {
  const source = direction === "hardcore" ? "simonw" : "show-hn";
  const id = `${direction}-${index}`;
  const url = `https://example.test/articles/${id}`;
  return {
    id, url, direction, source, score, title: `Engineering result ${id}`, content: `Measured ${id}`,
    publishedAt, firstSeen: now, lastSeen: now, date, summary: null, official: false,
    reason: "具有评测证据", suspicious: [], heat: { points: 200 }, status: "已评分",
    sources: [{ id: source, url }],
  };
}

const denyFetch = async (url) => assert.fail(`Unexpected offline request: ${url}`);

test("cleanup removes only older-than-seven-day temporary directories and isolates a removal failure", (t) => {
  const dir = tempDir(t);
  const old = ["agy-old", "agy-event-groups-old", "grok-old"];
  const kept = ["agy-recent", "agy-event-groups-recent", "grok-recent", "other-old", "agy-edge"];
  for (const name of old) touchAged(dir, name, 8);
  for (const name of kept.slice(0, 3)) touchAged(dir, name, 2);
  touchAged(dir, "other-old", 8);
  touchAged(dir, "agy-edge", 7);
  touchAged(dir, "grok-blocked", 8);
  const files = ["news.sqlite", "digest.sqlite", "news.sqlite-wal", "grok-scratch.txt"];
  for (const name of files) touchAged(dir, name, 8, false);
  const realRemove = fs.rmSync;
  t.mock.method(fs, "rmSync", (target, options) => {
    if (target === path.join(dir, "grok-blocked")) throw Error("Simulated removal failure");
    return realRemove(target, options);
  });

  const { removed, failed } = cleanupTempDirs(dir, { now });
  assert.deepEqual(removed.sort(), old.sort());
  assert.deepEqual(failed, ["grok-blocked"]);
  assert.deepEqual(fs.readdirSync(dir).sort(), [...kept, ...files, "grok-blocked"].sort());
  for (const name of files) assert.equal(fs.readFileSync(path.join(dir, name), "utf8"), name);
});

test("collect defaults to scoring only and its finally purges temporary directories", async (t) => {
  const store = tempStore(t);
  const { dir } = store;
  touchAged(dir, "agy-old-collect", 8);
  touchAged(dir, "grok-recent-collect", 2);
  const cfg = settings();
  const phases = [];
  const selected = sources.find(({ id }) => id === "simonw");
  const row = { ...candidate("hardcore", 0), content: "Latency measurements for an AI inference engine" };
  delete row.score;
  const options = {
    store, cfg, now, sourceList: [selected], collector: () => [row], fetcher: denyFetch,
    scorer: async (_item, { phase }) => {
      phases.push(phase);
      return { score: 9, reason: "测试评分", summary: "仅显式准备时才应写摘要" };
    },
  };
  const result = await collect(options);

  assert.equal(result.succeeded, 1);
  assert.deepEqual(phases, ["score"]);
  assert.equal(store.items()[0].score, 9);
  assert.equal(store.items()[0].summary, null);
  assert.equal(store.db.prepare("SELECT count(*) AS count FROM alerts WHERE json_extract(data, '$.type') = 'event'").get().count, 0);
  assert.equal(fs.existsSync(path.join(dir, "agy-old-collect")), false);
  assert.equal(fs.existsSync(path.join(dir, "grok-recent-collect")), true);

  await collect({ ...options, prepare: true });
  assert.deepEqual(phases, ["score", "summary"]);
  assert.match(store.items()[0].summary, /^仅显式准备时才应写摘要/);
});

test("collect cleans up and releases its lock after a processing error", async (t) => {
  const store = tempStore(t);
  const { dir } = store;
  touchAged(dir, "grok-old-collect-error", 8);
  const cfg = settings();
  cfg.llm.backend = "invalid-test-backend";
  await assert.rejects(collect({ store, cfg, now, sourceList: [], fetcher: denyFetch }), /Invalid llm\.backend/);
  assert.equal(fs.existsSync(path.join(dir, "grok-old-collect-error")), false);
  const release = lock(dir);
  release();
});

test("prepareDelivery cleans up after an empty return and after a summary error", async (t) => {
  const store = tempStore(t);
  const { dir } = store;
  const ctx = { store, cfg: settings(), date, now };
  touchAged(dir, "agy-event-groups-empty", 8);
  await prepareDelivery(ctx);
  assert.equal(fs.existsSync(path.join(dir, "agy-event-groups-empty")), false);

  touchAged(dir, "agy-summary-error", 8);
  store.save(candidate("hardcore", 0));
  const seen = [];
  const llm = {
    enabled: true, metrics: { backend: "custom" },
    async batch(items, phase) {
      seen.push({ phase, ids: items.map(({ id }) => id) });
      throw Error("Synthetic summary error");
    },
  };
  await assert.rejects(prepareDelivery(ctx, { llm }), /Synthetic summary error/);
  assert.deepEqual(seen, [{ phase: "summary", ids: ["hardcore-0"] }]);
  assert.equal(fs.existsSync(path.join(dir, "agy-summary-error")), false);
});

function seed(dir, label, rows) {
  const store = new Store(dir);
  try {
    for (const row of rows) store.save(row);
    store.set("lastCollect", { at: now, date, label });
  } finally {
    store.close();
  }
}

function snapshot(dir) {
  return Object.fromEntries(fs.readdirSync(dir).map((name) => {
    const target = path.join(dir, name);
    const stat = fs.statSync(target);
    return [name, { mtimeMs: stat.mtimeMs, bytes: fs.readFileSync(target) }];
  }));
}

function offlineCli(t) {
  const fixtures = tempDir(t);
  const log = path.join(fixtures, "model-calls.jsonl");
  const fake = path.join(fixtures, "fake-model.mjs");
  const preload = path.join(fixtures, "preload.mjs");
  const credentialDir = path.join(fixtures, "credentials");
  fs.mkdirSync(credentialDir);
  fs.writeFileSync(path.join(credentialDir, "github-readonly.json"), "invalid synthetic credential");
  fs.writeFileSync(fake, `
import { appendFileSync } from "node:fs";
let stdin = "";
for await (const chunk of process.stdin) stdin += chunk;
const prompt = JSON.parse(stdin).message.content;
const grouping = prompt.lastIndexOf("\\n候选：");
const summary = prompt.lastIndexOf("\\n条目：");
const isSummary = prompt.includes("为已入选条目写一句中文summary");
const ids = JSON.parse(prompt.slice((grouping >= 0 ? grouping : summary) + 4)).map(({ id }) => id);
const phase = grouping >= 0 ? "group" : isSummary ? "summary" : "score";
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ phase, ids }) + "\\n");
if (phase === "score") throw Error("Unexpected scoring call");
const rows = grouping >= 0 ? [["hardcore-0", "hardcore-1"]] : ids.map((id) => ({ id, summary: "离线测试中文摘要" }));
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: JSON.stringify(rows) } }));
`);
  fs.writeFileSync(preload, `
import { config } from ${JSON.stringify(new URL("../src/config.mjs", import.meta.url).href)};
config.llm.backend = "agy";
config.llm.agy.executable = ${JSON.stringify(process.execPath)};
config.llm.agy.args = [${JSON.stringify(fake)}];
config.credentialsDir = ${JSON.stringify(credentialDir)};
config.x.grok.executable = ${JSON.stringify(path.join(fixtures, "disabled-grok"))};
globalThis.fetch = async (url) => { throw Error("Unexpected offline request " + url); };
`);

  return {
    run(args, { current, legacy, currentPublicOnly, legacyPublicOnly } = {}) {
      const env = { ...process.env, NODE_OPTIONS: "", NEWS_TEST_NOW: now, NEWS_HOME_TIMEZONE: "Asia/Shanghai" };
      for (const [key, value] of Object.entries({
        TECH_DIGEST_STATE: current, NEWS_HOME_STATE: legacy,
        TECH_DIGEST_PUBLIC_ONLY: currentPublicOnly, NEWS_HOME_PUBLIC_ONLY: legacyPublicOnly,
      })) {
        if (value === undefined) delete env[key];
        else env[key] = value;
      }
      // Every invocation must use an explicit temporary state, never the default workspace state.
      assert.ok(current || legacy);
      const child = spawnSync(process.execPath, [
        "--import", pathToFileURL(preload).href,
        "--import", "./test/fixtures/frozen-clock.mjs",
        "bin/news.mjs", "digest", "--date", date, ...args, "--json",
      ], { cwd: repo, env, encoding: "utf8", timeout: 12000, windowsHide: true });
      assert.ifError(child.error);
      return child;
    },
    calls() {
      if (!fs.existsSync(log)) return [];
      return fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    },
  };
}

test("digest CLI is read-only by default and explicit prepare summarizes exactly the final 8 and 6", (t) => {
  const cli = offlineCli(t);
  const current = tempDir(t);
  const legacy = tempDir(t);
  const hard = Array.from({ length: 10 }, (_, index) => candidate("hardcore", index));
  const tools = Array.from({ length: 8 }, (_, index) => candidate("tools", index));
  const low = candidate("hardcore", 10, 6);
  seed(current, "current", [...hard, ...tools, low]);
  seed(legacy, "legacy", [{ ...candidate("hardcore", 0), summary: "旧参数验证" }]);
  const before = snapshot(current);
  const legacyBefore = snapshot(legacy);

  const read = cli.run([], { current, legacy, currentPublicOnly: "1", legacyPublicOnly: "0" });
  assert.equal(read.status, 0, read.stderr);
  const readJson = JSON.parse(read.stdout);
  assert.equal(readJson.lastCollect.label, "current");
  assert.deepEqual(readJson.groups, { hardcore: [], tools: [] });
  assert.deepEqual(cli.calls(), []);
  assert.deepEqual(snapshot(current), before);
  assert.deepEqual(snapshot(legacy), legacyBefore);

  touchAged(current, "agy-event-groups-old-cli", 8);
  touchAged(current, "grok-recent-cli", 2);
  const prepared = cli.run(["--prepare"], { current, legacy, currentPublicOnly: "1", legacyPublicOnly: "0" });
  assert.equal(prepared.status, 0, prepared.stderr);
  const json = JSON.parse(prepared.stdout);
  assert.equal(json.lastCollect.label, "current");
  const expectedHard = [hard[0], ...hard.slice(2, 9)];
  const expectedTools = tools.slice(0, 6);
  const expectedIds = [...expectedHard, ...expectedTools].map(({ id }) => id);
  assert.deepEqual(Object.keys(json.groups).sort(), ["hardcore", "tools"]);
  assert.deepEqual(json.groups.hardcore.map(({ id }) => id), expectedHard.map(({ id }) => id));
  assert.deepEqual(json.groups.tools.map(({ id }) => id), expectedTools.map(({ id }) => id));
  const [group, ...summary] = cli.calls();
  assert.equal(group.phase, "group");
  assert.deepEqual(new Set(group.ids), new Set([...hard, ...tools, low].map(({ id }) => id)));
  assert.ok(summary.every(({ phase }) => phase === "summary"));
  assert.deepEqual(summary.flatMap(({ ids }) => ids), expectedIds);

  const stored = new Store(current, { readOnly: true });
  try {
    const rows = stored.items();
    assert.deepEqual(rows.filter(({ summary }) => summary).map(({ id }) => id).sort(), expectedIds.sort());
    assert.ok(rows.filter(({ summary }) => summary).every(({ summary, url }) =>
      summary === `离线测试中文摘要\n原文：${url}`));
    assert.equal(stored.get(`gemini-summary:${date}`), 14);
  } finally {
    stored.close();
  }
  assert.equal(fs.existsSync(path.join(current, "agy-event-groups-old-cli")), false);
  assert.equal(fs.existsSync(path.join(current, "grok-recent-cli")), true);
  assert.deepEqual(snapshot(legacy), legacyBefore);
});

test("digest CLI reads legacy state and public-only variables and leaves absent state absent", (t) => {
  const cli = offlineCli(t);
  const legacy = tempDir(t);
  seed(legacy, "legacy", [{ ...candidate("hardcore", 0), summary: "旧参数验证" }]);
  const legacyRead = cli.run([], { legacy, legacyPublicOnly: "1" });
  assert.equal(legacyRead.status, 0, legacyRead.stderr);
  assert.equal(JSON.parse(legacyRead.stdout).groups.hardcore[0].summary, "旧参数验证");

  const legacyPrepare = cli.run(["--prepare"], { legacy, legacyPublicOnly: "1" });
  assert.equal(legacyPrepare.status, 0, legacyPrepare.stderr);
  const blockedCredential = cli.run(["--prepare"], { legacy, currentPublicOnly: "0", legacyPublicOnly: "1" });
  assert.equal(blockedCredential.status, 1);
  assert.match(blockedCredential.stderr, /Invalid github credential file/);
  assert.deepEqual(cli.calls(), []);

  const absent = path.join(tempDir(t), "absent");
  const empty = cli.run([], { current: absent, legacy, currentPublicOnly: "1" });
  assert.equal(empty.status, 0, empty.stderr);
  assert.deepEqual(JSON.parse(empty.stdout).groups, { hardcore: [], tools: [] });
  assert.equal(fs.existsSync(absent), false);
});

test("temporary directory cleanup rejects unsafe arguments without deleting candidates", (t) => {
  const dir = tempDir(t);
  touchAged(dir, "agy-keep", 20);
  for (const [target, options] of [
    [undefined], [""], ["  "], [false], [dir, { maxAgeDays: -1 }],
    [dir, { maxAgeDays: Infinity }], [dir, { maxAgeDays: NaN }], [dir, { maxAgeDays: "7" }],
  ]) {
    assert.deepEqual(cleanupTempDirs(target, { ...options, now }), { removed: [], failed: [] });
    assert.equal(fs.existsSync(path.join(dir, "agy-keep")), true);
  }
});

test("temporary directory cleanup accepts null options as defaults", (t) => {
  assert.deepEqual(cleanupTempDirs(tempDir(t), null), { removed: [], failed: [] });
});

test("obsolete source branches no longer classify empty Juya or expose Reddit listing errors", async (t) => {
  const store = tempStore(t);
  const cfg = settings();
  assert.deepEqual(await publicCollect(historicalSources.juya, {
    now, cfg, credentials: {},
    fetcher: async () => new Response("<rss><channel><title>Archived</title></channel></rss>"),
  }), []);
  const sourceList = [{ id: "fixture-source" }];
  for (const [message, expected] of [
    ["HTTP 403 invalid Reddit listing", "采集或解析失败"], ["HTTP 403", "HTTP 403"],
  ]) {
    await collect({ store, now, cfg, sourceList, collector() { throw Error(message); } });
    assert.equal(store.get("source:fixture-source").error, expected);
  }
});

test("read-only digest sees committed rows while the database WAL is active", (t) => {
  const cli = offlineCli(t);
  const store = tempStore(t);
  const { dir } = store;
  store.save({ ...candidate("hardcore", 0), summary: "活跃日志已提交" });
  const wal = path.join(dir, "digest.sqlite-wal");
  const database = path.join(dir, "digest.sqlite");
  const files = fs.readdirSync(dir).sort();
  const beforeWal = fs.readFileSync(wal);
  const beforeDatabase = fs.readFileSync(database);
  assert.ok(beforeWal.length > 0);

  const read = cli.run([], { current: dir, currentPublicOnly: "1" });
  assert.equal(read.status, 0, read.stderr);
  assert.equal(JSON.parse(read.stdout).groups.hardcore[0].summary, "活跃日志已提交");
  assert.deepEqual(fs.readFileSync(wal), beforeWal);
  assert.deepEqual(fs.readFileSync(database), beforeDatabase);
  assert.deepEqual(fs.readdirSync(dir).sort(), files);
  assert.deepEqual(cli.calls(), []);
});

test("a read retries when a writer starts after the checkpointed read opens", (t) => {
  const dir = tempDir(t);
  const initial = new Store(dir);
  initial.set("revision", 1);
  initial.close();
  let writer;
  let attempts = 0;
  try {
    const result = Store.read(dir, (reader) => {
      const revision = reader.get("revision");
      if (++attempts === 1) {
        writer = new Store(dir);
        writer.set("revision", 2);
      }
      return revision;
    });
    assert.equal(result, 2);
    assert.equal(attempts, 2);
  } finally {
    writer?.close();
  }
});
