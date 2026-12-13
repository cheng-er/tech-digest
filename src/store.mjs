import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { publishedItem } from "./attribution.mjs";

const hasWal = (file) => fs.existsSync(file + "-wal") || fs.existsSync(file + "-shm");
const databaseName = "digest.sqlite";
const deliveryColumns = "date, kind, message_id AS messageId, card_key AS cardKey, " +
  "layout_tier AS layoutTier, item_ids AS itemIds, sent_at AS sentAt, error";

function deliveryRow(row) {
  return row ? { ...row, itemIds: JSON.parse(row.itemIds) } : null;
}

function checkpointedVersion(file) {
  if (hasWal(file)) return null;
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat ? [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":") : "";
}

// SQLite owns the OS lock: abrupt process exit releases it without stale-file recovery.
export function lock(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const mutex = new DatabaseSync(path.join(dir, "collect-mutex.sqlite"));
  try {
    mutex.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
  } catch (e) {
    mutex.close();
    if (e.errcode === 5 || e.errcode === 6) throw Error("collect locked");
    throw e;
  }
  return () => {
    try {
      mutex.exec("ROLLBACK");
    } finally {
      mutex.close();
    }
  };
}

export function cleanupTempDirs(dir, options) {
  const { maxAgeDays = 7, now = Date.now() } = options ?? {};
  const removed = [], failed = [];
  if (typeof dir !== "string" || !dir.trim() || !Number.isFinite(maxAgeDays) || maxAgeDays < 0) {
    return { removed, failed };
  }
  const cutoff = new Date(now).getTime() - maxAgeDays * 86400000;
  const root = path.resolve(dir);
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return { removed, failed };
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^(?:agy-|grok-)/.test(entry.name)) continue;
    const target = path.resolve(root, entry.name);
    if (path.dirname(target) !== root) continue;
    try {
      const stat = fs.lstatSync(target);
      if (!stat.isDirectory() || !(stat.mtimeMs < cutoff)) continue;
      fs.rmSync(target, { recursive: true });
      removed.push(entry.name);
    } catch {
      failed.push(entry.name);
    }
  }
  return { removed, failed };
}

export class Store {
  static read(dir, read) {
    const file = path.resolve(dir, databaseName);
    for (let attempt = 0; attempt < 3; attempt++) {
      const version = checkpointedVersion(file);
      const stable = () => version === null || version === checkpointedVersion(file);
      let store;
      try {
        store = new Store(dir, { readOnly: true });
        store.db.exec("BEGIN");
        const result = read(store);
        if (stable()) return result;
      } catch (error) {
        if (stable()) throw error;
      } finally {
        store?.close();
      }
    }
    throw Error("State changed during read");
  }

  constructor(dir, { readOnly = false } = {}) {
    this.dir = dir;
    const file = path.resolve(dir, databaseName);
    if (readOnly) {
      try {
        // A checkpointed WAL database can be read without SQLite creating sidecars.
        // Open normally while WAL is active so pending checkpoints do not hide committed rows.
        const target = hasWal(file) ? file : pathToFileURL(file).href + "?immutable=1";
        this.db = new DatabaseSync(target, { readOnly: true });
      } catch (error) {
        if (error.errcode !== 14 || fs.existsSync(file)) throw error;
      }
      if (this.db) return;
      // An empty installation has no persistent state to open.
      this.db = new DatabaseSync(":memory:");
    } else {
      fs.mkdirSync(dir, { recursive: true });
      this.db = new DatabaseSync(file);
    }
    this.db.exec(
      `PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS items(id TEXT PRIMARY KEY,data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY,data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS alerts(id TEXT PRIMARY KEY,date TEXT NOT NULL,data TEXT NOT NULL,acked INTEGER NOT NULL DEFAULT 0); CREATE TABLE IF NOT EXISTS snapshots(repo TEXT,date TEXT,stars INTEGER,PRIMARY KEY(repo,date));`,
    );
    this.db.exec(`CREATE TABLE IF NOT EXISTS event_aliases(id TEXT PRIMARY KEY, representative TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS event_aliases_representative ON event_aliases(representative);`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS deliveries (
      date TEXT PRIMARY KEY, kind TEXT NOT NULL, message_id TEXT, card_key TEXT NOT NULL,
      layout_tier INTEGER, item_ids TEXT NOT NULL, sent_at TEXT NOT NULL, error TEXT
    );`);
  }
  getDelivery(date) {
    return deliveryRow(this.db.prepare(`SELECT ${deliveryColumns} FROM deliveries WHERE date=?`).get(date));
  }
  recordDelivery({ date, kind, messageId = null, cardKey, layoutTier = null, itemIds, sentAt, error = null }) {
    this.db.prepare("INSERT OR REPLACE INTO deliveries VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(date, kind, messageId, cardKey, layoutTier, JSON.stringify(itemIds), sentAt, error);
  }
  lastDelivery() {
    return deliveryRow(this.db.prepare(`SELECT ${deliveryColumns} FROM deliveries ORDER BY sent_at DESC, date DESC LIMIT 1`).get());
  }
  get(k, fallback = null) {
    const r = this.db.prepare("SELECT data FROM kv WHERE key=?").get(k);
    return r ? JSON.parse(r.data) : fallback;
  }
  set(k, v) {
    this.db
      .prepare("INSERT OR REPLACE INTO kv VALUES(?,?)")
      .run(k, JSON.stringify(v));
  }
  delete(k) {
    this.db.prepare("DELETE FROM kv WHERE key=?").run(k);
  }
  items() {
    return this.db
      .prepare("SELECT data FROM items")
      .all()
      .map((x) => JSON.parse(x.data));
  }
  eventAliases() {
    return new Map(this.db.prepare("SELECT id, representative FROM event_aliases")
      .all().map(({ id, representative }) => [id, representative]));
  }
  linkAliases(representative, items) {
    const set = this.db.prepare("INSERT OR REPLACE INTO event_aliases VALUES (?, ?)");
    for (const { id } of items) if (id !== representative) set.run(id, representative);
  }
  save(i) {
    this.db
      .prepare(
        `INSERT INTO items VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=
        CASE WHEN json_extract(items.data, '$.pushedAt') IS NOT NULL
        THEN json_patch(items.data, json_object(
          'sources', coalesce(json_extract(excluded.data, '$.sources'), json_extract(items.data, '$.sources')),
          'xPostEvidence', coalesce(json_extract(excluded.data, '$.xPostEvidence'), json_extract(items.data, '$.xPostEvidence')),
          'scoreMergedIds', coalesce(json_extract(excluded.data, '$.scoreMergedIds'), json_extract(items.data, '$.scoreMergedIds')),
          'scoreMergedItems', coalesce(json_extract(excluded.data, '$.scoreMergedItems'), json_extract(items.data, '$.scoreMergedItems'))
        )) ELSE excluded.data END`,
      )
      .run(i.id, JSON.stringify(publishedItem(i)));
  }
  addAlert(a, date) {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO alerts(id,date,data) SELECT ?,?,? WHERE ? != 'event' OR EXISTS(SELECT 1 FROM items WHERE id=? AND json_extract(data,'$.pushedAt') IS NULL)`,
      )
      .run(a.id, date, JSON.stringify(a), a.type, a.id);
  }
  close() {
    this.db.close();
  }
}
