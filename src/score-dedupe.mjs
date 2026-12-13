import { eventId, materialBody, mergeEvent, mergeItems, mergeXPostEvidence, normalizeUrl, sameEvent,
  shareIssueSource, xEventMatch, xPostId } from "./normalize.mjs";

const primaryPost = (item) => item.xPostEvidence?.find(({ id }) => id === xPostId(item.url));
const nativeRepostRef = (source) => source.reference && source.via === "retweet";

export function hasNativeRepostRef(item, id) {
  return !!item.sources?.some((source) => nativeRepostRef(source) && xPostId(source.url) === id);
}

export function withNativeReposts(incoming, history, cfg) {
  if (!cfg.x?.eventDedup?.enabled || !incoming.some(({ url }) => xPostId(url))) return incoming;
  const targets = new Map();
  function addRefs(target, refs) {
    if (!target) return;
    for (const ref of refs ?? []) {
      if (!nativeRepostRef(ref)) continue;
      const id = xPostId(ref.url);
      if (id && id !== target) targets.set(id, !targets.has(id) || targets.get(id) === target ? target : null);
    }
  }
  for (const row of [...history, ...incoming]) addRefs(xPostId(row.url), row.sources);
  return incoming.map((item) => {
    const id = xPostId(item.url), repostedId = targets.get(id);
    if (!repostedId) return item;
    const primary = primaryPost(item);
    return { ...item, xPostEvidence: [...(item.xPostEvidence ?? []).filter((post) => post.id !== id),
      { id, publishedAt: item.publishedAt, ...primary, repostedId }] };
  });
}

export function nativeRepostMatch(a, b, { primaryOnly = false } = {}) {
  const leftId = xPostId(a.url), rightId = xPostId(b.url);
  if (!leftId || !rightId || leftId === rightId) return false;
  if (hasNativeRepostRef(a, rightId) || hasNativeRepostRef(b, leftId)) return true;
  const posts = (item, id) => [
    { id }, ...(item.xPostEvidence ?? []).filter((post) => !primaryOnly || post.id === id),
  ];
  return posts(a, leftId).some((left) => posts(b, rightId).some((right) =>
    left.repostedId === right.id || right.repostedId === left.id ||
    (left.repostedId && left.repostedId === right.repostedId)));
}

export function xScoringMatch(a, b, cfg, { sharedXLinks = false, primaryOnly = false } = {}) {
  return !!cfg.x?.eventDedup?.enabled && (nativeRepostMatch(a, b, { primaryOnly }) ||
    !!xEventMatch(a, b, cfg, { sharedXLinks, primaryOnly, directQuotes: true }));
}

export function sameScoringEvent(a, b, cfg, { xEvidence = true, sharedXLinks = true, primaryOnly = false } = {}) {
  const leftId = xPostId(a.url), rightId = xPostId(b.url);
  if (!cfg.x?.eventDedup?.enabled || !leftId || !rightId || leftId === rightId) {
    return sameEvent(a, b, cfg, { xEvidence: false });
  }
  if (shareIssueSource(a, b) && sameEvent(a, b, cfg, { xEvidence: false })) return true;
  return xEvidence && xScoringMatch(a, b, cfg, { sharedXLinks, primaryOnly });
}

export function chooseXRepresentative(rows, cfg) {
  const ids = new Set(rows.map(({ url }) => xPostId(url)));
  const targets = new Map(rows.map((item) => {
    const post = primaryPost(item);
    if (post?.repostedId) return [item, post.repostedId];
    const id = xPostId(item.url);
    const originals = rows.filter((row) => xPostId(row.url) !== id && hasNativeRepostRef(row, id));
    return [item, originals.length === 1 ? xPostId(originals[0].url) : post?.quotedId];
  }));
  const originalIds = new Set(targets.values());
  const isOriginal = (item) => originalIds.has(xPostId(item.url)) && !ids.has(targets.get(item));
  const eligible = (item) => !item.suspicious?.length && Object.hasOwn(cfg.quotas, item.direction);
  return rows.toSorted((a, b) => Number(eligible(b)) - Number(eligible(a)) ||
    Number(isOriginal(b)) - Number(isOriginal(a)) || materialBody(b).length - materialBody(a).length ||
    eventId(a, cfg).localeCompare(eventId(b, cfg)))[0];
}

export function mergeScoringInputs(input, cfg) {
  const members = new Map();
  if (!cfg.x?.eventDedup?.enabled || !input.some(({ url }) => xPostId(url))) {
    return { items: mergeItems(input, cfg), members };
  }
  const entries = [];
  for (const raw of input) {
    const [item] = mergeItems([raw], cfg, { xEvidence: false });
    if (!item) continue;
    const group = entries.find(({ row }) => sameScoringEvent(row, item, cfg, { xEvidence: false }));
    if (group) {
      group.inputs.push(item);
      group.row = mergeEvent(group.row, item);
    } else {
      entries.push({ row: item, inputs: [item] });
    }
  }

  const posts = entries.filter(({ row }) => xPostId(row.url));
  const components = new Map(entries.map((entry) => [entry, [entry]]));
  for (const [index, entry] of posts.entries()) {
    for (const other of posts.slice(index + 1)) {
      if (!xScoringMatch(entry.row, other.row, cfg, { primaryOnly: true })) continue;
      const joined = components.get(entry), neighbors = components.get(other);
      if (joined === neighbors) continue;
      joined.push(...neighbors);
      for (const member of neighbors) components.set(member, joined);
    }
  }

  function representative(group) {
    const rows = group.map(({ row }) => row);
    const chosen = chooseXRepresentative(rows, cfg);
    const others = rows.filter((row) => row !== chosen);
    const item = others.reduce((base, other) => mergeEvent(base, other), chosen);
    // Retain the chosen post's own body, priority and timestamps.
    return { ...item, ...chosen, sources: item.sources, ...mergeXPostEvidence(...rows, chosen) };
  }

  const items = [];
  for (const group of new Set(components.values())) {
    const item = group.length > 1 ? representative(group) : group[0].row;
    items.push(item);
    const pickedId = xPostId(item.url);
    if (!pickedId) continue;
    const ids = new Set(group.map(({ row }) => xPostId(row.url)));
    const absorbed = group.flatMap(({ inputs }) => inputs).filter(({ url }) => ids.has(xPostId(url)));
    const kept = absorbed.findIndex((row) => row.url === item.url);
    if (kept !== -1) absorbed.splice(kept, 1);
    if (absorbed.length) members.set(item, absorbed);
  }
  return { items, members };
}

export function attachScoreMembers(representative, absorbed, cfg, prior) {
  const records = new Map();
  // A replacement keeps the database key, which can be the old member's event ID.
  const representativeUrl = normalizeUrl(representative.url);
  for (const member of [...(prior?.scoreMergedItems ?? []), ...(representative.scoreMergedItems ?? [])]) {
    if (normalizeUrl(member.url) !== representativeUrl) {
      records.set(member.id, { ...member, scoreRepresentativeId: representative.id });
    }
  }
  for (const member of absorbed) {
    const id = eventId(member, cfg);
    if (normalizeUrl(member.url) !== representativeUrl) {
      records.set(id, { id, url: member.url, status: "已合并", scoreRepresentativeId: representative.id });
    }
  }
  if (records.size) {
    return { ...representative, scoreMergedIds: [...records.keys()], scoreMergedItems: [...records.values()] };
  }
  delete representative.scoreMergedItems;
  delete representative.scoreMergedIds;
  return representative;
}
