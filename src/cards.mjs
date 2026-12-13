import { bodyBytes } from './feishu-format.mjs';

export const newsDirections = Object.freeze({ hardcore: '硬核技术', tools: '工具项目' });
export const NEWS_CARD_MAX_BYTES = 18_000;
const directions = Object.keys(newsDirections);
const DIGEST_TITLE = 'AI 硬核技术晚报';
const unhealthyStatuses = new Set(['失败', '部分失败', '预算到线']);

const plain = (content) => ({ tag: 'plain_text', content });
const md = (content, textSize, textAlign) => ({
  tag: 'markdown',
  content,
  ...(textSize ? { text_size: textSize } : {}),
  ...(textAlign ? { text_align: textAlign } : {}),
});

function compactText(value, limit) {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (limit <= 0) return '';
  const chars = [...cleaned];
  return chars.length > limit ? chars.slice(0, limit).join('') + '…' : chars.join('');
}

export function escapeNewsMarkdown(value, limit) {
  return compactText(value, limit)
    .replace(/[\\`*_\[\]<>|~]/g, '\\$&')
    .replace(/^(#+|-|\d+\.)/, marker => marker.replace(/[#.-]/g, '\\$&'));
}

function stripTrailingSourceUrl(summary) {
  if (typeof summary !== 'string') return '';
  return summary.replace(/(?:\r?\n|\s)+原文：\s*\S+\s*$/u, '').trim();
}

function safeNewsLink(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let url;
  try { url = new URL(raw.trim()); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
  return url.href.replace(/[()\\]/g, char => '%' + char.charCodeAt(0).toString(16));
}

// Links longer than this get no Android intent (the intent roughly triples the bytes of every link);
// they fall back to a plain markdown link, which Android opens inside Feishu.
export const NEWS_INTENT_MAX_URL_CHARS = 500;

// Android routing. Links on these hosts (exact hostname match, no suffix match) keep the plain intent so the
// system opens the X App; every other link names NEWS_ANDROID_BROWSER_PACKAGE (Via, CN build) in the intent.
// If that browser is not installed, Android falls back to S.browser_fallback_url in the default browser.
export const NEWS_ANDROID_APP_HOSTS = ['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'];
export const NEWS_ANDROID_BROWSER_PACKAGE = 'mark.via';
// Android application id: at least two dot-separated segments, each starting with a letter, then [A-Za-z0-9_].
const ANDROID_PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/;
const appHosts = new Set(NEWS_ANDROID_APP_HOSTS);

// Android: hand the link to the system (X App) or to the configured browser instead of Feishu's in-app browser.
// Input is the item's original link: the cap counts its trimmed characters, before normalisation (which can grow
// it by percent-encoding or shrink it by dropping a default port). The intent itself is built from safeNewsLink's
// href; the #fragment is dropped because the intent uses # for its own marker. An invalid package name is left out.
export function newsAndroidIntent(rawUrl, browserPackage = NEWS_ANDROID_BROWSER_PACKAGE) {
  if (typeof rawUrl !== 'string' || [...rawUrl.trim()].length > NEWS_INTENT_MAX_URL_CHARS) return null;
  const checked = safeNewsLink(rawUrl);
  if (!checked) return null;
  const url = new URL(checked);
  const scheme = url.protocol === 'http:' ? 'http' : 'https';
  // 末尾带点的完全限定写法（x.com.）与 x.com 是同一主机，查表前去掉。
  const pkg = !appHosts.has(url.hostname.replace(/\.$/, '')) && typeof browserPackage === 'string' && ANDROID_PACKAGE_RE.test(browserPackage)
    ? `package=${browserPackage};` : '';
  return `intent://${url.host}${url.pathname}${url.search}#Intent;scheme=${scheme};${pkg}action=android.intent.action.VIEW;`
    + `category=android.intent.category.BROWSABLE;S.browser_fallback_url=${encodeURIComponent(checked)};end`;
}

// Attribute values are URLs: percent-encode anything that could close the quoted attribute or the tag.
// `&` stays as-is: it cannot end the attribute, and entity-encoding it would change query strings.
const linkAttr = (value) => value.replace(/["<>\s]/g, char => '%' + char.charCodeAt(0).toString(16).padStart(2, '0').toUpperCase());

// Title text inside <link>: Feishu does not parse markdown there (device test: `**` shows as asterisks), so the
// backslash escapes from escapeNewsMarkdown would show too. Turn each `\x` into the HTML entity the docs prescribe;
// this also guarantees no `<` or `>` can open or close a tag. `&` goes first, so a literal "&#65;" in a title
// stays literal instead of decoding to "A".
const linkText = (escaped) => escaped
  .replace(/&/g, '&#38;')
  .replace(/\\([\\`*_\[\]<>|~#.\-])/g, (_, char) => `&#${char.charCodeAt(0)};`)
  .replace(/[<>]/g, char => `&#${char.charCodeAt(0)};`);

// Bold title linking to the item. `url` is the default (PC / iOS) and keeps the original link; Android opens the
// intent. Links too long for an intent keep the plain markdown link.
function renderNewsTitleLink(escapedTitle, rawUrl) {
  const safeUrl = safeNewsLink(rawUrl);
  if (!safeUrl) return `**${escapedTitle}**`;
  const android = newsAndroidIntent(rawUrl);
  if (!android) return `[**${escapedTitle}**](${safeUrl})`;
  // Bold goes outside <link>: on Android Feishu, ** inside <link> shows as literal asterisks (device test D1/D2).
  return `**<link url="${linkAttr(safeUrl)}" android_url="${linkAttr(android)}">${linkText(escapedTitle)}</link>**`;
}

function formatHeatCount(value) {
  if (!Number.isFinite(value) || value < 0) return '0';
  if (value >= 10_000) return `${(value / 10_000).toFixed(1)} 万`;
  return String(Math.round(value));
}

export function formatNewsHeat(item) {
  const h = item.heat;
  if (item.official && (!h || Object.keys(h).length === 0)) return '官方原稿';
  if (item.source === 'x' || (h && typeof h.likes === 'number' && 'views' in h)) {
    const likes = typeof h?.likes === 'number' ? `${formatHeatCount(h.likes)} 赞` : '';
    const views = typeof h?.views === 'number' && Number.isFinite(h.views) ? `${formatHeatCount(h.views)}浏览` : '';
    return [likes, views].filter(Boolean).join(' · ');
  }
  if (item.source.startsWith('github') || (h && typeof h.stars === 'number')) {
    const stars = typeof h?.stars === 'number' ? `★ ${formatHeatCount(h.stars)}` : '★ 0';
    const today = typeof h?.starsToday === 'number' && h.starsToday > 0 ? ` · 今日 +${formatHeatCount(h.starsToday)}` : '';
    return stars + today;
  }
  if (item.source.startsWith('hf-') || (h && typeof h.downloads === 'number')) {
    const parts = [];
    if (typeof h?.likes === 'number') parts.push(`${formatHeatCount(h.likes)} 赞`);
    if (typeof h?.downloads === 'number') parts.push(`下载 ${formatHeatCount(h.downloads)}`);
    if (parts.length) return parts.join(' · ');
  }
  if (item.source === 'hn' || item.source === 'show-hn' || (h && typeof h.points === 'number')) {
    const parts = [];
    if (typeof h?.points === 'number') parts.push(`${formatHeatCount(h.points)} 分`);
    if (typeof h?.comments === 'number') parts.push(`${formatHeatCount(h.comments)} 评论`);
    if (parts.length) return parts.join(' · ');
  }
  if (item.official) return '官方原稿';
  if (typeof h?.likes === 'number') return `${formatHeatCount(h.likes)} 赞`;
  if (typeof h?.points === 'number') return `${formatHeatCount(h.points)} 分`;
  return '精选';
}

function formatDateHeading(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return dateStr;
  // The input already represents a business date, independent of the time offset.
  const week = new Intl.DateTimeFormat('zh-CN', { timeZone: 'UTC', weekday: 'short' })
    .format(new Date(`${dateStr}T00:00:00Z`));
  const month = Number(m[2]);
  const day = Number(m[3]);
  return `${month} 月 ${day} 日 ${week}`.trim();
}

function formatClockHm(isoOrMs, timeZone = 'Asia/Shanghai') {
  if (isoOrMs === null || isoOrMs === undefined) return null;
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ms)) return null;
  return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ms);
}

function renderItemTitle(item, titleLimit) {
  const escapedTitle = escapeNewsMarkdown(item.title, titleLimit) || '（无标题）';
  return renderNewsTitleLink(escapedTitle, item.url);
}

function renderItemMeta(item) {
  const source = escapeNewsMarkdown(item.source, 24);
  const heat = escapeNewsMarkdown(formatNewsHeat(item), 40);
  const parts = heat ? [source, heat] : [source];
  parts.push(`${item.score.toFixed(1)} 分`);
  return `<font color='grey'>${parts.join(' · ')}</font>`;
}

function renderItemBlock(item, titleLimit, summaryLimit) {
  const headline = renderItemTitle(item, titleLimit);
  const summaryText = summaryLimit > 0 ? escapeNewsMarkdown(stripTrailingSourceUrl(item.summary), summaryLimit) : '';
  const meta = renderItemMeta(item);
  return summaryText ? `${headline}\n${summaryText}\n${meta}` : `${headline}\n${meta}`;
}

function addDeliveryIds(ids, item) {
  ids.add(item.id);
  for (const id of item.mergedIds ?? []) ids.add(id);
}

function buildDigestContent(
  digest,
  timeZone,
  layout,
) {
  const totalItems = directions.reduce((acc, d) => acc + digest.groups[d].length, 0);
  const abnormal = digest.sources.filter(s => unhealthyStatuses.has(s.status));
  const normalCount = digest.sources.filter(s => s.status === '正常').length;

  const elements = [
    {
      tag: 'column_set',
      flex_mode: 'bisect',
      background_style: 'grey',
      columns: directions.map(dir => ({
        tag: 'column',
        width: 'weighted',
        weight: 1,
        elements: [
          md(`**${digest.groups[dir].length}**\n<font color='grey'>${newsDirections[dir]}</font>`, 'normal', 'center'),
        ],
      })),
    },
  ];

  const itemIds = new Set();
  for (const dir of directions) {
    elements.push({ tag: 'hr' });
    const items = digest.groups[dir];
    elements.push(md(`**${newsDirections[dir]}** <font color='grey'>(${items.length})</font>`));
    if (!items.length) {
      elements.push(md("<font color='grey'>今天暂无入选条目</font>"));
      continue;
    }
    const visible = items.slice(0, layout.visiblePerDirection);
    const hidden = items.slice(layout.visiblePerDirection);
    for (const item of visible) {
      elements.push(md(renderItemBlock(item, layout.visibleTitleLimit, layout.visibleSummaryLimit)));
      addDeliveryIds(itemIds, item);
    }
    if (hidden.length > 0) {
      const shownHidden = hidden.slice(0, layout.collapsedMaxItems);
      const omitted = hidden.length - shownHidden.length;
      if (shownHidden.length > 0) {
        const panelElements = shownHidden.map(item => {
          addDeliveryIds(itemIds, item);
          return md(renderItemBlock(item, layout.collapsedTitleLimit, layout.collapsedSummaryLimit));
        });
        if (omitted > 0) {
          panelElements.push(md(`<font color='grey'>另有 ${omitted} 条未显示</font>`, 'notation'));
        }
        elements.push({
          tag: 'collapsible_panel',
          expanded: false,
          header: { title: plain(`展开其余 ${hidden.length} 条`) },
          elements: panelElements,
        });
      } else {
        elements.push(md(`<font color='grey'>另有 ${hidden.length} 条未显示</font>`, 'notation'));
      }
    }
  }

  if (abnormal.length > 0) {
    elements.push({ tag: 'hr' });
    const shownAbnormal = abnormal.slice(0, layout.maxAbnormalSources);
    const omittedSources = abnormal.length - shownAbnormal.length;
    const lines = [
      `**信源 ${normalCount}/${digest.sources.length} 正常**`,
      ...shownAbnormal.map(s => {
        const reason = s.error ? compactText(s.error, 60) : s.status;
        return `- ${escapeNewsMarkdown(s.id, 30)}：${escapeNewsMarkdown(reason, 80)}`;
      }),
    ];
    if (omittedSources > 0) lines.push(`<font color='grey'>另有 ${omittedSources} 个异常信源未显示</font>`);
    elements.push(md(lines.join('\n'), 'notation'));
  }

  const model = digest.llm?.attempts?.findLast(attempt => attempt.phase === 'score')?.model ?? digest.llm?.lastModel;
  const modelLabel = compactText(model ?? '', 40) || '未评分';
  const collectHm = formatClockHm(digest.lastCollect?.at, timeZone);
  const footerText = collectHm ? `评分 ${modelLabel} · ${collectHm} 采集` : `评分 ${modelLabel}`;
  elements.push(md(`<font color='grey'>${escapeNewsMarkdown(footerText, 80)}</font>`, 'notation'));

  const content = {
    schema: '2.0',
    config: { update_multi: true },
    header: {
      template: abnormal.length > 0 ? 'orange' : 'blue',
      title: plain(DIGEST_TITLE),
      subtitle: plain(`${formatDateHeading(digest.date)} · 今日 ${totalItems} 条`),
      ...(abnormal.length > 0
        ? { text_tag_list: [{ tag: 'text_tag', text: plain(`${abnormal.length} 个信源异常`), color: 'orange' }] }
        : {}),
    },
    body: { elements },
  };
  return { content, itemIds: [...itemIds] };
}

/**
 * Result of a digest render: a card, or `null` = the ladder is exhausted. `null` is only returned on a retry,
 * when no tier after `retry.afterTier` (in the order 0..8 -> 10 -> 9) fits the budget with content different
 * from the previous card. The first render always returns a card.
 */
export function renderNewsDigestCard(
  digest,
  options = {},
) {
  const timeZone = options.timeZone ?? digest.timezone ?? 'Asia/Shanghai';
  const maxBytes = Math.min(NEWS_CARD_MAX_BYTES, options.maxBytes ?? NEWS_CARD_MAX_BYTES);
  const key = `news-digest:${digest.date}`;

  // Fixed degradation ladder per spec:
  // 1. drop summaries in collapsible_panel
  // 2. truncate visible summaries progressively
  // 3. reduce collapsed item count ("另有 N 条未显示")
  // 4. extreme fallback: cap abnormal source lines, title lengths, visible count
  const plans = [
    {
      visiblePerDirection: 3, visibleTitleLimit: 110, visibleSummaryLimit: 180,
      collapsedMaxItems: 20, collapsedTitleLimit: 100, collapsedSummaryLimit: 140, maxAbnormalSources: 20,
    },
    {
      visiblePerDirection: 3, visibleTitleLimit: 110, visibleSummaryLimit: 180,
      collapsedMaxItems: 20, collapsedTitleLimit: 100, collapsedSummaryLimit: 0, maxAbnormalSources: 20,
    },
    {
      visiblePerDirection: 3, visibleTitleLimit: 100, visibleSummaryLimit: 100,
      collapsedMaxItems: 20, collapsedTitleLimit: 90, collapsedSummaryLimit: 0, maxAbnormalSources: 20,
    },
    {
      visiblePerDirection: 3, visibleTitleLimit: 90, visibleSummaryLimit: 50,
      collapsedMaxItems: 20, collapsedTitleLimit: 80, collapsedSummaryLimit: 0, maxAbnormalSources: 20,
    },
    {
      visiblePerDirection: 3, visibleTitleLimit: 85, visibleSummaryLimit: 24,
      collapsedMaxItems: 10, collapsedTitleLimit: 75, collapsedSummaryLimit: 0, maxAbnormalSources: 20,
    },
    {
      visiblePerDirection: 3, visibleTitleLimit: 80, visibleSummaryLimit: 24,
      collapsedMaxItems: 3, collapsedTitleLimit: 70, collapsedSummaryLimit: 0, maxAbnormalSources: 10,
    },
    {
      visiblePerDirection: 3, visibleTitleLimit: 70, visibleSummaryLimit: 0,
      collapsedMaxItems: 0, collapsedTitleLimit: 60, collapsedSummaryLimit: 0, maxAbnormalSources: 10,
    },
    {
      visiblePerDirection: 2, visibleTitleLimit: 60, visibleSummaryLimit: 0,
      collapsedMaxItems: 0, collapsedTitleLimit: 50, collapsedSummaryLimit: 0, maxAbnormalSources: 5,
    },
    {
      visiblePerDirection: 1, visibleTitleLimit: 40, visibleSummaryLimit: 0,
      collapsedMaxItems: 0, collapsedTitleLimit: 40, collapsedSummaryLimit: 0, maxAbnormalSources: 3,
    },
    {
      visiblePerDirection: 0, visibleTitleLimit: 30, visibleSummaryLimit: 0,
      collapsedMaxItems: 0, collapsedTitleLimit: 30, collapsedSummaryLimit: 0, maxAbnormalSources: 0,
    },
  ];

  // Tier ids: 0..9 index `plans`, 10 is the titles-only card. They are tried in this order, so the titles-only card
  // (keeps linked items) comes before tier 9 (counts only, no items). A retry only moves forward: it starts right
  // after the rejected tier, skips tiers equal to the previous card or over budget, and is exhausted after tier 9.
  const titlesOnlyTier = plans.length;
  const order = [...plans.keys()].filter(tier => tier !== plans.length - 1).concat(titlesOnlyTier, plans.length - 1);
  const render = (tier) => tier === titlesOnlyTier
    ? renderTitlesOnlyDigest(digest, maxBytes, key, tier)
    : { key, ...buildDigestContent(digest, timeZone, plans[tier]), layoutTier: tier };

  const previous = JSON.stringify(options.retry?.previousContent);
  const rejectedAt = options.retry ? order.indexOf(options.retry.afterTier) : -1;
  const start = options.retry ? (rejectedAt === -1 ? order.length : rejectedAt + 1) : 0;
  for (let pos = start; pos < order.length; pos++) {
    const candidate = render(order[pos]);
    if (previous !== undefined && JSON.stringify(candidate.content) === previous) continue;
    // a titles-only card that could not fit a single item has an empty body: never send it
    if (order[pos] === titlesOnlyTier && candidate.itemIds.length === 0) continue;
    // the first send always gets a card: tier 9 is forced when nothing fits
    if (bodyBytes(candidate.content) <= maxBytes || (!options.retry && pos === order.length - 1)) return candidate;
  }

  // Retry with no later, different tier that fits: exhausted.
  return null;
}

// Lowest tier: only linked titles, added while they fit the budget.
function renderTitlesOnlyDigest(digest, maxBytes, key, layoutTier) {
  const elements = [];
  const content = {
    schema: '2.0',
    header: { template: 'blue', title: plain(DIGEST_TITLE), subtitle: plain(formatDateHeading(digest.date)) },
    body: { elements },
  };
  const itemIds = new Set();
  for (const item of directions.flatMap(dir => digest.groups[dir])) {
    elements.push(md(renderItemTitle(item, 40)));
    if (bodyBytes(content) > maxBytes) {
      elements.pop();
      continue;
    }
    addDeliveryIds(itemIds, item);
  }
  return { key, content, layoutTier, itemIds: [...itemIds] };
}

export function renderMissedDigestCard(
  date,
  errorCode,
  reason,
  _timeZone = 'Asia/Shanghai',
) {
  const subtitle = formatDateHeading(date);
  const code = /^[A-Z][A-Z_0-9]{0,47}$/.test(errorCode) ? errorCode : 'COLLECT_FAILED';
  const diagnostic = typeof reason === 'string' && reason.trim() &&
    !/(?:\b(?:app[-_ ]?(?:id|secret)|token|password|authorization|cookie|credential)\b|\bcli_[\w-]+|[A-Za-z]:[\\/]|\\\\|(?:^|\s)[~/])/i.test(reason)
    ? escapeNewsMarkdown(reason, 240)
    : '采集或解析失败';
  const content = {
    schema: '2.0',
    config: { update_multi: true },
    header: {
      template: 'orange',
      title: plain('今天晚报没生成'),
      subtitle: plain(subtitle),
    },
    body: {
      elements: [
        md(`今日晚报未能成功采集。\n\n错误码：\`${code}\`\n说明：${diagnostic}`),
      ],
    },
  };
  return { key: `news-missed:${date}`, content, itemIds: [] };
}

export function renderPlainPreview(card, digest) {
  const lines = [card?.content.header.title.content ?? DIGEST_TITLE, digest.date];
  for (const direction of directions) {
    const items = digest.groups[direction];
    lines.push('', `${newsDirections[direction]}（${items.length} 条）`);
    if (!items.length) lines.push('今天暂无入选条目');
    for (const [index, item] of items.entries()) {
      lines.push('', `${index + 1}. ${compactText(item.title, Infinity) || '（无标题）'}`);
      const summary = stripTrailingSourceUrl(item.summary);
      if (summary) lines.push(summary);
      lines.push([item.source, formatNewsHeat(item), `${item.score.toFixed(1)} 分`].filter(Boolean).join(' · '));
      if (safeNewsLink(item.url)) lines.push(`原文：${item.url.trim()}`);
    }
  }
  return lines.join('\n');
}
