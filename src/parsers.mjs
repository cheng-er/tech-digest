import { XMLParser, XMLValidator } from "fast-xml-parser";
import { load } from "cheerio";
import { config, buildersAccounts, sources } from "./config.mjs";
import { isRollingPage, itemId, normalizeUrl, xPostId } from "./normalize.mjs";
import { isExcludedBuilderPost } from "./x-builders-accounts.mjs";
const arr = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);
const clean = (x) =>
  typeof x === "string"
    ? load(x).text().replace(/\s+/g, " ").trim()
    : String(x ?? "");
// Atom text constructs with attributes (e.g. <summary type="html">) parse to
// {"#text", "@type"}; escaped HTML is decoded once here and its tags are
// stripped by clean(). Plain strings pass through unchanged.
const feedText = (x) => {
  if (x == null || typeof x !== "object") return x;
  const text = x["#text"];
  if (typeof text !== "string") return "";
  return x["@type"] === "html" ? load(text).text() : text;
};
function feedContent(entry) {
  let content = feedText(entry.description ?? entry.summary ?? entry.content);
  let length = clean(content).length;
  for (const value of [entry["content:encoded"], entry.content]) {
    const full = feedText(value);
    if (full == null || full === content) continue;
    const fullLength = clean(full).length;
    if (fullLength > length) {
      content = full;
      length = fullLength;
    }
  }
  return content;
}
const number = (x) => Number(String(x ?? 0).replace(/[^\d.]/g, "")) || 0;
const section = /^(?:announcements?|annonces?|categor(?:y|ies)|tags?|topics?|archives?|index|page|newsroom)$/i;
const genericTitle = /^(?:(?:all|latest|company) )?(?:news|blog|announcements?|updates?|releases?|articles?|newsroom|press releases?|categories|archives?|publications|actualités|annonces|新闻|公告|全部文章)$/i;
export function isArticleLink(s, url, title) {
  const listing = new URL(normalizeUrl(s.url));
  const normalized = normalizeUrl(url);
  if (!normalized) return false;
  const u = new URL(normalized);
  if (u.origin !== listing.origin || !u.pathname.includes(s.articlePattern)) return false;
  const segments = u.pathname.slice(u.pathname.indexOf(s.articlePattern) + s.articlePattern.length)
    .split("/").filter(Boolean);
  return segments.length > 0 && !segments.some((part) => section.test(part)) &&
    !genericTitle.test(clean(title).replace(/[\s:：.!]+$/, ""));
}

function publicationDate(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/\d{4}/.test(trimmed)) return null;
  const dateOnly = /^[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4}$/.test(trimmed);
  const parsed = Date.parse(dateOnly ? `${trimmed} UTC` : trimmed);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

export function articlePublication(body, { labeledOnly = false } = {}) {
  const $ = load(body);
  const meta = publicationDate($('meta[property="article:published_time"]').attr("content"));
  if (meta) return meta;
  for (const script of $('script[type="application/ld+json"]').toArray()) {
    let data;
    try {
      data = JSON.parse($(script).text());
    } catch {
      continue;
    }
    for (const node of arr(data).flatMap((x) => [x, ...arr(x?.["@graph"])])) {
      const value = publicationDate(node?.datePublished);
      if (value) return value;
    }
  }
  const marked = publicationDate($('time[itemprop="datePublished"]').attr("datetime"));
  if (marked) return marked;
  if (labeledOnly) return null;
  const times = $("article time").not('[itemprop="dateModified"]').toArray()
    .map((t) => publicationDate($(t).attr("datetime"))).filter(Boolean);
  return new Set(times).size === 1 ? times[0] : null;
}

function rssEntries(body) {
  if (XMLValidator.validate(body) !== true) throw Error("Invalid RSS XML");
  const xml = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@",
    processEntities: false,
    // Preserve the reading order of inline XHTML and unwrap HTML CDATA as before.
    stopNodes: ["feed.entry.content"],
    tagValueProcessor: (_tag, text, path) =>
      path === "feed.entry.content" ? text.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1") : text,
  }).parse(body);
  if (!xml.rss && !xml.feed) throw Error("Expected RSS/Atom feed");
  return arr(xml.rss?.channel?.item ?? xml.feed?.entry);
}

const publisherDomains = [...new Set(sources.flatMap((source) => source.officialDomains ??
  (source.official ? [new URL(normalizeUrl(source.url)).hostname] : [])))];

export const isHfBlog = ({ hostname, pathname }) =>
  hostname === "huggingface.co" && /^\/blog(?:\/|$)/.test(pathname);

function isPublisherLink(url) {
  const parsed = new URL(url);
  const domain = parsed.hostname;
  if (domain === "huggingface.co") return isHfBlog(parsed);
  return publisherDomains.some((host) => domain === host || domain.endsWith("." + host));
}

function externalLinks($, anchors, original) {
  const owner = new URL(normalizeUrl(original)).hostname;
  return [...new Set(anchors.map((_, anchor) => normalizeUrl($(anchor).attr("href"))).get())]
    .filter((url) => {
      if (!url) return false;
      const { hostname, pathname } = new URL(url);
      return hostname !== owner && pathname !== "/" &&
        (!/^(?:x|twitter)\.com$/.test(hostname) || xPostId(url));
    });
}

const nameWords = (value) => value.normalize("NFKC").toLowerCase().match(/[\p{L}\d]+/gu) ?? [];
export function rssArticleEvidence(s, body, url, fromFeed = false) {
  const $ = load(body);
  const anchors = fromFeed ? $("a[href]") : $(s.articleEvidenceSelector).find("a[href]");
  const original = normalizeUrl(url);
  const links = externalLinks($, anchors, original).filter(isPublisherLink);
  return [{ id: s.id, url: original }, ...links.map((link) => ({ id: s.id, url: link, reference: true }))];
}

export function attributeRssArticle(row, canonical) {
  if (!canonical) return;
  const report = normalizeUrl(row.url);
  row.url = canonical;
  row.sources = row.sources.map((entry) => entry.url === report ? { ...entry, discovery: true } : entry);
}

const listedHandles = new Set(buildersAccounts.map(({ handle }) => handle.toLowerCase()));

export function hostedPublisher(parsed) {
  const { hostname, pathname } = parsed;
  if (!["github.com", "huggingface.co"].includes(hostname) || isHfBlog(parsed)) return null;
  const [, type, hfOrganization, hfAsset] = pathname.split("/");
  const [owner, asset] = hostname === "huggingface.co" && ["datasets", "spaces"].includes(type)
    ? [hfOrganization, hfAsset] : [type, hfOrganization];
  return owner && asset ? owner : null;
}

const matchesSubject = (owner, title) => {
  const [brand] = nameWords(owner ?? "");
  return brand?.length >= 3 && nameWords(title)[0] === brand;
};

function ainewsRank(url, title) {
  if (isPublisherLink(url)) return 4;
  const parsed = new URL(url);
  const { hostname, pathname } = parsed;
  if (xPostId(url)) {
    const handle = pathname.split("/")[1];
    return listedHandles.has(handle.toLowerCase()) || matchesSubject(handle, title) ? 2 : 1;
  }
  if (["github.com", "huggingface.co"].includes(hostname))
    return matchesSubject(hostedPublisher(parsed), title) ? 3 : 0;
  return matchesSubject(hostname.split(".").at(-2), title) ? 3 : 0;
}

const titleCharacters = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function ainewsTitle(point, limit) {
  const body = point.clone();
  const firstContent = (parent) => parent.contents()
    .filter((_, node) => node.type === "tag" || (node.type === "text" && node.data.trim())).first();
  const first = firstContent(body);
  const leading = first.is("p") ? firstContent(first) : first;
  const label = leading.is("b,strong") ? leading.text().trim().replace(/[:：.。]+$/, "") : "";
  if (label) leading.remove();
  const text = body.text().replace(/\s+/g, " ").replace(/^\s*[:：]?\s*/u, "").trim();
  // A trailing source link can have a caption even when the point has no prose.
  body.find("a[href]").remove();
  const sentence = label && !/[\p{L}\p{N}\p{S}]/u.test(body.text())
    ? label : text.split(/(?<=[。！？])|(?<=[.!?])(?:\s+|$)/u, 1)[0].replace(/[.。]$/, "");
  return Array.from(titleCharacters.segment(sentence || label), ({ segment }) => segment).slice(0, limit).join("");
}

function ainewsPoints(s, body, make) {
  const latest = rssEntries(body)
    .filter((entry) => clean(entry.title).startsWith("[AINews]") && publicationDate(entry.pubDate))
    .sort((left, right) => Date.parse(right.pubDate) - Date.parse(left.pubDate))[0];
  const issue = normalizeUrl(latest?.link);
  const markup = latest?.["content:encoded"] ?? latest?.description;
  if (!issue || typeof markup !== "string") return [];
  const $ = load(/^\s*&lt;/i.test(markup) ? load(markup).text() : markup);
  const points = new Map();
  const headings = [];
  let caption = "";
  $("h1,h2,h3,h4,h5,h6,p,li").each((_, node) => {
    const point = $(node);
    if (node.name !== "li") {
      if (point.closest("li").length) return;
      if (node.name[0] === "h") {
        const level = Number(node.name[1]) - 1;
        headings.splice(level);
        headings[level] = point.attr("id") || nameWords(point.text()).join(" ");
        caption = "";
      } else if (point.children("b,strong").length && point.children("b,strong").text().trim() === point.text().trim()) {
        caption = nameWords(point.text()).join(" ");
      }
      return;
    }
    if (point.find("li").length) return;
    const excerpt = point.text().replace(/\s+/g, " ").trim();
    const label = point.children("b,strong").first().text() ||
      point.children("p").first().children("b,strong").first().text();
    // Link ranking and persisted point IDs use the original UTF-16 title prefix.
    const identityTitle = (label.trim() || excerpt.split(/(?<=[。！？])|[.!?]\s/u, 1)[0])
      .replace(/[:：.。]+$/, "").slice(0, s.titleChars);
    const links = externalLinks($, point.find("a[href]"), issue)
      .sort((left, right) => ainewsRank(right, identityTitle) - ainewsRank(left, identityTitle));
    if (!links.length) return;
    const firstParty = ainewsRank(links[0], identityTitle) >= 3;
    const identity = firstParty ? links[0] : [nameWords(identityTitle).join(" "), [...links].sort()];
    const ainewsSection = issue + "#point-" + itemId(JSON.stringify([headings, caption, identity]));
    const existing = points.get(ainewsSection);
    if (existing) {
      const existingSection = existing.sources[0].ainewsSection;
      for (const url of links.filter((link) => !existing.sources.some((evidence) => evidence.url === link)))
        existing.sources.push({ id: s.id, url, ainewsSection: existingSection });
      return;
    }
    points.set(ainewsSection,
      make(ainewsTitle(point, s.titleChars), links[0], {}, "", latest.pubDate, {
        ainewsIdentityTitle: clean(identityTitle),
        scoreContext: excerpt.slice(0, s.scoreContextChars),
        sources: [...links.map((url) => ({ id: s.id, url, ainewsSection })),
          { id: s.id, url: issue, discovery: true, ainewsSection }],
      }));
  });
  return [...points.values()];
}

function juyaSections(s, body, make) {
  const latest = rssEntries(body).filter((entry) => Number.isFinite(Date.parse(entry.pubDate)))
    .sort((a, b) => Date.parse(b.pubDate) - Date.parse(a.pubDate))[0];
  const issue = normalizeUrl(latest?.link);
  const markup = latest?.["content:encoded"];
  if (!issue || typeof markup !== "string") return [];
  const $ = load(/^\s*&lt;/i.test(markup) ? load(markup).text() : markup);
  const headings = "h1,h2,h3,h4,h5,h6";
  const number = /(?:^#(\d+)\s+|\s*#(\d+)\s*$)/;
  const officialDomains = s.officialDomains ?? [];
  function rank(url) {
    const domain = new URL(url).hostname;
    if (officialDomains.some((d) => domain === d || domain.endsWith("." + d))) return 2;
    return xPostId(url) ? 1 : 0;
  }
  return $(headings).toArray().flatMap((h) => {
    const heading = $(h).text().trim();
    const ordinal = heading.match(number);
    if (!ordinal) return [];
    const juyaSection = issue + "#" + (ordinal[1] ?? ordinal[2]);
    const section = $(h).nextUntil(headings).toArray();
    const related = section.findIndex((el) => /^\s*相关链接\s*[:：]/.test($(el).text()));
    if (related < 0) return [];
    const links = [...new Set(section.slice(related).flatMap((el) =>
      $(el).find("a[href]").map((_, a) => normalizeUrl($(a).attr("href"))).get(),
    ))].filter((url) => {
      if (!url || url === issue) return false;
      const hostname = new URL(url).hostname;
      return !["x.com", "twitter.com"].includes(hostname) || !!xPostId(url);
    }).sort((a, b) => rank(b) - rank(a));
    if (!links.length) return [];
    const intro = section.slice(0, related).find((el) =>
      ["blockquote", "p"].includes(el.name) && $(el).text().trim());
    return [make(heading.replace(number, "").trim(), links[0], {}, "", latest.pubDate, {
      scoreContext: intro ? clean($(intro).text()).slice(0, s.scoreContextChars) : "",
      sources: [...links.map((url) => ({ id: s.id, url, juyaSection })),
        { id: s.id, url: issue, discovery: true, juyaSection }],
    })];
  });
}

function builderPosts(s, data, make) {
  if (!Array.isArray(data?.x) || data.x.some((x) => !Array.isArray(x?.tweets)))
    throw Error("Expected follow-builders feed");
  return data.x.flatMap((account) => account.tweets.flatMap((tweet) => {
    const url = normalizeUrl(tweet?.url);
    const id = xPostId(url);
    if (!id || id !== String(tweet.id) || typeof tweet.text !== "string" ||
        !Number.isFinite(Date.parse(tweet.createdAt)) ||
        ![tweet.likes, tweet.retweets, tweet.replies].every((n) => Number.isFinite(n) && n >= 0))
      return [];
    const text = tweet.text.trim();
    const handle = new URL(url).pathname.split("/")[1];
    if (isExcludedBuilderPost(handle, text)) return [];
    if (tweet.isQuote && text.replace(/https?:\/\/\S+/gi, "").trim().length < s.minQuoteChars)
      return [];
    return [make(text.slice(0, 180), url, {
      likes: tweet.likes, reposts: tweet.retweets, replies: tweet.replies,
    }, text, tweet.createdAt, {
      sources: [{ id: s.id, url }, { id: s.id, url: s.url, discovery: true }],
    })];
  })).sort((a, b) => b.heat.likes - a.heat.likes);
}

export function parse(s, body, cfg = config) {
  let data = body;
  if (!["rss", "html", "trending", "juya", "ainews"].includes(s.type) && typeof body === "string")
    data = JSON.parse(body);
  const base = { source: s.id, direction: s.direction, official: !!s.official };
  const make = (
    title,
    url,
    heat = {},
    content = "",
    publishedAt = null,
    extra = {},
  ) => ({
    ...base,
    title: clean(title),
    url,
    heat,
    content: clean(content).slice(0, 6000),
    publishedAt,
    ...extra,
  });
  let out = [];
  switch (s.type) {
    case "rss": {
      const itemUrlPattern = s.itemUrlPattern && new RegExp(s.itemUrlPattern);
      out = rssEntries(body).flatMap((entry) => {
        const url = typeof entry.link === "string" ? entry.link : arr(entry.link)
          .find((link) => !link["@rel"] || link["@rel"] === "alternate")?.["@href"];
        if (itemUrlPattern && !itemUrlPattern.test(normalizeUrl(url) ?? "")) return [];
        const extra = {};
        if (s.articleEvidenceSelector && normalizeUrl(url)) {
          const full = typeof entry["content:encoded"] === "string" && entry["content:encoded"].trim();
          extra.sources = rssArticleEvidence(s, full || entry.description || "", url, true);
          extra.needsArticleEvidence = !full;
        }
        return [make(feedText(entry.title), url, {}, feedContent(entry),
          entry.pubDate ?? entry.published ?? (s.useUpdatedDate ? entry.updated : null), extra)];
      });
      break;
    }
    case "ainews":
      out = ainewsPoints(s, body, make);
      break;
    case "juya":
      out = juyaSections(s, body, make);
      break;
    case "x-builders":
      out = builderPosts(s, data, make);
      break;
    case "html": {
      const $ = load(body);
      const itemUrlPattern = s.itemUrlPattern && new RegExp(s.itemUrlPattern);
      const byCard = new Map();
      $("a[href]").each((_, a) => {
        const href = $(a).attr("href");
        let u;
        try {
          u = new URL(href, s.url);
        } catch {
          return;
        }
        const title = $(a).find("h1,h2,h3").first().text() || $(a).text();
        if (clean(title).length < 12 || !isArticleLink(s, u.href, title)) return;
        const normalized = normalizeUrl(u.href);
        if (itemUrlPattern && !itemUrlPattern.test(normalized ?? "")) return;
        const card = $(a).closest("article,li");
        const timeEl = card.find("time").not('[itemprop="dateModified"]').first();
        const row = make(
          title,
          u.href,
          {},
          card.text(),
          publicationDate(timeEl.attr("datetime") || timeEl.text()),
        );
        if (normalized && isRollingPage(normalized, cfg)) {
          out.push(row);
          return;
        }
        const key = `${normalized ?? row.url}\0${row.title.trim().toLowerCase()}`;
        const existing = byCard.get(key);
        if (!existing) {
          byCard.set(key, row);
          out.push(row);
        } else {
          if (
            row.publishedAt &&
            (!existing.publishedAt || Date.parse(row.publishedAt) > Date.parse(existing.publishedAt))
          ) {
            existing.publishedAt = row.publishedAt;
          }
          if (!existing.content && row.content) existing.content = row.content;
        }
      });
      break;
    }
    case "hn":
      if (!Array.isArray(data.hits)) throw Error("Expected HN hits");
      out = data.hits.map((x) => {
        const hnId = /^\d+$/.test(String(x.objectID ?? ""))
          ? String(x.objectID)
          : null;
        return make(
          x.title,
          x.url || (hnId ? `https://news.ycombinator.com/item?id=${hnId}` : null),
          { points: x.points ?? 0, comments: x.num_comments ?? 0 },
          x.story_text ?? x.title,
          x.created_at,
          hnId ? { hnId } : {},
        );
      });
      break;
    case "trending": {
      const $ = load(body);
      $("article.Box-row").each((_, a) => {
        const href = $(a).find("h2 a").attr("href");
        if (!href) return;
        const repo = href.replace(/^\//, "");
        out.push(
          make(
            repo,
            "https://github.com" + href,
            {
              stars: number($(a).find('a[href$="/stargazers"]').text()),
              starsToday: number($(a).find(".float-sm-right").text()),
            },
            $(a).find("p").text(),
            null,
            { repo },
          ),
        );
      });
      break;
    }
    case "github":
      if (!Array.isArray(data.items)) throw Error("Expected GitHub items");
      out = data.items.map((x) =>
        make(
          x.full_name,
          x.html_url,
          { stars: x.stargazers_count },
          x.description,
          x.created_at,
          { repo: x.full_name },
        ),
      );
      break;
    default:
      throw Error("Unknown collector type");
  }
  return out.filter((x) => x.title && x.url);
}
