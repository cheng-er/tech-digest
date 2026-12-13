import { request } from "./http.mjs";
import { normalizeUrl, xPostId } from "./normalize.mjs";

const defaultBodyLimit = 20_000;
const cacheKey = "x-body-cache";
const hour = 3600000;
const asText = (value) => typeof value === "string" ? value : "";
const asPostId = (value) => Number.isSafeInteger(value) ? String(value) : asText(value);
const articleTitle = (tweet) => asText(tweet.article?.title).trim();

function originalText(tweet, includeTitle) {
  const title = includeTitle && articleTitle(tweet);
  const text = [asText(tweet.text), title].filter(Boolean).join("\n");
  const blocks = tweet.article?.content?.blocks;
  return Array.isArray(blocks) ? text + "\n" + blocks.map((block) => asText(block?.text)).join("\n") : text;
}

function postEvidence(tweet, main) {
  const id = asPostId(tweet.id);
  if (!/^\d+$/.test(id)) return {};
  const quotedId = asPostId(tweet.quote?.id);
  const facets = Array.isArray(tweet.raw_text?.facets) ? tweet.raw_text.facets : [];
  const expanded = new Map(facets.filter((facet) => facet?.type === "url")
    .map(({ original, replacement }) => [original, replacement]));
  const entities = tweet.article?.content?.entityMap;
  const articleLinks = Array.isArray(entities) ? entities.filter((entity) => entity?.value?.type === "LINK")
    .map(({ value }) => value.data?.url) : [];
  const links = new Set();
  for (const candidate of [
    ...(main.match(/https?:\/\/[^\s<>"“”‘’，。；！？、]+/gi) ?? []).map((url) => url.replace(/[.,;!?)}\]]+$/, "")),
    ...expanded.values(), ...articleLinks, tweet.card?.url, tweet.twitter_card?.url,
  ]) {
    const url = normalizeUrl(expanded.get(candidate) ?? candidate);
    if (url && new URL(url).hostname !== "t.co" && xPostId(url) !== id) links.add(url);
  }
  const quote = /^\d+$/.test(quotedId) && quotedId !== id;
  if (!quote && !links.size) return {};
  const published = new Date(Number.isFinite(tweet.created_timestamp) ? tweet.created_timestamp * 1000 : asText(tweet.created_at));
  return { xPostEvidence: [{ id, publishedAt: Number.isFinite(published.getTime()) ? published.toISOString() : null,
    ...(quote && { quotedId }), ...(links.size && { externalLinks: [...links] }) }] };
}

export function xBodyLimit(settings) {
  const limit = settings?.maxContentChars;
  return Number.isInteger(limit) && limit > 0 ? limit : defaultBodyLimit;
}

// Direct Grok verification keeps its existing limit. Supplements pass the configured limit.
export function formatFxPost(tweet, { includeTitle = false, bodyLimit = 6000 } = {}) {
  const main = originalText(tweet, includeTitle);
  if (!main.trim()) return null;
  const sections = [main];
  const quote = tweet.quote;
  const quotedText = quote ? originalText(quote, false) : "";
  if (quotedText.trim()) {
    const handle = asText(quote.author?.screen_name);
    sections.push([handle ? `引用 @${handle}：` : "引用：", articleTitle(quote), quotedText]
      .filter(Boolean).join("\n"));
  }
  for (const card of [tweet.card, tweet.twitter_card]) {
    if (!card || typeof card !== "object") continue;
    const url = URL.parse(asText(card.url));
    const details = [asText(card.title).trim(), asText(card.description).trim(),
      url && ["https:", "http:"].includes(url.protocol) ? card.url : ""].filter(Boolean);
    if (details.length) {
      sections.push(["链接卡片：", ...details].join("\n"));
      break;
    }
  }
  return {
    title: articleTitle(tweet) || main.replace(/\s+/g, " ").slice(0, 180),
    content: sections.join("\n\n").slice(0, bodyLimit),
    ...postEvidence(tweet, main),
  };
}

function postIdentity(raw) {
  const id = xPostId(raw);
  return id && { handle: new URL(raw).pathname.split("/")[1].toLowerCase(), id };
}

function checkedBody(data, id, bodyLimit) {
  const tweet = data?.tweet;
  const handle = asText(tweet?.author?.screen_name).toLowerCase();
  if (data?.code !== 200 || String(tweet?.id) !== id || !/^[a-z0-9_]{1,15}$/.test(handle)) return null;
  if (tweet.url) {
    const identity = postIdentity(tweet.url);
    if (identity?.id !== id || identity.handle !== handle) return null;
  }
  const formatted = formatFxPost(tweet, { includeTitle: true, bodyLimit });
  if (!formatted) return null;
  const { content, xPostEvidence } = formatted;
  return { handle, content, ...(xPostEvidence && { xPostEvidence }) };
}

const matchesAuthor = (handle, body) => handle === "i" || handle === body.handle;
const authorKey = (id, handle) => `${id}/${handle}`;

export function createXBodySupplement(ctx) {
  const settings = ctx.cfg.x.body;
  const bodyLimit = xBodyLimit(settings);
  const supplied = new Map();
  const attempts = new Map();
  const now = Date.parse(ctx.now);
  const stored = settings?.enabled ? ctx.store.get(cacheKey, {}) : {};
  const cache = Object.fromEntries(Object.entries(stored).filter(([, entry]) => entry.expiresAt > now));
  let dirty = Object.keys(cache).length !== Object.keys(stored).length;
  let remaining = Number.isSafeInteger(settings?.maxRequests) ? settings.maxRequests : 0;
  const parallel = Number.isSafeInteger(settings?.maxConcurrent) ? Math.max(1, settings.maxConcurrent) : 1;
  const failure = () => ({ body: null, expiresAt: now + settings.retryHours * hour });
  return {
    async enrich(source, rows) {
      if (!settings?.enabled) return null;
      const metrics = { requested: 0, succeeded: 0, failed: 0, cacheHits: 0, reused: 0, deferred: 0 };
      async function enrichRow(row, index) {
        if (source.type !== "x-builders" && (!row.sources?.some((evidence) => evidence.discovery) ||
            asText(row.content).replace(/https?:\/\/\S+/gi, "").trim().length >= settings.minContentChars)) return;
        const identity = postIdentity(row.url);
        if (!identity) return;
        const { id, handle } = identity;
        const known = cache[id];
        const key = authorKey(id, handle);
        let entry = known?.body && matchesAuthor(handle, known.body) ? known : cache[key] ?? (known?.body ? null : known);
        if (entry) {
          metrics.cacheHits++;
        } else {
          let attempt = attempts.get(id);
          if (attempt) {
            metrics.cacheHits++;
          } else {
            const verifiedRequest = ctx.fxRequests.get(`${handle}/${id}`);
            if (!verifiedRequest && remaining <= 0) {
              metrics.deferred++;
              return;
            }
            if (verifiedRequest) metrics.reused++;
            else {
              remaining--;
              metrics.requested++;
            }
            attempt = Promise.resolve().then(async () => {
              let body;
              try {
                const data = verifiedRequest ? (await verifiedRequest).data : JSON.parse(await request(
                  `${ctx.cfg.x.grok.fxEndpoint}/status/${id}`, { fetcher: ctx.fetcher },
                ));
                body = checkedBody(data, id, bodyLimit);
              } catch {
                body = null;
              }
              const result = body ? { body, expiresAt: now + settings.cacheHours * hour } : failure();
              if (body) {
                if (known?.body && known.body.handle !== body.handle) cache[authorKey(id, known.body.handle)] = known;
                delete cache[authorKey(id, body.handle)];
                cache[id] = result;
              } else if (!known) cache[id] = result;
              dirty = true;
              return result;
            });
            attempts.set(id, attempt);
          }
          entry = await attempt;
          if (entry.body ? !matchesAuthor(handle, entry.body) : cache[id] !== entry) {
            cache[key] = failure();
            dirty = true;
          }
        }
        if (!entry.body || !matchesAuthor(handle, entry.body)) {
          metrics.failed++;
          return;
        }
        const { handle: author, content: cachedContent, xPostEvidence } = entry.body;
        const content = cachedContent.slice(0, bodyLimit);
        metrics.succeeded++;
        const bodies = supplied.get(id) ?? new Map();
        bodies.set(author, { ...entry.body, content });
        supplied.set(id, bodies);
        rows[index] = { ...row, content, ...(xPostEvidence && { xPostEvidence }), scoreContext: undefined };
      }
      for (let offset = 0; offset < rows.length; offset += parallel) {
        await Promise.all(rows.slice(offset, offset + parallel).map((row, index) => enrichRow(row, offset + index)));
      }
      return Object.values(metrics).some(Boolean) ? metrics : null;
    },
    contentFor(incoming, old, representative) {
      const primary = postIdentity(incoming.url);
      const previous = postIdentity(old.url);
      const current = postIdentity(representative.url);
      if (!primary || primary.id !== previous?.id || primary.id !== current?.id) return;
      const bodies = supplied.get(primary.id);
      if (!bodies) return;
      return [...bodies.values()].find((body) => [primary, previous, current].every(({ handle }) =>
        matchesAuthor(handle, body)))?.content;
    },
    persist() {
      if (dirty) ctx.store.set(cacheKey, cache);
    },
  };
}
