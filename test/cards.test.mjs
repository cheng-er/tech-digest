import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bodyBytes } from '../src/feishu-format.mjs';
import * as cards from '../src/cards.mjs';

const { escapeNewsMarkdown, formatNewsHeat, renderNewsDigestCard, renderMissedDigestCard, renderPlainPreview } = cards;

const baseItem = (over = {}) => ({
  id: 'article-1',
  title: '有实现细节的研究',
  url: 'https://example.test/paper(1)',
  direction: 'hardcore',
  source: 'hf-papers',
  official: false,
  heat: { likes: 478, downloads: 70_000 },
  summary: '给出了可复现数据。\n原文：https://example.test/paper(1)',
  reason: '附带实现',
  score: 9.3,
  ...over,
});

test('evening digest card uses JSON 2.0, two equal counters, collapsible_panel and footer', () => {
  const hardcore = Array.from({ length: 5 }, (_, i) => baseItem({
    id: `f-${i}`,
    title: `前沿条目 ${i + 1}`,
    url: `https://example.test/f/${i + 1}`,
    source: 'openai',
    official: true,
    heat: {},
    score: 9.1 - i * 0.2,
  }));
  const tools = [baseItem({
    id: 't-1',
    title: '热门工具',
    url: 'https://github.com/org/repo',
    direction: 'tools',
    source: 'github-trending',
    heat: { stars: 19_000, starsToday: 791 },
    score: 8.6,
  })];
  const digest = {
    schemaVersion: 1,
    date: '2026-11-18',
    timezone: 'Asia/Shanghai',
    groups: { hardcore, tools },
    sources: [
      { id: 'openai', status: '正常', lastSuccess: '2026-11-18T00:05:00.000Z', consecutiveFailures: 0 },
      { id: 'qwen', status: '失败', error: 'HTTP 503', consecutiveFailures: 2 },
    ],
    llm: { lastModel: 'gemini-4-hydrogen-medium', backend: 'agy' },
    lastCollect: { at: '2026-11-18T00:05:00.000Z', date: '2026-11-18', failed: 1 },
  };

  const card = renderNewsDigestCard(digest, { timeZone: 'Asia/Shanghai' });
  const c = card.content;
  assert.equal(c.schema, '2.0');
  assert.equal(c.header.template, 'orange');
  assert.equal(c.header.title.content, 'AI 硬核技术晚报');
  assert.match(c.header.subtitle.content, /11 月 18 日 周三 · 今日 6 条/);
  assert.equal(c.header.text_tag_list[0].text.content, '1 个信源异常');
  assert.equal(c.header.text_tag_list[0].color, 'orange');

  const counts = c.body.elements[0];
  assert.equal(counts.tag, 'column_set');
  assert.equal(counts.flex_mode, 'bisect');
  assert.equal(counts.columns.length, 2);
  assert.deepEqual(cards.newsDirections, { hardcore: '硬核技术', tools: '工具项目' });
  assert.match(counts.columns[0].elements[0].content, /\*\*5\*\*/);
  assert.match(counts.columns[1].elements[0].content, /\*\*1\*\*/);

  const panel = c.body.elements.find(el => el.tag === 'collapsible_panel');
  assert.ok(panel, 'expected collapsible_panel for >3 hardcore items');
  assert.equal(panel.expanded, false);
  assert.equal(panel.header.title.content, '展开其余 2 条');
  assert.equal(panel.elements.length, 2);

  const json = JSON.stringify(c);
  assert.match(JSON.stringify(renderNewsDigestCard({ ...digest, groups: { hardcore, tools: [] } }).content), /今天暂无入选条目/);
  assert.match(json, /https:\/\/example\.test\/f\/1/);
  assert.doesNotMatch(json, /原文：https:\/\/example\.test/);
  assert.match(json, /信源 1\/2 正常/);
  assert.match(json, /qwen：HTTP 503/);
  assert.match(json, /评分 gemini-4-hydrogen-medium · 08:05 采集/);
  assert.deepEqual(card.itemIds, ['f-0', 'f-1', 'f-2', 'f-3', 'f-4', 't-1']);

  const healthyDigest = { ...digest, sources: [{ id: 'openai', status: '正常' }] };
  const healthyCard = renderNewsDigestCard(healthyDigest);
  assert.equal(healthyCard.content.header.template, 'blue');
  assert.equal(healthyCard.content.header.text_tag_list, undefined);
  assert.doesNotMatch(JSON.stringify(healthyCard.content), /信源 1\/1 正常/);
});

test('heat formatting covers X, GitHub, HF, HN and official blog with 万 unit', () => {
  assert.equal(formatNewsHeat({ source: 'x', official: false, heat: { likes: 661, views: 29_000 } }), '661 赞 · 2.9 万浏览');
  assert.equal(formatNewsHeat({ source: 'github-trending', official: false, heat: { stars: 19_000, starsToday: 791 } }), '★ 1.9 万 · 今日 +791');
  assert.equal(formatNewsHeat({ source: 'hf-models', official: false, heat: { likes: 478, downloads: 70_000 } }), '478 赞 · 下载 7.0 万');
  assert.equal(formatNewsHeat({ source: 'hn', official: false, heat: { points: 188, comments: 99 } }), '188 分 · 99 评论');
  assert.equal(formatNewsHeat({ source: 'openai', official: true, heat: {} }), '官方原稿');
});

test('missed digest card gives a sanitized evening failure summary', () => {
  const missed = renderMissedDigestCard('2026-12-06', 'COLLECT_FAILED', '采集或解析失败');
  assert.equal(missed.content.schema, '2.0');
  assert.equal(missed.content.header.template, 'orange');
  assert.equal(missed.content.header.title.content, '今天晚报没生成');
  const body = missed.content.body.elements[0].content;
  assert.match(body, /今日晚报未能成功采集/);
  assert.match(body, /COLLECT_FAILED/);
  assert.match(body, /采集或解析失败/);
  assert.doesNotMatch(body, /10:00|早报/);
  assert.deepEqual(missed.itemIds, []);

  const sensitive = renderMissedDigestCard('2026-12-06', 'bad code secret',
    'appId=cli_demo appSecret=sensitive at C:/Users/private/config.json');
  const printed = sensitive.content.body.elements[0].content;
  assert.doesNotMatch(printed, /cli_demo|sensitive|private\/config|bad code secret/);
});

test('the business date keeps its weekday at UTC+14 while collection time uses the configured zone', () => {
  const date = '2026-12-06';
  const timeZone = 'Pacific/Kiritimati';
  const data = {
    date, timezone: timeZone, groups: { hardcore: [baseItem()], tools: [] },
    sources: [], lastCollect: { at: '2026-12-06T04:45:00Z' },
  };
  const card = renderNewsDigestCard(data);
  const missed = renderMissedDigestCard(date, 'COLLECT_FAILED', '采集失败', timeZone);
  assert.match(card.content.header.subtitle.content, /12 月 6 日 周日/);
  assert.match(missed.content.header.subtitle.content, /12 月 6 日 周日/);
  assert.match(JSON.stringify(card.content.body), /18:45 采集/);
});

test('plain preview includes both lane names, full summaries, heat, scores and original URLs', () => {
  const digest = {
    date: '2026-12-06',
    groups: {
      hardcore: [baseItem({ title: '研究方法', url: 'https://example.test/research' })],
      tools: [baseItem({ title: '开源工具', url: 'https://example.test/tool', source: 'github-trending', heat: { stars: 2200 } })],
    },
    sources: [],
  };
  const card = renderNewsDigestCard(digest, { maxBytes: 700 });
  const preview = renderPlainPreview(card, digest);
  assert.match(preview, /AI 硬核技术晚报/);
  assert.match(preview, /硬核技术/);
  assert.match(preview, /工具项目/);
  assert.match(preview, /研究方法\n给出了可复现数据。/);
  assert.match(preview, /下载 7.0 万 · 9.3 分/);
  assert.match(preview, /★ 2200 · 9.3 分/);
  assert.match(preview, /https:\/\/example\.test\/research/);
  assert.match(preview, /https:\/\/example\.test\/tool/);
  assert.doesNotMatch(preview, /<link|intent:\/\//);
});

test('F08 14 items with long summaries degrade sequentially to <= 18KB and still send', () => {
  const mk = (dir, count) => Array.from({ length: count }, (_, i) => baseItem({
    id: `${dir}-${i}`,
    direction: dir,
    title: `${dir} 长期优化基准测试报告 ${i} ` + '标题'.repeat(20),
    url: `https://example.test/${dir}/${i}`,
    summary: '这是一段很长的中文摘要用于测试降级策略：' + '详情'.repeat(450),
  }));
  const bigDigest = {
    schemaVersion: 1,
    date: '2026-11-18',
    timezone: 'Asia/Shanghai',
    groups: { hardcore: mk('hardcore', 8), tools: mk('tools', 6) },
    sources: [{ id: 'openai', status: '正常' }],
    llm: { lastModel: 'gemini-4-hydrogen-medium' },
    lastCollect: { at: '2026-11-18T00:05:00Z', date: '2026-11-18' },
  };
  const card = renderNewsDigestCard(bigDigest);
  assert.ok(bodyBytes(card.content) <= 18_000, `expected <= 18000, got ${bodyBytes(card.content)}`);
  const text = JSON.stringify(card.content);
  assert.match(text, /AI 硬核技术晚报/);
  // Extreme case of 14 huge titles and 17 abnormal sources.
  const extreme = {
    ...bigDigest,
    groups: {
      hardcore: mk('hardcore', 8).map(x => ({ ...x, title: '标'.repeat(300), summary: '摘'.repeat(600) })),
      tools: mk('tools', 6).map(x => ({ ...x, title: '标'.repeat(300), summary: '摘'.repeat(600) })),
    },
    sources: Array.from({ length: 17 }, (_, i) => ({ id: `src-${i}`, status: '失败', error: 'err '.repeat(40) })),
  };
  const extremeCard = renderNewsDigestCard(extreme);
  assert.ok(bodyBytes(extremeCard.content) <= 18_000);
});

test('F09 invalid url (javascript:, userinfo, malformed) drops link on that item without failing card', () => {
  const digest = {
    schemaVersion: 1,
    date: '2026-11-18',
    groups: {
      hardcore: [
        baseItem({ id: 'bad-js', title: '恶意脚本链接', url: 'javascript:alert(1)' }),
        baseItem({ id: 'bad-auth', title: '带账号密码链接', url: 'https://user:pass@example.test/secret' }),
        baseItem({ id: 'bad-parse', title: '坏掉的链接', url: 'not a url' }),
        baseItem({ id: 'good', title: '正常链接', url: 'https://example.test/ok' }),
      ],
      tools: [],
    },
    sources: [],
  };
  const card = renderNewsDigestCard(digest);
  const json = JSON.stringify(card.content);
  assert.match(json, /\*\*恶意脚本链接\*\*/);
  assert.doesNotMatch(json, /javascript:/);
  assert.match(json, /\*\*带账号密码链接\*\*/);
  assert.doesNotMatch(json, /user:pass/);
  assert.match(json, /\*\*坏掉的链接\*\*/);
  assert.match(json, /\*\*<link url=\\"https:\/\/example\.test\/ok\\"[^>]*>正常链接<\/link>\*\*/);

});

test('F10 markdown controls, <at> tags, newlines and overlong text are escaped/truncated safely', () => {
  const dirty = baseItem({
    id: 'dirty-1',
    title: '标题 **加粗** <at id=all>所有人</at>\n第二行 | `code` [x](y) ~~del~~',
    summary: '摘要 <at user_id="ou_1">ping</at>\r\n换两行 *斜体* `内联`\n原文：https://example.test/dirty',
    reason: '理由 <font color="red">注入</font> | 表格',
    source: 'src*_[1]',
  });
  const card = renderNewsDigestCard({
    schemaVersion: 1,
    date: '2026-11-18',
    groups: { hardcore: [dirty], tools: [] },
    sources: [],
  });
  const text = card.content.body.elements.map(el => el.content ?? '').join('\n');
  assert.doesNotMatch(text, /(^|[^\\])<at id=all>/);
  assert.doesNotMatch(text, /(^|[^\\])<at user_id=/);
  // the title sits inside <link>, where Feishu does not parse markdown: escapes are written as HTML entities
  assert.match(text, /&#60;at id=all&#62;/);
  assert.match(text, /&#42;&#42;加粗&#42;&#42;/);
  assert.match(text, /&#96;code&#96;/);
  // outside <link> (summary) the markdown backslash escapes stay as before
  assert.match(text, /\\\*斜体\\\*/);
  assert.match(text, /\\`内联\\`/);

});

test('M2-05 renderNewsDigestCard returns only item IDs found in the rendered card', () => {
  const big = (dir, count) => Array.from({ length: count }, (_, idx) => baseItem({
    id: `${dir}-${idx}`,
    title: `条目-${dir}-${idx}-` + 'X'.repeat(70),
    url: `https://example.test/${dir}/${idx}/${'u'.repeat(1800)}`,
    direction: dir,
    mergedIds: [`merged-${dir}-${idx}`],
    summary: '混排长摘要 中文 English '.repeat(80),
  }));
  const card = renderNewsDigestCard({
    schemaVersion: 1,
    date: '2026-11-18',
    groups: { hardcore: big('hardcore', 8), tools: big('tools', 6) },
    sources: [],
  });
  const displayed = [...JSON.stringify(card.content).matchAll(/https:\/\/example\.test\/(\w+)\/(\d+)\//g)]
    .map(([, dir, index]) => `${dir}-${index}`);
  assert.ok(displayed.length > 0 && displayed.length < 14, 'pressure fixture must display a proper subset');
  assert.deepEqual(card.itemIds, displayed.flatMap(id => [id, `merged-${id}`]));
});

test('M2-06 renderNewsDigestCard retry advances layout tier and guarantees distinct minimal card on small digests', () => {
  const smallDigest = {
    schemaVersion: 1,
    date: '2026-11-18',
    groups: { hardcore: [baseItem({ id: 'only-1', summary: '短摘要。\n原文：https://example.test/1' })], tools: [] },
    sources: [],
  };
  const first = renderNewsDigestCard(smallDigest);
  const second = renderNewsDigestCard(smallDigest, {
    retry: { afterTier: first.layoutTier, previousContent: first.content },
  });
  assert.notEqual(JSON.stringify(first.content), JSON.stringify(second.content));
  assert.ok(typeof second.layoutTier === 'number' && second.layoutTier > first.layoutTier);
  const lowest = renderNewsDigestCard(smallDigest, { maxBytes: 1 });
  assert.equal(lowest.layoutTier, 9);
  // The ladder only moves forward through 0..8 -> 10 -> 9: after tier 9 it is exhausted (null), never back to 10.
  assert.equal(renderNewsDigestCard(smallDigest, {
    retry: { afterTier: lowest.layoutTier, previousContent: lowest.content },
  }), null);
  // The distinct titles-only card is the step right after tier 8.
  const minimal = renderNewsDigestCard(smallDigest, {
    retry: { afterTier: 8, previousContent: lowest.content },
  });
  assert.notDeepEqual(minimal.content, lowest.content);
  assert.equal(minimal.layoutTier, 10);
  assert.equal(minimal.content.header.title.content, 'AI 硬核技术晚报');
  assert.deepEqual(minimal.itemIds, ['only-1']);
  assert.deepEqual(minimal.content.body.elements, [
    {
      tag: 'markdown',
      content: '**<link url="https://example.test/paper%281%29" android_url="intent://example.test/paper%281%29#Intent;scheme=https;'
        + 'package=mark.via;action=android.intent.action.VIEW;category=android.intent.category.BROWSABLE;'
        + 'S.browser_fallback_url=https%3A%2F%2Fexample.test%2Fpaper%25281%2529;end">有实现细节的研究</link>**',
    },
  ]);
});

test('M2-10 escapeNewsMarkdown escapes line-leading #, -, and numbered list markers', () => {
  assert.equal(escapeNewsMarkdown('# Heading', 100), '\\# Heading');
  assert.equal(escapeNewsMarkdown('### Subhead', 100), '\\#\\#\\# Subhead');
  assert.equal(escapeNewsMarkdown('- bullet', 100), '\\- bullet');
  assert.equal(escapeNewsMarkdown('1. first', 100), '1\\. first');
  assert.equal(escapeNewsMarkdown('2026. item', 100), '2026\\. item');
  assert.equal(escapeNewsMarkdown('上涨 3.5 万次', 100), '上涨 3.5 万次');
});

test('CF1 digest card omits unknown likes and preserves a measured zero byte for byte', () => {
  const render = (heat) => {
    const item = baseItem({ source: 'x', heat });
    const digest = { date: '2026-12-06', groups: { hardcore: [item], tools: [] }, sources: [] };
    return [renderNewsDigestCard(digest)]
      .map((card) => JSON.stringify(card));
  };
  const zero = render({ likes: 0 });
  for (const bytes of zero) assert.ok(bytes.includes("x · 0 赞 · 9.3 分"));
  for (const heat of [{}, { likes: '0' }, { likes: null }]) {
    assert.deepEqual(render(heat), zero.map((bytes) => bytes.replace(" · 0 赞", "")));
  }
  assert.deepEqual(render({ views: 80 }), zero.map((bytes) => bytes.replace("0 赞", "80浏览")));
});
