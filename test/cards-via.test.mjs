import assert from 'node:assert/strict';
import { fullDigest } from './fixtures/digest-cards.mjs';
import { test } from 'node:test';
import { bodyBytes } from '../src/feishu-format.mjs';
import * as cards from '../src/cards.mjs';

const { NEWS_CARD_MAX_BYTES, newsAndroidIntent } = cards;
const { renderNewsDigestCard } = cards;

// X links go to the system (X App); every other link names the Via browser package in the intent.
const intentOf = (hostPathSearch, original, { scheme = 'https', pkg } = {}) =>
  `intent://${hostPathSearch}#Intent;scheme=${scheme};${pkg ? `package=${pkg};` : ''}action=android.intent.action.VIEW;`
  + `category=android.intent.category.BROWSABLE;S.browser_fallback_url=${encodeURIComponent(original)};end`;

const item = (over = {}) => ({
  id: 'v-1', title: '标题', url: 'https://example.test/a', direction: 'hardcore', source: 'openai',
  official: false, heat: {}, summary: '摘要', reason: '理由', score: 9, ...over,
});
const digestOf = items => ({ schemaVersion: 1, date: '2026-11-20', timezone: 'Asia/Shanghai', groups: { hardcore: items, tools: [] }, sources: [] });
const LINK_RE = /<link url="([^"<>]*)" android_url="([^"<>]*)">/g;
const androidLinks = content => [...JSON.stringify(content).replace(/\\"/g, '"').matchAll(LINK_RE)].map(m => ({ url: m[1], android: m[2] }));

test('LK-V-1 X / Twitter links keep the plain system intent (no package), exact host match incl. www and mobile', () => {
  assert.deepEqual([...cards.NEWS_ANDROID_APP_HOSTS].sort(),
    ['mobile.twitter.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'www.x.com', 'x.com']);
  for (const url of [
    'https://x.com/dotey/status/2123555597387813050',
    'https://www.x.com/a/status/1',
    'https://twitter.com/a/status/1',
    'https://www.twitter.com/a/status/1',
    'https://mobile.twitter.com/a/status/1',
    'https://mobile.x.com/a/status/1',
    'https://X.COM/a/status/1',
    'https://x.com:443/a/status/1?s=20',
  ]) {
    const intent = newsAndroidIntent(url);
    assert.ok(intent, url);
    assert.doesNotMatch(intent, /package=/, url);
  }
  const x = 'https://x.com/dotey/status/2123555597387813050';
  assert.equal(newsAndroidIntent(x), intentOf('x.com/dotey/status/2123555597387813050', x));
});

test('LK-V-2 other links (official sites, blogs, GitHub) name package=mark.via and keep browser_fallback_url', () => {
  assert.equal(cards.NEWS_ANDROID_BROWSER_PACKAGE, 'mark.via');
  const blog = 'https://openai.com/index/advancing-chip-design-with-our-models';
  assert.equal(newsAndroidIntent(blog), intentOf('openai.com/index/advancing-chip-design-with-our-models', blog, { pkg: 'mark.via' }));
  const gh = 'https://github.com/HKUDS/CLI-Anything';
  assert.equal(newsAndroidIntent(gh), intentOf('github.com/HKUDS/CLI-Anything', gh, { pkg: 'mark.via' }));
  const http = 'http://example.test/p?q=1#frag';
  assert.equal(newsAndroidIntent(http), intentOf('example.test/p?q=1', http, { scheme: 'http', pkg: 'mark.via' }));

  const card = renderNewsDigestCard(digestOf([item({ id: 'b', url: blog }), item({ id: 'g', url: gh }), item({ id: 'x', url: 'https://x.com/a/status/1' })]));
  const links = androidLinks(card.content);
  assert.equal(links.length, 3);
  assert.match(links[0].android, /;package=mark\.via;/);
  assert.match(links[1].android, /;package=mark\.via;/);
  assert.doesNotMatch(links[2].android, /package=/);
  for (const l of links) assert.match(l.android, /;S\.browser_fallback_url=https?%3A%2F%2F[^;]+;end$/);
});

test('LK-V-3 look-alike hosts are not X: evil-x.com, x.com.evil.com, notx.com, x.co, sub.x.com get the Via package', () => {
  for (const url of [
    'https://evil-x.com/a/status/1',
    'https://x.com.evil.com/a/status/1',
    'https://notx.com/a',
    'https://x.co/a',
    'https://api.x.com/a',
    'https://twitter.com.cn/a',
  ]) {
    assert.match(newsAndroidIntent(url), /;package=mark\.via;/, url);
  }
});

test('LK-V-5 the browser package is validated as a Java package name; an invalid one is left out of the intent', () => {
  const gh = 'https://github.com/org/repo';
  assert.match(newsAndroidIntent(gh, 'mark.via.gp'), /;package=mark\.via\.gp;/);
  assert.match(newsAndroidIntent(gh, 'com.example_app.Browser2'), /;package=com\.example_app\.Browser2;/);
  for (const bad of ['', 'via', 'mark..via', '.mark.via', 'mark.via.', '1mark.via', 'mark.1via', 'mark via', 'mark.via;S.x=1', 'mark.via#Intent', 'mark-via.app', '马克.via', null, 42]) {
    const intent = newsAndroidIntent(gh, bad);
    assert.ok(intent, `intent still built for ${JSON.stringify(bad)}`);
    assert.doesNotMatch(intent, /package=/, `no package for ${JSON.stringify(bad)}`);
    assert.equal(intent, intentOf('github.com/org/repo', gh));
  }
  // X never gets a package, whatever the browser package is
  assert.doesNotMatch(newsAndroidIntent('https://x.com/a', 'mark.via.gp'), /package=/);
});

test('LK-V-6 full digest: byte cap, tier and degradation unchanged; every non-X link carries the package', () => {
  const real = fullDigest();
  const all = Object.values(real.groups).flat();
  const card = renderNewsDigestCard(real);
  assert.equal(card.layoutTier, 0);
  assert.ok(bodyBytes(card.content) <= NEWS_CARD_MAX_BYTES, `${bodyBytes(card.content)} bytes`);
  const text = JSON.stringify(card.content);
  assert.match(text, /信源 16\/17 正常/);
  assert.match(text, /评分 test-model · 18:30 采集/);
  const links = androidLinks(card.content);
  assert.equal(links.length, all.length);
  for (const l of links) {
    const host = new URL(l.url).hostname;
    assert.equal(l.android, newsAndroidIntent(l.url));
    assert.equal(/;package=mark\.via;/.test(l.android), !['x.com', 'twitter.com'].includes(host), l.url);
  }
  assert.ok(links.some(l => /package=mark\.via/.test(l.android)), 'fixture has non-X links');
  for (const maxBytes of [12_000, 9_000, 6_000, 4_000, 2_000]) {
    const limited = renderNewsDigestCard(real, { maxBytes });
    assert.ok(bodyBytes(limited.content) <= maxBytes, `maxBytes ${maxBytes}: ${bodyBytes(limited.content)}`);
    const shown = new Set(androidLinks(limited.content).map(l => l.url));
    const acked = new Set(all.filter(i => limited.itemIds.includes(i.id)).map(i => i.url));
    assert.deepEqual(acked, shown, `maxBytes ${maxBytes}: itemIds match rendered links`);
  }
  // retry chain still walks forward and ends exhausted
  const tiers = [];
  let c = card;
  while (c) { tiers.push(c.layoutTier); c = renderNewsDigestCard(real, { retry: { afterTier: c.layoutTier, previousContent: c.content } }); }
  assert.deepEqual(tiers, [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 9]);
});

test('LK-V-7 X host written with a trailing dot (x.com.) still routes to the system, intent identical to v0.5.25', () => {
  for (const raw of ['https://x.com./dotey/status/1', 'https://TWITTER.COM./a', 'https://www.x.com./a?b=1']) {
    const intent = newsAndroidIntent(raw);
    assert.ok(intent, raw);
    assert.ok(!intent.includes('package='), raw);
  }
  assert.ok(newsAndroidIntent('https://openai.com./index').includes('package=mark.via;'));
});
