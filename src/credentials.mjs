import fs from "node:fs";
import path from "node:path";
import { config } from "./config.mjs";
export function credentials({ read = true, dir = config.credentialsDir, backend = config.llm.backend } = {}) {
  const result = {};
  for (const [kind, file, field] of [
    ["gemini", "gemini-api.json", "apiKey"],
    ["github", "github-readonly.json", "token"],
  ]) {
    if (kind === "gemini" && backend !== "gemini-api") continue;
    const p = path.join(dir, file);
    result[kind + "Exists"] = fs.existsSync(p);
    if (read && result[kind + "Exists"]) {
      let x;
      try {
        x = JSON.parse(fs.readFileSync(p, "utf8"));
      } catch {
        throw Error(`Invalid ${kind} credential file`);
      }
      if (!x || typeof x[field] !== "string" || !x[field].trim())
        throw Error(`Invalid ${kind} credential schema`);
      result[kind] = x[field];
    }
  }
  return result;
}
