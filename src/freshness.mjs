import { isRollingPage, issueSources, normalizeUrl } from "./normalize.mjs";
import { collectionSource } from "./attribution.mjs";
import { isArticleLink } from "./parsers.mjs";

const hour = 3600000;
const usesPublicationWindow = (s) =>
  s?.type && !["trending", "github", "hf"].includes(s.type);
const key = (s) => "freshness:" + s.id;

export function sourceFreshness(store, s, existing) {
  if (!usesPublicationWindow(s)) return null;
  const saved = store.get(key(s));
  if (saved) return saved;
  const seen = {};
  let baselineAt = null;
  for (const item of existing) {
    if (collectionSource(item) !== s.id || !Number.isFinite(Date.parse(item.firstSeen))) continue;
    const url = normalizeUrl(item.url);
    if (!url) continue;
    const firstSeen = new Date(item.firstSeen).toISOString();
    if (!baselineAt || firstSeen < baselineAt) baselineAt = firstSeen;
    if (!seen[url] || firstSeen < seen[url].firstSeen)
      seen[url] = { firstSeen, publishedAt: item.publishedAt ?? null };
  }
  const lastSuccess = store.get("source:" + s.id)?.lastSuccess;
  return {
    baselineAt: baselineAt ?? (Number.isFinite(Date.parse(lastSuccess))
      ? new Date(lastSuccess).toISOString() : null),
    seen,
    hasSnapshot: false,
  };
}

export function recordSightings(store, s, state, rows, now, { successful, articleChecks }) {
  if (!state || !successful) return;
  state.baselineAt ??= new Date(now).toISOString();
  for (const row of rows) {
    const url = normalizeUrl(row.url);
    if (!url) continue;
    // Pre-upgrade items only cover the old per-source candidate cap. An
    // unrecorded link in the first complete listing could have been there all along.
    const sighting = state.seen[url] ??= { firstSeen: now, baseline: !state.hasSnapshot };
    if (Number.isFinite(Date.parse(row.publishedAt))) sighting.publishedAt = row.publishedAt;
    if (articleChecks?.has(url)) {
      const { publishedAt, ...check } = articleChecks.get(url);
      sighting.articleCheck = check;
      delete sighting.articleChecked;
    }
  }
  state.hasSnapshot = true;
  // Record the baseline and its URLs in the same write, before scoring can fail.
  store.set(key(s), state);
}

export function isFresh(item, source, state, now, cfg) {
  if (!usesPublicationWindow(source)) return true;
  if (source.type === "html" && !isArticleLink(source, item.url, item.title)) return false;
  const sighting = state?.seen[normalizeUrl(item.url)];
  const sharedPage = issueSources.has(source.type) || isRollingPage(item.url, cfg);
  let effective = Date.parse(sharedPage ? item.publishedAt : sighting?.publishedAt ?? item.publishedAt);
  if (!Number.isFinite(effective)) {
    effective = Date.parse(sighting?.firstSeen ?? item.firstSeen);
    if (sighting?.baseline || !(effective > Date.parse(state?.baselineAt))) return false;
  }
  const age = Date.parse(now) - effective;
  return age >= 0 && age <= (source.maxAgeHours ?? cfg.maxAgeHours) * hour;
}
