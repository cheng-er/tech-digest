import { config, sources, activeSources, dateAt } from "./config.mjs";
import { eventId, isRollingPage, issueSources, mergeEvent, mergeEvidence, mergeItems, mergeXPostEvidence, normalizeUrl, sameEvent, shareIssueSource, verifiedPostId, xDeliveryAnchor, xEventMatch, xInheritsDelivery, xPostId, materialBody } from "./normalize.mjs";
import { cleanupTempDirs, lock } from "./store.mjs";
import { createLlm } from "./llm.mjs";
import { enrich, snapshot } from "./github.mjs";
import { isFresh, recordSightings, sourceFreshness } from "./freshness.mjs";
import { collectedItem, collectionSource, publishedItem } from "./attribution.mjs";
import { createXBodySupplement } from "./x-body.mjs";
import { isAllowedBuilderPost, isExcludedBuilderPost } from "./x-builders-accounts.mjs";
import { createArticleBodySupplement, hasSupplementedArticleBody } from "./article-body.mjs";
import { eventGroupIndex, groupWithAgy, refreshEventGroups, withEventGroup } from "./event-groups.mjs";
import { attachScoreMembers, chooseXRepresentative, hasNativeRepostRef, mergeScoringInputs, nativeRepostMatch,
  sameScoringEvent, withNativeReposts, xScoringMatch } from "./score-dedupe.mjs";
export function passesHeat(i, s) {
  return Object.entries(s.threshold ?? {}).every(
    ([k, min]) => Number(i.heat?.[k] ?? -1) >= min,
  );
}
export async function defaultCollector(s, ctx) {
  return (await import(`./collectors/${s.id}.mjs`)).collect(s, ctx);
}

const isGrokSource = (s) => s.id === "x-grok-builders" || s.id === "x-grok-discover";
const publicOnlyFromEnv = () => (process.env.TECH_DIGEST_PUBLIC_ONLY ?? process.env.NEWS_HOME_PUBLIC_ONLY) === "1";
const directions = ["hardcore", "tools"];

function scoringPriority(item) {
  if (item.official) return 3;
  if (item.source === "x-grok-builders" && verifiedPostId(item)) return 2;
  if (issueSources.has(item.source) || item.source === "x-builders" ||
      item.sources?.some((source) => source.discovery && source.id === item.source)) return 1;
  return 0;
}

const scoringHeat = (item) => Math.max(0, ...["likes", "points", "stars", "reposts"]
  .map((field) => item.heat?.[field]).filter(Number.isFinite));

const xDeliveryKey = (id) => `x-delivery:${id}`;

function hasDirectXDelivery(store, sent, item, cfg) {
  if (!cfg?.x?.eventDedup?.enabled || !xPostId(sent.url) || !xPostId(item.url)) return false;
  // Inherited acknowledgments record false. Older rows have no confirmation snapshot.
  const recorded = store.get(xDeliveryKey(sent.id));
  const anchor = recorded ?? xDeliveryAnchor(sent, cfg);
  if (xInheritsDelivery(sent, item, anchor, cfg) && sameScoringEvent(sent, item, cfg)) return true;
  if (!anchor || !nativeRepostMatch(sent, item, { primaryOnly: true })) return false;
  const originalId = anchor.repostedId ?? (hasNativeRepostRef(item, anchor.id) ? xPostId(item.url) : null);
  return (item.xPostEvidence ?? []).every((post) => post.id === anchor.id ||
    post.repostedId === anchor.id || (originalId && (post.id === originalId || post.repostedId === originalId)));
}

function reconcileMatches(store, matches, item, representatives, aliases, cfg, before, scoreMembers) {
  if (!matches.length) return { representatives, matches, inherited: [] };
  store.db.exec("BEGIN IMMEDIATE");
  try {
    const lookup = store.db.prepare("SELECT json_extract(data, '$.pushedAt') AS at FROM items WHERE id=?");
    const deliveries = new Map(matches.map(({ id }) => [id, lookup.get(id)?.at]));
    const rootOf = (row) => aliases.get(row.id) ?? row.id;
    const evidenceFor = (row) => before?.get(row.id) ?? row;
    const witnesses = new Set();
    const incomingPostId = xPostId(item.url);
    representatives = representatives.filter(({ id }) => {
      const event = matches.filter((row) => rootOf(row) === id);
      const sent = event.filter((row) => deliveries.get(row.id));
      if (!sent.length) return true;
      const evidence = event.map(evidenceFor);
      const knownPosts = new Set(evidence.flatMap((row) => [xPostId(row.url), ...(row.xPostEvidence ?? []).map((post) => post.id)]));
      const addsMembers = item.xPostEvidence?.some((post) => post.id !== incomingPostId && !knownPosts.has(post.id));
      for (const row of sent) {
        const prior = evidenceFor(row);
        const legacy = !addsMembers && sameScoringEvent(prior, item, cfg, { xEvidence: false });
        if (legacy || hasDirectXDelivery(store, { ...prior, ...mergeXPostEvidence(...evidence, prior) }, item, cfg)) {
          witnesses.add(row.id);
        }
      }
      return sent.some((row) => witnesses.has(row.id));
    });
    const selected = new Set(representatives.map(({ id }) => id));
    matches = matches.filter((row) => selected.has(rootOf(row)));
    const pushedAt = [...witnesses].map((id) => deliveries.get(id)).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
    const needsXEvidence = pushedAt && incomingPostId && representatives.some(({ id }) =>
      !matches.some((row) => rootOf(row) === id && sameScoringEvent(evidenceFor(row), item, cfg, { xEvidence: false })));
    const attached = needsXEvidence ? matches.filter((alias) =>
      witnesses.has(alias.id) || xPostId(alias.url) === incomingPostId) : matches;
    const inherited = pushedAt ? attached.map((alias) => {
      const updated = { ...alias, pushedAt: deliveries.get(alias.id) ?? pushedAt,
        sources: mergeEvidence(alias, ...attached, item), ...mergeXPostEvidence(...attached, item) };
      return xScoringMatch(evidenceFor(alias), item, cfg) && witnesses.has(alias.id)
        ? attachScoreMembers(updated, [item, ...scoreMembers], cfg) : updated;
    }) : [];
    for (const alias of inherited) {
      if (!deliveries.get(alias.id) && xPostId(alias.url)) store.set(xDeliveryKey(alias.id), false);
      store.save(alias);
    }
    if (!pushedAt && representatives.length > 1) store.linkAliases(representatives[0].id, matches);
    store.db.exec("COMMIT");
    return { representatives, matches, inherited };
  } catch (error) {
    store.db.exec("ROLLBACK");
    throw error;
  }
}

function eventRepresentatives(history, matches, publication, now, cfg) {
  const eligible = (i) => !i.heatIneligible && !i.suspicious?.length && deliverable(i, publication, now, cfg);
  const ranked = [...matches].map((id) => history.get(id)).sort((a, b) =>
    Number(eligible(b)) - Number(eligible(a)) ||
    (b.score ?? -1) - (a.score ?? -1) ||
    Number(!!b.official) - Number(!!a.official) ||
    a.id.localeCompare(b.id));
  const selected = [];
  for (const item of ranked) {
    if (selected.some((other) => shareIssueSource(item, other) && !sameEvent(item, other, cfg))) continue;
    selected.push(item);
  }
  return selected;
}

function matchingEventRoots(rows, item, aliases, cfg, { xEvidence = true } = {}) {
  const roots = new Map();
  for (const row of rows) {
    const id = aliases.get(row.id) ?? row.id;
    if (roots.get(id) || !sameScoringEvent(row, item, cfg, { xEvidence })) continue;
    const matchedWithoutLinks = !xEvidence || sameScoringEvent(row, item, cfg, { sharedXLinks: false });
    if (!matchedWithoutLinks && aliases.size) {
      const event = rows.filter((member) => (aliases.get(member.id) ?? member.id) === id);
      if (event.length > 1 && !sameScoringEvent({ ...row, ...mergeXPostEvidence(...event, row) }, item, cfg)) continue;
    }
    roots.set(id, matchedWithoutLinks);
  }
  const linkRoots = new Set([...roots].filter(([, matchedWithoutLinks]) => !matchedWithoutLinks).map(([id]) => id));
  if (linkRoots.size && roots.size > 1) {
    const incomingPostId = xPostId(item.url);
    const candidates = rows.filter((row) => roots.has(row.id) && xPostId(row.url) !== incomingPostId);
    // Older acknowledgments can link the same event through evidence without an alias row.
    const distinct = candidates.some((row, index) => candidates.slice(index + 1)
      .some((other) => (linkRoots.has(row.id) || linkRoots.has(other.id)) &&
        !sameScoringEvent(row, other, cfg, { sharedXLinks: false })));
    if (distinct) for (const id of linkRoots) roots.delete(id);
  }
  return new Set(roots.keys());
}

function batchQuoteRoots(pending, historical, before, aliases, cfg) {
  const sentRoots = new Set(before.filter((row) => row.pushedAt).map(({ id }) => aliases.get(id) ?? id));
  const targets = historical.flatMap((row) => {
    const roots = matchingEventRoots(before, row, aliases, cfg);
    const [id] = roots;
    return roots.size === 1 && !sentRoots.has(id) ? [[row, id]] : [];
  });
  const matches = new Map();
  for (const row of pending) {
    if (!xPostId(row.url)) continue;
    const roots = new Set();
    for (const [other, id] of targets) {
      if (xEventMatch(row, other, cfg, { sharedXLinks: false, primaryOnly: true, directQuotes: true }) &&
          sameEvent(row, other, cfg, { sharedXLinks: false, primaryOnly: true })) roots.add(id);
    }
    if (roots.size === 1) matches.set(row, roots);
  }
  return matches;
}

function prepareIncoming(incoming, before, originalAliases, history, store, cfg) {
  const pending = [], historical = new Map();
  const refreshed = new Set();
  for (const incomingRow of withNativeReposts(incoming, before, cfg)) {
    const postId = cfg.x?.eventDedup?.enabled && xPostId(incomingRow.url);
    if (!postId) {
      pending.push(incomingRow);
      continue;
    }
    const row = incomingRow.xPostEvidence ? { ...incomingRow,
      xPostEvidence: incomingRow.xPostEvidence.filter((post) => post.id === postId) } : incomingRow;
    const sent = before.filter((item) => item.pushedAt && xPostId(item.url) === postId &&
      sameEvent(item, row, cfg, { xEvidence: false }));
    if (sent.length) {
      // Refresh the confirmed post alone before it can join any batch candidate.
      for (const { id } of sent) {
        const old = history.get(id);
        const updated = { ...old, sources: mergeEvidence(old, row), ...mergeXPostEvidence(old, row) };
        store.save(updated);
        history.set(id, updated);
      }
      refreshed.add(postId);
    } else if (matchingEventRoots(before, row, originalAliases, cfg).size) {
      const samePost = historical.get(postId) ?? [];
      samePost.push(row);
      historical.set(postId, samePost);
    } else {
      pending.push(row);
    }
  }
  // A post with a historical match must prove that match by itself.
  const historicalMerges = [...historical].sort(([a], [b]) => a.localeCompare(b))
    .map(([, rows]) => mergeScoringInputs(rows, cfg));
  const historicalItems = historicalMerges.flatMap(({ items }) => items);
  const linkedQuotes = batchQuoteRoots(pending, historicalItems, before, originalAliases, cfg);
  const quoteRoots = new Map([...linkedQuotes].flatMap(([row, roots]) =>
    mergeItems([row], cfg, { xEvidence: false }).map((item) => [item, roots])));
  const pendingMerge = mergeScoringInputs(pending.filter((row) => !linkedQuotes.has(row)), cfg);
  const pendingItems = pendingMerge.items;
  const scoreMembers = new Map([...historicalMerges, pendingMerge].flatMap(({ members }) => [...members]));
  return { merged: [...historicalItems, ...quoteRoots.keys(), ...pendingItems],
    historical: new Set(historicalItems), quoteRoots, scoreMembers, refreshed: refreshed.size };
}

function resumeDeferredGrokPosts(batches, existing, now, cfg) {
  if (!cfg.articleBody?.enabled) return;
  const grokBatches = batches.filter(({ source, health }) => isGrokSource(source) && health.status === "正常");
  const seen = new Set(grokBatches.flatMap(({ rows }) => rows.map((row) => xPostId(row.url))));
  for (const { source, rows } of grokBatches) {
    for (const item of existing) {
      if (item.source !== source.id || !item.articleBodyDeferral || item.pushedAt ||
          item.score != null || item.status === "已评分" || item.heatIneligible) continue;
      const id = xPostId(item.url);
      const age = Date.parse(now) - Date.parse(item.publishedAt);
      if (!id || seen.has(id) || !(age >= 0 && age <= (source.maxAgeHours ?? cfg.maxAgeHours) * 3600000)) continue;
      if (source.id === "x-grok-builders" && !isAllowedBuilderPost(item)) continue;
      rows.push(item);
      seen.add(id);
    }
  }
}

export async function collect({
  store,
  cfg = config,
  sourceList = activeSources,
  collector = defaultCollector,
  scorer,
  grouper,
  grokRunner,
  credentials = {},
  fetcher,
  lookup,
  now = new Date().toISOString(),
  publicOnly = publicOnlyFromEnv(),
  prepare = false,
  lockHeld = false,
}) {
  // The one-shot runner owns the same lock across collection and delivery.
  const release = lockHeld ? undefined : lock(store.dir);
  try {
    const date = dateAt(now, cfg.timezone),
      ctx = { store, cfg, credentials, fetcher, lookup, now, date, publicOnly, grokRunner,
        fxRequests: new Map(), articleRequests: new Map(), publisherDates: new Map() };
    const existing = store.items().map(collectedItem);
    const publication = publicationFilter(store, existing, sourceList);
    const noteDate = (url, publishedAt) => {
      const normalized = normalizeUrl(url);
      if (normalized && Number.isFinite(Date.parse(publishedAt)) && !isRollingPage(normalized, cfg))
        ctx.publisherDates.set(normalized, publishedAt);
    };
    for (const { source, state } of publication.values()) {
      if (source.official)
        for (const [url, sighting] of Object.entries(state?.seen ?? {})) noteDate(url, sighting.publishedAt);
    }
    for (const item of existing) {
      if (publication.get(item.source)?.source.official || (item.official && !publication.has(item.source)))
        noteDate(item.url, item.publishedAt);
    }
    const batches = [];
    let failed = 0,
      succeeded = 0,
      counts = {};
    const acquisitionOrder = sourceList.toSorted((left, right) =>
      Number(right.official === true) - Number(left.official === true));
    for (const s of acquisitionOrder) {
      const health = store.get("source:" + s.id, {
        id: s.id,
        status: "未采集",
        lastAttempt: null,
        count: 0,
        error: null,
        lastSuccess: null,
        consecutiveFailures: 0,
      });
      delete health.articleEvidence;
      delete health.xBody;
      delete health.articleBody;
      const freshness = publication.get(s.id)?.state;
      const c = { ...ctx, status: "正常", freshness };
      try {
        let rows = await collector(s, c);
        if (s.id === "simonw") {
          const bodies = new Map(rows.filter((row) => row.content && row.content !== "[object Object]" &&
            row.content !== row.title && !/^https?:\/\/\S+$/.test(row.content))
            .map((row) => [normalizeUrl(row.url), row.content]));
          // An ack can arrive after the history snapshot, while the feed is in flight.
          const replaceBody = store.db.prepare(
            "UPDATE items SET data=json_set(data, '$.content', ?, '$.score', NULL, '$.summary', NULL, " +
            "'$.reason', NULL, '$.status', '未评分') WHERE id=? AND json_extract(data, '$.pushedAt') IS NULL"
          );
          for (const old of existing) {
            if (old.source !== s.id || old.content !== "[object Object]") continue;
            const url = normalizeUrl(old.url);
            if (!url || !bodies.has(url)) continue;
            replaceBody.run(bodies.get(url), old.id);
          }
        }
        if (s.official) for (const row of rows) noteDate(row.url, row.publishedAt);
        counts[s.id] = rows.length;
        health.status = c.status;
        delete health.groupFailures;
        if (c.articleEvidence) health.articleEvidence = c.articleEvidence;
        health.lastAttempt = now;
        health.count = rows.length;
        const successful = c.status === "正常" && !c.reused;
        recordSightings(store, s, freshness, rows, now, {
          successful, articleChecks: c.articleChecks,
        });
        if (successful) {
          health.lastSuccess = c.metrics?.at ?? now;
          health.consecutiveFailures = 0;
          health.error = null;
        }
        if (isGrokSource(s)) {
          for (const row of rows) {
            const post = verifiedPostId(row);
            const old = post && existing.find((i) => !i.pushedAt && verifiedPostId(i) === post);
            if (!old || passesHeat(row, s)) continue;
            const latest = mergeItems([old, row], cfg)[0];
            if (passesHeat(latest, s)) continue;
            // Synchronize withdrawals before the heat filter can discard them.
            if (materialBody(old) !== materialBody(latest))
              Object.assign(latest, { score: null, summary: null, reason: null, status: "未评分" });
            else if (old.summary && old.url !== latest.url)
              latest.summary = old.summary.replace(/\n原文：[^\n]+$/, "\n原文：" + latest.url);
            const update = saveUnpushedItem(store, { ...latest, heatIneligible: true, lastSeen: now });
            if (update.changes) old.heatIneligible = true;
          }
        }
        rows = rows
          .filter((i) => passesHeat(i, s))
          .filter(
            (i) =>
              !s.aiOnly ||
              (s.aiKeywordPatterns
                ? s.aiKeywordPatterns.some((pattern) => new RegExp(pattern, "iu").test(i.title + " " + i.content))
                : cfg.aiKeywords.some((k) => (i.title + " " + i.content).toLowerCase().includes(k))),
          )
          .filter((i) => isFresh(i, s, freshness, now, cfg));
        if (!isGrokSource(s)) rows = rows.slice(0, s.maxPerSource ?? cfg.maxPerSource);
        batches.push({ source: s, rows, health });
        if (successful) succeeded++;
      } catch (e) {
        failed++;
        health.status = "失败";
        health.lastAttempt = now;
        health.consecutiveFailures++;
        health.error = /^(HTTP \d+|No articles parsed|Source feed is stale|Invalid source feed timestamp)$/.test(e.message) ||
          e.message === "Grok 帖子数组不完整或JSON无效"
          ? e.message
          : "采集或解析失败";
        health.count = 0;
      }
      if (c.metrics) health.grok = c.metrics;
      store.set("source:" + s.id, health);
    }
    resumeDeferredGrokPosts(batches, existing, now, cfg);
    const supplement = createXBodySupplement(ctx);
    const articleSupplement = createArticleBodySupplement(ctx);
    const articleOrder = (s) => s.id.startsWith("github-") ? 0 : s.id === "show-hn" ? 1 :
      isGrokSource(s) ? 3 : 2;
    const healthUpdates = new Map();
    for (const batch of batches) {
      const { source, rows, health } = batch;
      if (isGrokSource(source)) continue;
      const metrics = await supplement.enrich(source, rows);
      if (metrics) healthUpdates.set(source.id, { ...health, xBody: metrics });
      if (source.id === "x-builders") {
        batch.rows = rows.filter((row) => {
          const id = xPostId(row.url);
          if (!id) return true;
          const handle = new URL(row.url).pathname.split("/")[1];
          const links = row.xPostEvidence?.find((post) => post.id === id)?.externalLinks ?? [];
          return !isExcludedBuilderPost(handle, row.content, ...links);
        });
      }
    }
    for (const batch of batches.toSorted((a, b) => articleOrder(a.source) - articleOrder(b.source))) {
      const articleMetrics = await articleSupplement.enrich(batch.source, batch.rows);
      if (articleMetrics) {
        const base = healthUpdates.get(batch.source.id) ?? batch.health;
        healthUpdates.set(batch.source.id, { ...base, articleBody: articleMetrics });
      }
    }
    for (const [id, nextHealth] of healthUpdates) store.set("source:" + id, nextHealth);
    const incoming = batches.flatMap(({ rows }) => rows);
    supplement.persist();
    articleSupplement.persist();
    const history = new Map(store.items().map((item) => [item.id, collectedItem(item)]));
    const aliases = store.eventAliases();
    const originalHistory = new Map(existing.map((item) => [item.id, item]));
    const originalAliases = new Map(aliases);
    const { merged, historical, quoteRoots, scoreMembers, refreshed } = prepareIncoming(incoming, existing, originalAliases, history, store, cfg);

    let enrichment = 0;
    const llm = createLlm(ctx, scorer);
    const prepared = new Map();
    const preparedXInputs = new Map();
    const scoreContexts = new Map();
    let scoringDeduplicated = 0;
    const countScoreInputs = (rows, prior) => rows.filter((row) => llm.enabled && !row.suspicious?.length &&
      row.score == null && Object.hasOwn(cfg.quotas, row.direction) &&
      !prior?.scoreMergedIds?.includes(eventId(row, cfg))).length;
    // The representative may keep a past source, but deferrals follow the fetched URL.
    const deferredBodyUrls = new Set(incoming.filter((item) => item.articleBodyDeferred)
      .map((item) => normalizeUrl(item.url)));
    const previousCollectAt = store.get("lastCollect")?.at;
    for (let i of merged) {
      const incomingItem = i;
      const absorbed = scoreMembers.get(i) ?? [];
      let { scoreContext } = i;
      const { source } = i;
      delete i.scoreContext;
      delete i.articleBodyDeferred;
      const rows = [...history.values()];
      const useOriginalHistory = cfg.x?.eventDedup?.enabled && xPostId(i.url);
      const matched = useOriginalHistory
        ? quoteRoots.get(i) ?? matchingEventRoots(existing, i, originalAliases, cfg, { xEvidence: historical.has(i) })
        : matchingEventRoots(rows, i, aliases, cfg);
      const matchedRoots = new Set([...matched].map((id) => aliases.get(id) ?? id));
      const ranked = eventRepresentatives(history, matchedRoots, publication, now, cfg);
      const roots = new Set(ranked.map((root) => root.id));
      const candidates = rows.filter((x) => roots.has(aliases.get(x.id) ?? x.id));
      const { representatives: [old], matches, inherited } = reconcileMatches(store, candidates, i, ranked, aliases, cfg,
        useOriginalHistory ? originalHistory : null, absorbed);
      if (inherited.length) {
        const sent = candidates.find((row) => inherited.some((alias) => alias.id === row.id) &&
          xScoringMatch(originalHistory.get(row.id) ?? row, i, cfg));
        if (sent) scoringDeduplicated += countScoreInputs([i, ...absorbed], sent);
        for (const alias of inherited) {
          history.set(alias.id, alias);
          prepared.delete(alias.id);
          scoreContexts.delete(alias.id);
        }
        continue;
      }
      const historicalXMerge = old && xScoringMatch(old, i, cfg);
      if (old) {
        for (const alias of matches) {
          if (alias.id === old.id) continue;
          aliases.set(alias.id, old.id);
          prepared.delete(alias.id);
          scoreContexts.delete(alias.id);
        }
        const canKeepOld = deliverable(old, publication, now, cfg);
        const keepScoredX = historicalXMerge && !old.suspicious?.length && old.score != null;
        let representative = { ...i };
        if (keepScoredX) representative = { ...old };
        else if (canKeepOld) representative = historicalXMerge
          ? { ...chooseXRepresentative([old, i], cfg) } : mergeEvent(old, i);
        const repUrl = normalizeUrl(representative.url);
        if (repUrl && repUrl === normalizeUrl(old.url) && hasSupplementedArticleBody(old.content) && !hasSupplementedArticleBody(representative.content)) {
          representative.content = old.content;
        } else if (
          repUrl && repUrl === normalizeUrl(i.url) &&
          old.score == null && old.status === "未评分" &&
          hasSupplementedArticleBody(i.content) &&
          (!hasSupplementedArticleBody(representative.content) ||
            (i.content.includes("\n\n高赞评论：\n") && !String(representative.content ?? "").includes("\n\n高赞评论：\n")))
        ) {
          representative.content = i.content;
        }
        representative.sources = mergeEvidence(representative, ...matches, i);
        Object.assign(representative, mergeXPostEvidence(...matches, i, representative));
        const sighting = publication.get(representative.source)?.state?.seen[representative.url];
        if (sighting?.publishedAt && !issueSources.has(representative.source) && !isRollingPage(representative.url, cfg))
          representative.publishedAt = sighting.publishedAt;
        if (!historicalXMerge) representative.suspicious = i.suspicious ?? [];
        const samePost = verifiedPostId(old) && verifiedPostId(old) === verifiedPostId(representative);
        const refreshedBody = !verifiedPostId(representative) ? supplement.contentFor(i, old, representative) : undefined;
        if (refreshedBody !== undefined) {
          representative.content = i.source === "x-builders" && repUrl === normalizeUrl(i.url)
            ? articleSupplement.refreshXContent(i, old, refreshedBody) : refreshedBody;
          scoreContext = undefined;
          scoreContexts.delete(old.id);
        }
        const changed = samePost || refreshedBody !== undefined
          ? materialBody(old) !== materialBody(representative)
          : representative.url !== old.url;
        const summary = !changed && samePost && old.summary && old.url !== representative.url
          ? old.summary.replace(/\n原文：[^\n]+$/, "\n原文：" + representative.url)
          : old.summary;
        if (representative.source === "ainews" && old.source === "ainews" && old.score != null && !changed)
          representative.title = old.title;
        i = {
          ...representative,
          id: old.id,
          firstSeen: old.firstSeen,
          score: changed ? null : old.score,
          summary: changed ? null : summary,
          reason: changed ? null : old.reason,
          status: changed ? "未评分" : old.status,
          sources: representative.sources,
        };
      } else
        i = {
          ...i,
          id: eventId(i, cfg),
          firstSeen: issueSources.has(i.source) || isRollingPage(i.url, cfg)
            ? now
            : publication.get(i.source)?.state?.seen[i.url]?.firstSeen ?? now,
          score: null,
          summary: null,
          reason: null,
          status: "未评分",
        };
      if (old?.summaryContext && i.score != null && !i.summary) i.summaryContext = old.summaryContext;
      else delete i.summaryContext;
      i.lastSeen = now;
      i.date = date;
      delete i.heatIneligible;
      i.suspicious ??= [];
      if (i.repo) {
        snapshot(i, ctx);
        const cached = store.get("repo-evidence:" + i.repo)?.date === date;
        if (cached || enrichment < cfg.github.enrichLimit) {
          i = await enrich(i, ctx);
          if (!cached) enrichment++;
        } else {
          i.evidenceStatus = "unverified";
          i.suspicious.push("元数据核查配额耗尽");
        }
      }
      if (i.suspicious.length) {
        delete i.summaryContext;
        i.status = "可疑";
        i.score = null;
        i.summary = null;
        i.reason = null;
      }
      const url = normalizeUrl(i.url);
      if (deferredBodyUrls.has(url)) {
        const prior = originalHistory.get(i.id);
        const deferral = prior && normalizeUrl(prior.url) === url ? prior.articleBodyDeferral : undefined;
        const consecutive = deferral && prior.lastSeen === previousCollectAt;
        i.articleBodyDeferral = {
          rounds: consecutive ? deferral.rounds + 1 : 1,
          firstDeferredAt: deferral?.firstDeferredAt ?? now,
        };
      } else {
        delete i.articleBodyDeferral;
      }
      const skipped = historicalXMerge && i.url !== incomingItem.url ? [incomingItem, ...absorbed] : absorbed;
      const switchedRepresentative = historicalXMerge && normalizeUrl(old.url) !== url;
      const prior = historicalXMerge ? originalHistory.get(old.id) : old;
      scoringDeduplicated += countScoreInputs(skipped, prior);
      if (switchedRepresentative && preparedXInputs.has(i.id)) {
        scoringDeduplicated += countScoreInputs([preparedXInputs.get(i.id)], prior);
        preparedXInputs.delete(i.id);
      }
      i = attachScoreMembers(i, switchedRepresentative ? [...skipped, old] : skipped, cfg, old);
      store.save(i);
      history.set(i.id, i);
      if (prepared.get(i.id)?.url !== i.url) scoreContexts.delete(i.id);
      prepared.set(i.id, i);
      if (useOriginalHistory && i.url === incomingItem.url) preparedXInputs.set(i.id, i);
      if (scoreContext && i.source === source && normalizeUrl(i.url) === normalizeUrl(incomingItem.url)) {
        scoreContexts.set(i.id, scoreContext);
      }
    }
    // A collector can report a post only once. Keep a failed group eligible until its freshness window closes.
    for (const item of history.values()) {
      if (!prepared.has(item.id) && item.scoreMergedItems?.length && item.score === null &&
          !item.articleBodyDeferral && isAvailable(item, aliases) && deliverable(item, publication, now, cfg)) {
        prepared.set(item.id, { ...item, date });
      }
    }
    const scoreItems = [];
    let scoringDeferred = 0, scoringForced = 0;
    const maxDeferredRounds = cfg.articleBody?.scoringMaxDeferredRounds ?? 3;
    const maxDeferredAge = (cfg.articleBody?.scoringMaxDeferredHours ?? 24) * 3600000;
    for (const direction of directions) {
      for (const i of [...prepared.values()].filter(i => i.direction === direction && !i.suspicious.length && i.score === null)) {
        if (!llm.enabled) continue;
        if (i.articleBodyDeferral &&
            !(i.articleBodyDeferral.rounds >= maxDeferredRounds || Date.parse(now) - Date.parse(i.firstSeen) > maxDeferredAge)) {
          scoringDeferred++;
          continue;
        }
        scoreItems.push(i);
      }
    }
    scoreItems.sort((left, right) => scoringPriority(right) - scoringPriority(left) ||
      (scoringPriority(left) === 0 ? scoringHeat(right) - scoringHeat(left) : 0));
    const scoreSize=llm.metrics.backend==='agy' ? cfg.llm.agy.scoreBatchSize : 1;
    while (scoreItems.length) {
      const batch=reserveBatch(ctx,scoreItems,'score',scoreSize);
      if (!batch.length) continue;
      scoringForced += batch.filter((item) => item.articleBodyDeferral).length;
      const inputs = batch.map(({ ainewsIdentityTitle, ...item }) => publishedItem({
        ...item,
        ...(item.source === "ainews" && ainewsIdentityTitle !== undefined && { title: ainewsIdentityTitle }),
        ...(scoreContexts.has(item.id) && { content: scoreContexts.get(item.id) }),
      }));
      const results=await llm.batch(inputs,'score');
      for (const i of batch) {
        const x=results.get(i.id);
        if (x) {
          if (directions.includes(x.direction) &&
              publication.get(i.source)?.source.allowedDirections?.includes(x.direction)) i.direction=x.direction;
          // Caps apply to the final direction.
          const capped=llm.cap(x, i.direction);
          if (scoreContexts.has(i.id)) i.summaryContext = scoreContexts.get(i.id);
          i.score=capped.score; i.reason=x.reason; i.summary=null; i.status='已评分'; delete i.scoringError;
          if (capped.caps) {i.rawScore=capped.rawScore; i.scoreCaps=capped.caps;} else {delete i.rawScore; delete i.scoreCaps;}
        } else { i.status='未评分'; i.scoringError='评分请求或响应无效'; }
        saveUnpushedItem(store, i);
      }
    }
    if (prepare) await prepareDelivery(ctx, { llm, grouper, publication });
    store.set("lastCollect", { at: now, date, failed, counts, scoringDeduplicated, scoringDeferred, scoringForced });
    return {
      schemaVersion: 1,
      date,
      collected: incoming.length,
      merged: merged.length + refreshed,
      failed,
      succeeded,
      counts,
    };
  } finally {
    cleanupTempDirs(store.dir, { now });
    release?.();
  }
}
function publicationFilter(store, items, sourceList = []) {
  const definitions = new Map([...sources, ...sourceList].map((s) => [s.id, s]));
  return new Map([...definitions.values()].map((s) =>
    [s.id, { source: s, state: sourceFreshness(store, s, items) }],
  ));
}
function deliverable(item, publication, now, cfg) {
  const definition = publication.get(collectionSource(item));
  return isFresh(item, definition?.source, definition?.state, now, cfg);
}
function isAvailable(item, aliases) {
  return !item.pushedAt && !item.heatIneligible && !aliases.has(item.id);
}

function saveUnpushedItem(store, item) {
  // An ack can arrive while the scoring request is in flight.
  return store.db.prepare("UPDATE items SET data=? WHERE id=? AND json_extract(data, '$.pushedAt') IS NULL")
    .run(JSON.stringify(publishedItem(item)), item.id);
}
const bySelectionRank = (a, b) => b.score - a.score || a.id.localeCompare(b.id);

function groupingCandidates(items, date, cfg, aliases, publication, now) {
  return items.filter((item) => item.date === date && isAvailable(item, aliases) &&
    !item.suspicious.length && item.sources?.length && directions.includes(item.direction) &&
    Number.isFinite(item.score) && item.score >= cfg.selectionScore - (cfg.eventGroups?.scoreMargin ?? 1) &&
    deliverable(item, publication, now, cfg));
}

function isSummaryCandidate(item, cfg) {
  return directions.includes(item.direction) && item.score >= cfg.selectionScore && !item.suspicious.length && item.sources?.length;
}

function isDigestCandidate(item, cfg) {
  return isSummaryCandidate(item, cfg) && item.summary;
}

function summaryCandidates(candidates, cfg, groups) {
  return directions.flatMap((direction) => candidates
    .filter((item) => item.direction === direction && isSummaryCandidate(item, cfg) &&
      (!groups.has(item.id) || groups.get(item.id).representative.id === item.id))
    .sort(bySelectionRank).slice(0, cfg.quotas[direction]));
}

// Reserve only the batch being dispatched, not the remaining queued work.
function reserveBatch({ store, cfg, date }, items, phase, size) {
  const key='gemini-'+phase+':'+date, accepted=[], rejected=[];
  store.db.exec("BEGIN IMMEDIATE");
  try {
    while (items.length && accepted.length < size) {
      const i=items.shift();
      const dirKey=key+':'+i.direction;
      const directionUsed = phase === 'score' ? store.get(dirKey, 0) : 0;
      const directionLimit = cfg.gemini.scoringByDirection[i.direction];
      if (store.get(key,0) >= (phase==='score' ? cfg.gemini.scoringDailyLimit : cfg.gemini.summaryDailyLimit) ||
          phase==='score' && directionUsed >= directionLimit) {
        rejected.push(i); continue;
      }
      store.set(key,store.get(key,0)+1);
      if (phase==='score') store.set(dirKey,directionUsed+1);
      accepted.push(i);
    }
    store.db.exec("COMMIT");
  } catch(e) {
    store.db.exec("ROLLBACK");
    throw e;
  }
  for (const i of rejected) {
    i.status='未评分'; i.scoringError=phase==='score'?'评分日条目上限':'摘要日条目上限';
    saveUnpushedItem(store, i);
  }
  return accepted;
}

export async function prepareDelivery(ctx, options = {}) {
  const { store, cfg, date, now } = ctx;
  try {
    const items = store.items();
    const aliases = store.eventAliases();
    const publication = options.publication ?? publicationFilter(store, items);
    const pending = groupingCandidates(items, date, cfg, aliases, publication, now);
    if (!pending.length) return;
    const llm = options.llm ?? createLlm(ctx, options.scorer, options.metrics);
    const { onlyNewSummaries = false, grouper = llm.metrics.backend === "agy" ? groupWithAgy : undefined } = options;
    const available = (items) => items.filter((item) =>
      item.date === date && isAvailable(item, aliases) &&
      !item.suspicious.length && deliverable(item, publication, now, cfg));
    await refreshEventGroups(ctx, pending, grouper);
    const stored = store.items();
    const candidates = available(stored);
    const groups = eventGroupIndex(store, date, cfg,
      candidates.filter((item) => isSummaryCandidate(item, cfg)), stored);
    const summaryItems=[];
    const selected = summaryCandidates(candidates, cfg, groups);
    const before = onlyNewSummaries ? new Set(summaryCandidates(candidates, cfg, new Map()).map(({ id }) => id)) : null;
    for (const i of selected) {
      if (before?.has(i.id)) continue;
      if (i.summary) continue;
      if (!llm.enabled) {
        i.status='未评分'; i.scoringError='摘要请求或响应无效'; saveUnpushedItem(store, i); continue;
      }
      summaryItems.push(i);
    }
    const summarySize=llm.metrics.backend==='agy' ? cfg.llm.agy.summaryBatchSize : 1;
    while (summaryItems.length) {
      const batch=reserveBatch(ctx, summaryItems,'summary',summarySize);
      if (!batch.length) continue;
      const inputs = batch.map(({ summaryContext, ...item }) =>
        summaryContext ? { ...item, content: summaryContext } : item);
      const results=await llm.batch(inputs,'summary');
      for(const i of batch) {
        const x=results.get(i.id);
        if(x) {delete i.summaryContext; i.summary=x.summary+'\n原文：'+i.url; i.status='已评分'; delete i.scoringError;}
        else {i.status='未评分'; i.scoringError='摘要请求或响应无效';}
        saveUnpushedItem(store, i);
      }
    }
  } finally {
    cleanupTempDirs(store.dir, { now });
  }
}

export function digest(store, date = dateAt(new Date()), cfg = config, now, publication) {
  const stored = store.items(), lastCollect = store.get("lastCollect");
  const aliases = store.eventAliases();
  const freshness = publication ?? publicationFilter(store, stored);
  const reference = now ?? (lastCollect?.date === date ? lastCollect.at : null);
  const items = stored.filter((i) => i.date === date && isAvailable(i, aliases) &&
    deliverable(i, freshness, reference ?? i.lastSeen, cfg)).map(publishedItem);
  const eligible = items.filter((item) => isDigestCandidate(item, cfg));
  const indexed = eventGroupIndex(store, date, cfg, eligible, stored);
  const groups = {};
  for (const d of directions)
    groups[d] = eligible
      .filter(
        (i) =>
          i.direction === d &&
          (!indexed.has(i.id) || indexed.get(i.id).representative.id === i.id),
      )
      .sort(bySelectionRank)
      .slice(0, cfg.quotas[d])
      .map((item) => withEventGroup(item, indexed.get(item.id)));
  return {
    schemaVersion: 1,
    date,
    timezone: cfg.timezone,
    groups,
    unscored: items.filter((i) => i.status === "未评分"),
    excluded: items.filter((i) => i.status === "可疑"),
    sources: sourceStatus(store),
    llm: store.get("llm-last"),
    lastCollect,
  };
}
export function alerts(store, cfg = config, now = store.get("lastCollect")?.at) {
  const items = store.items();
  const freshness = publicationFilter(store, items);
  const aliases = store.eventAliases();
  const indexedByDate = new Map();
  const freshAtRead = (item) => deliverable(item, freshness, now ?? item.lastSeen, cfg);
  const groupsFor = (date) => {
    if (!indexedByDate.has(date)) {
      const available = items.filter((item) => item.date === date && isAvailable(item, aliases));
      const eligible = available.filter((item) => isDigestCandidate(item, cfg) && freshAtRead(item));
      indexedByDate.set(date, eventGroupIndex(store, date, cfg, eligible, items));
    }
    return indexedByDate.get(date);
  };
  const emitted = new Set();
  const selected = store.db
      .prepare(
        `SELECT a.data, i.data AS currentItem FROM alerts a
         LEFT JOIN event_aliases e ON e.id=a.id
         LEFT JOIN items i ON i.id=COALESCE(e.representative,a.id)
         WHERE a.acked=0 AND (json_extract(a.data,'$.type')!='event'
           OR (i.id IS NOT NULL AND json_extract(i.data,'$.pushedAt') IS NULL))
         ORDER BY a.date,a.id`,
      )
      .all()
      .map((r) => {
        const alert = JSON.parse(r.data);
        if (alert.type === "event") {
          // Keep historical alerts aligned with the current digest representative.
          const item = JSON.parse(r.currentItem);
          const group = groupsFor(item.date).get(item.id);
          alert.item = withEventGroup(publishedItem(group?.representative ?? item), group);
          alert.id = alert.item.id;
        }
        return alert;
      })
      .filter((a) => {
        if (a.type !== "event") return true;
        const i = a.item;
        if (emitted.has(i.id) || !isAvailable(i, aliases) || !(i.score >= cfg.alertScore) ||
            !i.summary || i.suspicious.length || !freshAtRead(i))
          return false;
        emitted.add(i.id);
        return true;
      });
  return { schemaVersion: 1, alerts: selected };
}
export function ack(store, id, now = new Date().toISOString()) {
  // The runner commits acknowledgements and the delivery receipt together.
  const ownTransaction = !store.db.isTransaction;
  if (ownTransaction) store.db.exec("BEGIN IMMEDIATE");
  try {
    const a = store.db.prepare("SELECT id FROM alerts WHERE id=?").get(id),
      items = store.items(),
      i = items.find((i) => i.id === id);
    if (!a && !i) throw Error("Unknown item or alert id");
    store.db.prepare("UPDATE alerts SET acked=1 WHERE id=?").run(id);
    if (i) {
      const aliases = store.eventAliases();
      const representative = aliases.get(id) ?? id;
      const event = items.filter((item) => (aliases.get(item.id) ?? item.id) === representative);
      const primary = event.find((item) => item.id === representative);
      if (primary && !primary.pushedAt) {
        const anchor = xDeliveryAnchor({ ...primary, ...mergeXPostEvidence(...event, primary) }, config);
        if (anchor) store.set(xDeliveryKey(primary.id), anchor);
      }
      const updateAlert = store.db.prepare("UPDATE alerts SET acked=1 WHERE id=?");
      for (const item of event) {
        if (item.id !== representative && !item.pushedAt && xPostId(item.url)) store.set(xDeliveryKey(item.id), false);
        updateAlert.run(item.id);
        store.save({ ...item, pushedAt: now });
      }
    }
    if (ownTransaction) store.db.exec("COMMIT");
  } catch (e) {
    if (ownTransaction) store.db.exec("ROLLBACK");
    throw e;
  }
  return { schemaVersion: 1, id, acked: true };
}
export function quotaStatus(store, now = new Date(), cfg = config) {
  const date = dateAt(now, cfg.timezone);
  const scoringKey = `gemini-score:${date}`;
  const summaryKey = `gemini-summary:${date}`;
  const rows = store.db.prepare(
    "SELECT key, data FROM kv WHERE key IN (?, ?) OR key GLOB ?",
  ).all(scoringKey, summaryKey, `${scoringKey}:*`);
  const used = new Map(rows.map(({ key, data }) => [key, JSON.parse(data)]));
  const remaining = (key, limit) => Math.max(0, limit - (used.get(key) ?? 0));
  return {
    date,
    scoringRemaining: remaining(scoringKey, cfg.gemini.scoringDailyLimit),
    scoringByDirectionRemaining: Object.fromEntries(
      directions.map((direction) => [
        direction, remaining(`${scoringKey}:${direction}`, cfg.gemini.scoringByDirection[direction]),
      ]),
    ),
    summaryRemaining: remaining(summaryKey, cfg.gemini.summaryDailyLimit),
  };
}

export function sourceStatus(store, list = activeSources) {
  return list.map((s) =>
    store.get("source:" + s.id, {
      id: s.id,
      status: s.type === "x" ? "未配置" : "未采集",
      lastSuccess: null,
      lastAttempt: null,
      consecutiveFailures: 0,
      count: 0,
      error: null,
    }),
  );
}
