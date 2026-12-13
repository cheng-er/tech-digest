#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const commandFlags = new Map([
  ["run", ["--dry-run", "--date", "--force", "--no-collect"]],
  ["preview", ["--out", "--date", "--no-collect", "--prepare"]],
  ["collect", ["--public-only"]],
  ["digest", ["--date", "--prepare"]],
  ["sources", []], ["status", []], ["ack", []], ["alerts", []],
]);
const legacyCommands = ["collect", "digest", "sources", "alerts", "ack"];
const valueFlags = new Set(["--state-dir", "--date", "--out"]);
const names = {
  "--state-dir": "stateDir", "--date": "date", "--out": "out", "--json": "json",
  "--dry-run": "dryRun", "--force": "force", "--no-collect": "noCollect",
  "--prepare": "prepare", "--public-only": "publicOnly",
};

function parseArgs(args, legacy) {
  const options = {}, positionals = [], seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    if (!Object.hasOwn(names, arg) || seen.has(arg)) throw Error("Unexpected arguments");
    seen.add(arg);
    const value = valueFlags.has(arg) ? args[++i] : true;
    if (typeof value !== "boolean" && (!value?.trim() || value.startsWith("--"))) {
      throw Error(arg === "--date" ? "Invalid date" : "Missing argument value");
    }
    options[names[arg]] = value;
  }
  const [command, id] = positionals;
  if (!commandFlags.has(command) || (legacy ? !legacyCommands.includes(command) : command === "alerts")) {
    throw Error(legacy
      ? "Usage: news collect | digest | sources | alerts | ack <id>"
      : "Usage: tech-digest run | preview --out <dir> | collect | digest | sources | status | ack <id>");
  }
  const flags = ["--state-dir", "--json", ...commandFlags.get(command)];
  if (positionals.length !== (command === "ack" ? 2 : 1) || [...seen].some((arg) => !flags.includes(arg))) {
    throw Error("Unexpected arguments");
  }
  if (command === "preview" && !options.out) throw Error("Preview requires --out");
  return { command, id, options };
}

async function execute(command, id, options, legacy) {
  const { loadLocalConfig } = await import("../src/local-config.mjs");
  const { config, dateAt } = await import("../src/config.mjs");
  const { Store } = await import("../src/store.mjs");
  const { alerts, ack, quotaStatus, sourceStatus } = await import("../src/pipeline.mjs");
  const { eventGroupStatus } = await import("../src/event-groups.mjs");
  const local = loadLocalConfig({ overrides: { stateDir: options.stateDir } });
  if (legacy && process.env.NEWS_HOME_TIMEZONE) local.timeZone = config.timezone;
  const cfg = { ...config, timezone: local.timeZone };
  const now = new Date().toISOString();

  if (["run", "preview", "status", "digest", "collect"].includes(command)) {
    const { runEveningDigest, writeEveningPreview, eveningStatus, readEveningDigest, collectEveningSources } =
      await import("../src/runner.mjs");
    const entry = {
      run: runEveningDigest, preview: writeEveningPreview, status: eveningStatus,
      digest: readEveningDigest, collect: collectEveningSources,
    };
    return entry[command]({ ...options, localConfig: local });
  }
  if (command === "ack") {
    const store = new Store(local.stateDir);
    try { return ack(store, id, now); }
    finally { store.close(); }
  }
  return Store.read(local.stateDir, (store) => {
    if (command === "alerts") return alerts(store, cfg, now);
    const eventGroups = eventGroupStatus(store, dateAt(now, local.timeZone));
    return {
      schemaVersion: 1,
      sources: sourceStatus(store),
      llm: store.get("llm-last"),
      quota: quotaStatus(store, now, cfg),
      ...(eventGroups ? { eventGroups } : {}),
    };
  });
}

export async function main(args, { legacy = false } = {}) {
  try {
    if (Number(process.versions.node.split(".")[0]) !== 24) throw Error("Node 24 required");
    const { command, id, options } = parseArgs(args, legacy);
    const output = await execute(command, id, options, legacy);
    process.stdout.write(JSON.stringify(output, null, 2) + "\n");
    if (output.ok === false) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(JSON.stringify({ error: error.message }) + "\n");
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  await main(process.argv.slice(2));
}
