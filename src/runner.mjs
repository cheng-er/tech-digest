import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { config, dateAt } from "./config.mjs";
import { credentials } from "./credentials.mjs";
import { loadLocalConfig, readFeishuCredentials } from "./local-config.mjs";
import { Store, lock } from "./store.mjs";
import { ack, collect, digest, prepareDelivery, sourceStatus } from "./pipeline.mjs";
import { newsDirections, renderMissedDigestCard, renderNewsDigestCard, renderPlainPreview } from "./cards.mjs";
import { createSdkApi, deriveFeishuUuid, sendFeishuCard } from "./feishu-api.mjs";
import { renderHtmlPreview } from "./preview-html.mjs";
import { bodyBytes } from "./feishu-format.mjs";

const noSources = "DIGEST_NO_SOURCE_SUCCEEDED";
const unhealthy = new Set(["失败", "部分失败", "预算到线"]);
const configErrors = new Set([
  "DIGEST_NOT_CONFIGURED", "DIGEST_CREDENTIALS_UNREADABLE", "DIGEST_CREDENTIALS_INVALID",
]);

function context(options) {
  const env = options.env ?? process.env;
  const local = options.localConfig ?? loadLocalConfig({
    root: options.root, env, overrides: {
      ...options.overrides,
      ...(options.stateDir !== undefined && { stateDir: options.stateDir }),
    },
  });
  const clock = () => new Date(
    (typeof options.now === "function" ? options.now() : options.now) ?? Date.now(),
  ).toISOString();
  const now = clock();
  const today = dateAt(now, local.timeZone);
  const date = options.date ?? today;
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) {
    throw Error("Invalid date");
  }
  const publicOnly = options.publicOnly ??
    ((env.TECH_DIGEST_PUBLIC_ONLY ?? env.NEWS_HOME_PUBLIC_ONLY) === "1");
  return {
    local, now, clock, today, date,
    cfg: { ...(options.cfg ?? config), timezone: local.timeZone },
    collector: options.collector, scorer: options.scorer, grouper: options.grouper,
    grokRunner: options.grokRunner, sourceList: options.sourceList,
    fetcher: options.fetcher, lookup: options.lookup, publicOnly,
    get credentials() { return options.credentials ?? (publicOnly ? {} : credentials()); },
  };
}

async function withWriter(dir, action) {
  const release = lock(dir);
  try {
    const store = new Store(dir);
    try { return await action(store); }
    finally { store.close(); }
  } finally {
    release();
  }
}

function readDigest(store, ctx) {
  return digest(store, ctx.date, ctx.cfg, ctx.date === ctx.today ? ctx.now : undefined);
}

async function prepareDigest(store, ctx) {
  const latest = ctx.date === ctx.today ? ctx.now : store.items()
    .filter((item) => item.date === ctx.date).map((item) => item.lastSeen)
    .filter((at) => Number.isFinite(Date.parse(at))).sort().at(-1);
  const now = latest ?? ctx.now;
  const previous = store.get("llm-last");
  const metrics = Number.isFinite(Date.parse(previous?.at)) && dateAt(previous.at, ctx.cfg.timezone) === ctx.date
    ? { ...previous, at: now } : undefined;
  await prepareDelivery({
    store, cfg: ctx.cfg, date: ctx.date, now,
    credentials: ctx.credentials, fetcher: ctx.fetcher, lookup: ctx.lookup,
  }, {
    scorer: ctx.scorer, grouper: ctx.grouper, metrics,
  });
  return readDigest(store, ctx);
}

export async function readEveningDigest(options = {}) {
  const ctx = context(options);
  return options.prepare
    ? withWriter(ctx.local.stateDir, (store) => prepareDigest(store, ctx))
    : Store.read(ctx.local.stateDir, (store) => readDigest(store, ctx));
}

function collectOnce(store, ctx) {
  return collect({
    ...ctx, store, prepare: false, lockHeld: true,
  });
}

export async function collectEveningSources(options = {}) {
  const ctx = context(options);
  return withWriter(ctx.local.stateDir, (store) => collectOnce(store, ctx));
}

function countsOf(data) {
  return Object.fromEntries(Object.keys(newsDirections).map((direction) => [direction, data.groups[direction].length]));
}

const hasItems = (counts) => Object.values(counts).some(Boolean);
const hasBody = (card) => Boolean(card?.content.body?.elements?.length);

async function sendWithRetry(api, chatId, card, uuid, options) {
  const sleep = options.sleep ?? delay;
  let uncertain = false;
  for (let attempt = 0; ; attempt++) {
    const result = await sendFeishuCard(api, chatId, card.content, uuid);
    uncertain ||= result.kind === "unknown";
    if (attempt === 2 || !["unsent", "unknown"].includes(result.kind)) return { ...result, uncertain };
    await sleep(1000 * 2 ** attempt);
  }
}

function persistReceipt(store, receipt, attempt, pendingKey) {
  store.db.exec("BEGIN IMMEDIATE");
  try {
    for (const id of receipt.itemIds) ack(store, id, receipt.sentAt);
    if (receipt.kind === "digest") store.set(`delivery-card:${receipt.date}`, attempt);
    store.recordDelivery(receipt);
    store.delete(pendingKey);
    store.db.exec("COMMIT");
  } catch (error) {
    store.db.exec("ROLLBACK");
    throw error;
  }
}

async function deliver(store, ctx, attempt, options, recovering = false) {
  const { date, local } = ctx;
  const pendingKey = `delivery-pending:${date}`;
  const uuidFor = ({ card, round }) =>
    deriveFeishuUuid(JSON.stringify([local.chatId, card.key, round, card.layoutTier]));
  if (recovering && attempt.uuid !== uuidFor(attempt)) {
    return { ok: false, date, error: "DIGEST_DELIVERY_TARGET_CHANGED" };
  }
  const credentials = options.api ? null : readFeishuCredentials(local);
  const api = options.api ?? createSdkApi(credentials, undefined, local.proxy);
  try {
    while (hasBody(attempt.card)) {
      const { card, kind, data, error } = attempt;
      const uuid = uuidFor(attempt);
      // A restart must retry the same payload if HTTP accepted it before the receipt committed.
      store.set(pendingKey, { ...attempt, uuid });
      const result = await sendWithRetry(api, local.chatId, card, uuid, options);
      if (result.kind === "sent") {
        persistReceipt(store, {
          date, kind, messageId: result.messageId, cardKey: card.key,
          layoutTier: card.layoutTier, itemIds: card.itemIds, sentAt: ctx.clock(), error,
        }, attempt, pendingKey);
        return kind === "digest"
          ? { ok: true, date, messageId: result.messageId, itemIds: card.itemIds, layoutTier: card.layoutTier }
          : { ok: false, date, error, missed: "sent", messageId: result.messageId };
      }
      if (result.kind === "rejected" && (recovering || result.uncertain)) {
        return { ok: false, date, error: "DIGEST_DELIVERY_UNCERTAIN", delivery: "unknown" };
      }
      if (!recovering && !result.uncertain) store.delete(pendingKey);
      if (result.kind === "rejected" && kind === "digest") {
        const next = renderNewsDigestCard(data, {
          timeZone: local.timeZone,
          retry: { afterTier: card.layoutTier, previousContent: card.content },
        });
        if (hasBody(next)) {
          attempt = { ...attempt, card: next };
          continue;
        }
      }
      return { ok: false, date, error: result.code, delivery: result.kind };
    }
    return { ok: false, date, error: "DIGEST_CARD_EMPTY" };
  } finally {
    if (!options.api) api.close();
  }
}

async function runLocked(store, ctx, options) {
  const { date, local } = ctx;
  const prior = store.getDelivery(date);
  const sent = prior?.kind === "digest";
  if (sent && !options.force) {
    return { ok: true, skipped: "already_sent", date, messageId: prior.messageId };
  }

  const round = sent ? prior.messageId : null;
  const pending = store.get(`delivery-pending:${date}`);
  if (!options.dryRun && pending?.kind === "digest" && pending.round === round) {
    return deliver(store, ctx, pending, options, true);
  }

  const result = options.noCollect ? null : await collectOnce(store, ctx);
  const { timezone, groups, sources, llm, lastCollect } = await prepareDigest(store, ctx);
  const data = { date, timezone, groups, sources, llm, lastCollect };
  let counts = countsOf(data);
  const replay = sent ? store.get(`delivery-card:${date}`) : null;
  const available = hasItems(counts);
  if (!available && replay) counts = countsOf(replay.data);
  if (!available && !replay && result?.succeeded === 0 && result.failed > 0) {
    if (options.dryRun) return { ok: false, date, error: noSources };
    if (prior) return { ok: false, date, error: noSources, missed: "already_sent" };
    if (pending?.kind === "missed") return deliver(store, ctx, pending, options, true);
    const card = renderMissedDigestCard(date, noSources, "本轮没有信源采集成功", local.timeZone);
    return deliver(store, ctx, { kind: "missed", round, card, error: noSources }, options);
  }

  const card = available ? renderNewsDigestCard(data, { timeZone: local.timeZone }) : replay?.card;
  if (options.dryRun) {
    return {
      ok: true, dryRun: true, date, counts, itemIds: card?.itemIds ?? [],
      cardBytes: card ? bodyBytes(card.content) : 0,
      layoutTier: card?.layoutTier ?? null,
    };
  }
  if (!hasBody(card)) {
    return { ok: false, date, error: available ? "DIGEST_CARD_EMPTY" : "DIGEST_NO_CANDIDATES" };
  }
  return deliver(store, ctx, { kind: "digest", round, card, data: available ? data : replay.data }, options);
}

export async function runEveningDigest(options = {}) {
  const ctx = context(options);
  return withWriter(ctx.local.stateDir, async (store) => {
    let result;
    try {
      result = await runLocked(store, ctx, options);
    } catch (error) {
      result = {
        ok: false, date: ctx.date,
        error: configErrors.has(error.message) ? error.message : "DIGEST_RUN_FAILED",
      };
    }
    // Write a fixed schema, excluding exception text, card content, and platform IDs.
    fs.appendFileSync(path.join(ctx.local.stateDir, "runs.log"), JSON.stringify({
      at: ctx.clock(), date: ctx.date, ok: result.ok, dryRun: options.dryRun === true,
      skipped: result.skipped, missed: result.missed, error: result.error, delivery: result.delivery,
      layoutTier: result.layoutTier, itemCount: result.itemIds?.length,
    }) + "\n");
    return result;
  });
}

export async function writeEveningPreview(options = {}) {
  const ctx = context(options);
  if (!options.out) throw Error("Preview requires --out");
  const data = options.noCollect && !options.prepare
    ? Store.read(ctx.local.stateDir, (store) => readDigest(store, ctx))
    : await withWriter(ctx.local.stateDir, async (store) => {
      if (!options.noCollect) await collectOnce(store, ctx);
      return prepareDigest(store, ctx);
    });
  const card = renderNewsDigestCard(data, { timeZone: ctx.local.timeZone });
  fs.mkdirSync(options.out, { recursive: true });
  for (const [name, value] of [["digest.json", data], ["card.json", card?.content ?? null]]) {
    fs.writeFileSync(path.join(options.out, name), JSON.stringify(value, null, 2) + "\n");
  }
  fs.writeFileSync(path.join(options.out, "preview.txt"), renderPlainPreview(card, data));
  fs.writeFileSync(path.join(options.out, "preview.html"), renderHtmlPreview(data, { card, timeZone: ctx.local.timeZone }));
  return { ok: true, date: ctx.date, counts: countsOf(data), layoutTier: card?.layoutTier ?? null };
}

export function eveningStatus(options = {}) {
  const { date, local } = context(options);
  return Store.read(local.stateDir, (store) => {
    const last = store.lastDelivery();
    const sources = sourceStatus(store);
    return {
      schemaVersion: 1, date, timeZone: local.timeZone,
      sentToday: store.getDelivery(date)?.kind === "digest",
      lastSentDate: last?.date ?? null, lastSentAt: last?.sentAt ?? null,
      lastMessageId: last?.messageId ?? null, lastDeliveryKind: last?.kind ?? null,
      lastCollect: store.get("lastCollect"),
      unhealthySources: sources.filter(({ status }) => unhealthy.has(status)).map(({ id }) => id),
      totalSources: sources.length,
    };
  });
}
