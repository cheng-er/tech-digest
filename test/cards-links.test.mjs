import assert from 'node:assert/strict';
import { fullDigest } from './fixtures/digest-cards.mjs';
import { test } from 'node:test';
import { bodyBytes } from '../src/feishu-format.mjs';
import * as newsCards from '../src/cards.mjs';

const { NEWS_CARD_MAX_BYTES, newsAndroidIntent } = newsCards;
const { renderNewsDigestCard } = newsCards;

// Android hands the link to the system (matching App or system browser); PC and iOS keep the original link.
const FALLBACK = 'S.browser_fallback_url=';
const LINK_RE = /<link url="([^"<>]*)" android_url="([^"<>]*)">([^<]*)<\/link>/g;
// feat/news-via: X/Twitter go to the system (no package); every other host names the Via package (see news-via tests).
const viaPackage = hostPathSearch => (/^(?:www\.|mobile\.)?(?:x|twitter)\.com\//.test(hostPathSearch) ? '' : 'package=mark.via;');
const expectedIntent = (hostPathSearch, scheme, original) =>
  `intent://${hostPathSearch}#Intent;scheme=${scheme};${viaPackage(hostPathSearch)}action=android.intent.action.VIEW;`
  + `category=android.intent.category.BROWSABLE;${FALLBACK}${encodeURIComponent(original)};end`;

const item = (over = {}) => ({
  id: 'lk-1',
  title: '有实现细节的研究',
  url: 'https://example.test/paper',
  direction: 'hardcore',
  source: 'hf-papers',
  official: false,
  heat: { likes: 10 },
  summary: '摘要',
  reason: '理由',
  score: 9.1,
  ...over,
});
const digestOf = (items, over = {}) => ({
  schemaVersion: 1,
  date: '2026-11-20',
  timezone: 'Asia/Shanghai',
  groups: { hardcore: items, tools: [] },
  sources: [],
  ...over,
});
const markdownTexts = content => {
  const out = [];
  const walk = node => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    if (node.tag === 'markdown' && typeof node.content === 'string') out.push(node.content);
    for (const value of Object.values(node)) if (value && typeof value === 'object') walk(value);
  };
  walk(content);
  return out;
};
const linksOf = content => markdownTexts(content).flatMap(text => [...text.matchAll(LINK_RE)].map(m => ({
  url: m[1], android: m[2], text: m[3], raw: m[0],
})));
const titleLine = content => markdownTexts(content).find(text => text.includes('<link '))?.split('\n')[0];

test('LK-01 https link renders as <link> with original url/pc/ios and an Android intent carrying browser_fallback_url', () => {
  const original = 'https://github.com/HKUDS/CLI-Anything';
  assert.equal(newsAndroidIntent(original), expectedIntent('github.com/HKUDS/CLI-Anything', 'https', original));

  const card = renderNewsDigestCard(digestOf([item({ title: 'CLI-Anything', url: original })]));
  const links = linksOf(card.content);
  assert.equal(links.length, 1);
  const [link] = links;
  assert.equal(link.url, original);
  assert.doesNotMatch(link.raw, /pc_url|ios_url/, 'url is the default for PC and iOS');
  assert.equal(link.android, expectedIntent('github.com/HKUDS/CLI-Anything', 'https', original));
  assert.match(link.android, /;S\.browser_fallback_url=https%3A%2F%2Fgithub\.com%2FHKUDS%2FCLI-Anything;end$/);
  assert.match(link.text, /CLI-Anything/);
  // device test D1/D2: bold must wrap the tag; ** inside <link> shows as literal asterisks on Android
  assert.equal(titleLine(card.content), `**${link.raw}**`, 'title is bold with ** outside <link>');
  assert.doesNotMatch(link.text, /\*\*/, 'no ** inside <link>');
  // the old markdown link form is gone from item titles
  assert.doesNotMatch(JSON.stringify(card.content), /\]\(https:\/\/github\.com/);
});

test('LK-02 http keeps scheme=http, query survives, #fragment is dropped from the intent', () => {
  const httpUrl = 'http://example.test/a/b?x=1';
  assert.equal(newsAndroidIntent(httpUrl), expectedIntent('example.test/a/b?x=1', 'http', httpUrl));

  const queryUrl = 'https://news.ycombinator.com/item?id=4242&p=2';
  assert.equal(newsAndroidIntent(queryUrl), expectedIntent('news.ycombinator.com/item?id=4242&p=2', 'https', queryUrl));

  const fragUrl = 'https://example.test/post?q=1#section-2';
  const intent = newsAndroidIntent(fragUrl);
  const data = intent.slice(0, intent.indexOf('#Intent;'));
  assert.equal(data, 'intent://example.test/post?q=1');
  assert.equal(intent.indexOf('#'), intent.indexOf('#Intent;'), 'only the #Intent; marker may contain #');
  assert.ok(intent.endsWith(';end'));

  const card = renderNewsDigestCard(digestOf([
    item({ id: 'h', title: 'http 链接', url: httpUrl }),
    item({ id: 'q', title: '带参数', url: queryUrl }),
    item({ id: 'f', title: '带锚点', url: fragUrl }),
  ]));
  const links = linksOf(card.content);
  assert.equal(links.length, 3);
  assert.match(links[0].android, /^intent:\/\/example\.test\/a\/b\?x=1#Intent;scheme=http;/);
  assert.equal(links[0].url, httpUrl);
  assert.match(links[1].android, /^intent:\/\/news\.ycombinator\.com\/item\?id=4242&p=2#Intent;scheme=https;/);
  assert.equal(links[1].url, queryUrl);
  assert.match(links[2].android, /^intent:\/\/example\.test\/post\?q=1#Intent;/);
  assert.equal(links[2].url, fragUrl, 'pc/ios/default keep the original link unchanged');
});

test('LK-03 quotes, angle brackets and ampersands in URL or title cannot break the <link> tag', () => {
  const nasty = 'https://example.test/p"a<b>c\'d?q="x"&r=<y>&s=1';
  const title = '标题 "引号" <link url="https://evil.test">伪造</link> & </link> **粗**';
  const card = renderNewsDigestCard(digestOf([item({ title, url: nasty })]));
  const texts = markdownTexts(card.content);
  const line = texts.find(text => text.includes('<link '));
  assert.ok(line, 'expected a link line');
  // exactly one opening and one closing tag: the title cannot open or close a tag of its own
  assert.equal(line.match(/<link /g).length, 1);
  assert.equal(line.match(/<\/link>/g).length, 1);
  assert.doesNotMatch(line, /evil\.test">/);
  const [link] = linksOf(card.content);
  assert.ok(link, 'the whole tag still parses with the strict pattern');
  for (const value of [link.url, link.android]) {
    assert.doesNotMatch(value, /["<>\s]/);
  }
  assert.ok(link.url.startsWith('https://example.test/'));
  assert.match(link.url, /&r=/, 'query separators are kept so the URL keeps its meaning');
  assert.doesNotMatch(link.text, /[<>]/);
  assert.match(link.text, /&#60;link/);
  assert.match(link.text, /&#60;\/link&#62;/);
  assert.match(link.text, /&#42;&#42;粗&#42;&#42;/, 'markdown in the title is neutralised with entities');
  assert.doesNotMatch(link.text, /\*|\\/, 'no raw asterisks or backslash escapes inside <link>');
  assert.equal(line.split('\n')[0], `**${link.raw}**`);
});

test('LK-04 invalid links still render only the bold title, no <link>, no intent', () => {
  for (const url of ['javascript:alert(1)', 'https://user:pass@example.test/x', 'not a url', '', 'ftp://example.test/f']) {
    assert.equal(newsAndroidIntent(url), null, `intent for ${JSON.stringify(url)}`);
    const card = renderNewsDigestCard(digestOf([item({ title: '只有标题', url })]));
    const json = JSON.stringify(card.content);
    assert.doesNotMatch(json, /<link|intent:\/\//);
    assert.ok(markdownTexts(card.content).some(text => text.startsWith('**只有标题**')));
  }
});

test('LK-05 full evening digest stays within the byte limit and the ladder still degrades correctly', () => {
  const real = fullDigest();
  const total = Object.values(real.groups).flat().length;
  assert.ok(total >= 10, 'fixture is a full day');

  const card = renderNewsDigestCard(real);
  assert.ok(bodyBytes(card.content) <= NEWS_CARD_MAX_BYTES, `real digest ${bodyBytes(card.content)} bytes`);
  const links = linksOf(card.content);
  const realUrls = new Set(Object.values(real.groups).flat().map(i => i.url));
  assert.ok(links.length > 0);
  for (const link of links) {
    assert.ok(realUrls.has(link.url), `unknown url ${link.url}`);
    assert.equal(link.android, newsAndroidIntent(link.url));
    assert.doesNotMatch(link.text, /\*\*|\\/, `no ** or backslash escape inside <link>: ${link.text}`);
  }
  for (const text of markdownTexts(card.content)) {
    for (const m of text.matchAll(/<link [^>]*>[^<]*<\/link>/g)) {
      assert.equal(text.slice(m.index - 2, m.index), '**', 'bold opens right before <link>');
      assert.equal(text.slice(m.index + m[0].length, m.index + m[0].length + 2), '**', 'bold closes right after </link>');
    }
  }
  assert.equal(links.length, card.itemIds.filter(id => Object.values(real.groups).flat().some(i => i.id === id)).length);

  // Every explicit limit the publisher may use: each tier respects it and links are counted in the bytes.
  for (const maxBytes of [16_000, 12_000, 9_000, 6_000, 4_000]) {
    const limited = renderNewsDigestCard(real, { maxBytes });
    assert.ok(bodyBytes(limited.content) <= maxBytes, `maxBytes ${maxBytes}: got ${bodyBytes(limited.content)} at tier ${limited.layoutTier}`);
    const shown = new Set(linksOf(limited.content).map(l => l.url));
    const idsShown = Object.values(real.groups).flat().filter(i => limited.itemIds.includes(i.id)).map(i => i.url);
    assert.deepEqual(new Set(idsShown), shown, `maxBytes ${maxBytes}: itemIds match rendered links`);
  }

  // Keep the lane quotas and fill the links, titles and summaries to force degradation.
  const heavy = structuredClone(real);
  for (const [dir, items] of Object.entries(heavy.groups)) {
    heavy.groups[dir] = items.map(item => ({
      ...item,
      title: item.title + '技术'.repeat(55),
      url: `${item.url}?copy=${'a'.repeat(270)}`,
      summary: item.summary + '补充'.repeat(150),
    }));
  }
  const heavyCard = renderNewsDigestCard(heavy);
  assert.ok(heavyCard.layoutTier > card.layoutTier, `heavy tier ${heavyCard.layoutTier} vs real ${card.layoutTier}`);
  assert.ok(bodyBytes(heavyCard.content) <= NEWS_CARD_MAX_BYTES, `heavy ${bodyBytes(heavyCard.content)} bytes`);
  // walking the retry ladder never repeats content and never exceeds the cap
  let prev = heavyCard;
  for (let i = 0; i < 12 && prev.layoutTier < 10; i++) {
    const next = renderNewsDigestCard(heavy, { retry: { afterTier: prev.layoutTier, previousContent: prev.content } });
    assert.ok(next.layoutTier > prev.layoutTier);
    assert.notEqual(JSON.stringify(next.content), JSON.stringify(prev.content));
    assert.ok(bodyBytes(next.content) <= NEWS_CARD_MAX_BYTES);
    prev = next;
  }
  // the last-resort titles-only card also uses <link> and respects a tiny limit
  const minimal = renderNewsDigestCard(real, { maxBytes: 2_000, retry: { afterTier: 8 } });
  assert.equal(minimal.layoutTier, 10);
  assert.ok(bodyBytes(minimal.content) <= 2_000);
  const minimalLinks = linksOf(minimal.content).map(l => l.url);
  assert.ok(minimalLinks.length >= 1);
  const minimalItems = Object.values(real.groups).flat().filter(i => minimal.itemIds.includes(i.id)).map(i => i.url);
  assert.deepEqual(minimalItems, minimalLinks, 'titles-only card acks exactly the items it links');
});

const INTENT_MAX = newsCards.NEWS_INTENT_MAX_URL_CHARS;
const decodeOnce = text => text.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));

test('LK-R1-2 digest never settles on a zero-item tier while the titles-only card can keep links', () => {
  const longUrl = 'https://example.test/doc?ref=' + 'a'.repeat(3900);
  const mixed = renderNewsDigestCard(digestOf([
    item({ id: 'long', mergedIds: ['member'], title: '手册', url: longUrl }),
    item({ id: 'short', title: '手册', url: 'https://example.test/doc' }),
  ]));
  assert.ok(bodyBytes(mixed.content) <= NEWS_CARD_MAX_BYTES);
  assert.ok(mixed.itemIds.includes('short'), `itemIds ${JSON.stringify(mixed.itemIds)} at tier ${mixed.layoutTier}`);
  assert.ok(linksOf(mixed.content).some(l => l.url === 'https://example.test/doc'));

  // single ordinary item with a 1,000-byte budget: tier 9 (no items, 1.7KB) must not win over titles-only (~0.5KB)
  const tight = renderNewsDigestCard(digestOf([item({ id: 'sample', mergedIds: ['member'], title: '手册', url: 'https://example.test/doc' })]), { maxBytes: 1_000 });
  assert.ok(bodyBytes(tight.content) <= 1_000, `tight ${bodyBytes(tight.content)} bytes at tier ${tight.layoutTier}`);
  assert.deepEqual(tight.itemIds, ['sample', 'member']);
  assert.equal(linksOf(tight.content).length, 1);

  // an empty digest still renders the normal layout (no items to keep)
  const empty = renderNewsDigestCard(digestOf([]));
  assert.equal(empty.layoutTier, 0);
  assert.deepEqual(empty.itemIds, []);
});

test('LK-R1-3 & in a title inside <link> becomes &#38;, so a literal "&#65;" survives one entity pass', () => {
  const title = '字符表中的 &#65; 与 AT&T';
  const card = renderNewsDigestCard(digestOf([item({ title })]));
  const [link] = linksOf(card.content);
  assert.equal(link.text, '字符表中的 &#38;#65; 与 AT&#38;T');
  assert.equal(decodeOnce(link.text), title);
  // markdown-special characters decode back to the literal title as well
  const tricky = 'a_b *c* `d` [e] |f| ~g~ \h <i>';
  const [trickyLink] = linksOf(renderNewsDigestCard(digestOf([item({ title: tricky })])).content);
  assert.equal(decodeOnce(trickyLink.text), tricky);
});

test('LK-R1-4 intent is only generated up to NEWS_INTENT_MAX_URL_CHARS; longer links use a plain markdown link', () => {
  assert.equal(INTENT_MAX, 500);
  const base = 'https://example.test/p?x=';
  const atCap = base + 'a'.repeat(INTENT_MAX - base.length);
  const overCap = atCap + 'a';
  assert.equal(atCap.length, INTENT_MAX);
  assert.ok(newsAndroidIntent(atCap)?.startsWith('intent://example.test/p?x='));
  assert.equal(newsAndroidIntent(overCap), null);

  const card = renderNewsDigestCard(digestOf([
    item({ id: 'at', title: '刚好', url: atCap }),
    item({ id: 'over', title: '超长', url: overCap }),
  ]));
  const texts = markdownTexts(card.content);
  assert.ok(texts.some(t => t.startsWith(`**<link url="${atCap}" android_url="`)));
  assert.ok(texts.some(t => t.startsWith(`[**超长**](${overCap})`)));
  assert.deepEqual(card.itemIds, ['at', 'over']);
});

test('LK-R2-1a tier order is 0..8, 10 (titles only), 9 (counts only); each retry moves to a later, different tier', () => {
  const d = digestOf([
    item({ id: 'long', mergedIds: ['member'], title: '手册', url: 'https://example.test/' + 'a'.repeat(19_000) }),
    item({ id: 'short', title: '手册', url: 'https://example.test/short' }),
  ]);
  const first = renderNewsDigestCard(d);
  assert.equal(first.layoutTier, 10);
  assert.deepEqual(first.itemIds, ['short']);
  const second = renderNewsDigestCard(d, { retry: { afterTier: 10, previousContent: first.content } });
  assert.equal(second.layoutTier, 9, 'after the titles-only tier comes the counts-only tier');
  assert.notEqual(JSON.stringify(second.content), JSON.stringify(first.content));
  assert.ok(bodyBytes(second.content) <= NEWS_CARD_MAX_BYTES);
  // rework 3: tier 9 is the end of the order; a retry after it is exhausted (null), never back to tier 10
  const third = renderNewsDigestCard(d, { retry: { afterTier: 9, previousContent: second.content } });
  assert.equal(third, null);

  // ordinary real digest: retries walk 0..8 then 10, each distinct and within budget
  const real = fullDigest();
  const order = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 9];
  let card = renderNewsDigestCard(real);
  const seen = [card.layoutTier];
  while (card.layoutTier !== 10) {
    const next = renderNewsDigestCard(real, { retry: { afterTier: card.layoutTier, previousContent: card.content } });
    assert.ok(order.indexOf(next.layoutTier) > order.indexOf(card.layoutTier), `${card.layoutTier} -> ${next.layoutTier}`);
    assert.notEqual(JSON.stringify(next.content), JSON.stringify(card.content));
    assert.ok(bodyBytes(next.content) <= NEWS_CARD_MAX_BYTES);
    seen.push(next.layoutTier);
    card = next;
  }
  assert.equal(seen.at(-1), 10);
});

test('LK-R2-2 the 500-char intent cap counts the raw (trimmed) input, not the normalised href', () => {
  // Chinese path: raw 500 chars, href grows to 508 after percent-encoding -> still gets an intent
  const cjk = 'https://example.test/' + 'a'.repeat(478) + '文';
  assert.equal([...cjk].length, 500);
  assert.ok(new URL(cjk).href.length > 500);
  // default port: raw 502 chars, href shrinks to 498 once :443 is dropped -> no intent
  const port = 'https://example.test:443/' + 'b'.repeat(477);
  assert.equal(port.length, 502);
  assert.ok(new URL(port).href.length <= 500);
  // surrounding whitespace does not count
  const padded = '  ' + 'https://example.test/' + 'c'.repeat(479) + '  ';

  const routes = url => {
    const digestText = markdownTexts(renderNewsDigestCard(digestOf([item({ url })])).content).find(t => t.includes('example.test'));
    return digestText.includes('<link ');
  };
  assert.equal(routes(cjk), true);
  assert.equal(routes(port), false);
  assert.equal(routes(padded), true);
  assert.ok(newsAndroidIntent(cjk));
  assert.equal(newsAndroidIntent(port), null);
});

test('LK-R3-1 retry chain walks 0..8 -> 10 -> 9 once and then reports exhaustion (null); no card is revisited or empty', () => {
  const real = fullDigest();
  const tiers = [];
  const seen = new Set();
  let card = renderNewsDigestCard(real);
  for (let i = 0; card && i < 20; i++) {
    tiers.push(card.layoutTier);
    const json = JSON.stringify(card.content);
    assert.ok(!seen.has(json), `tier ${card.layoutTier} repeats an earlier card`);
    seen.add(json);
    assert.ok(card.content.body.elements.length > 0, `tier ${card.layoutTier} has an empty body`);
    card = renderNewsDigestCard(real, { retry: { afterTier: card.layoutTier, previousContent: card.content } });
  }
  assert.deepEqual(tiers, [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 9]);
  assert.equal(card, null, 'after tier 9 the ladder is exhausted');

  // single oversized item: first send is tier 9 (titles-only cannot hold it); the retry is exhausted, not an empty tier 10
  const lone = digestOf([item({ id: 'long', url: 'https://example.test/' + 'a'.repeat(19_000) })]);
  const first = renderNewsDigestCard(lone);
  assert.equal(first.layoutTier, 9);
  assert.ok(first.content.body.elements.length > 0);
  assert.equal(renderNewsDigestCard(lone, { retry: { afterTier: 9, previousContent: first.content } }), null);
  assert.equal(renderNewsDigestCard(lone, { retry: { afterTier: 8, previousContent: first.content } }), null,
    'the empty titles-only card is skipped and tier 9 equals the previous card');
});

test('LK-R3-2 when every remaining tier is over budget or equal to the previous card, the retry is exhausted (budget 1 byte under tier 9)', () => {
  const d = digestOf([
    item({ id: 'long', url: 'https://example.test/' + 'a'.repeat(19_000) }),
    item({ id: 'short', mergedIds: ['member'], url: 'https://example.test/short' }),
  ], { sources: [{ id: 'test', status: '失败', error: '超时' }], llm: { lastModel: '资讯模型'.repeat(10) } });
  const initial = renderNewsDigestCard(d);
  assert.equal(initial.layoutTier, 10);
  const counts = renderNewsDigestCard(d, { retry: { afterTier: 10, previousContent: initial.content } });
  assert.equal(counts.layoutTier, 9);
  const B = bodyBytes(counts.content);

  const under = renderNewsDigestCard(d, { maxBytes: B - 1 });
  assert.equal(under.layoutTier, 10);
  assert.equal(renderNewsDigestCard(d, { maxBytes: B - 1, retry: { afterTier: under.layoutTier, previousContent: under.content } }), null,
    'tier 9 does not fit and nothing else is left: exhausted instead of resending the same card');
  const at = renderNewsDigestCard(d, { maxBytes: B });
  const atRetry = renderNewsDigestCard(d, { maxBytes: B, retry: { afterTier: at.layoutTier, previousContent: at.content } });
  assert.equal(atRetry.layoutTier, 9);
  assert.notEqual(JSON.stringify(atRetry.content), JSON.stringify(at.content));

  // a tier identical to the previous card is skipped within the same pass, then exhaustion
  const same = renderNewsDigestCard(d, { retry: { afterTier: 8, previousContent: counts.content } });
  assert.equal(same.layoutTier, 10);
  assert.equal(renderNewsDigestCard(d, { retry: { afterTier: 10, previousContent: counts.content } }), null);
});
