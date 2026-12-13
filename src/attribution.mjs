import { sources } from "./config.mjs";
import { normalizeUrl, xPostId } from "./normalize.mjs";
import { hostedPublisher, isHfBlog } from "./parsers.mjs";

// Keep the original publisher attribution for stored Juya discovery evidence.
const discoveryIds = new Set(["juya", "ainews", "x-builders"]);
const officialHosts = sources.filter((s) => s.official)
  .map((s) => ({ host: new URL(normalizeUrl(s.url)).hostname, id: s.id }))
  .sort((a, b) => b.host.length - a.host.length);

function publisher(url) {
  if (xPostId(url)) return "x";
  const normalized = normalizeUrl(url);
  if (!normalized) return null;
  const parsed = new URL(normalized);
  const { hostname } = parsed;
  if (hostname === "huggingface.co" && !isHfBlog(parsed))
    return hostedPublisher(parsed) ?? hostname;
  return hostedPublisher(parsed) ??
    officialHosts.find(({ host }) => hostname === host || hostname.endsWith("." + host))?.id ?? hostname;
}

export function collectionSource(item) {
  return item.sources?.find((s) => s.discovery && s.representative)?.id ?? item.source;
}

export function collectedItem(item) {
  if (collectionSource(item) === item.source) return item;
  return { ...item, source: collectionSource(item),
    sources: item.sources.map(({ representative, ...evidence }) => evidence) };
}

export function publishedItem(item) {
  const acquisition = collectionSource(item);
  const reports = new Set(item.sources?.filter((source) => source.id === "testingcatalog" && source.discovery)
    .map((source) => normalizeUrl(source.url)));
  const attributedReport = acquisition === "testingcatalog" && reports.size > 0;
  const discovered = discoveryIds.has(acquisition) || attributedReport;
  if (!discovered && !reports.size && !item.sources?.some((s) => discoveryIds.has(s.id)))
    return item;
  const evidence = item.sources?.filter((source) =>
    source.id !== "testingcatalog" || source.discovery || !reports.has(normalizeUrl(source.url)));
  return {
    ...item,
    source: discovered ? publisher(item.url) ?? item.source : item.source,
    sources: evidence?.map(({ representative, ...source }) => {
      if (source.id === "testingcatalog" && reports.size) {
        if (source.discovery) return source.id === acquisition ? { ...source, representative: true } : source;
        const url = normalizeUrl(source.url);
        const id = publisher(url);
        if (!id || id === "testingcatalog.com") return source;
        const corroborated = url === normalizeUrl(item.url) || evidence.some((other) =>
          other.id !== "testingcatalog" && !other.discovery && !other.reference && normalizeUrl(other.url) === url);
        return { ...source, id, ...(!corroborated ? { reference: true } : {}) };
      }
      if (!discoveryIds.has(source.id)) return source;
      if (!source.discovery) return { ...source, id: publisher(source.url) ?? source.id };
      if (source.id === acquisition) return { ...source, representative: true };
      return source;
    }),
  };
}
