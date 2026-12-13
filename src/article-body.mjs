import dns from "node:dns/promises";
import { addAbortListener } from "node:events";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { load } from "cheerio";
import { requestResponse } from "./http.mjs";
import { normalizeUrl, sameEvent, xPostId } from "./normalize.mjs";
import { collectedItem } from "./attribution.mjs";
import { sameScoringEvent } from "./score-dedupe.mjs";

const cacheKey = "article-body-cache";
const hour = 3600000;
const MAX_REDIRECTS = 5;
const X_SOURCES = new Set(["x-grok-builders", "x-grok-discover", "x-builders"]);
const TARGET_SOURCES = new Set([
  "hn",
  "show-hn",
  "lobsters-ai",
  "mario-zechner",
  "github-trending",
  "github-new",
  "github-established",
  ...X_SOURCES,
]);
const HN_SOURCES = new Set(["hn", "show-hn"]);
const GITHUB_SOURCES = new Set([
  "github-trending",
  "github-new",
  "github-established",
]);
const EXEMPT_HOSTS = new Set([
  "hacker-news.firebaseio.com",
  "api.github.com",
]);
const GITHUB_RESERVED_OWNERS = new Set([
  "about",
  "advisories",
  "apps",
  "collections",
  "contact",
  "customer-stories",
  "enterprise",
  "events",
  "explore",
  "features",
  "issues",
  "login",
  "marketplace",
  "new",
  "notifications",
  "orgs",
  "organizations",
  "pricing",
  "pulls",
  "search",
  "security",
  "settings",
  "signup",
  "site",
  "sponsors",
  "topics",
  "trending",
  "users",
]);
const BOILERPLATE_ATTR = /(?:^|[-_\s])(?:cookie|cookies|cookie-banner|cookie-notice|cookie-consent|consent|gdpr|onetrust|cybot|didomi|quantcast|privacy-banner|subscribe|subscription|newsletter|signup|sign-up|paywall|modal|popup|popover|overlay|promo|advert|advertisement|ad-slot|adsense|sidebar|sidenav|navbar|topbar|masthead|breadcrumb|breadcrumbs|share-bar|share-buttons|social-share|social-links|related-posts|related-articles|recommended-posts|comment-list|comment-form|comment-section|comments-section|disqus|site-footer|site-header|site-nav|toc|table-of-contents|skip-link)(?:$|[-_\s])/i;
const COOKIE_PARAGRAPH = /\b(?:we use cookies|this (?:site|website) uses cookies|uses cookies to|accept all cookies|cookie (?:policy|preferences|settings|notice)|manage consent|privacy preferences|we value your privacy|by continuing to (?:use|browse) this site)\b/i;
const PROMPT_PARAGRAPH = /\b(?:subscribe to (?:our|the) newsletter|enter your email|sign up for (?:free|our)|already have an account|create a free account|sign in to continue|skip to (?:main )?content|enable javascript|please enable cookies|get the latest posts delivered|join \d[\d,]*\+?\s+(?:readers|subscribers))\b/i;
const SHORT_NAV_LINE = /^(?:home|about|blog|contact|login|log in|sign in|sign up|subscribe|menu|search|share|tweet|copy link|back to top|read more|continue reading|next|previous|tags|categories|table of contents|advertisement|sponsored)$/i;
const HTML_CONTENT_TYPE = /^(?:text\/html|application\/xhtml\+xml)\b/i;
const BINARY_CONTENT_TYPE = /^(?:image\/|video\/|audio\/|font\/|application\/(?:pdf|zip|gzip|octet-stream|x-tar|x-7z|msword|vnd\.ms-|vnd\.openxmlformats))/i;
const NON_HTML_PATH = /\.(?:pdf|png|jpe?g|gif|webp|svg|ico|mp4|mov|webm|avi|mkv|mp3|wav|ogg|zip|tar|gz|tgz|bz2|xz|7z|rar|dmg|exe|apk|whl|iso)$/i;
const X_TEXT_LINK = /https?:\/\/[^\s<>"“”‘’，。；！？、]+/gi;
const BLOCK_SELECTOR = "h1, h2, h3, h4, p, li, blockquote, pre";
const README_BLOCK_TAG = /<\/?(?:p|div|h[1-6]|br|li|tr|blockquote|section|article|main|header|footer|aside|details|summary|hr)\b[^>]*>/gi;
const ANY_HTML_TAG = /<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s[^<>]*)?\/?>/g;

const NON_PUBLIC_IPV4 = new net.BlockList();
for (const [network, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
]) NON_PUBLIC_IPV4.addSubnet(network, bits, "ipv4");
const FAKE_IP_RANGE = new net.BlockList();
FAKE_IP_RANGE.addSubnet("198.18.0.0", 15, "ipv4");
const NON_PUBLIC_IPV6 = new net.BlockList();
for (const [network, bits] of [
  ["::ffff:0:0", 96], ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3ffe::", 16], ["3fff::", 20],
]) NON_PUBLIC_IPV6.addSubnet(network, bits, "ipv6");
const GLOBAL_IPV6 = new net.BlockList();
GLOBAL_IPV6.addSubnet("2000::", 3, "ipv6");

class BudgetDeferredError extends Error {}

const asText = (value) => (typeof value === "string" ? value : "");

function safeSlice(str, maxUnits) {
  const text = asText(str);
  if (maxUnits <= 0) return "";
  if (text.length <= maxUnits) {
    return typeof text.isWellFormed === "function" && !text.isWellFormed()
      ? text.toWellFormed()
      : text;
  }
  let end = maxUnits;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end--;
  const sliced = text.slice(0, end);
  return typeof sliced.isWellFormed === "function" && !sliced.isWellFormed()
    ? sliced.toWellFormed()
    : sliced;
}

export function isSafeArticleUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (!["http:", "https:"].includes(u.protocol)) return false;
  const host = u.hostname.toLowerCase().replace(/\.+$/, "");
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (!bare) return false;
  if (net.isIP(bare) !== 0) return false;
  if (bare === "localhost" || bare.endsWith(".localhost")) return false;
  if (!bare.includes(".")) return false;
  if (/\.(?:local|internal|lan|home|home\.arpa|arpa|intranet|corp|localdomain)$/i.test(bare)) return false;
  return true;
}

export function isPublicIpAddress(address, family, { allowFakeIpRange = false } = {}) {
  if (typeof address !== "string" || address.includes("%")) return false;
  const version = net.isIP(address);
  if (!version || (family != null && version !== family)) return false;
  if (version === 4) {
    return !NON_PUBLIC_IPV4.check(address, "ipv4") &&
      (allowFakeIpRange === true || !FAKE_IP_RANGE.check(address, "ipv4"));
  }
  return GLOBAL_IPV6.check(address, "ipv6") && !NON_PUBLIC_IPV6.check(address, "ipv6");
}

async function resolvePublicAddresses(hostname, lookup, signal, allowFakeIpRange) {
  signal.throwIfAborted();
  let abortListener;
  const aborted = new Promise((_, reject) => {
    abortListener = addAbortListener(signal, () => reject(signal.reason));
  });
  let records;
  try {
    records = await Promise.race([lookup(hostname, { all: true }), aborted]);
  } finally {
    abortListener[Symbol.dispose]();
  }
  if (!Array.isArray(records) || !records.length) throw Error("Missing article DNS addresses");
  const addresses = [];
  for (const record of records) {
    const { address, family } = record ?? {};
    if (!isPublicIpAddress(address, family, { allowFakeIpRange })) throw Error("Unsafe article DNS address");
    addresses.push({ address, family: family ?? net.isIP(address) });
  }
  return addresses;
}

function requestPinnedArticle(url, addresses, { headers, signal }) {
  const transport = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const request = transport.request(url, {
      agent: false,
      headers: { ...headers, "Accept-Encoding": "identity" },
      rejectUnauthorized: true,
      signal,
      // The URL supplies Host and TLS identity. The socket sees only validated addresses.
      lookup(_hostname, options, callback) {
        if (options.all) callback(null, addresses);
        else callback(null, addresses[0].address, addresses[0].family);
      },
    }, (response) => {
      const status = response.statusCode;
      const ok = status >= 200 && status < 300;
      const readable = status >= 200 && status < 400;
      if (!readable) response.destroy();
      resolve({
        status,
        ok,
        headers: { get: (name) => response.headers[String(name).toLowerCase()] },
        body: readable ? Readable.toWeb(response, { strategy: { highWaterMark: 0 } }) : undefined,
      });
    });
    request.once("error", reject);
    request.end();
  });
}

export function githubRepoFromUrl(raw) {
  const normalized = normalizeUrl(raw);
  if (!normalized) return null;
  const u = new URL(normalized);
  if (u.hostname !== "github.com") return null;
  const parts = u.pathname.split("/").filter(Boolean);
  if (parts.length !== 2) return null;
  const owner = parts[0];
  const repo = parts[1].replace(/\.git$/i, "");
  if (!owner || !repo || GITHUB_RESERVED_OWNERS.has(owner.toLowerCase())) return null;
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) return null;
  return `${owner}/${repo}`;
}

function isHnSelfUrl(raw) {
  const normalized = normalizeUrl(raw);
  if (!normalized) return false;
  const u = new URL(normalized);
  return u.hostname === "news.ycombinator.com" && u.pathname === "/item";
}

function hnIdFor(row) {
  if (/^\d+$/.test(String(row.hnId ?? ""))) return String(row.hnId);
  const normalized = normalizeUrl(row.url);
  if (!normalized) return null;
  const u = new URL(normalized);
  if (u.hostname === "news.ycombinator.com" && u.pathname === "/item") {
    const id = u.searchParams.get("id");
    if (/^\d+$/.test(id ?? "")) return id;
  }
  return null;
}

function decodeHtmlEntities(text) {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'");
}

function cleanReadmeProse(segment) {
  const inlineCode = [];
  let text = segment.replace(/`[^`\n]+`/g, (match) => {
    const token = `\uE000CODE_${inlineCode.length}\uE001`;
    inlineCode.push(match);
    return token;
  });
  text = text.replace(/<!--[\s\S]*?-->/g, "");
  text = text.replace(/<(script|style|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
  text = text.replace(/<picture\b[^>]*>[\s\S]*?<\/picture>/gi, "");
  text = text.replace(/<img\b[^>]*>/gi, "");
  text = text.replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, "");
  text = text.replace(/\[!\[[^\]]*\]\[[^\]]*\]\]\[[^\]]*\]/g, "");
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, "");
  text = text.replace(/!\[[^\]]*\]\[[^\]]*\]/g, "");
  text = text.replace(/^[ \t]*\[[^\]]+\]:[ \t]*https?:\/\/\S+.*$/gm, "");
  text = text.replace(/\[([^\]]*)\]\((?:https?:\/\/|#|\/|\.\.?\/)[^)]*\)/g, "$1");
  text = text.replace(README_BLOCK_TAG, "\n");
  text = text.replace(ANY_HTML_TAG, "");
  text = decodeHtmlEntities(text);
  text = text.replace(/\uE000CODE_(\d+)\uE001/g, (_, idx) => inlineCode[Number(idx)] ?? "");

  const lines = text.split("\n").map((line) => line.replace(/[ \t]+$/g, ""));
  const cleaned = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (cleaned.length && cleaned[cleaned.length - 1] !== "") cleaned.push("");
      continue;
    }
    if (/^[-*_]{3,}$/.test(trimmed) || /^[|•·/\-\s]+$/.test(trimmed)) continue;
    cleaned.push(line.replace(/^[ \t]+/, (m) => (m.length > 4 ? "    " : m)));
  }
  return cleaned;
}

export function cleanReadme(raw) {
  const lines = asText(raw).replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let proseBuf = [];
  let fenceChar = null;
  let fenceLen = 0;

  const flushProse = () => {
    if (!proseBuf.length) return;
    const cleaned = cleanReadmeProse(proseBuf.join("\n"));
    for (const line of cleaned) {
      if (line === "" && (!out.length || out[out.length - 1] === "")) continue;
      out.push(line);
    }
    proseBuf = [];
  };

  for (const line of lines) {
    const fenceMatch = line.match(/^[ \t]{0,3}(`{3,}|~{3,})/);
    if (!fenceChar) {
      if (fenceMatch) {
        flushProse();
        fenceChar = fenceMatch[1][0];
        fenceLen = fenceMatch[1].length;
        if (out.length && out[out.length - 1] !== "") out.push("");
        out.push(line);
      } else {
        proseBuf.push(line);
      }
    } else {
      out.push(line);
      const closeMatch = line.match(new RegExp(`^[ \\t]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`));
      if (closeMatch) {
        fenceChar = null;
        fenceLen = 0;
        out.push("");
      }
    }
  }
  flushProse();
  while (out.length && out[out.length - 1] === "") out.pop();
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function isBoilerplateParagraph(text) {
  if (!text) return true;
  if (text.length < 40 && SHORT_NAV_LINE.test(text)) return true;
  if (text.length < 500 && COOKIE_PARAGRAPH.test(text)) return true;
  if (text.length < 260 && PROMPT_PARAGRAPH.test(text)) return true;
  return false;
}

function linkDensity($, el) {
  const total = $(el).text().replace(/\s+/g, " ").trim().length;
  if (!total) return 1;
  let linkLen = 0;
  $(el).find("a").each((_, a) => {
    linkLen += $(a).text().replace(/\s+/g, " ").trim().length;
  });
  return linkLen / total;
}

function extractParagraphs($, container) {
  const paragraphs = [];
  const seen = new Set();
  const blocks = $(container).find(BLOCK_SELECTOR).toArray();
  for (const node of blocks) {
    const tag = node.tagName?.toLowerCase();
    if (tag !== "pre" && $(node).find(BLOCK_SELECTOR).length > 0) continue;
    const raw = $(node).text();
    const text = tag === "pre"
      ? raw.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim()
      : raw.replace(/\s+/g, " ").trim();
    if (!text || isBoilerplateParagraph(text)) continue;
    if (paragraphs.length && paragraphs[paragraphs.length - 1] === text) continue;
    if (text.length < 120 && seen.has(text)) continue;
    seen.add(text);
    paragraphs.push(text);
  }
  let joined = paragraphs.join("\n\n").trim();
  if (joined.length < 150) {
    const clone = $(container).clone();
    clone.find("br").replaceWith("\n");
    const lines = clone.text().replace(/\r\n?/g, "\n").split(/\n+/)
      .map((line) => line.replace(/[ \t]+/g, " ").trim())
      .filter((line) => line && !isBoilerplateParagraph(line));
    const fallback = lines.join("\n\n").trim();
    if (fallback.length > joined.length) joined = fallback;
  }
  return joined;
}

export function extractArticleText(html) {
  const source = asText(html);
  if (!source.trim()) return "";
  const $ = load(source);

  // Common sanitization runs BEFORE any semantic branch (including arXiv).
  $(
    "script, style, noscript, template, svg, canvas, iframe, object, embed, audio, video, " +
    "nav, header, footer, aside, form, button, input, select, textarea, dialog, menu, " +
    '[role="navigation"], [role="banner"], [role="contentinfo"], [role="complementary"], ' +
    '[role="search"], [role="dialog"], [role="alertdialog"], [aria-hidden="true"], [hidden]'
  ).remove();

  // Remove inline-hidden elements and boilerplate banners/modals/sidebars safely.
  $("*").each((_, el) => {
    const tag = el.tagName?.toLowerCase();
    if (!tag || tag === "html" || tag === "body" || tag === "main" || tag === "article") return;
    const style = $(el).attr("style") ?? "";
    if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test(style)) {
      $(el).remove();
      return;
    }
    const idAndClass = `${$(el).attr("id") ?? ""} ${$(el).attr("class") ?? ""}`.trim();
    if (idAndClass && BOILERPLATE_ATTR.test(idAndClass) && !$(el).find("article, main").length) {
      $(el).remove();
    }
  });

  // arXiv abstract pages have a semantic blockquote.abstract (now already sanitized).
  const arxivAbstract = $("blockquote.abstract").first();
  if (arxivAbstract.length) {
    arxivAbstract.find(".descriptor").remove();
    const text = arxivAbstract.text().replace(/\s+/g, " ").replace(/^Abstract:\s*/i, "").trim();
    if (text.length >= 60) return text;
  }

  const scoreCandidate = (el) => {
    const text = extractParagraphs($, el);
    if (!text) return { text: "", score: 0 };
    const density = linkDensity($, el);
    if (density > 0.6 && text.length < 600) return { text: "", score: 0 };
    const score = text.length * Math.max(0.1, 1 - density);
    return { text, score };
  };

  // Priority 1: <article>
  let best = { text: "", score: 0 };
  $("article").each((_, el) => {
    const candidate = scoreCandidate(el);
    if (candidate.score > best.score) best = candidate;
  });
  if (best.text.length >= 200) return best.text;

  // Priority 2: <main> / semantic content containers
  const semanticSelectors =
    'main, [role="main"], .available-content, .post-content, .entry-content, ' +
    ".article-content, .article-body, .markdown-body, .prose, #article-body, #main-content, #content";
  $(semanticSelectors).each((_, el) => {
    const candidate = scoreCandidate(el);
    if (candidate.score > best.score) best = candidate;
  });
  if (best.text.length >= 200) return best.text;

  // Priority 3: Paragraph-densest block among div/section/td
  let dense = { text: "", score: 0 };
  $("div, section, td").each((_, el) => {
    const pCount = $(el).children("p").length;
    const allP = $(el).find("p").length;
    if (allP === 0) return;
    const text = extractParagraphs($, el);
    if (text.length < 100) return;
    const density = linkDensity($, el);
    if (density > 0.5) return;
    const directBonus = pCount > 0 ? 1.15 : 1;
    const score = text.length * (1 - density) * directBonus;
    if (score > dense.score) dense = { text, score };
  });
  if (dense.text.length >= 150) return dense.text;

  // Fallback: body
  const body = $("body");
  const fallback = extractParagraphs($, body.length ? body : $.root());
  return fallback.length >= 40 ? fallback : "";
}

function cleanHnComment(html, maxChars) {
  const raw = asText(html);
  if (!raw.trim()) return "";
  const $ = load(raw);
  $("br").replaceWith("\n");
  $("p").each((_, p) => {
    $(p).prepend("\n");
  });
  const text = $.text().replace(/\s+/g, " ").trim();
  if (!text) return "";
  return safeSlice(text, maxChars).trimEnd();
}

function decodeBytes(bytes, contentType) {
  const match = /charset\s*=\s*["']?([^"';\s]+)/i.exec(contentType ?? "");
  if (match) {
    try {
      return new TextDecoder(match[1], { fatal: false }).decode(bytes);
    } catch {
      // Fallback to utf-8 below.
    }
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

async function readLimitedText(response, maxBytes) {
  const lengthHeader = response.headers?.get?.("content-length");
  if (lengthHeader != null && Number.isFinite(Number(lengthHeader)) && Number(lengthHeader) > maxBytes) {
    await response.body?.cancel?.();
    throw Error("Response too large");
  }
  if (!response.body?.getReader) {
    const buf = await response.arrayBuffer();
    if (buf.byteLength > maxBytes) throw Error("Response too large");
    return decodeBytes(new Uint8Array(buf), response.headers?.get?.("content-type"));
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw Error("Response too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock?.();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return decodeBytes(merged, response.headers?.get?.("content-type"));
}

function assembleContent(original, articleText, comments, maxContentChars, commentMaxChars = 300) {
  const base = asText(original).trim();
  const excerpt = asText(articleText).trim();
  const commentList = (Array.isArray(comments) ? comments : [])
    .map((c) => safeSlice(asText(c).trim(), commentMaxChars).trim())
    .filter(Boolean);

  if (maxContentChars <= 0 || base.length >= maxContentChars || (!excerpt && !commentList.length)) {
    return { content: asText(original), supplemented: false };
  }

  const formatComments = (k) => `高赞评论：\n${commentList.slice(0, k).map((c) => `- ${c}`).join("\n")}`;
  const sep = base ? "\n\n" : "";

  if (!excerpt) {
    for (let k = commentList.length; k >= 1; k--) {
      const block = formatComments(k);
      if (base.length + sep.length + block.length <= maxContentChars) {
        return { content: `${base}${sep}${block}`, supplemented: true };
      }
    }
    return { content: asText(original), supplemented: false };
  }

  const prefix = base ? `${base}\n\n原文摘录：\n` : "原文摘录：\n";
  if (!commentList.length) {
    const avail = maxContentChars - prefix.length;
    if (avail < 1) return { content: asText(original), supplemented: false };
    const trimmed = safeSlice(excerpt, avail).trimEnd();
    if (!trimmed) return { content: asText(original), supplemented: false };
    return { content: `${prefix}${trimmed}`, supplemented: true };
  }

  // Both excerpt and comments exist:
  // Priority: keep original untouched; truncate excerpt first; then drop comments from end keeping >= 1 complete comment.
  for (let k = commentList.length; k >= 1; k--) {
    const suffix = `\n\n${formatComments(k)}`;
    const avail = maxContentChars - prefix.length - suffix.length;
    if (avail >= 1) {
      const trimmed = safeSlice(excerpt, avail).trimEnd();
      if (trimmed) return { content: `${prefix}${trimmed}${suffix}`, supplemented: true };
    }
  }
  // Excerpt + 1 comment couldn't both fit: keep at least 1 complete comment alone if it fits.
  for (let k = commentList.length; k >= 1; k--) {
    const block = formatComments(k);
    if (base.length + sep.length + block.length <= maxContentChars) {
      return { content: `${base}${sep}${block}`, supplemented: true };
    }
  }
  // Not even 1 complete comment fits: fall back to excerpt alone if it fits.
  const availOnly = maxContentChars - prefix.length;
  if (availOnly >= 1) {
    const trimmed = safeSlice(excerpt, availOnly).trimEnd();
    if (trimmed) return { content: `${prefix}${trimmed}`, supplemented: true };
  }
  return { content: asText(original), supplemented: false };
}

export function hasSupplementedArticleBody(content) {
  const text = asText(content);
  return text.includes("\n\n原文摘录：\n") || text.includes("\n\n高赞评论：\n") ||
    text.startsWith("原文摘录：\n") || text.startsWith("高赞评论：\n");
}

function firstXExternalLink(row) {
  if (hasSupplementedArticleBody(row.content)) return null;
  // Fx appends quoted text and card metadata after the original post.
  const [post] = asText(row.content).split(/\n\n(?:引用(?: @[^：\n]+)?：|链接卡片：)\n/, 1);
  if ([...post.replace(X_TEXT_LINK, "").trim()].length >= 280) return null;

  const id = xPostId(row.url);
  const expanded = row.xPostEvidence?.find((entry) => entry.id === id)?.externalLinks ?? [];
  const direct = (post.match(X_TEXT_LINK) ?? []).map((link) => link.replace(/[.,;!?)}\]]+$/, ""));
  for (const link of [...expanded, ...direct]) {
    const url = normalizeUrl(link);
    if (url && !/(?:^|\.)(?:x\.com|twitter\.com|t\.co)$/.test(new URL(url).hostname.replace(/\.+$/, ""))) {
      return url;
    }
  }
  return null;
}

export function createArticleBodySupplement(ctx) {
  const settings = ctx.cfg?.articleBody;
  const allowFakeIpRange = settings?.allowFakeIpRange === true;
  const now = Date.parse(ctx.now ?? new Date().toISOString());
  const cacheHours = Number.isFinite(settings?.cacheHours) ? settings.cacheHours : 720;
  const retryHours = Number.isFinite(settings?.retryHours) ? settings.retryHours : 6;
  const maxContentChars = Number.isSafeInteger(settings?.maxContentChars) ? settings.maxContentChars : 4000;
  const timeoutMs = Number.isSafeInteger(settings?.timeoutMs) ? settings.timeoutMs : 15000;
  const maxBytes = Number.isSafeInteger(settings?.maxBytes) ? settings.maxBytes : 2 * 1024 * 1024;
  const parallel = Number.isSafeInteger(settings?.maxConcurrent) ? Math.max(1, settings.maxConcurrent) : 2;
  const commentsLimit = Number.isSafeInteger(settings?.hnCommentsLimit) ? settings.hnCommentsLimit : 5;
  const commentMaxChars = Number.isSafeInteger(settings?.hnCommentMaxChars) ? settings.hnCommentMaxChars : 300;
  const perHostMax = Number.isSafeInteger(settings?.perHostMaxRequests) ? settings.perHostMaxRequests : 20;
  const perHostIntervalMs = Number.isFinite(settings?.perHostMinIntervalMs) ? Math.max(0, settings.perHostMinIntervalMs) : 2000;

  const stored = settings?.enabled ? ctx.store.get(cacheKey, {}) : {};
  const cache = Object.fromEntries(
    Object.entries(stored).filter(([, entry]) => entry && entry.expiresAt > now),
  );
  let dirty = Object.keys(cache).length !== Object.keys(stored).length;
  let remaining = Number.isSafeInteger(settings?.maxRequests) ? settings.maxRequests : 60;

  const attempts = new Map();
  const hostCounts = new Map();
  const hostReadyAt = new Map();

  // Snapshot existing store items once for D4 protection (pushed / already-scored).
  const existing = settings?.enabled ? ctx.store.items().map(collectedItem) : [];
  const existingByUrl = new Map();
  for (const item of existing) {
    const key = normalizeUrl(item.url);
    if (!key) continue;
    const list = existingByUrl.get(key) ?? [];
    list.push(item);
    existingByUrl.set(key, list);
  }

  function matchingExisting(row, isX) {
    const key = normalizeUrl(row.url);
    const matches = new Set(key ? existingByUrl.get(key) ?? [] : []);
    const match = isX ? sameScoringEvent : sameEvent;
    for (const item of existing) {
      if (!matches.has(item) && match(item, row, ctx.cfg)) matches.add(item);
    }
    return [...matches];
  }

  function reserveBudget(targetUrl) {
    if (remaining <= 0) return false;
    const host = new URL(targetUrl).hostname.toLowerCase();
    if (!EXEMPT_HOSTS.has(host)) {
      const used = hostCounts.get(host) ?? 0;
      if (used >= perHostMax) return false;
      hostCounts.set(host, used + 1);
    }
    remaining--;
    return true;
  }

  async function paceHost(targetUrl, signal) {
    const host = new URL(targetUrl).hostname.toLowerCase();
    if (EXEMPT_HOSTS.has(host) || perHostIntervalMs <= 0) return;
    const nowMs = Date.now();
    const readyAt = hostReadyAt.get(host) ?? 0;
    const waitMs = Math.max(0, readyAt - nowMs);
    hostReadyAt.set(host, nowMs + waitMs + perHostIntervalMs);
    if (waitMs > 0) await delay(waitMs, undefined, { signal });
  }

  async function fetchSafe(targetUrl, { headers = {}, expectHtml = false, acceptJson = false, metrics }) {
    const deadlineSignal = AbortSignal.timeout(timeoutMs);
    const initialOrigin = new URL(targetUrl).origin;
    let currentUrl = targetUrl;

    for (let hops = 0; ; hops++) {
      if (!isSafeArticleUrl(currentUrl)) throw Error("Unsafe URL");
      const target = new URL(currentUrl);
      if (!ctx.fetcher && (target.username || target.password)) throw Error("Unexpected article URL credentials");
      if (hops > 0 && !reserveBudget(currentUrl)) {
        throw new BudgetDeferredError("Budget exhausted during redirect");
      }
      await paceHost(currentUrl, deadlineSignal);

      const hopHeaders = target.origin === initialOrigin
        ? headers
        : Object.fromEntries(Object.entries(headers).filter(([k]) => k.toLowerCase() !== "authorization"));

      const addresses = !ctx.fetcher || ctx.lookup
        ? await resolvePublicAddresses(target.hostname, ctx.lookup ?? dns.lookup, deadlineSignal, allowFakeIpRange)
        : null;
      deadlineSignal.throwIfAborted();
      metrics.requested++;
      const response = await requestResponse(currentUrl, {
        fetcher: ctx.fetcher ?? ((_url, options) => requestPinnedArticle(target, addresses, options)),
        headers: hopHeaders,
        signal: deadlineSignal,
        redirect: "manual",
        contentType: expectHtml ? HTML_CONTENT_TYPE : undefined,
      });

      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel?.();
        const location = response.headers?.get?.("Location");
        if (!location || hops >= MAX_REDIRECTS) throw Error("Too many redirects");
        let nextUrl;
        try {
          nextUrl = new URL(location, currentUrl).href;
        } catch {
          throw Error("Invalid redirect URL");
        }
        if (!isSafeArticleUrl(nextUrl)) throw Error("Unsafe redirect URL");
        currentUrl = nextUrl;
        continue;
      }

      if (response.url && !isSafeArticleUrl(response.url)) {
        await response.body?.cancel?.();
        throw Error("Unsafe redirect URL");
      }
      if (!expectHtml && !acceptJson) {
        const ct = response.headers?.get?.("content-type") ?? "";
        if (BINARY_CONTENT_TYPE.test(ct)) {
          await response.body?.cancel?.();
          throw Error("Unexpected binary content type");
        }
      }
      return readLimitedText(response, maxBytes);
    }
  }

  async function resolveArticleOrReadme(urlKey, repo, metrics) {
    const cached = cache[urlKey];
    if (cached) {
      metrics.cacheHits++;
      return { text: cached.text ?? null, deferred: false };
    }

    let attempt = attempts.get(urlKey);
    if (attempt) {
      metrics.cacheHits++;
      return await attempt;
    }

    if (repo) {
      const rawUrl = `https://raw.githubusercontent.com/${repo}/HEAD/README.md`;
      if (!reserveBudget(rawUrl)) return { text: null, deferred: true };
      const headers = { Accept: "text/plain, text/markdown;q=0.9, */*;q=0.8" };
      attempt = Promise.resolve().then(async () => {
        let text = null;
        try {
          const raw = await fetchSafe(rawUrl, { headers, expectHtml: false, metrics });
          const cleaned = cleanReadme(raw);
          if (cleaned.length >= 20) text = cleaned;
        } catch (err) {
          if (err instanceof BudgetDeferredError) {
            return { text: null, deferred: true };
          }
          text = null;
        }
        const entry = text
          ? { kind: "readme", text, expiresAt: now + cacheHours * hour }
          : { kind: "readme", text: null, expiresAt: now + retryHours * hour };
        cache[urlKey] = entry;
        dirty = true;
        return { text: entry.text ?? null, deferred: false };
      });
      attempts.set(urlKey, attempt);
      return await attempt;
    }

    if (!isSafeArticleUrl(urlKey)) {
      return { text: null, deferred: false };
    }
    if (NON_HTML_PATH.test(new URL(urlKey).pathname)) {
      cache[urlKey] = { kind: "article", text: null, expiresAt: now + retryHours * hour };
      dirty = true;
      return { text: null, deferred: false };
    }
    if (!reserveBudget(urlKey)) return { text: null, deferred: true };
    attempt = Promise.resolve().then(async () => {
      let text = null;
      try {
        const html = await fetchSafe(urlKey, {
          headers: { Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8" },
          expectHtml: true,
          metrics,
        });
        const extracted = extractArticleText(html);
        if (extracted.length >= 40) text = extracted;
      } catch (err) {
        if (err instanceof BudgetDeferredError) {
          return { text: null, deferred: true };
        }
        text = null;
      }
      const entry = text
        ? { kind: "article", text, expiresAt: now + cacheHours * hour }
        : { kind: "article", text: null, expiresAt: now + retryHours * hour };
      cache[urlKey] = entry;
      dirty = true;
      return { text: entry.text ?? null, deferred: false };
    });
    attempts.set(urlKey, attempt);
    return await attempt;
  }

  async function resolveHnComments(hnId, metrics) {
    const key = `https://news.ycombinator.com/item?id=${hnId}`;
    const cached = cache[key];
    if (cached) {
      metrics.cacheHits++;
      return { comments: cached.comments ?? [], deferred: false };
    }

    let attempt = attempts.get(key);
    if (attempt) {
      metrics.cacheHits++;
      return await attempt;
    }

    const storyUrl = `https://hacker-news.firebaseio.com/v0/item/${hnId}.json`;
    if (!reserveBudget(storyUrl)) return { comments: [], deferred: true };

    attempt = Promise.resolve().then(async () => {
      let hitBudgetDuringComments = false;
      try {
        const story = JSON.parse(await fetchSafe(storyUrl, { acceptJson: true, metrics }));
        const kids = Array.isArray(story?.kids) ? story.kids : [];
        const comments = [];
        const maxProbe = Math.min(kids.length, commentsLimit * 2);
        for (let idx = 0; idx < maxProbe && comments.length < commentsLimit; idx++) {
          const kidId = kids[idx];
          if (!/^\d+$/.test(String(kidId))) continue;
          const commentUrl = `https://hacker-news.firebaseio.com/v0/item/${kidId}.json`;
          if (!reserveBudget(commentUrl)) {
            hitBudgetDuringComments = true;
            break;
          }
          try {
            const comment = JSON.parse(await fetchSafe(commentUrl, { acceptJson: true, metrics }));
            if (!comment || comment.deleted || comment.dead) continue;
            if (comment.type && comment.type !== "comment") continue;
            const cleaned = cleanHnComment(comment.text, commentMaxChars);
            if (cleaned) comments.push(cleaned);
          } catch (err) {
            if (err instanceof BudgetDeferredError) {
              hitBudgetDuringComments = true;
              break;
            }
            // Skip failed individual comment and continue with remaining kids.
          }
        }
        if (hitBudgetDuringComments) {
          // Never cache incomplete comment lists as 30-day success; defer to next run.
          return { comments: [], deferred: true };
        }
        const entry = comments.length
          ? { kind: "hn-comments", comments, expiresAt: now + cacheHours * hour }
          : { kind: "hn-comments", comments: null, expiresAt: now + retryHours * hour };
        cache[key] = entry;
        dirty = true;
        return { comments: entry.comments ?? [], deferred: false };
      } catch (err) {
        if (err instanceof BudgetDeferredError) {
          return { comments: [], deferred: true };
        }
        const entry = { kind: "hn-comments", comments: null, expiresAt: now + retryHours * hour };
        cache[key] = entry;
        dirty = true;
        return { comments: [], deferred: false };
      }
    });
    attempts.set(key, attempt);
    return await attempt;
  }

  return {
    refreshXContent(incoming, previous, refreshedBody) {
      if (hasSupplementedArticleBody(incoming.content)) return incoming.content;
      if (normalizeUrl(previous.url) !== normalizeUrl(incoming.url)) return refreshedBody;

      const separator = "\n\n原文摘录：\n";
      const previousBody = asText(previous.content);
      const split = previousBody.indexOf(separator);
      if (split < 0) return refreshedBody;
      const previousLink = firstXExternalLink({ ...previous, content: previousBody.slice(0, split) });
      const incomingLink = firstXExternalLink({ ...incoming, content: refreshedBody });
      if (!previousLink || previousLink !== incomingLink) return refreshedBody;
      return assembleContent(refreshedBody, previousBody.slice(split + separator.length), [], maxContentChars).content;
    },
    async enrich(source, rows) {
      if (!settings?.enabled || !TARGET_SOURCES.has(source?.id) || !Array.isArray(rows) || !rows.length) {
        return null;
      }
      const metrics = { requested: 0, succeeded: 0, failed: 0, cacheHits: 0, deferred: 0 };
      const isHn = HN_SOURCES.has(source.id);
      const isGithub = GITHUB_SOURCES.has(source.id);
      const isX = X_SOURCES.has(source.id);
      const plans = [];

      for (let index = 0; index < rows.length; index++) {
        const row = rows[index];
        const itemUrl = normalizeUrl(row.url);
        if (!itemUrl) continue;
        const urlKey = isX ? firstXExternalLink(row) : itemUrl;
        if (!urlKey) continue;

        // D4 guard: never touch pushed items, and never fetch for already-scored or suspicious items.
        const matched = matchingExisting(row, isX);
        if (isX) matched.push(row);
        if (matched.some((item) => Boolean(item.pushedAt))) continue;
        const alreadyScored = matched.some((item) => item.score != null || item.status === "已评分");
        const alreadySuspicious = matched.some((item) => item.status === "可疑");

        const hnId = isHn ? hnIdFor(row) : null;
        const selfPost = isHn && isHnSelfUrl(urlKey);
        const hnVerifiedXPost = isHn && row.xPostEvidence?.some(({ id }) => id === xPostId(row.url));
        if (hnVerifiedXPost && !hnId) continue;
        const repo = isGithub
          ? (row.repo && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(row.repo) ? row.repo : githubRepoFromUrl(urlKey))
          : (isX || (isHn && !selfPost) ? githubRepoFromUrl(urlKey) : null);

        if (alreadyScored || alreadySuspicious) {
          if (alreadyScored) {
            if (!selfPost && cache[urlKey]) metrics.cacheHits++;
            if (hnId && cache[`https://news.ycombinator.com/item?id=${hnId}`]) metrics.cacheHits++;
          }
          continue;
        }

        // G5 pre-request skip: if original content is already near/over maxContentChars, skip before any network call.
        const baseLen = asText(row.content).trim().length;
        const minNeeded = selfPost
          ? (baseLen ? baseLen + 11 : 9)
          : (baseLen ? baseLen + 9 : 7);
        if (maxContentChars <= 0 || minNeeded > maxContentChars) continue;

        plans.push({
          index,
          row,
          urlKey,
          hnId,
          selfPost,
          hnVerifiedXPost,
          repo,
          articleResult: { text: null, deferred: false },
          commentResult: { comments: [], deferred: false },
        });
      }

      async function runInBatches(list, worker) {
        for (let offset = 0; offset < list.length; offset += parallel) {
          await Promise.all(list.slice(offset, offset + parallel).map(worker));
        }
      }

      // Pass 1: fetch primary bodies (external article / GitHub README; Ask HN self-posts fetch comments as primary body).
      await runInBatches(plans, async (plan) => {
        if (plan.selfPost) {
          if (plan.hnId) {
            plan.commentResult = await resolveHnComments(plan.hnId, metrics);
          }
        } else if (!plan.hnVerifiedXPost) {
          plan.articleResult = await resolveArticleOrReadme(plan.urlKey, plan.repo, metrics);
        }
      });

      // Pass 2: fetch HN comments for external-link HN items (prioritize items without article text, then highest points).
      if (isHn) {
        const commentPlans = plans
          .filter((plan) => !plan.selfPost && plan.hnId)
          .sort((a, b) =>
            Number(!b.articleResult.text) - Number(!a.articleResult.text) ||
            (b.row.heat?.points ?? 0) - (a.row.heat?.points ?? 0),
          );
        await runInBatches(commentPlans, async (plan) => {
          plan.commentResult = await resolveHnComments(plan.hnId, metrics);
        });
      }

      for (const plan of plans) {
        const anyDeferred = Boolean(plan.articleResult.deferred || plan.commentResult.deferred);
        const hasArticle = Boolean(plan.articleResult.text);
        const hasComments = plan.commentResult.comments.length > 0;
        if (anyDeferred) {
          if (hasArticle && !plan.articleResult.deferred) {
            const partial = assembleContent(plan.row.content, plan.articleResult.text, [], maxContentChars, commentMaxChars);
            if (partial.supplemented) rows[plan.index] = { ...plan.row, content: partial.content };
          }
          rows[plan.index] = { ...rows[plan.index], articleBodyDeferred: true };
          metrics.deferred++;
        } else if (hasArticle || hasComments) {
          const assembled = assembleContent(
            plan.row.content,
            plan.articleResult.text,
            plan.commentResult.comments,
            maxContentChars,
            commentMaxChars,
          );
          if (assembled.supplemented) {
            rows[plan.index] = { ...plan.row, content: assembled.content, ...(isX && { scoreContext: undefined }) };
            metrics.succeeded++;
          }
        } else if (!plan.selfPost || plan.hnId) {
          metrics.failed++;
        }
      }
      return Object.values(metrics).some(Boolean) ? metrics : null;
    },
    persist() {
      if (dirty) ctx.store.set(cacheKey, cache);
    },
  };
}
