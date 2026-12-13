import { articlePublication, attributeRssArticle, parse, rssArticleEvidence } from "../parsers.mjs";
import { request, requestResponse } from "../http.mjs";
import { isRollingPage, normalizeUrl } from "../normalize.mjs";
export function resolveSourceUrl(s, ctx) {
  const nowMs = Date.parse(ctx.now);
  return s.url
    .replace(
      "{newSince}",
      new Date(nowMs - ctx.cfg.github.newDays * 86400000)
        .toISOString()
        .slice(0, 10),
    )
    .replace(
      "{since48h}",
      String(Math.floor((nowMs - 48 * 3600000) / 1000)),
    );
}

export async function publicCollect(s, ctx) {
  const url = resolveSourceUrl(s, ctx);
  const headers = { ...s.headers };
  if (s.type === "github" && ctx.credentials.github)
    headers.Authorization = `Bearer ${ctx.credentials.github}`;
  const response = await requestResponse(url, { fetcher: ctx.fetcher, headers });
  const body = await response.text();
  let rows;
  try {
    rows = parse(s, body, ctx.cfg);
  } catch (err) {
    if (s.type === "rss" && /^(?:Invalid RSS XML|Expected RSS\/Atom feed)$/.test(err.message))
      throw Error(`HTTP ${response.status}`);
    throw err;
  }
  if (s.type === "html" && !rows.length)
    throw Error(`HTTP ${response.status}`);
  if (["trending", "rss", "ainews"].includes(s.type) && !rows.length)
    throw Error("No articles parsed");
  if (s.type === "html") await resolvePublicationDates(s, ctx, rows);
  if (s.articleEvidenceSelector) await resolveArticleEvidence(s, ctx, rows);
  return rows;
}

const htmlContent = /^(?:text\/html|application\/xhtml\+xml)\b/i;

function articleMarkup(ctx, url) {
  const key = normalizeUrl(url);
  const cache = ctx.articleRequests ??= new Map();
  if (!cache.has(key)) cache.set(key, request(url, { fetcher: ctx.fetcher, contentType: htmlContent }));
  return cache.get(key);
}

async function resolveArticleEvidence(s, ctx, rows) {
  const origin = new URL(normalizeUrl(s.url)).origin;
  const now = Date.parse(ctx.now);
  const windowMs = (s.maxAgeHours ?? ctx.cfg.maxAgeHours) * 3600000;
  const requests = new Map();
  for (const row of rows) {
    const needsArticleEvidence = row.needsArticleEvidence;
    delete row.needsArticleEvidence;
    if (!needsArticleEvidence) continue;
    const url = normalizeUrl(row.url);
    const age = now - Date.parse(row.publishedAt);
    if (!url || new URL(url).origin !== origin || !(age >= 0 && age <= windowMs)) continue;
    if (requests.has(url)) requests.get(url).push(row);
    else if (requests.size < (s.maxPerSource ?? ctx.cfg.maxPerSource)) requests.set(url, [row]);
  }
  let failed = 0;
  for (const [url, articles] of requests) {
    try {
      const body = await articleMarkup(ctx, articles[0].url);
      const sources = rssArticleEvidence(s, body, url);
      for (const row of articles) {
        row.sources = [...new Map([...row.sources, ...sources].map((entry) => [entry.url, entry])).values()];
      }
    } catch {
      failed++;
    }
  }
  const pathPattern = new RegExp(s.originalArticlePathPattern, "i");
  const gapMs = s.originalPublicationGapHours * 3600000;
  const checkedDates = new Map();
  for (const row of rows) {
    const date = Date.parse(row.publishedAt);
    if (!(now - date >= 0 && now - date <= windowMs)) continue;
    const originals = [];
    for (const evidence of row.sources ?? []) {
      const { url, reference } = evidence;
      if (!reference || !pathPattern.test(new URL(url).pathname) || isRollingPage(url, ctx.cfg)) continue;
      const known = ctx.publisherDates?.get(url);
      if (!checkedDates.has(url)) {
        const originalDate = known ?? await articleMarkup(ctx, url)
          .then((body) => articlePublication(body, { labeledOnly: true }), () => null);
        checkedDates.set(url, Date.parse(originalDate));
      }
      if (Math.abs(checkedDates.get(url) - date) <= gapMs) originals.push(url);
    }
    const [canonical] = originals.length === 1 ? originals : [];
    if (canonical)
      row.sources = row.sources.map((entry) => entry.url === canonical ? { id: entry.id, url: entry.url } : entry);
    attributeRssArticle(row, canonical);
  }
  ctx.articleEvidence = { requested: requests.size, failed };
}

async function resolvePublicationDates(s, ctx, rows) {
  const known = ctx.freshness?.seen ?? {};
  const missing = new Map();
  for (const row of rows) {
    if (row.publishedAt) continue;
    const url = normalizeUrl(row.url);
    if (known[url]?.publishedAt && Number.isFinite(Date.parse(known[url].publishedAt)))
      row.publishedAt = known[url].publishedAt;
    else if (url && !known[url]?.articleCheck?.done &&
        !(Date.parse(known[url]?.articleCheck?.nextRetryAt) > Date.parse(ctx.now)))
      missing.set(url, !known[url]);
  }
  const selected = [...missing].sort((a, b) => Number(b[1]) - Number(a[1]))
    .slice(0, s.articlePageLimit ?? ctx.cfg.html.articlePageLimit);
  ctx.articleChecks = new Map(await Promise.all(selected.map(async ([url]) => {
    let body;
    try {
      body = await articleMarkup(ctx, url);
    } catch (error) {
      const attempts = (known[url]?.articleCheck?.attempts ?? 0) + 1;
      const delay = ctx.cfg.html.articleRetryDelaysMinutes[attempts - 1];
      if (Number.isFinite(delay) && isTransientArticleError(error)) {
        const nextRetryAt = new Date(Date.parse(ctx.now) + delay * 60000).toISOString();
        return [url, { attempts, nextRetryAt }];
      }
      return [url, { done: true }];
    }
    return [url, { done: true, publishedAt: articlePublication(body) }];
  })));
  for (const row of rows)
    row.publishedAt ??= ctx.articleChecks.get(normalizeUrl(row.url))?.publishedAt ?? null;
}

function isTransientArticleError(error) {
  return error instanceof TypeError || ["TimeoutError", "AbortError"].includes(error.name) ||
    /^HTTP 5\d\d$/.test(error.message) ||
    /^(?:ECONN\w+|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|EAI_AGAIN|UND_ERR_\w+)$/.test(error.code ?? error.cause?.code);
}
