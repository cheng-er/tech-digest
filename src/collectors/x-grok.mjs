import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, execFile } from "node:child_process";
import { root } from "../config.mjs";
import { request } from "../http.mjs";
import { formatFxPost } from "../x-body.mjs";
import { activeBuilders, isAllowedBuilderPost } from "../x-builders-accounts.mjs";
export function extractArray(text) {
  if (typeof text !== "string") throw Error("Grok missing text");
  const arrays = [];
  const looksLikePosts = (fragment) => {
    // Walk complete first-level JSON values before the first object. JSON.parse
    // accepts all numeric forms and keeps nested arrays out of the outer scan.
    let i = 1;
    while (i < fragment.length) {
      while (/\s/.test(fragment[i] ?? "") && i < fragment.length) i++;
      if (fragment[i] === "{") return true;
      const start = i;
      let depth = 0, quoted = false, escape = false;
      for (; i < fragment.length; i++) {
        const c = fragment[i];
        if (quoted) {
          if (escape) escape = false;
          else if (c === "\\") escape = true;
          else if (c === '"') quoted = false;
        } else if (c === '"') quoted = true;
        else if ((c === "," || c === "]") && depth === 0) break;
        else if (c === "[" || c === "{") depth++;
        else if (c === "]" || c === "}") depth--;
      }
      try { JSON.parse(fragment.slice(start, i)); } catch { return false; }
      if (fragment[i] !== ",") return false;
      i++;
    }
    return false;
  };
  for (let start = 0; start < text.length; start++) {
    if (text[start] !== "[") continue;
    let depth = 0,
      quoted = false,
      escape = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (escape) escape = false;
        else if (c === "\\") escape = true;
        else if (c === '"') quoted = false;
        continue;
      }
      if (c === '"') {
        quoted = true;
        continue;
      }
      if (c === "[") depth++;
      if (c === "]" && --depth === 0) {
        try {
          const a = JSON.parse(text.slice(start, i + 1));
          if (Array.isArray(a)) {
            if (!/TOOLS\s*:\s*$/i.test(text.slice(0, start))) arrays.push(a);
            start = i;
          }
        } catch {
          if (looksLikePosts(text.slice(start, i + 1)))
            throw Error("Grok 帖子数组不完整或JSON无效");
        }
        break;
      }
    }
    // A damaged outer candidate owns its nested arrays; never salvage notes:[].
    if (depth > 0 && looksLikePosts(text.slice(start)))
      throw Error("Grok 帖子数组不完整或JSON无效");
  }
  // Identify the envelope before validating entries; malformed post objects must
  // remain in the array so the caller counts each discarded discovery.
  const postArray = arrays.find((a) => a.some((x) =>
    x && typeof x === "object" &&
    ["url", "author", "posted_at", "likes"].some((k) => Object.hasOwn(x, k)),
  ));
  if (postArray) return postArray;
  const empty = arrays.find((a) => a.length === 0);
  if (empty) return empty;
  throw Error("Grok missing valid array");
}
const linkPattern = /^https:\/\/x\.com\/([A-Za-z0-9_]{1,15})\/status\/(\d+)$/;
export function validateCandidate(x) {
  if (!x || typeof x !== "object" || typeof x.url !== "string" || !linkPattern.test(x.url))
    return null;
  const m = x.url.match(linkPattern);
  if (
    typeof x.author !== "string" ||
    x.author.replace(/^@/, "").toLowerCase() !== m[1].toLowerCase() ||
    typeof x.posted_at !== "string" ||
    !Number.isFinite(Date.parse(x.posted_at))
  )
    return null;
  for (const field of ["likes", "reposts", "replies", "views"])
    if (
      !Object.hasOwn(x, field) ||
      (x[field] !== null && (!Number.isFinite(x[field]) || x[field] < 0))
    )
      return null;
  return { url: x.url, handle: m[1], id: m[2] };
}
function executable(p) {
  if (!p) return null;
  if (fs.existsSync(p)) return p;
  if (process.platform === "win32" && fs.existsSync(p + ".exe"))
    return p + ".exe";
  return null;
}
// Preserve native backend X search and the optional discovery gateways. A
// web_search-only whitelist hides X tools; a Read denial blocks search_tool.
// Remove local built-ins instead, without assuming X search requires MCP.
export const GROK_REMOVED_TOOLS = [
  "run_terminal_command", "read_file", "search_replace", "list_dir", "grep",
  "write", "kill_command_or_subagent", "get_command_or_subagent_output",
  "monitor", "todo_write", "workflow", "enter_plan_mode", "exit_plan_mode",
  "ask_user_question", "send_feedback", "web_search", "web_fetch", "image_gen", "image_edit",
  "image_to_video", "reference_to_video",
];
export const GROK_SAFETY_ARGS = [
  "--permission-mode", "dontAsk",
  "--disallowed-tools", GROK_REMOVED_TOOLS.join(","), "--allow", "Read",
  "--deny", "Bash", "--deny", "Edit", "--deny", "MCPTool", "--deny", "WebFetch",
];
export const GROK_ENV_KEYS = [
  "PATH", "USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA",
  "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP",
];
export function childEnvironment(parent = process.env) {
  const wanted = new Set(GROK_ENV_KEYS.map((k) => k.toUpperCase()));
  return Object.fromEntries(Object.entries(parent).filter(([k]) => wanted.has(k.toUpperCase())));
}
function exitError(code, stderr, stdout) {
  const line = stderr.split(/[\r\n\u2028\u2029]/, 1)[0]
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x1f\x7f]/g, " ").trim();
  // Only carry a recognized billing phrase across a redacted or truncated tail.
  const billing = line.match(/\b(?:subscription (?:has |is )?expired|expired subscription|(?:quota|credits?) (?:is |are |has been )?(?:exhausted|exceeded|depleted)|insufficient credits?|out of credits)\b|订阅(?:已)?过期|额度(?:已)?(?:用尽|耗尽)/i)?.[0];
  const safe = line
    .replace(/(?:authorization|bearer\s|cookie|\buser(?:name)?\s*=|(?:api[-_ ]?key|token|secret|password|credential)["']?\s*[:=]|https?:\/\/).*$/i, "[redacted]")
    .replace(/(?:[a-z]:[\\/]|\\\\|(?:^|[\s"'()[\]{}=])[~/]).*$/i, "[redacted]")
    .replace(/\b(?:sk-|xai-|gh[pousr]_|eyJ)[\w.\-]+|[A-Za-z0-9_\-]{32,}/g, "[redacted]");
  const prefix = code === null ? "Grok process failed" : `Grok process failed (exit ${code})`;
  let message = (prefix + " " + safe).trimEnd().slice(0, 200);
  if (billing && !message.includes(billing))
    message = message.slice(0, 200 - billing.length - 2) + ": " + billing;
  const error = Error(message);
  if (!billing && /not logged|log.?in|authenticat|unauthoriz|sign.?in/i.test(stdout + " " + stderr))
    error.code = "GROK_NOT_LOGGED_IN";
  return error;
}
async function launch(exe, args, cwd, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, {
      cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: childEnvironment(),
    });
    let stdout = "",
      stderr = "",
      timedOut = false,
      overflow = false;
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    function stop() {
      if (process.platform === "win32" && child.pid)
        execFile(
          "taskkill.exe",
          ["/PID", String(child.pid), "/T", "/F"],
          { windowsHide: true },
          () => {},
        );
      else child.kill("SIGKILL");
    }
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d.toString();
      if (Buffer.byteLength(stdout) > 16 * 1024 * 1024) {
        overflow = true;
        stop();
      }
    });
    child.stderr.on("data", (d) => {
      if (stderr.length < 8192) stderr += d.slice(0, 8192 - stderr.length);
    });
    child.on("error", () => {
      clearTimeout(timer);
      reject(Error("Grok unavailable"));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) return reject(Error("Grok timeout"));
      if (overflow) return reject(Error("Grok output too large"));
      if (code !== 0) return reject(exitError(code, stderr, stdout));
      resolve(stdout);
    });
  });
}
export function searchQueries(accounts, maxLength = 450, {
  sinceDate = "{{sinceDate}}", minFaves = "{{minFaves}}",
} = {}) {
  const queries = [];
  const query = (terms) => `(${terms.join(" OR ")}) since:${sinceDate} min_faves:${minFaves} -filter:replies`;
  let terms = [];
  for (const account of accounts) {
    const term = "from:" + account.handle;
    if (query([term]).length > maxLength) throw Error("Grok account exceeds query limit");
    if (terms.length && query([...terms, term]).length > maxLength) {
      queries.push(query(terms));
      terms = [];
    }
    terms.push(term);
  }
  if (terms.length) queries.push(query(terms));
  return queries.join("\n");
}

export function collectBuilders(s, ctx) {
  return collectTrack(s, ctx, "builders");
}

export function collectDiscover(s, ctx) {
  return collectTrack(s, ctx, "discover");
}

async function collectTrack(s, ctx, track) {
  const isBuilders = track === "builders";
  const grok = ctx.cfg.x?.grok;
  if (ctx.publicOnly || (process.env.TECH_DIGEST_PUBLIC_ONLY ?? process.env.NEWS_HOME_PUBLIC_ONLY) === "1") {
    ctx.status = "未配置";
    return [];
  }
  if (grok?.enabled === false || grok?.[track]?.enabled === false) {
    ctx.status = "已停用";
    return [];
  }
  if (!grok?.[track]) {
    ctx.status = "未配置";
    return [];
  }
  const cfg = { ...grok, ...grok[track] };
  const namespace = "grok-" + track;
  const key = namespace + "-runs:" + ctx.date;
  const itemsKey = namespace + "-items:" + ctx.date;
  const runs = ctx.store.get(key, 0);
  const cached = ctx.store.get(itemsKey, []);
  const reusable = isBuilders ? cached.filter((row) => isAllowedBuilderPost(row)) : cached;
  if (runs >= cfg.dailyLimit) {
    const last = ctx.store.get(namespace + "-run:" + ctx.date + ":" + runs);
    if (last) ctx.metrics = last;
    ctx.status = last?.status ?? "正常";
    ctx.reused = true;
    return reusable;
  }
  const exe = executable(cfg.executable);
  if (!exe) {
    ctx.status = "未配置";
    return [];
  }
  const referenceTime = Date.parse(ctx.now);
  if (!Number.isFinite(referenceTime)) throw Error("Grok invalid reference time");
  if (cfg.beforeTime || cfg.afterTime) {
    const time = new Intl.DateTimeFormat("en-GB", {
      timeZone: ctx.cfg.timezone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(new Date(referenceTime));
    if ((cfg.beforeTime && time >= cfg.beforeTime) || (cfg.afterTime && time < cfg.afterTime)) {
      ctx.status = "等待窗口";
      return reusable;
    }
  }
  const windowMs = (cfg.discoveryWindowHours ?? 48) * 3600000;
  const maxPosts = cfg.maxPosts ?? 20;
  const minFaves = cfg.minFaves ?? 30;
  const sinceDate = new Date(referenceTime - windowMs).toISOString().slice(0, 10);
  const template = fs.readFileSync(fileURLToPath(new URL(cfg.promptFile, root)), "utf8");
  let promptText = template
    .replaceAll("{{sinceDate}}", sinceDate)
    .replaceAll("{{minFaves}}", String(minFaves))
    .replaceAll("{{maxPosts}}", String(maxPosts));
  if (isBuilders) {
    promptText = promptText.replace("{{queries}}", searchQueries(
      activeBuilders, grok.queryMaxLength, { sinceDate, minFaves },
    ));
  }
  const work = fs.mkdtempSync(path.join(ctx.store.dir, namespace + "-"));
  const prompt = path.join(work, "prompt.txt");
  fs.writeFileSync(prompt, promptText);
  ctx.store.set(key, runs + 1);
  const started = Date.now();
  const metrics = {
    at: new Date().toISOString(),
    durationMs: 0,
    totalCostUsd: null,
    discovered: 0,
    accepted: 0,
    dropped: 0,
    status: "失败",
  };
  ctx.metrics = metrics;
  try {
    const raw = await (ctx.grokRunner ?? launch)(
      exe,
      [...cfg.args, ...GROK_SAFETY_ARGS, "--prompt-file", prompt],
      work,
      cfg.timeoutMs,
    );
    fs.writeFileSync(path.join(work, "output.json"), raw);
    const outer = JSON.parse(raw);
    metrics.totalCostUsd = Number.isFinite(outer.total_cost_usd)
      ? outer.total_cost_usd
      : null;
    if (outer.error || outer.is_error) throw exitError(null, String(outer.text ?? outer.error), "");
    const entries = extractArray(outer.text);
    metrics.discovered = entries.length;
    const remainingMs = cfg.timeoutMs - (Date.now() - started);
    if (remainingMs <= 0) throw Error("Grok timeout");
    const deadline = AbortSignal.timeout(remainingMs);
    const result = [];
    const seen = new Set();
    const fxRequests = ctx.fxRequests ?? new Map();
    for (const entry of entries.slice(0, maxPosts)) {
      if (deadline.aborted) break;
      const candidate = validateCandidate(entry);
      if (!candidate || seen.has(candidate.id)) continue;
      const fxKey = candidate.handle.toLowerCase() + "/" + candidate.id;
      let attempt = fxRequests.get(fxKey);
      if (!attempt) {
        attempt = request(`${cfg.fxEndpoint}/${candidate.handle}/status/${candidate.id}`, {
          fetcher: ctx.fetcher,
          signal: deadline,
        }).then((raw) => ({ data: JSON.parse(raw), fetchedAt: new Date().toISOString() }));
        fxRequests.set(fxKey, attempt);
      }
      let verified;
      try {
        verified = await attempt;
      } catch {
        // A failed request from one track must not block verification by the other.
        if (fxRequests.get(fxKey) === attempt) fxRequests.delete(fxKey);
        continue;
      }
      const { data, fetchedAt } = verified;
      const tweet = data?.tweet;
      const handle = tweet?.author?.screen_name;
      const id = tweet?.id;
      if ((typeof id !== "string" && typeof id !== "number") || data?.code !== 200 || String(id) !== candidate.id ||
          typeof handle !== "string" || handle.toLowerCase() !== candidate.handle.toLowerCase()) continue;
      if (tweet.url) {
        const match = typeof tweet.url === "string" && tweet.url.match(linkPattern);
        if (!match || match[2] !== candidate.id || match[1].toLowerCase() !== handle.toLowerCase()) continue;
      }
      if (["likes", "retweets", "replies"].some((field) => !Number.isFinite(tweet[field]) || tweet[field] < 0)) continue;
      if (tweet.replying_to || tweet.replying_to_status || (isBuilders && tweet.reposted_by)) continue;
      const publishedAt = Number.isFinite(tweet.created_timestamp)
        ? tweet.created_timestamp * 1000
        : typeof tweet.created_at === "string" ? Date.parse(tweet.created_at) : NaN;
      const age = referenceTime - publishedAt;
      if (!Number.isFinite(age) || age < 0 || age > windowMs) continue;
      const body = formatFxPost(tweet);
      if (!body || (isBuilders && !isAllowedBuilderPost({ author: handle, ...body }, tweet.text))) continue;
      fs.writeFileSync(
        path.join(work, "fx-" + candidate.id + ".json"),
        JSON.stringify({ fetchedAt, data }, null, 2),
      );
      seen.add(candidate.id);
      result.push({
        source: s.id,
        direction: s.direction,
        official: false,
        ...body,
        url: `https://x.com/${handle}/status/${candidate.id}`,
        heat: {
          likes: tweet.likes,
          reposts: tweet.retweets,
          replies: tweet.replies,
          views: Number.isFinite(tweet.views) ? tweet.views : null,
        },
        publishedAt: new Date(publishedAt).toISOString(),
        author: handle,
        metricsFetchedAt: fetchedAt,
      });
    }
    if (deadline.aborted || Date.now() - started >= cfg.timeoutMs) throw Error("Grok timeout");
    metrics.accepted = result.length;
    metrics.dropped = entries.length - result.length;
    metrics.status = "正常";
    ctx.status = "正常";
    ctx.store.set(itemsKey, result);
    return result;
  } catch (error) {
    if (error.code === "GROK_NOT_LOGGED_IN" || error.message === "Grok unavailable") {
      if (error.code === "GROK_NOT_LOGGED_IN") metrics.error = error.message;
      ctx.status = "未配置";
      metrics.status = "未配置";
      return [];
    }
    ctx.status = "失败";
    metrics.error = /^Grok /.test(error.message) ? error.message : "Grok invalid JSON";
    throw Error(metrics.error);
  } finally {
    metrics.durationMs = Date.now() - started;
    ctx.store.set(namespace + "-run:" + ctx.date + ":" + (runs + 1), metrics);
  }
}
