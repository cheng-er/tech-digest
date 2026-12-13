import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { config, activeSources } from "../src/config.mjs";
import { createSdkApi } from "../src/feishu-api.mjs";
import { eveningStatus, runEveningDigest, writeEveningPreview } from "../src/runner.mjs";
import { Store, lock } from "../src/store.mjs";
import { openFakeFeishu } from "./fixtures/feishu-server.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));
const now = "2026-12-06T10:45:00.000Z";
const date = "2026-12-06";
const selected = activeSources.find(({ id }) => id === "simonw");
const sent = (messageId = "om_fake") => ({ code: 0, data: { message_id: messageId } });
const read = (options, fn) => Store.read(options.stateDir, fn);

function fixture(t) {
  const root = fs.mkdtempSync(path.join(tmpdir(), "tech-digest-td2-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfg = structuredClone(config);
  cfg.llm.backend = "off";
  cfg.articleBody.enabled = false;
  cfg.x.body.enabled = false;
  return {
    root, cfg, now, env: {}, stateDir: path.join(root, "state"),
    publicOnly: true, overrides: { chatId: "fake-chat" },
    sleep: async () => {},
    fetcher: async () => assert.fail("Unexpected source HTTP"),
    grokRunner: async () => assert.fail("Unexpected Grok process"),
  };
}

function item(id = "engine", summary = "使用同一组样本复现推理延迟。", score = 9) {
  const url = `https://example.test/research/${id}`;
  return {
    id, url, direction: "hardcore", source: selected.id, title: `Measured inference ${id}`,
    content: `Benchmark with repeated observations for ${id}`,
    publishedAt: "2026-12-06T09:00:00.000Z", firstSeen: now, lastSeen: now, date,
    score, summary, reason: "有可复现基准", suspicious: [], heat: { points: 725 },
    status: "已评分", sources: [{ id: selected.id, url }],
  };
}

function write(options, fn) {
  const store = new Store(options.stateDir);
  try { return fn(store); }
  finally { store.close(); }
}

function fakeApi(respond) {
  const calls = [];
  return {
    calls,
    async createMessage(chat, type, content, uuid) {
      calls.push({ chat, type, content, uuid });
      return respond(calls.length);
    },
  };
}

test("one-shot run uses real SDK HTTP, retries the same UUID, commits, and skips before collection", async (t) => {
  const options = fixture(t);
  let sends = 0;
  const server = await openFakeFeishu(t, { onMessage() {
    switch (++sends) {
      case 1: return { statusCode: 429, code: 429 };
      case 2: return { code: 230020 };
      default: return sent(`om_fake_${sends}`);
    }
  } });
  const api = createSdkApi({ appId: "test_td2_runner", appSecret: "fake" }, server.domain);
  t.after(() => api.close());
  const phases = [], sleeps = [], collections = [];
  const input = {
    ...options, api, sourceList: [selected],
    collector: (source) => {
      collections.push(source.id);
      return [item()];
    },
    scorer: async (_item, { phase }) => {
      phases.push(phase);
      return { score: 9, reason: "可重现实测", summary: "完成推理基准测量。" };
    },
    sleep: async (ms) => { sleeps.push(ms); },
  };
  const output = await runEveningDigest(input);
  assert.equal(output.ok, true, JSON.stringify(output));
  assert.equal(output.messageId, "om_fake_3");
  assert.deepEqual(phases, ["score", "summary"]);
  assert.deepEqual(sleeps, [1000, 2000]);
  const wire = () => server.requests.filter(({ url }) => url.includes("/messages"));
  const uuids = wire().map(({ body }) => body.uuid);
  assert.equal(uuids.length, 3);
  assert.equal(new Set(uuids).size, 1);
  assert.match(uuids[0], /^pq-[0-9a-f]{40}$/);
  assert.equal(JSON.parse(wire()[0].body.content).header.title.content, "AI 硬核技术晚报");
  assert.equal(read(input, (store) => store.items()[0].pushedAt), now);
  assert.deepEqual(read(input, (store) => store.getDelivery(date)), {
    date, kind: "digest", messageId: "om_fake_3", cardKey: `news-digest:${date}`,
    layoutTier: output.layoutTier, itemIds: output.itemIds, sentAt: now, error: null,
  });
  assert.deepEqual(await runEveningDigest(input), { ok: true, skipped: "already_sent", date, messageId: "om_fake_3" });
  assert.equal(wire().length, 3);
  assert.deepEqual(collections, [selected.id]);
  assert.equal(eveningStatus(input).lastMessageId, "om_fake_3");
  assert.equal(eveningStatus(input).sentToday, true);

  const forced = await runEveningDigest({ ...input, force: true, noCollect: true });
  assert.equal(forced.messageId, "om_fake_4");
  assert.equal(wire()[3].body.content, wire()[0].body.content);
  assert.notEqual(wire()[3].body.uuid, wire()[0].body.uuid);
});

test("a held collection lock excludes a concurrent run through the CLI", async (t) => {
  const options = fixture(t);
  const release = lock(options.stateDir);
  try {
    const files = fs.readdirSync(options.stateDir).sort();
    const result = cli(options, "run", "--dry-run", "--no-collect");
    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(JSON.parse(result.stderr), { error: "collect locked" });
    assert.deepEqual(fs.readdirSync(options.stateDir).sort(), files);
  } finally {
    release();
  }
});

test("uncertain send leaves items untouched and resumes the exact payload on the next run", async (t) => {
  const options = { ...fixture(t), noCollect: true };
  write(options, (store) => store.save(item()));
  const failure = fakeApi(() => { throw Error("private appSecret at C:\\private\\secret.json"); });
  const result = await runEveningDigest({ ...options, api: failure });
  assert.equal(result.error, "FEISHU_TRANSPORT_OR_HTTP_ERROR");
  assert.equal(failure.calls.length, 3);
  assert.equal(new Set(failure.calls.map(({ uuid }) => uuid)).size, 1);
  assert.equal(read(options, (store) => store.getDelivery(date)), null);
  assert.equal(read(options, (store) => store.items()[0].pushedAt), undefined);
  const log = fs.readFileSync(path.join(options.stateDir, "runs.log"), "utf8");
  assert.doesNotMatch(log, /appSecret|private|secret\.json/);
  assert.equal(JSON.parse(log).ok, false);

  const changed = fakeApi(() => assert.fail("Uncertain delivery was replayed to a different chat"));
  const refused = await runEveningDigest({ ...options, api: changed, overrides: { chatId: "other-chat" } });
  assert.equal(refused.error, "DIGEST_DELIVERY_TARGET_CHANGED");
  assert.equal(changed.calls.length, 0);

  write(options, (store) => store.save(item("new-arrival")));
  const recovery = fakeApi(() => sent());
  const delivered = await runEveningDigest({ ...options, api: recovery });
  assert.equal(delivered.ok, true);
  assert.deepEqual(recovery.calls, [failure.calls[0]]);
  assert.equal(read(options, (store) => store.items().find(({ id }) => id === "new-arrival").pushedAt), undefined);
  assert.equal(read(options, (store) => store.items().find(({ id }) => id === "engine").pushedAt), now);
});

test("an uncertain response followed by rejection never advances to another UUID", async (t) => {
  const options = { ...fixture(t), noCollect: true };
  write(options, (store) => store.save(item()));
  const api = fakeApi((n) => n === 1 ? {} : { code: 230099 });
  const result = await runEveningDigest({ ...options, api });
  assert.equal(result.error, "DIGEST_DELIVERY_UNCERTAIN");
  assert.equal(api.calls.length, 2);
  assert.equal(api.calls[0].uuid, api.calls[1].uuid);
  assert.equal(read(options, (store) => store.getDelivery(date)), null);
  const repeat = fakeApi(() => ({ code: 230099 }));
  assert.equal((await runEveningDigest({ ...options, api: repeat })).error, "DIGEST_DELIVERY_UNCERTAIN");
  assert.deepEqual(repeat.calls, [api.calls[0]]);
});

test("persistent rate limit exhausts three identical requests and leaves the digest eligible", async (t) => {
  const options = { ...fixture(t), noCollect: true };
  write(options, (store) => store.save(item()));
  const api = fakeApi(() => ({ code: 230020 }));
  const result = await runEveningDigest({ ...options, api });
  assert.deepEqual(result, { ok: false, date, error: "FEISHU_RATE_LIMIT", delivery: "unsent" });
  assert.equal(api.calls.length, 3);
  assert.deepEqual(api.calls, [api.calls[0], api.calls[0], api.calls[0]]);
  assert.equal(read(options, (store) => store.items()[0].pushedAt), undefined);
  assert.equal(read(options, (store) => store.getDelivery(date)), null);
});

test("a formal run with candidates but missing Feishu configuration fails without acknowledging", async (t) => {
  const options = { ...fixture(t), noCollect: true, overrides: { chatId: "" } };
  write(options, (store) => store.save(item()));
  assert.deepEqual(await runEveningDigest(options), { ok: false, date, error: "DIGEST_NOT_CONFIGURED" });
  assert.equal(read(options, (store) => store.items()[0].pushedAt), undefined);
  assert.equal(read(options, (store) => store.getDelivery(date)), null);
});

test("rejection advances to a different nonempty card and exhaustion never acknowledges", async (t) => {
  const options = { ...fixture(t), noCollect: true };
  write(options, (store) => store.save(item()));
  const reject = fakeApi(() => ({ code: 230099 }));
  const failed = await runEveningDigest({ ...options, api: reject });
  assert.equal(failed.ok, false);
  assert.equal(failed.delivery, "rejected");
  assert.ok(reject.calls.length > 2 && reject.calls.length <= 11);
  assert.ok(reject.calls.every(({ content }) => content.body.elements.length > 0));
  assert.equal(new Set(reject.calls.map(({ content }) => JSON.stringify(content))).size, reject.calls.length);
  assert.equal(new Set(reject.calls.map(({ uuid }) => uuid)).size, reject.calls.length);
  assert.equal(read(options, (store) => store.items()[0].pushedAt), undefined);
  assert.equal(read(options, (store) => store.getDelivery(date)), null);
  const retry = fakeApi((n) => n === 1 ? { code: 230099 } : sent());
  const result = await runEveningDigest({ ...options, api: retry });
  assert.equal(result.ok, true);
  assert.ok(result.layoutTier > 0);
  assert.deepEqual(retry.calls, reject.calls.slice(0, 2));
  assert.equal(read(options, (store) => store.items()[0].pushedAt), now);
});

test("sent event acknowledges only card IDs, including its merged members", async (t) => {
  const options = { ...fixture(t), noCollect: true };
  options.cfg.llm.backend = "agy";
  options.cfg.llm.agy.executable = process.execPath;
  write(options, (store) => {
    store.save(item("representative"));
    store.save(item("merged", null, 8));
    store.save(item("unselected", null, 5));
  });
  const api = fakeApi(() => sent());
  const result = await runEveningDigest({
    ...options, api,
    scorer: () => assert.fail("No selected summary is missing"),
    grouper: async () => JSON.stringify([["representative", "merged"]]),
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.itemIds, ["representative", "merged"]);
  assert.deepEqual(read(options, (store) => Object.fromEntries(store.items().map((row) => [row.id, row.pushedAt]))),
    { representative: now, merged: now, unselected: undefined });
});

test("failed receipt transaction rolls back every acknowledgement and recovers with the same UUID", async (t) => {
  const options = { ...fixture(t), noCollect: true };
  write(options, (store) => {
    store.save(item("first"));
    store.save(item("second"));
  });
  const receipt = t.mock.method(Store.prototype, "recordDelivery", () => { throw Error("simulated storage failure"); });
  const api = fakeApi(() => sent());
  assert.equal((await runEveningDigest({ ...options, api })).error, "DIGEST_RUN_FAILED");
  assert.equal(read(options, (store) => store.getDelivery(date)), null);
  assert.ok(read(options, (store) => store.items()).every(({ pushedAt }) => pushedAt === undefined));
  receipt.mock.restore();
  assert.equal((await runEveningDigest({ ...options, api })).ok, true);
  assert.deepEqual(api.calls[0], api.calls[1]);
});

test("all 22 failed sources send one redacted missed card, and later recovery replaces its receipt", async (t) => {
  const options = fixture(t);
  const attempted = [];
  const api = fakeApi((n) => sent(`om_${n}`));
  const collector = (source) => {
    attempted.push(source.id);
    throw Error("appId=private C:\\private\\secrets.json");
  };
  const input = { ...options, api, collector };
  assert.equal((await runEveningDigest({ ...input, dryRun: true })).error, "DIGEST_NO_SOURCE_SUCCEEDED");
  assert.equal(api.calls.length, 0);
  assert.ok(!read(input, (store) => store.getDelivery(date)));
  attempted.length = 0;
  const result = await runEveningDigest(input);
  assert.deepEqual(result, { ok: false, date, error: "DIGEST_NO_SOURCE_SUCCEEDED", missed: "sent", messageId: "om_1" });
  assert.equal(new Set(attempted).size, 22);
  assert.equal(api.calls[0].content.header.title.content, "今天晚报没生成");
  assert.doesNotMatch(JSON.stringify(api.calls[0].content), /appId|private|secrets\.json/);
  assert.equal(eveningStatus(input).sentToday, false);
  assert.equal(eveningStatus(input).lastDeliveryKind, "missed");
  assert.equal(eveningStatus(input).unhealthySources.length, 22);
  assert.equal((await runEveningDigest(input)).missed, "already_sent");
  assert.equal(api.calls.length, 1);
  write(options, (store) => store.save(item()));
  assert.equal((await runEveningDigest(input)).messageId, "om_2");
  assert.equal(eveningStatus(input).lastDeliveryKind, "digest");
});

test("an uncertain missed card is not replayed when a digest is now available", async (t) => {
  const options = { ...fixture(t), sourceList: [selected], collector() { throw Error("offline failure"); } };
  const failed = fakeApi(() => ({}));
  const result = await runEveningDigest({ ...options, api: failed });
  assert.equal(result.ok, false);
  assert.equal(failed.calls[0].content.header.title.content, "今天晚报没生成");
  write(options, (store) => store.save(item()));
  const api = fakeApi(() => sent());
  assert.equal((await runEveningDigest({ ...options, api })).ok, true);
  assert.equal(api.calls.length, 1);
  assert.equal(api.calls[0].content.header.title.content, "AI 硬核技术晚报");
});

test("dry-run and preview never send or ack; preview prepares only when requested", async (t) => {
  const options = { ...fixture(t), noCollect: true };
  const out = path.join(options.root, "preview");
  write(options, (store) => {
    store.save(item());
    store.save(item("prepare-me", null));
  });
  const api = fakeApi(() => assert.fail("Preview sent a card"));
  const phases = [];
  const scorer = async (_row, { phase }) => {
    phases.push(phase);
    return { summary: "新写入的中文摘要。" };
  };
  const before = fs.readFileSync(path.join(options.stateDir, "digest.sqlite"));
  assert.equal((await writeEveningPreview({ ...options, api, out, scorer })).ok, true);
  assert.deepEqual(fs.readdirSync(out).sort(), ["card.json", "digest.json", "preview.html", "preview.txt"]);
  assert.deepEqual(fs.readFileSync(path.join(options.stateDir, "digest.sqlite")), before);
  const text = fs.readFileSync(path.join(out, "preview.txt"), "utf8");
  for (const value of ["AI 硬核技术晚报", "硬核技术", "工具项目", "同一组样本", "9.0 分", item().url])
    assert.ok(text.includes(value), text);
  assert.deepEqual(phases, []);
  const preview = await writeEveningPreview({ ...options, api, out, scorer, prepare: true });
  assert.deepEqual(preview.counts, { hardcore: 2, tools: 0 });
  assert.deepEqual(phases, ["summary"]);
  const dryRun = await runEveningDigest({ ...options, api, dryRun: true });
  assert.deepEqual(dryRun.counts, { hardcore: 2, tools: 0 });
  assert.ok(dryRun.cardBytes > 0 && dryRun.cardBytes <= 18000);
  assert.equal(api.calls.length, 0);
  assert.equal(read(options, (store) => store.getDelivery(date)), null);
  assert.ok(read(options, (store) => store.items()).every(({ pushedAt }) => pushedAt === undefined));
});

test("preview collects and prepares on its default path", async (t) => {
  const options = fixture(t);
  const phases = [], calls = [];
  const out = path.join(options.root, "preview");
  const result = await writeEveningPreview({
    ...options, out, sourceList: [selected],
    collector(source) {
      calls.push(source.id);
      return [item()];
    },
    scorer(_row, { phase }) {
      phases.push(phase);
      return { score: 9, reason: "具有重现实验", summary: "默认路径采集后写摘要。" };
    },
  });
  assert.deepEqual(calls, [selected.id]);
  assert.deepEqual(phases, ["score", "summary"]);
  assert.deepEqual(result.counts, { hardcore: 1, tools: 0 });
  assert.match(fs.readFileSync(path.join(out, "preview.txt"), "utf8"), /默认路径采集后写摘要/);
  assert.equal(read(options, (store) => store.getDelivery(date)), null);
  assert.equal(read(options, (store) => store.items()[0].pushedAt), undefined);
});

function cli(options, ...args) {
  return spawnSync(process.execPath, [
    "--import", "./test/fixtures/frozen-clock.mjs", "bin/tech-digest.mjs",
    "--state-dir", options.stateDir, ...args,
  ], {
    cwd: repo, encoding: "utf8", timeout: 12000, windowsHide: true,
    env: { ...process.env, NODE_OPTIONS: "", NEWS_TEST_NOW: now, TECH_DIGEST_PUBLIC_ONLY: "1" },
  });
}

test("CLI status, sources, digest, and offline preview leave absent state absent", (t) => {
  const options = fixture(t);
  const status = cli(options, "status", "--json");
  assert.equal(status.status, 0, status.stderr);
  assert.deepEqual(JSON.parse(status.stdout), {
    schemaVersion: 1, date, timeZone: "Asia/Shanghai", sentToday: false,
    lastSentDate: null, lastSentAt: null, lastMessageId: null, lastDeliveryKind: null,
    lastCollect: null, unhealthySources: [], totalSources: 22,
  });
  const sources = cli(options, "sources", "--json");
  assert.equal(sources.status, 0, sources.stderr);
  assert.equal(JSON.parse(sources.stdout).sources.length, 22);
  const digest = cli(options, "digest", "--json");
  assert.equal(digest.status, 0, digest.stderr);
  assert.deepEqual(JSON.parse(digest.stdout).groups, { hardcore: [], tools: [] });
  const preview = cli(options, "preview", "--out", path.join(options.root, "preview"), "--no-collect");
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(fs.existsSync(options.stateDir), false);
  assert.equal(cli(options, "run", "--date", "2026-02-30", "--no-collect").status, 1);
  assert.equal(cli(options, "run", "--no-collect").status, 1);
});

test("CLI rejects a non-24 Node before opening state", (t) => {
  const options = fixture(t);
  const preload = "data:text/javascript,Object.defineProperty(process.versions,'node',{value:'23.9.0'})";
  const child = spawnSync(process.execPath, [
    "--import", preload, "bin/tech-digest.mjs", "status", "--state-dir", options.stateDir,
  ], { cwd: repo, encoding: "utf8", timeout: 12000, windowsHide: true, env: { ...process.env, NODE_OPTIONS: "" } });
  assert.equal(child.status, 1, child.stderr);
  assert.deepEqual(JSON.parse(child.stderr), { error: "Node 24 required" });
  assert.equal(fs.existsSync(options.stateDir), false);
});
