import { homedir } from "node:os";
import { join as joinPath } from "node:path";
import fs from "node:fs";
export const root = new URL("../", import.meta.url);
export const config = JSON.parse(
  fs.readFileSync(new URL("config/settings.json", root), "utf8"),
);
config.credentialsDir ??= joinPath(homedir(), ".agent-secrets");
if (process.env.NEWS_HOME_TIMEZONE) config.timezone = process.env.NEWS_HOME_TIMEZONE;
export const sources = JSON.parse(
  fs.readFileSync(new URL("config/sources.json", root), "utf8"),
);
// 停用的信源（"enabled": false）不再采集、不计入「信源 N/M 正常」；定义仍保留，
// 已入库条目的发布判定、归属和判重照旧用它。
export const activeSources = sources.filter((s) => s.enabled !== false);
export const buildersAccounts = JSON.parse(
  fs.readFileSync(new URL("config/x-builders-accounts.json", root), "utf8"),
);
export function dateAt(now, timezone = config.timezone) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(now));
}
