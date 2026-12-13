// Self-contained HTML preview of the evening digest (written next to preview.txt by `tech-digest preview`).
// Everything the page needs is inlined: no fonts, stylesheets, scripts or images are fetched, and a
// Content-Security-Policy pins the one <style> and one <script> by hash so nothing else can run or load.
// Every dynamic value is HTML-escaped; only http(s) links without credentials ever reach an href.
import { createHash } from 'node:crypto';
import { newsDirections } from './cards.mjs';

const DIGEST_TITLE = 'AI 硬核技术晚报';
const THEME_KEY = 'tech-digest-theme';
const unhealthyStatuses = new Set(['失败', '部分失败', '预算到线']);
const directionNotes = Object.freeze({
  hardcore: '机制拆解 · 实测复现 · 工程实践',
  tools: '值得上手的项目与版本发布',
});
// Display names for the configured sources; unknown ids fall back to the id itself.
const sourceNames = Object.freeze({
  hn: 'Hacker News',
  'show-hn': 'Show HN',
  'anthropic-engineering': 'Anthropic 工程博客',
  simonw: 'Simon Willison',
  'armin-ronacher': 'Armin Ronacher',
  'jesse-vincent': 'Jesse Vincent',
  'mario-zechner': 'Mario Zechner',
  raschka: 'Sebastian Raschka',
  interconnects: 'Interconnects',
  'lobsters-ai': 'Lobsters · AI',
  'v2ex-claudecode': 'V2EX · Claude Code',
  'v2ex-openai': 'V2EX · OpenAI',
  ainews: 'AINews',
  'x-builders': 'X · 建造者',
  'github-trending': 'GitHub Trending',
  'github-new': 'GitHub 新项目',
  'github-established': 'GitHub 成熟项目',
  'gh-release-claude-code': 'Claude Code 发布',
  'gh-release-codex': 'Codex 发布',
  'gh-release-gemini-cli': 'Gemini CLI 发布',
  'x-grok-builders': 'Grok · 建造者',
  'x-grok-discover': 'Grok · 发现',
});

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ESCAPES[char]);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isCount = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;

// Plain single-line text: control characters and runs of whitespace become one space.
function cleanText(value, limit = Infinity) {
  if (typeof value !== 'string') return '';
  // \s already covers U+2028/U+2029; the class removes the C0 controls and DEL.
  const chars = [...value.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()];
  return chars.length > limit ? chars.slice(0, limit).join('').trimEnd() + '…' : chars.join('');
}

// Only absolute http(s) URLs without embedded credentials may become an href.
export function safeHref(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let url;
  try { url = new URL(raw.trim()); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
  return url.href;
}

function formatCount(value) {
  if (value >= 10_000) return `${(value / 10_000).toFixed(1).replace(/\.0$/, '')} 万`;
  return Math.round(value).toLocaleString('en-US');
}

function validTimeZone(timeZone) {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone }).format(0);
    return timeZone;
  } catch {
    return 'Asia/Shanghai';
  }
}

function formatInstant(raw, timeZone, withDate = true) {
  const ms = typeof raw === 'number' ? raw : typeof raw === 'string' ? Date.parse(raw) : NaN;
  if (!Number.isFinite(ms)) return null;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(ms).map(({ type, value }) => [type, value]));
  const clock = `${parts.hour}:${parts.minute}`;
  return withDate ? `${parts.month}-${parts.day} ${clock}` : clock;
}

function dateParts(date) {
  const m = typeof date === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(date) : null;
  if (!m || !Number.isFinite(Date.parse(`${date}T00:00:00Z`))) return null;
  const weekday = new Intl.DateTimeFormat('zh-CN', { timeZone: 'UTC', weekday: 'long' })
    .format(new Date(`${date}T00:00:00Z`));
  return { year: m[1], month: Number(m[2]), day: Number(m[3]), weekday };
}

const sourceLabel = (id) => sourceNames[id] ?? (cleanText(id, 40) || '未知来源');

// Long titles (X posts arrive as a hard-cut first line) end on a word boundary with an ellipsis.
function tidyTitle(raw) {
  const title = cleanText(raw);
  if (!title) return '（无标题）';
  const chars = [...title];
  if (chars.length < 150 || /[.!?。！？…」』）)"'”’]$/.test(title)) return title;
  const head = chars.slice(0, 170).join('');
  const cut = head.lastIndexOf(' ');
  return (cut > 110 ? head.slice(0, cut) : head).replace(/[\s,，;；:：\-–—]+$/, '') + '…';
}

// Summary paragraphs without the trailing "原文：<url>" line the summariser appends.
function summaryParagraphs(raw) {
  if (typeof raw !== 'string') return [];
  return raw.replace(/(?:\r?\n|\s)+原文：\s*\S+\s*$/u, '')
    .split(/\r?\n+/)
    .map((line) => cleanText(line, 600))
    .filter(Boolean);
}

// Escape first, then turn `code` spans into <code>: the span content is already escaped.
const inlineText = (text) => escapeHtml(text).replace(/`([^`]{1,160})`/g, '<code>$1</code>');

function heatMetrics(item) {
  const heat = isObject(item.heat) ? item.heat : {};
  const metrics = [];
  const push = (value, label, hot = false, prefix = '') => {
    if (isCount(value)) metrics.push({ value: prefix + formatCount(value), label, hot });
  };
  push(heat.stars, '', false, '★ ');
  if (isCount(heat.starsToday) && heat.starsToday > 0) push(heat.starsToday, '今日', true, '+');
  push(heat.points, '分');
  push(heat.comments, '评论');
  push(heat.likes, '赞');
  push(heat.reposts, '转发');
  push(heat.views, '浏览');
  push(heat.downloads, '下载');
  if (metrics.length) return metrics;
  const source = typeof item.source === 'string' ? item.source : '';
  if (item.official) return [{ value: '官方原稿', label: '', hot: false }];
  if (source.startsWith('gh-release')) return [{ value: '版本发布', label: '', hot: false }];
  return [];
}

function scoreBadge(score) {
  if (typeof score !== 'number' || !Number.isFinite(score)) {
    return '<span class="score s-none" title="未评分">—</span>';
  }
  const tier = score >= 8 ? 's-a' : score >= 7.5 ? 's-b' : score >= 7 ? 's-c' : 's-d';
  const text = score.toFixed(1);
  return `<span class="score ${tier}" title="评分 ${escapeHtml(text)} / 10"><span class="vh">评分 </span>${escapeHtml(text)}</span>`;
}

const arrow = '<svg class="ic" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M5 11 11 5M6 5h5v5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function renderItem(item, index, direction, timeZone) {
  const href = safeHref(item.url);
  const title = tidyTitle(item.title);
  const fullTitle = cleanText(item.title, 400);
  const titleAttr = fullTitle && fullTitle !== title ? ` title="${escapeHtml(fullTitle)}"` : '';
  const titleHtml = href
    ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer"${titleAttr}>${escapeHtml(title)}</a>`
    : `<span${titleAttr}>${escapeHtml(title)}</span>`;
  const sourceId = typeof item.source === 'string' ? item.source : '';
  const extraSources = new Set((Array.isArray(item.sources) ? item.sources : [])
    .map((s) => (isObject(s) && typeof s.id === 'string' ? s.id : null))
    .filter((id) => id && id !== sourceId)).size;
  const author = cleanText(item.author, 40);
  const published = formatInstant(item.publishedAt, timeZone);
  const head = [
    scoreBadge(item.score),
    `<span class="src" title="${escapeHtml(sourceId || '未知来源')}">${escapeHtml(sourceLabel(sourceId))}</span>`,
    extraSources ? `<span class="also">+${extraSources} 源</span>` : '',
    author ? `<span class="by">@${escapeHtml(author)}</span>` : '',
    published ? `<time class="when" datetime="${escapeHtml(new Date(Date.parse(item.publishedAt)).toISOString())}">${escapeHtml(published)}</time>` : '',
  ].filter(Boolean).join('');
  const paragraphs = summaryParagraphs(item.summary);
  const summary = paragraphs.length
    ? `<div class="summary">${paragraphs.map((p) => `<p>${inlineText(p)}</p>`).join('')}</div>`
    : '<div class="summary is-empty"><p>暂无中文摘要</p></div>';
  const metrics = heatMetrics(item).map(({ value, label, hot }) =>
    `<span class="m${hot ? ' hot' : ''}"><b>${escapeHtml(value)}</b>${label ? ` ${escapeHtml(label)}` : ''}</span>`).join('');
  const read = href
    ? `<a class="read" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">阅读原文${arrow}</a>`
    : '<span class="read is-off">原文链接不可用</span>';
  const reason = cleanText(item.reason, 900);
  const why = reason
    ? `<details class="why"><summary>入选理由</summary><p>${inlineText(reason)}</p></details>`
    : '';
  return `<li class="item" data-dir="${direction}">
<span class="idx" aria-hidden="true">${String(index + 1).padStart(2, '0')}</span>
<div class="body">
<div class="kicker">${head}</div>
<h3 class="title">${titleHtml}</h3>
${summary}
<div class="foot"><div class="metrics">${metrics}</div>${read}</div>
${why}
</div>
</li>`;
}

function renderColumn(direction, items, timeZone) {
  const list = items.length
    ? `<ol class="items">${items.map((item, i) => renderItem(item, i, direction, timeZone)).join('\n')}</ol>`
    : `<div class="col-empty"><p class="col-empty-title">这一栏今天没有入选条目</p><p>候选未过评分门槛时宁缺毋滥，明晚再看。</p></div>`;
  return `<section class="col col-${direction}" data-dir="${direction}" aria-labelledby="h-${direction}">
<header class="col-head">
<h2 id="h-${direction}"><span class="mark" aria-hidden="true"></span>${escapeHtml(newsDirections[direction])}<span class="count">${items.length}</span></h2>
<p>${escapeHtml(directionNotes[direction])}</p>
</header>
${list}
</section>`;
}

function renderSourcePill(source) {
  const id = typeof source.id === 'string' ? source.id : '';
  const status = cleanText(source.status, 12) || '未知';
  const state = status === '正常' ? 'ok' : unhealthyStatuses.has(status) ? 'bad' : 'idle';
  const count = isCount(source.count) ? `${formatCount(source.count)} 条` : '—';
  const error = state === 'bad' ? cleanText(source.error, 160) : '';
  const failures = isCount(source.consecutiveFailures) && source.consecutiveFailures > 1
    ? `连续 ${source.consecutiveFailures} 次 · ` : '';
  const note = state === 'ok' ? '' : `<span class="pill-note">${escapeHtml(failures + (error || status))}</span>`;
  return `<li class="pill is-${state}" title="${escapeHtml(`${id || '未知信源'} · ${status}`)}">
<span class="dot" aria-hidden="true"></span><span class="pill-name">${escapeHtml(sourceLabel(id))}</span><span class="pill-count${source.count === 0 ? ' zero' : ''}">${escapeHtml(count)}</span>${state === 'ok' ? '' : `<span class="pill-status">${escapeHtml(status)}</span>`}${note}
</li>`;
}

function renderSources(sources) {
  const normal = sources.filter((s) => s.status === '正常').length;
  const abnormal = sources.filter((s) => unhealthyStatuses.has(s.status)).length;
  if (!sources.length) {
    return `<section class="health" aria-label="信源体检"><div class="health-empty">信源体检：本次预览没有信源状态记录。</div></section>`;
  }
  const isGrok = (s) => typeof s.id === 'string' && s.id.startsWith('x-grok');
  // Abnormal sources first, then idle ones, so problems are visible at a glance; order is otherwise kept.
  const rank = (s) => (unhealthyStatuses.has(s.status) ? 0 : s.status === '正常' ? 2 : 1);
  const ordered = (list) => list.map((s, i) => [s, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([s]) => s);
  const groups = [
    ['公开信源', ordered(sources.filter((s) => !isGrok(s)))],
    ['Grok 双轨', ordered(sources.filter(isGrok))],
  ].filter(([, list]) => list.length);
  const total = sources.reduce((sum, s) => sum + (isCount(s.count) ? s.count : 0), 0);
  return `<details class="health"${abnormal ? ' open' : ''}>
<summary>
<span class="health-title">信源体检</span>
<span class="badge ${abnormal ? 'is-bad' : 'is-ok'}"><span class="dot" aria-hidden="true"></span>${normal}/${sources.length} 正常</span>
${abnormal ? `<span class="badge is-bad">${abnormal} 个异常</span>` : ''}
<span class="health-sum">本轮共抓取 ${escapeHtml(formatCount(total))} 条</span>
<span class="chev" aria-hidden="true"></span>
</summary>
<div class="health-body">
${groups.map(([name, list]) => `<div class="health-group"><h3>${escapeHtml(name)}<span>${list.length} 路</span></h3><ul class="pills">${list.map(renderSourcePill).join('\n')}</ul></div>`).join('\n')}
</div>
</details>`;
}

// Kept free of "</" so it can live inside <style>/<script>; both are pinned by hash in the CSP.
const STYLE = `
:root{color-scheme:light;
--paper:#f4efe4;--paper-2:#faf7f0;--paper-3:#ebe4d5;--ink:#1c1a16;--ink-2:#3f3a32;--muted:#80776a;--faint:#a39a8b;
--rule:#d8cfbd;--rule-2:#c6bba6;--hard:#b23a1e;--hard-soft:#f1dfd3;--tool:#1d6a59;--tool-soft:#d8e8e0;
--ok:#3d8a5a;--bad:#b23a1e;--bad-soft:#f6e3da;--idle:#a39a8b;
--sa-bg:#8a4b00;--sa-fg:#fff8ec;--sb-bg:#f0d9a8;--sb-fg:#5e3800;--sc-bg:transparent;--sc-fg:#7a5313;--sc-bd:#d6b77a;--sd-fg:#80776a;--sd-bd:#cfc6b4;
--code:#ebe3d2;--focus:#b23a1e;--shadow:0 1px 0 rgba(28,26,22,.04)}
[data-theme=dark]{color-scheme:dark;
--paper:#121315;--paper-2:#18191c;--paper-3:#1f2024;--ink:#ece6da;--ink-2:#c9c2b5;--muted:#8f887c;--faint:#6d675e;
--rule:#2b2c30;--rule-2:#3a3b40;--hard:#f08b6b;--hard-soft:#3a221b;--tool:#62c3a8;--tool-soft:#17302a;
--ok:#5cc286;--bad:#f08b6b;--bad-soft:#3a221b;--idle:#6d675e;
--sa-bg:#f2b24a;--sa-fg:#1a1306;--sb-bg:#4a3714;--sb-fg:#f5cd7f;--sc-bg:transparent;--sc-fg:#d9b46b;--sc-bd:#6b5629;--sd-fg:#8f887c;--sd-bd:#3a3b40;
--code:#26272b;--focus:#f08b6b;--shadow:none}
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%}
body{margin:0;background:var(--paper);color:var(--ink);
font-family:"Segoe UI Variable Text","Segoe UI",-apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei UI","Microsoft YaHei","Noto Sans CJK SC","Source Han Sans SC",system-ui,sans-serif;
font-size:15px;line-height:1.6;font-feature-settings:"kern";-webkit-font-smoothing:antialiased;overflow-x:hidden;
transition:background-color .25s ease,color .25s ease}
a{color:inherit}
:focus-visible{outline:2px solid var(--focus);outline-offset:2px;border-radius:3px}
.vh{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.num,.score,.count,.idx,.pill-count,.m b,.stat b{font-variant-numeric:tabular-nums lining-nums}
.serif{font-family:"Iowan Old Style","Charter","Georgia","Songti SC","Source Han Serif SC","Noto Serif CJK SC","Microsoft YaHei UI",serif}
.wrap{max-width:1240px;margin:0 auto;padding:0 40px}
.topline{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:18px 0 14px;font-size:12px;letter-spacing:.16em;text-transform:uppercase;color:var(--muted)}
.topline .edition{display:flex;gap:14px;flex-wrap:wrap;min-width:0}
.topline .edition span+span::before{content:"";display:inline-block;width:4px;height:4px;border-radius:50%;background:var(--faint);vertical-align:middle;margin-right:14px}
.theme-toggle{display:none;align-items:center;gap:8px;padding:6px 12px 6px 10px;border:1px solid var(--rule-2);border-radius:999px;background:var(--paper-2);color:var(--ink-2);font:inherit;font-size:12px;letter-spacing:.08em;cursor:pointer;flex:none;transition:border-color .2s,background-color .2s}
.js .theme-toggle{display:inline-flex}
.theme-toggle:hover{border-color:var(--ink-2)}
.theme-toggle svg{width:15px;height:15px}
.theme-toggle .sun{display:none}
[data-theme=dark] .theme-toggle .sun{display:block}
[data-theme=dark] .theme-toggle .moon{display:none}
.masthead{border-top:3px solid var(--ink);border-bottom:1px solid var(--ink);padding:26px 0 24px;display:grid;grid-template-columns:minmax(0,1fr) auto;gap:32px;align-items:end;position:relative}
.masthead::after{content:"";position:absolute;left:0;right:0;bottom:-5px;border-bottom:1px solid var(--ink)}
.masthead h1{margin:0;font-size:clamp(34px,5.4vw,64px);line-height:1.04;letter-spacing:.02em;font-weight:800}
.masthead h1 .ai{color:var(--hard);margin-right:.12em}
.masthead .tagline{margin:12px 0 0;font-size:16px;letter-spacing:.06em;color:var(--muted)}
.dateline{text-align:right;line-height:1.15}
.dateline .d{font-size:clamp(28px,3.4vw,40px);font-weight:600;letter-spacing:.01em;font-variant-numeric:lining-nums}
.dateline .w{margin-top:6px;font-size:14px;letter-spacing:.12em;color:var(--muted)}
.stats{display:flex;flex-wrap:wrap;gap:0;margin:20px 0 0;padding:0;list-style:none;border-bottom:1px solid var(--rule)}
.stat{display:flex;align-items:baseline;gap:8px;padding:0 22px 14px 0;margin-right:22px;border-right:1px solid var(--rule);font-size:13px;color:var(--muted);min-width:0}
.stat:last-child{border-right:0;margin-right:0}
.stat b{font-size:22px;font-weight:700;color:var(--ink);letter-spacing:-.01em}
.stat .k{white-space:nowrap}
.stat .v{color:var(--ink-2);overflow-wrap:anywhere}
.stat.hard b{color:var(--hard)}
.stat.tool b{color:var(--tool)}
.stat.alert b{color:var(--bad)}
.filters{display:none;position:sticky;top:0;z-index:5;margin:0 -40px;padding:12px 40px;background:var(--paper);border-bottom:1px solid transparent;transition:border-color .2s}
.js .filters{display:block}
.filters.stuck{border-bottom-color:var(--rule)}
.seg{display:inline-flex;gap:4px;padding:4px;border:1px solid var(--rule-2);border-radius:999px;background:var(--paper-2);max-width:100%;overflow-x:auto;scrollbar-width:none}
.seg::-webkit-scrollbar{display:none}
.seg button{appearance:none;border:0;background:transparent;color:var(--ink-2);font:inherit;font-size:14px;padding:6px 16px;border-radius:999px;cursor:pointer;white-space:nowrap;display:inline-flex;align-items:center;gap:8px;transition:background-color .18s,color .18s}
.seg button .n{font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums}
.seg button .sw{width:8px;height:8px;border-radius:2px;background:var(--ink)}
.seg button[data-filter=hardcore] .sw{background:var(--hard)}
.seg button[data-filter=tools] .sw{background:var(--tool)}
.seg button[data-filter=all] .sw{display:none}
.seg button:hover{color:var(--ink)}
.seg button[aria-pressed=true]{background:var(--ink);color:var(--paper)}
.seg button[aria-pressed=true] .n{color:inherit;opacity:.7}
.seg button[aria-pressed=true] .sw{box-shadow:0 0 0 1.5px var(--paper)}
main{padding:22px 0 8px}
.columns{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:0 64px;position:relative}
.columns::before{content:"";position:absolute;top:6px;bottom:0;left:50%;border-left:1px solid var(--rule)}
body[data-filter=hardcore] .col-tools,body[data-filter=tools] .col-hardcore{display:none}
body[data-filter=hardcore] .columns,body[data-filter=tools] .columns{grid-template-columns:minmax(0,860px);justify-content:center}
body[data-filter=hardcore] .columns::before,body[data-filter=tools] .columns::before{display:none}
.col{min-width:0}
.col-head{padding:6px 0 14px;border-bottom:2px solid var(--ink)}
.col-head h2{display:flex;align-items:center;gap:10px;margin:0;font-size:22px;font-weight:800;letter-spacing:.04em}
.col-head .mark{width:12px;height:22px;border-radius:2px;background:var(--hard);flex:none}
.col-tools .col-head .mark{background:var(--tool)}
.col-head .count{font-size:13px;font-weight:700;color:var(--hard);background:var(--hard-soft);border-radius:999px;padding:1px 10px;letter-spacing:0}
.col-tools .col-head .count{color:var(--tool);background:var(--tool-soft)}
.col-head p{margin:6px 0 0 22px;font-size:13px;color:var(--muted);letter-spacing:.06em}
.items{list-style:none;margin:0;padding:0}
.item{display:grid;grid-template-columns:46px minmax(0,1fr);gap:0 6px;padding:24px 0 22px;border-bottom:1px solid var(--rule);position:relative}
.item:last-child{border-bottom:0}
.idx{font-family:"Iowan Old Style","Charter","Georgia",serif;font-size:30px;line-height:1;font-weight:400;color:var(--faint);padding-top:2px;letter-spacing:-.02em}
.col-hardcore .item:first-child .idx{color:var(--hard)}
.col-tools .item:first-child .idx{color:var(--tool)}
.body{min-width:0}
.kicker{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;font-size:12.5px;color:var(--muted);line-height:1.4}
.score{display:inline-flex;align-items:center;justify-content:center;min-width:42px;height:22px;padding:0 8px;border-radius:5px;font-size:13px;font-weight:700;letter-spacing:.02em;border:1px solid transparent}
.s-a{background:var(--sa-bg);color:var(--sa-fg)}
.s-b{background:var(--sb-bg);color:var(--sb-fg)}
.s-c{background:var(--sc-bg);color:var(--sc-fg);border-color:var(--sc-bd)}
.s-d,.s-none{color:var(--sd-fg);border-color:var(--sd-bd)}
.src{font-weight:600;color:var(--ink-2);letter-spacing:.02em;overflow-wrap:anywhere}
.also{font-size:11.5px;padding:0 6px;border:1px solid var(--rule-2);border-radius:4px}
.by{overflow-wrap:anywhere}
.when{margin-left:auto;white-space:nowrap}
.title{margin:10px 0 0;font-family:"Iowan Old Style","Charter","Georgia","Songti SC","Source Han Serif SC","Noto Serif CJK SC","Microsoft YaHei UI",serif;font-size:21px;line-height:1.38;font-weight:700;letter-spacing:-.003em;overflow-wrap:anywhere;word-break:normal;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;line-clamp:3;overflow:hidden}
.title a{text-decoration:none;background-image:linear-gradient(currentColor,currentColor);background-size:0 1px;background-position:0 100%;background-repeat:no-repeat;transition:background-size .25s ease,color .2s}
.title a:hover{background-size:100% 1px}
.col-hardcore .title a:hover{color:var(--hard)}
.col-tools .title a:hover{color:var(--tool)}
.summary{margin-top:10px;color:var(--ink-2);font-size:15px;line-height:1.85;overflow-wrap:anywhere}
.summary p{margin:0}
.summary p+p{margin-top:6px}
.summary.is-empty{color:var(--faint);font-style:italic}
code{font-family:"Cascadia Code","JetBrains Mono","SF Mono",Consolas,ui-monospace,monospace;font-size:.86em;background:var(--code);padding:1px 5px;border-radius:4px;overflow-wrap:anywhere}
.foot{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px 16px;margin-top:14px}
.metrics{display:flex;flex-wrap:wrap;gap:4px 14px;font-size:13px;color:var(--muted);min-width:0}
.m b{font-weight:600;color:var(--ink-2)}
.m.hot b{color:var(--ok)}
.read{display:inline-flex;align-items:center;gap:6px;padding:5px 12px 5px 14px;border:1px solid var(--ink);border-radius:999px;font-size:13px;font-weight:600;text-decoration:none;color:var(--ink);white-space:nowrap;transition:background-color .18s,color .18s}
.read .ic{width:14px;height:14px}
.read:hover{background:var(--ink);color:var(--paper)}
.read.is-off{border-style:dashed;border-color:var(--rule-2);color:var(--faint);font-weight:400}
.why{margin-top:12px;font-size:13px;color:var(--muted)}
.why summary{cursor:pointer;list-style:none;display:inline-flex;align-items:center;gap:6px;letter-spacing:.06em;user-select:none}
.why summary::-webkit-details-marker{display:none}
.why summary::before{content:"";width:6px;height:6px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;transform:rotate(-45deg);transition:transform .2s}
.why[open] summary::before{transform:rotate(45deg)}
.why summary:hover{color:var(--ink-2)}
.why p{margin:8px 0 0;padding:10px 14px;border-left:2px solid var(--rule-2);background:var(--paper-2);line-height:1.75;overflow-wrap:anywhere}
.col-empty{margin-top:22px;padding:26px 24px;border:1px dashed var(--rule-2);border-radius:10px;color:var(--muted);font-size:14px;text-align:center;background:var(--paper-2)}
.col-empty p{margin:0}
.col-empty .col-empty-title{color:var(--ink-2);font-size:16px;font-weight:600;margin-bottom:4px}
.empty-day{margin:28px auto 8px;max-width:620px;text-align:center;padding:56px 28px;border-top:1px solid var(--rule);border-bottom:1px solid var(--rule)}
.empty-day .glyph{font-family:"Iowan Old Style","Charter","Georgia",serif;font-size:56px;line-height:1;color:var(--faint)}
.empty-day h2{margin:14px 0 8px;font-size:24px;letter-spacing:.06em}
.empty-day p{margin:0;color:var(--muted);line-height:1.8}
.health{margin:34px 0 0;border:1px solid var(--rule-2);border-radius:12px;background:var(--paper-2);box-shadow:var(--shadow)}
.health>summary{display:flex;align-items:center;flex-wrap:wrap;gap:10px 12px;padding:16px 20px;cursor:pointer;list-style:none;user-select:none}
.health>summary::-webkit-details-marker{display:none}
.health-title{font-size:16px;font-weight:800;letter-spacing:.08em}
.badge{display:inline-flex;align-items:center;gap:6px;padding:2px 10px;border-radius:999px;font-size:12.5px;font-weight:600;font-variant-numeric:tabular-nums}
.badge.is-ok{color:var(--ok);background:color-mix(in srgb,var(--ok) 12%,transparent)}
.badge.is-bad{color:var(--bad);background:var(--bad-soft)}
.badge .dot{background:currentColor}
.health-sum{font-size:13px;color:var(--muted)}
.chev{margin-left:auto;width:9px;height:9px;border-right:1.5px solid var(--muted);border-bottom:1.5px solid var(--muted);transform:rotate(45deg);transition:transform .2s;flex:none}
.health[open] .chev{transform:rotate(-135deg)}
.health-body{padding:4px 20px 20px;border-top:1px solid var(--rule)}
.health-group h3{display:flex;align-items:baseline;gap:8px;margin:16px 0 10px;font-size:12px;letter-spacing:.14em;color:var(--muted);font-weight:700}
.health-group h3 span{font-weight:400;letter-spacing:0}
.pills{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));grid-auto-flow:row dense;align-items:start;gap:8px}
.pill{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;padding:8px 12px;border:1px solid var(--rule);border-radius:999px;font-size:13px;background:var(--paper);min-width:0}
.pill-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ink-2)}
.pill-count{font-size:12px;color:var(--muted)}
.pill-count.zero{opacity:.6}
.dot{width:7px;height:7px;border-radius:50%;background:var(--ok);flex:none;display:inline-block}
.pill.is-ok .dot{background:var(--ok);opacity:.75}
.pill.is-idle .dot{background:var(--idle)}
.pill.is-idle{border-style:dashed}
.pill.is-bad{grid-column:span 2;border-radius:12px;border-color:color-mix(in srgb,var(--bad) 45%,transparent);background:var(--bad-soft)}
.pill.is-bad .dot{background:var(--bad);box-shadow:0 0 0 3px color-mix(in srgb,var(--bad) 22%,transparent)}
.pill.is-bad .pill-name{color:var(--ink);font-weight:600}
.pill-status{font-size:11.5px;font-weight:700;color:var(--bad)}
.pill.is-idle .pill-status{color:var(--muted)}
.pill-note{flex-basis:100%;font-size:12px;color:var(--ink-2);line-height:1.5;padding-left:15px;overflow-wrap:anywhere}
.health-empty{padding:16px 20px;color:var(--muted);font-size:14px}
.colophon{display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px 24px;margin:36px 0 0;padding:16px 0 40px;border-top:1px solid var(--ink);font-size:12.5px;color:var(--muted)}
.colophon span{overflow-wrap:anywhere}
@media (max-width:900px){
.wrap{padding:0 18px}
.filters{margin:0 -18px;padding:10px 18px}
.masthead{grid-template-columns:minmax(0,1fr);gap:14px;padding:20px 0 18px}
.masthead .tagline{font-size:15px}
.dateline{text-align:left;display:flex;align-items:baseline;gap:12px;flex-wrap:wrap}
.dateline .w{margin-top:0}
.stats{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:10px 16px;padding-bottom:14px}
.stat{padding:0;margin:0;border-right:0}
.stat.wide{grid-column:1/-1}
.stat b{font-size:19px}
.columns{grid-template-columns:minmax(0,1fr);gap:28px}
.columns::before{display:none}
body[data-filter=hardcore] .columns,body[data-filter=tools] .columns{grid-template-columns:minmax(0,1fr)}
.item{grid-template-columns:34px minmax(0,1fr);padding:20px 0 18px}
.idx{font-size:24px}
.title{font-size:19px;-webkit-line-clamp:4;line-clamp:4}
.summary{font-size:15px;line-height:1.8}
.when{margin-left:0}
.pills{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}
.pill{border-radius:10px}
.health>summary{padding:14px 16px}
.health-body{padding:4px 16px 16px}
.health-sum{flex-basis:100%;order:5}
}
@media (max-width:420px){
.topline{letter-spacing:.1em;font-size:11px}
.topline .edition span+span::before{margin-right:8px}
.topline .edition{gap:8px}
.pills{gap:6px}
.pill{padding:7px 10px;gap:2px 6px;align-items:baseline}
.pill .dot{align-self:center}
.pill-name{white-space:normal;overflow-wrap:anywhere;font-size:12.5px}
.pill-count{font-size:11.5px}
.pill:not(.is-bad) .pill-count{flex-basis:100%;padding-left:13px}
.seg button{padding:6px 12px}
}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}
@media print{.theme-toggle,.filters{display:none!important}.health-body{display:block}body{background:#fff}}
`;

const SCRIPT = `
(function(){
var root=document.documentElement,key=${JSON.stringify(THEME_KEY)},saved=null;
root.classList.add("js");
try{saved=localStorage.getItem(key)}catch(e){}
if(saved==="dark"||saved==="light")root.setAttribute("data-theme",saved);
function paint(){var dark=root.getAttribute("data-theme")==="dark",b=document.getElementById("theme-toggle");
if(!b)return;b.setAttribute("aria-pressed",dark?"true":"false");b.querySelector(".tt-label").textContent=dark?"日间":"夜间";
b.setAttribute("aria-label",dark?"切换到日间模式":"切换到夜间模式")}
document.addEventListener("DOMContentLoaded",function(){
paint();
var t=document.getElementById("theme-toggle");
if(t)t.addEventListener("click",function(){var next=root.getAttribute("data-theme")==="dark"?"light":"dark";
root.setAttribute("data-theme",next);try{localStorage.setItem(key,next)}catch(e){}paint()});
var buttons=document.querySelectorAll(".seg button");
Array.prototype.forEach.call(buttons,function(b){b.addEventListener("click",function(){
var f=b.getAttribute("data-filter");if(f==="all")document.body.removeAttribute("data-filter");else document.body.setAttribute("data-filter",f);
Array.prototype.forEach.call(buttons,function(o){o.setAttribute("aria-pressed",o===b?"true":"false")})})});
var bar=document.querySelector(".filters");
if(bar&&"IntersectionObserver" in window){var s=document.createElement("div");bar.parentNode.insertBefore(s,bar);
new IntersectionObserver(function(e){bar.classList.toggle("stuck",!e[0].isIntersecting)}).observe(s)}
});
})();
`;

const hash = (text) => `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`;

const moon = '<svg class="moon" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M13.5 9.6A5.6 5.6 0 0 1 6.4 2.5a5.6 5.6 0 1 0 7.1 7.1Z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>';
const sun = '<svg class="sun" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><circle cx="8" cy="8" r="3" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';

/**
 * Render the digest as one self-contained HTML document.
 * @param {object} data digest as produced by prepareDigest/readDigest (digest.json)
 * @param {{card?: object|null, timeZone?: string}} options card: the rendered Feishu card (for the colophon)
 * @returns {string} `<!doctype html>` document
 */
export function renderHtmlPreview(data, { card, timeZone } = {}) {
  const digest = isObject(data) ? data : {};
  const zone = validTimeZone(timeZone ?? (typeof digest.timezone === 'string' ? digest.timezone : 'Asia/Shanghai'));
  const groups = isObject(digest.groups) ? digest.groups : {};
  const directions = Object.keys(newsDirections);
  const lists = Object.fromEntries(directions.map((dir) => [
    dir, (Array.isArray(groups[dir]) ? groups[dir] : []).filter(isObject),
  ]));
  const total = directions.reduce((sum, dir) => sum + lists[dir].length, 0);
  const sources = (Array.isArray(digest.sources) ? digest.sources : []).filter(isObject);
  const normal = sources.filter((s) => s.status === '正常').length;
  const abnormal = sources.filter((s) => unhealthyStatuses.has(s.status)).length;
  const llm = isObject(digest.llm) ? digest.llm : {};
  const attempts = Array.isArray(llm.attempts) ? llm.attempts.filter(isObject) : [];
  const model = cleanText(attempts.findLast((a) => a.phase === 'score')?.model ?? llm.lastModel, 48) || '未评分';
  const collectedAt = formatInstant(isObject(digest.lastCollect) ? digest.lastCollect.at : null, zone);
  const day = dateParts(digest.date);
  const dateIso = day ? digest.date : '';
  const dateLabel = day ? `${day.month} 月 ${day.day} 日` : '日期未知';
  const weekLabel = day ? `${day.weekday} · ${day.year}` : '';

  const stats = [
    `<li class="stat"><b>${total}</b><span class="k">今日入选</span></li>`,
    ...directions.map((dir) => `<li class="stat ${dir === 'hardcore' ? 'hard' : 'tool'}"><b>${lists[dir].length}</b><span class="k">${escapeHtml(newsDirections[dir])}</span></li>`),
    sources.length
      ? `<li class="stat${abnormal ? ' alert' : ''}"><b>${normal}/${sources.length}</b><span class="k">信源正常</span></li>`
      : '',
    `<li class="stat wide"><span class="k">评分模型</span><span class="v">${escapeHtml(model)}${llm.fallback === true ? '（已降级）' : ''}</span></li>`,
    collectedAt ? `<li class="stat wide"><span class="k">采集于</span><span class="v num">${escapeHtml(collectedAt)}</span></li>` : '',
  ].filter(Boolean).join('');

  const filterButton = (key, label, count, pressed) =>
    `<button type="button" data-filter="${key}" aria-pressed="${pressed}"><span class="sw" aria-hidden="true"></span>${escapeHtml(label)}<span class="n">${count}</span></button>`;
  const filters = total
    ? `<nav class="filters" aria-label="栏目筛选"><div class="seg">${filterButton('all', '全部', total, true)}${directions.map((dir) => filterButton(dir, newsDirections[dir], lists[dir].length, false)).join('')}</div></nav>`
    : '';
  const content = total
    ? `<div class="columns">${directions.map((dir) => renderColumn(dir, lists[dir], zone)).join('\n')}</div>`
    : `<section class="empty-day" aria-label="今日无入选"><div class="glyph" aria-hidden="true">∅</div><h2>今天暂无入选条目</h2><p>今晚的候选都没有越过评分门槛。<br>宁缺毋滥 —— 信源状况见下方体检。</p></section>`;

  const cardNote = isObject(card) && isObject(card.content)
    ? `飞书卡片${Number.isInteger(card.layoutTier) ? `第 ${card.layoutTier} 档` : ''} · 收录 ${Array.isArray(card.itemIds) ? card.itemIds.length : 0} 条`
    : '';
  const colophon = [
    'tech-digest 预览',
    dateIso ? `业务日 ${dateIso}（${zone}）` : '',
    cardNote,
    '离线自包含页面 · 不加载任何外部资源',
  ].filter(Boolean).map((text) => `<span>${escapeHtml(text)}</span>`).join('');

  const csp = [
    "default-src 'none'", `style-src ${hash(STYLE)}`, `script-src ${hash(SCRIPT)}`,
    "img-src 'none'", "font-src 'none'", "connect-src 'none'", "base-uri 'none'", "form-action 'none'",
  ].join('; ');
  const pageTitle = `${DIGEST_TITLE}${day ? ` · ${digest.date}` : ''}`;

  return `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${escapeHtml(csp)}">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(pageTitle)}</title>
<style>${STYLE}</style>
<script>${SCRIPT}</script>
</head>
<body>
<div class="wrap">
<div class="topline"><div class="edition"><span>晚间版</span><span>Evening Edition</span>${day ? `<span class="num">${escapeHtml(digest.date)}</span>` : ''}</div>
<button type="button" class="theme-toggle" id="theme-toggle" aria-pressed="false" aria-label="切换到夜间模式">${moon}${sun}<span class="tt-label">夜间</span></button></div>
<header class="masthead">
<div><h1><span class="ai">AI</span>硬核技术晚报</h1><p class="tagline serif">机制、实测与真工程 —— 每晚一份，去掉噪音。</p></div>
<div class="dateline">${day ? `<time class="d serif" datetime="${escapeHtml(dateIso)}">${escapeHtml(dateLabel)}</time>` : `<span class="d serif">${escapeHtml(dateLabel)}</span>`}${weekLabel ? `<div class="w">${escapeHtml(weekLabel)}</div>` : ''}</div>
</header>
<ul class="stats" aria-label="今日概况">${stats}</ul>
${filters}
<main>
${content}
${renderSources(sources)}
</main>
<footer class="colophon">${colophon}</footer>
</div>
</body>
</html>
`;
}
