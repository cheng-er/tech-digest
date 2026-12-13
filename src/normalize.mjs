import { createHash } from "node:crypto";

const xUserPostPath = /^\/\w{1,30}\/status(?:es)?\/(\d+)$/i;
const xWebPostPath = /^\/i\/web\/status\/(\d+)$/i;

export function normalizeUrl(raw) {
  try {
    const u = new URL(raw);
    if (!["http:", "https:"].includes(u.protocol)) return null;
    if (
      u.hostname === "news.ycombinator.com" &&
      u.pathname === "/item" &&
      !/^\d+$/.test(u.searchParams.get("id") ?? "")
    )
      return null;
    if (
      ["x.com", "www.x.com"].includes(u.hostname) &&
      u.pathname.includes("/status/") &&
      !/^\/(?:[A-Za-z0-9_]+|i)\/status\/\d+$/.test(u.pathname) &&
      !xWebPostPath.test(u.pathname)
    )
      return null;
    u.hash = "";
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
    u.pathname = u.pathname.replace(/\/+$/, "") || "/";
    for (const k of [...u.searchParams.keys()])
      if (/^(utm_|fbclid$|gclid$|mc_|ref$|ref_src$)/i.test(k))
        u.searchParams.delete(k);
    u.searchParams.sort();
    return u.href;
  } catch {
    return null;
  }
}
const tokens = (t) =>
  new Set(
    (
      t
        .toLowerCase()
        .normalize("NFKC")
        .match(/[\p{L}\p{N}]+(?:\.[0-9]+)*/gu) ?? []
    ).filter(
      (x) =>
        ![
          "the",
          "a",
          "an",
          "and",
          "of",
          "for",
          "to",
          "in",
          "is",
          "with",
          "introducing",
          "released",
          "announcing",
          "show",
          "hn",
        ].includes(x),
    ),
  );
export function xPostId(raw) {
  const url = normalizeUrl(raw);
  const path = url?.match(/^https?:\/\/(?:mobile\.)?(?:x|twitter)\.com(\/[^?]*)/)?.[1];
  return (path?.match(xUserPostPath) ?? path?.match(xWebPostPath))?.[1] ?? null;
}
export function verifiedPostId(item) {
  return Number.isFinite(Date.parse(item.metricsFetchedAt)) ? xPostId(item.url) : null;
}
export function materialBody(item) {
  return String(item.content ?? "").normalize("NFC").replace(/\s+/g, " ").trim();
}
const comparableTitle = (title) => title.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
export function isRollingPage(url, cfg) {
  const parsed = URL.parse(url);
  if (!parsed) return false;
  const pathname = parsed.pathname.replace(/\/+$/, "");
  return (cfg?.rollingPagePatterns ?? []).some((rule) => new RegExp(rule, "i").test(pathname));
}
export const issueSources = new Set(["juya", "ainews"]);
const sectionScope = (evidence) => evidence.juyaSection ? "juya" : evidence.ainewsSection ? "ainews" : null;
const sectionKey = (evidence) => evidence.juyaSection ?? evidence.ainewsSection;
const sections = (item) => (item.sources ?? []).filter((source) => source.discovery && sectionScope(source));
const hasIssue = (item, id) => item.sources?.some((source) => source.id === id && source.discovery) ?? false;
export const shareIssueSource = (left, right) => [...issueSources].some((id) => hasIssue(left, id) && hasIssue(right, id));
const overlappingScopes = (left, right) => left?.some((scope) => right?.includes(scope)) ?? false;

function eventLinks(item, cfg) {
  const primary = normalizeUrl(item.url);
  const evidence = item.sources ?? [];
  const legacy = evidence.some((s) => s.id === "juya" && s.discovery && !s.juyaSection);
  const fromJuya = item.source === "juya" ||
    evidence.some((s) => s.id === "juya" && s.discovery && s.representative);
  const links = new Map();
  function add(url, scope) {
    if (!url || isRollingPage(url, cfg)) return;
    if (!links.has(url)) links.set(url, []);
    if (scope && !links.get(url).includes(scope)) links.get(url).push(scope);
  }
  add(primary, legacy && fromJuya ? "juya" : null);
  for (const source of evidence) {
    if (source.discovery || source.reference || source.id === "testingcatalog") continue;
    const url = normalizeUrl(source.url);
    // Old issues carried no per-link provenance. Their supplemental links
    // cannot independently tie a different Juya section to the same event.
    add(url, sectionScope(source) ?? (legacy && (fromJuya || url !== primary) ? "juya" : null));
  }
  return links;
}

function sameSisterSlug(a, b, left, right, rules) {
  const gap = Math.abs(Date.parse(a.publishedAt) - Date.parse(b.publishedAt));
  if (!rules || !(gap <= rules.maxPublicationGapHours * 3600000)) return false;
  for (const [url, scoped] of left) {
    const original = new URL(url);
    const group = rules.domainGroups.find((domains) => domains.includes(original.hostname));
    if (!group) continue;
    const slug = original.pathname.split("/").at(-1);
    const words = slug.split("-");
    if (words.length < rules.minSlugWords || words.some((word) => !word)) continue;
    for (const [other, otherScoped] of right) {
      if (scoped.length && otherScoped.length) continue;
      const sibling = new URL(other);
      if (sibling.hostname !== original.hostname && group.includes(sibling.hostname) &&
          sibling.pathname.split("/").at(-1) === slug) return true;
    }
  }
  return false;
}

const articleDiscovery = (item) => item.sources?.find((source) => source.id === "testingcatalog" && source.discovery);
const legacyAinews = (source) => /#\d+$/.test(source.ainewsSection);

function matchingTitle(item) {
  if (item.ainewsIdentityTitle !== undefined && (item.source === "ainews" ||
      item.sources?.some((source) => source.id === "ainews" && source.representative)))
    return item.ainewsIdentityTitle;
  return item.title;
}

function legacyAinewsMatch(a, b, aSection, bSection) {
  if (legacyAinews(aSection) === legacyAinews(bSection) ||
      normalizeUrl(aSection.url) !== normalizeUrl(bSection.url)) return false;
  const evidence = (item, section) => new Set(item.sources.filter((source) =>
    !source.discovery && source.ainewsSection === section.ainewsSection).map((source) => normalizeUrl(source.url)).filter(Boolean));
  const left = evidence(a, aSection), right = evidence(b, bSection);
  const common = [...left].filter((url) => right.has(url)).length;
  return common > 0 && (comparableTitle(matchingTitle(a)) === comparableTitle(matchingTitle(b)) ||
    (left.size === right.size && common === left.size && (a.source !== "ainews" || b.source !== "ainews")));
}

function specificXLink(raw, cfg) {
  const normalized = normalizeUrl(raw);
  if (!normalized || isRollingPage(normalized, cfg)) return null;
  const { hostname, pathname } = new URL(normalized);
  if (cfg.x.eventDedup.excludedLinks.some(({ hosts, path }) =>
    (!hosts || hosts.includes(hostname)) && new RegExp(path, "i").test(pathname))) return null;
  return normalized;
}

function xPostObservations(item, id) {
  const evidence = item.xPostEvidence ?? [];
  const primary = evidence.find((post) => post.id === id);
  const publishedAt = primary?.publishedAt ?? item.publishedAt;
  return [...evidence.filter((post) => post.id !== id), { ...primary, id, publishedAt }];
}

function eligibleXLinks(post, cfg) {
  if (cfg.x.eventDedup.linkEvidence !== true) return [];
  const links = new Set((post.externalLinks ?? []).map((link) => specificXLink(link, cfg)).filter(Boolean));
  return links.size <= cfg.x.eventDedup.maxExternalLinksPerPost ? [...links] : [];
}

function xQuoteMatch(a, b, maxGap, directOnly = false) {
  if (a.id === b.id || !(Math.abs(Date.parse(a.publishedAt) - Date.parse(b.publishedAt)) <= maxGap)) return null;
  if (a.quotedId === b.id || (!directOnly && a.quotedId && a.quotedId === b.quotedId)) return a.quotedId;
  return b.quotedId === a.id ? b.quotedId : null;
}

function withinXLinkWindow(posts, maxGap) {
  const dates = posts.map(({ publishedAt }) => Date.parse(publishedAt));
  return Math.max(...dates) - Math.min(...dates) <= maxGap;
}

export function xDeliveryAnchor(item, cfg) {
  if (!cfg?.x?.eventDedup?.enabled) return null;
  const id = xPostId(item.url);
  if (!id) return null;
  const posts = xPostObservations(item, id);
  const own = posts.at(-1);
  const links = eligibleXLinks(own, cfg);
  if (!links.length) return { ...own, externalLinks: [] };
  const maxGap = cfg.x.eventDedup.maxPublicationGapHours * 3600000;
  const quoted = new Set([own]);
  for (const connected of quoted) for (const post of posts) {
    if (xQuoteMatch(connected, post, maxGap)) quoted.add(post);
  }
  // A group joined by a URL is delivered on the strength of that URL.
  const linked = posts.filter((post) => !quoted.has(post)).map((post) => eligibleXLinks(post, cfg))
    .filter((urls) => urls.some((url) => links.includes(url)));
  return { ...own, externalLinks: links.filter((url) => linked.every((urls) => urls.includes(url))) };
}

export function xInheritsDelivery(delivered, incoming, anchor, cfg) {
  if (!cfg?.x?.eventDedup?.enabled || !anchor) return false;
  const id = xPostId(incoming.url), deliveredId = xPostId(delivered.url);
  if (!id || !deliveredId) return false;
  const posts = xPostObservations(incoming, id);
  const maxGap = cfg.x.eventDedup.maxPublicationGapHours * 3600000;
  const withinWindow = withinXLinkWindow([...xPostObservations(delivered, deliveredId), ...posts], maxGap);
  return posts.every((post) => post.id === anchor.id || xQuoteMatch(anchor, post, maxGap, true) ||
    (withinWindow && eligibleXLinks(post, cfg).some((url) => anchor.externalLinks.includes(url))));
}

export function xEventMatch(a, b, cfg, { sharedXLinks = true, primaryOnly = false, directQuotes = false } = {}) {
  const rules = cfg?.x?.eventDedup;
  if (!rules?.enabled || (!a.xPostEvidence?.length && !b.xPostEvidence?.length)) return null;
  const aId = xPostId(a.url), bId = xPostId(b.url);
  if (!aId || !bId || aId === bId) return null;
  const aPosts = xPostObservations(a, aId), bPosts = xPostObservations(b, bId);
  const left = primaryOnly ? aPosts.slice(-1) : aPosts, right = primaryOnly ? bPosts.slice(-1) : bPosts;
  const maxGap = rules.maxPublicationGapHours * 3600000;
  for (const first of left) for (const second of right) {
    const quoteId = xQuoteMatch(first, second, maxGap, directQuotes);
    if (quoteId) return { quoteId };
  }
  if (!sharedXLinks || rules.linkEvidence !== true || !withinXLinkWindow([...aPosts, ...bPosts], maxGap)) return null;
  const rightLinks = right.map((post) => ({ id: post.id, urls: new Set(eligibleXLinks(post, cfg)) }));
  for (const post of left) {
    const shared = eligibleXLinks(post, cfg).find((link) =>
      rightLinks.some(({ id, urls }) => id !== post.id && urls.has(link)));
    if (shared) return { externalLink: shared };
  }
  return null;
}

export function sameEvent(a, b, cfg, { xEvidence = true, sharedXLinks = true, primaryOnly = false } = {}) {
  const aSections = sections(a);
  const sharedSections = sections(b).filter((section) => aSections.some((other) =>
    sectionScope(section) === sectionScope(other) && sectionKey(section) === sectionKey(other)));
  if (hasIssue(a, "ainews") && hasIssue(b, "ainews")) {
    return sharedSections.some((section) => sectionScope(section) === "ainews") ||
      aSections.filter((section) => sectionScope(section) === "ainews").some((left) =>
        sections(b).some((right) => sectionScope(right) === "ainews" && legacyAinewsMatch(a, b, left, right)));
  }
  if (sharedSections.length) return true;
  const primary = normalizeUrl(a.url);
  if ((a.source === "testingcatalog" && primary === articleDiscovery(b)?.url) ||
      (b.source === "testingcatalog" && normalizeUrl(b.url) === articleDiscovery(a)?.url)) return true;
  const aTitle = matchingTitle(a), bTitle = matchingTitle(b);
  if (primary && primary === normalizeUrl(b.url) && isRollingPage(primary, cfg) &&
      comparableTitle(aTitle) === comparableTitle(bTitle)) return true;
  const left = eventLinks(a, cfg), right = eventLinks(b, cfg);
  const aPost = xPostId(a.url), bPost = xPostId(b.url);
  if (aPost && aPost === bPost &&
      !overlappingScopes(left.get(primary), right.get(normalizeUrl(b.url)))) return true;
  if ([...left].some(([key, scoped]) => right.has(key) && !overlappingScopes(scoped, right.get(key)))) return true;
  if (xEvidence && xEventMatch(a, b, cfg, { sharedXLinks, primaryOnly })) return true;
  if (sameSisterSlug(a, b, left, right, cfg?.officialSisterSites)) return true;
  if (a.source === "testingcatalog" || b.source === "testingcatalog") return false;
  const av = aTitle.match(/\d+(?:\.\d+)+/g) ?? [],
    bv = bTitle.match(/\d+(?:\.\d+)+/g) ?? [];
  if (av.length && bv.length && av.join() !== bv.join()) return false;
  const plain = (t) =>
    t
      .toLowerCase()
      .normalize("NFKC")
      .replace(/[^\p{L}\p{N}]/gu, "");
  if (plain(aTitle).length >= 8 && plain(aTitle) === plain(bTitle))
    return true;
  const x = tokens(aTitle),
    y = tokens(bTitle),
    n = [...x].filter((t) => y.has(t)).length;
  // Shared template words are insufficient evidence; unmatched entities stay separate.
  return n >= 3 && n === x.size && n === y.size;
}
export const itemId = (u) =>
  createHash("sha256").update(u).digest("hex").slice(0, 20);
export function eventId(item, cfg) {
  const section = issueSources.has(item.source) && sections(item).find((source) => source.id === item.source);
  if (section) return itemId(sectionKey(section));
  return itemId(isRollingPage(item.url, cfg)
    ? JSON.stringify([item.url, comparableTitle(item.title)])
    : item.url);
}
export function mergeEvidence(...items) {
  const links = items.flatMap((i) => i.sources ?? [{ id: i.source, url: i.url }]);
  return links.filter((v, i, all) =>
    all.findIndex((z) => z.id === v.id && z.url === v.url &&
      z.juyaSection === v.juyaSection && z.ainewsSection === v.ainewsSection &&
      !!z.reference === !!v.reference && !!z.discovery === !!v.discovery) === i);
}

export function mergeXPostEvidence(...items) {
  if (!items.some((item) => item.xPostEvidence?.length)) return {};
  const posts = new Map();
  for (const item of items) {
    const id = xPostId(item.url);
    if (id && !posts.has(id)) posts.set(id, { id, publishedAt: item.publishedAt ?? null });
    for (const post of item.xPostEvidence ?? []) {
      const publishedAt = post.publishedAt ?? posts.get(post.id)?.publishedAt ?? null;
      posts.set(post.id, { ...post, publishedAt });
    }
  }
  return { xPostEvidence: [...posts.values()] };
}

export function mergeEvent(b, a) {
  const sources = mergeEvidence(b, a);
  // A verified X response is one indivisible observation, including counters that decrease.
  const aVerified = verifiedPostId(a), bVerified = verifiedPostId(b);
  if ((aVerified || bVerified) && xPostId(a.url) === xPostId(b.url)) {
    const listed = [b, a].find((i) => i.source === "x-grok-builders" && verifiedPostId(i));
    const placement = listed && { source: listed.source, direction: listed.direction, official: listed.official };
    const representative = aVerified && (!bVerified || Date.parse(a.metricsFetchedAt) >= Date.parse(b.metricsFetchedAt))
      ? { ...b, ...a } : b;
    return { ...representative, ...placement, sources, ...mergeXPostEvidence(b, a, representative) };
  }
  const heat = { ...b.heat };
  for (const [k, v] of Object.entries(a.heat ?? {}))
    heat[k] = Math.max(heat[k] ?? 0, v);
  const attributionUpgrade = !b.official && !articleDiscovery(b) && articleDiscovery(a) && a.source === "testingcatalog";
  const currentAinewsPoint = a.source === "ainews" && b.source === "ainews";
  return { ...b, ...((a.official && !b.official) || attributionUpgrade || currentAinewsPoint ? a : {}),
    sources, heat, ...mergeXPostEvidence(b, a) };
}

function mergeXBatch(items, cfg) {
  if (!cfg?.x?.eventDedup?.enabled || !items.some((item) => item.xPostEvidence?.length)) return items;
  // Use the event ID tiebreaker for X merges while retaining the base merge's ordering.
  const rows = items.filter((item) => xPostId(item.url))
    .sort((a, b) => eventId(a, cfg).localeCompare(eventId(b, cfg)));
  // Record the edges between original posts before any representative collects their evidence.
  const quotes = new Map(rows.map((row) => [row, new Set()]));
  const links = new Map(rows.map((row) => [row, new Set()]));
  for (const [index, row] of rows.entries()) for (const other of rows.slice(index + 1)) {
    const match = xEventMatch(row, other, cfg, { primaryOnly: true });
    if (!match || !sameEvent(row, other, cfg, { primaryOnly: true })) continue;
    const edges = match.quoteId ? quotes : links;
    edges.get(row).add(other);
    edges.get(other).add(row);
  }
  const groups = [];
  const visited = new Set();
  for (const row of rows) {
    if (visited.has(row)) continue;
    const members = [row];
    visited.add(row);
    for (const member of members) for (const other of quotes.get(member)) {
      if (visited.has(other)) continue;
      members.push(other);
      visited.add(other);
    }
    groups.push(members);
  }
  const groupLinks = new Map(groups.map((group) => [group, new Set()]));
  const maxGap = cfg.x.eventDedup.maxPublicationGapHours * 3600000;
  for (const [index, group] of groups.entries()) for (const other of groups.slice(index + 1)) {
    if (!group.every((row) => other.every((peer) => links.get(row).has(peer)))) continue;
    if (!withinXLinkWindow([...group, ...other].flatMap((row) => xPostObservations(row, xPostId(row.url))), maxGap)) continue;
    groupLinks.get(group).add(other);
    groupLinks.get(other).add(group);
  }
  // A link can join the batch only if its candidate doesn't also connect independent events.
  const ambiguous = new Set(groups.filter((group) => {
    const neighbors = [...groupLinks.get(group)];
    return neighbors.some((neighbor, index) => neighbors.slice(index + 1)
      .some((other) => !groupLinks.get(neighbor).has(other)));
  }));
  const removed = new Set();
  for (const group of groups) {
    const [row, ...rest] = group;
    if (removed.has(row)) continue;
    if (!ambiguous.has(group)) {
      for (const other of groupLinks.get(group)) {
        if (!removed.has(other[0]) && !ambiguous.has(other)) rest.push(...other);
      }
    }
    for (const member of rest) {
      Object.assign(row, mergeEvent(row, member));
      removed.add(member);
    }
  }
  return items.filter((item) => !removed.has(item));
}

export function mergeItems(items, cfg, { xEvidence = true } = {}) {
  const out = [];
  for (const raw of items) {
    const url = normalizeUrl(raw.url);
    if (!url) continue;
    const a = {
      ...raw,
      url,
      sources: raw.sources ?? [{ id: raw.source, url }],
      suspicious: raw.suspicious ?? [],
    };
    const b = out.find((x) => sameEvent(x, a, cfg, { xEvidence: false }));
    if (!b) {
      out.push(a);
      continue;
    }
    Object.assign(b, mergeEvent(b, a));
  }
  return xEvidence ? mergeXBatch(out, cfg) : out;
}
