import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { config, sources } from "../src/config.mjs";
import { itemId } from "../src/normalize.mjs";
import { ack, alerts, collect, digest } from "../src/pipeline.mjs";
import { Store } from "../src/store.mjs";
import { formatFxPost } from "../src/x-body.mjs";

const now = "2026-11-19T23:00:00.000Z";
const next = "2026-11-19T23:30:00.000Z";
const source = sources.find(({ id }) => id === "x-grok-builders");
const sharedLink = "https://example.test/releases/benchmarks";

function row(id, handle, text, quotedId) {
  const post = { id, text, author: { screen_name: handle }, created_at: now,
    ...(quotedId && { quote: { id: quotedId } }) };
  return {
    ...formatFxPost(post),
    url: `https://x.com/${handle}/status/${id}`,
    source: source.id,
    direction: "hardcore",
    official: true,
    publishedAt: now,
    metricsFetchedAt: now,
    heat: { likes: 400, reposts: 20, replies: 5 },
  };
}

function retweetRef({ url }, authorId) {
  return { id: "x-retweet", url, reference: true, via: "retweet",
    handle: new URL(url).pathname.split("/")[1], authorId };
}

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "news-score-dedupe-x-"));
  const store = new Store(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const cfg = structuredClone(config);
  // The executable path is probed for grouping. Both model calls use in-process doubles.
  cfg.llm.backend = "agy";
  cfg.llm.agy.executable = process.execPath;
  const scored = [], grouped = [], requests = [];
  async function run(rows, { at = now, invalidScore = false, beforeScore } = {}) {
    const result = await collect({
      store, cfg, now: at, prepare: true, sourceList: [source], collector: () => structuredClone(rows),
      fetcher: async (url) => {
        requests.push(url);
        throw new Error(`Unexpected request: ${url}`);
      },
      scorer: async (item, { phase }) => {
        if (phase === "score") {
          scored.push({ url: item.url, content: item.content });
          await beforeScore?.(item);
          if (invalidScore) return { score: "invalid" };
        }
        return { score: 9, summary: "已核实原帖", reason: "公开发布内容" };
      },
      grouper: async (items) => {
        grouped.push(items.map(({ url }) => url).sort());
        return "[]";
      },
    });
    assert.deepEqual(requests, []);
    assert.equal(result.failed, 0);
    return result.date;
  }
  const stored = (entry) => store.items().find(({ url }) => url === entry.url);
  return { store, cfg, run, scored, grouped, stored };
}

function assertMerged(representative, original, attachments) {
  assert.ok(representative, "代表条目必须可追溯");
  const expected = attachments.map(({ url }) => ({
    id: itemId(url), scoreRepresentativeId: representative.id, status: "已合并", url,
  })).sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(representative.scoreMergedItems
    .map(({ id, scoreRepresentativeId, status, url }) => ({ id, scoreRepresentativeId, status, url }))
    .sort((a, b) => a.id.localeCompare(b.id)), expected);
  assert.deepEqual([...representative.scoreMergedIds].sort(), expected.map(({ id }) => id));
  assert.deepEqual([...new Set(representative.sources.map(({ url }) => url))].sort(),
    [original, ...attachments].map(({ url }) => url).sort());
  assert.equal(representative.content, original.content);
}

test("XB-X1 原帖后到仍优先，直接引用或转发占零名额，语义候选和推送只见代表", async (t) => {
  const retweet = row("81113", "second", "RT @publisher: Model weights released");
  const reference = retweetRef(retweet, "428113");
  const original = row("81111", "publisher", "Model weights released");
  original.sources = [{ id: source.id, url: original.url }, reference];
  const attachments = [
    row("81112", "first", "Our extended review walks through practical advantages of this release", "81111"),
    retweet,
    row("81114", "third", "This release is now available on our inference test bed", "81111"),
  ];
  const independent = row("81115", "different", "New speech recognition corpus");
  const visible = [original.url, independent.url].sort();
  for (const rows of [[...attachments, original, independent], [original, ...attachments, independent]]) {
    const { store, cfg, run, scored, grouped, stored } = setup(t);
    const date = await run(rows);
    assert.deepEqual(scored.map(({ url }) => url).sort(), visible);
    assert.equal(scored.find(({ url }) => url === original.url).content, original.content);
    assert.equal(store.get(`gemini-score:${date}`), 2);
    assert.equal(store.get(`gemini-score:${date}:hardcore`), 2);
    assert.equal(store.get("lastCollect").scoringDeduplicated, 3);
    assertMerged(stored(original), original, attachments);
    assert.deepEqual(stored(original).sources.find(({ id }) => id === "x-retweet"), reference);
    assert.deepEqual(grouped, [visible]);
    const selected = digest(store, date, cfg, now);
    assert.deepEqual(selected.unscored, []);
    assert.deepEqual(selected.groups.hardcore.map(({ url }) => url).sort(), visible);
    assert.deepEqual(alerts(store, cfg, now).alerts, []);
  }
});

test("XB-X2 原帖缺席时只合并纯转发，优先较长正文，有评论的共引独立评分", async (t) => {
  const short = row("81121", "shorter", "RT @author: Inference kernels");
  const long = row("81122", "longer", "RT @author: Inference kernels with example outputs and hardware conditions");
  const comment = row("81123", "observer", "RT @author: Why the test suite omits CPU traces", "81120");
  const { store, run, scored, stored } = setup(t);
  for (const post of [short, long]) {
    post.xPostEvidence = [{ id: post.url.split("/").at(-1), publishedAt: now, repostedId: "81120" }];
  }
  const date = await run([short, long, comment]);
  assert.deepEqual(scored.map(({ url }) => url).sort(), [long.url, comment.url].sort());
  assert.equal(store.get(`gemini-score:${date}`), 2);
  assert.equal(store.get("lastCollect").scoringDeduplicated, 1);
  assertMerged(stored(long), long, [short]);
});

test("XB-X3 两条有评论的共引不合并，同批和待发历史均分别评分", async (t) => {
  const a = row("81131", "first", `New inference benchmark published ${sharedLink}`, "81901");
  const b = row("81132", "second", `Open source decoding toolkit available ${sharedLink}`, "81901");
  for (const previousRound of [false, true]) {
    const { store, cfg, run, scored, stored } = setup(t);
    cfg.articleBody.enabled = false;
    if (previousRound) await run([a]);
    const date = await run(previousRound ? [b] : [a, b], { at: next });
    const expected = [a.url, b.url].sort();
    assert.deepEqual(scored.map(({ url }) => url).sort(), expected);
    assert.equal(store.get(`gemini-score:${date}`), 2);
    assert.equal(store.get("lastCollect").scoringDeduplicated, 0);
    assert.deepEqual(digest(store, date, cfg, next).groups.hardcore.map(({ url }) => url).sort(), expected);
    assert.equal(stored(a).scoreMergedIds, undefined);
    assert.equal(stored(b).scoreMergedIds, undefined);
  }
});

test("XB-X4 不同原帖同标题同外链时仍各自保留评分名额", async (t) => {
  const title = "New AI release with public benchmarks";
  const a = { ...row("81141", "first", `World model architecture publication ${sharedLink}`, "81901"), title };
  const b = { ...row("81142", "second", `Accessible image converter released ${sharedLink}`, "81902"), title };
  const { store, cfg, run, scored } = setup(t);
  cfg.articleBody.enabled = false;
  assert.deepEqual([a, b].map((item) => item.xPostEvidence[0].externalLinks), [[sharedLink], [sharedLink]]);
  const date = await run([a, b]);
  assert.deepEqual(scored.map(({ url }) => url).sort(), [a.url, b.url].sort());
  assert.equal(store.get(`gemini-score:${date}`), 2);
  assert.equal(store.get("lastCollect").scoringDeduplicated, 0);
});

test("XB-X5 x.com 和 twitter.com 的同一已验证帖子只占一个打分名额", async (t) => {
  const original = row("81151", "publisher", "Published training datasets");
  const mirror = { ...row("81151", "publisher", "Training data now available for experiments"),
    url: "https://twitter.com/publisher/status/81151" };
  const { store, cfg, run, scored } = setup(t);
  const date = await run([original, mirror]);
  assert.equal(scored.length, 1);
  assert.equal(store.get(`gemini-score:${date}`), 1);
  assert.equal(store.get("lastCollect").scoringDeduplicated, 1);
  const [representative, ...others] = digest(store, date, cfg, now).groups.hardcore;
  assert.deepEqual(others, []);
  assert.deepEqual(representative.sources.map(({ url }) => url).sort(), [original.url, mirror.url].sort());
});

test("XB-X6 已评分原帖吸收新直接引用，已推送时重采也只追加指向人", async (t) => {
  const original = row("81161", "author", "Public model repository available");
  const updated = row("81161", "author", "Changed body which must not replace what was already pushed");
  const quotes = [
    row("81162", "reviewer", "The released repository includes CPU weight files", "81161"),
    row("81163", "commentator", "Key takeaways and an unrelated new body section", "81161"),
  ];
  const fields = ({ content, summary, score, status }) => ({ content, summary, score, status });
  for (const pushed of [true, false]) {
    const { store, cfg, run, scored, stored } = setup(t);
    const date = await run([original]);
    if (pushed) ack(store, stored(original).id, now);
    const before = stored(original);
    await run(pushed ? [...quotes, updated] : quotes, { at: next });
    const after = stored(original);
    assert.deepEqual(fields(after), fields(before));
    assert.equal(after.pushedAt, before.pushedAt);
    assert.deepEqual(scored, [{ url: original.url, content: original.content }]);
    assert.equal(store.get(`gemini-score:${date}`), 1);
    assert.equal(store.get("lastCollect").scoringDeduplicated, 2);
    assertMerged(after, original, quotes);
    const selected = digest(store, date, cfg, next);
    assert.deepEqual(selected.unscored, []);
    assert.deepEqual(selected.groups.hardcore.map(({ url }) => url), pushed ? [] : [original.url]);
    assert.deepEqual(alerts(store, cfg, next).alerts, []);
  }
});

test("XB-X7 代表响应无效且下轮只有直接引用重采，事件仍能重试", async (t) => {
  const original = row("81171", "maintainer", "A new architecture release");
  const quote = row("81172", "reviewer", "Results from building the released architecture", "81171");
  const { store, cfg, run, scored } = setup(t);
  const date = await run([original, quote], { invalidScore: true });
  assert.deepEqual(scored.map(({ url }) => url), [original.url]);
  await run([quote], { at: next });
  assert.equal(scored.length, 2);
  assert.ok([original.url, quote.url].includes(scored[1].url));
  assert.equal(store.get(`gemini-score:${date}`), 2);
  assert.equal(digest(store, date, cfg, next).groups.hardcore.length, 1);
});

test("XB-X8 可疑原帖不可当代表，直接引用仍能打分", async (t) => {
  const original = { ...row("81181", "publisher", "New research checkpoint"), suspicious: ["验证资料不足"] };
  const quote = row("81182", "replicator", "Results independently replicated on the public checkpoint", "81181");
  const { store, cfg, run, scored } = setup(t);
  const date = await run([original, quote]);
  assert.deepEqual(scored, [{ url: quote.url, content: quote.content }]);
  assert.equal(store.get(`gemini-score:${date}`), 1);
  assert.deepEqual(digest(store, date, cfg, now).groups.hardcore.map(({ url }) => url), [quote.url]);
});

test("XB-X9 合并代表遇到无效响应或无名额，空采集轮也会重试", async (t) => {
  const original = row("81191", "author", "Open release of inference tools");
  const quote = row("81192", "reviewer", "Checking how the tools handle older models", "81191");
  for (const failure of ["响应无效", "无名额"]) {
    await t.test(failure, async (t) => {
      const { store, cfg, run, scored, stored } = setup(t);
      const limit = cfg.gemini.scoringDailyLimit;
      const noQuota = failure === "无名额";
      if (noQuota) cfg.gemini.scoringDailyLimit = 0;
      const date = await run([original, quote], { invalidScore: !noQuota });
      const firstAttempts = noQuota ? [] : [original.url];
      assert.deepEqual(scored.map(({ url }) => url), firstAttempts);
      assert.equal(stored(original).score, null);
      assertMerged(stored(original), original, [quote]);

      cfg.gemini.scoringDailyLimit = limit;
      await run([], { at: next });
      assert.deepEqual(scored.map(({ url }) => url), [...firstAttempts, original.url]);
      assert.equal(store.get(`gemini-score:${date}`), firstAttempts.length + 1);
      assert.equal(store.get("lastCollect").scoringDeduplicated, 0);
      assert.equal(stored(original).score, 9);
      assert.deepEqual(digest(store, date, cfg, next).groups.hardcore.map(({ url }) => url), [original.url]);
      assertMerged(stored(original), original, [quote]);
    });
  }
});

test("XB-X10 已推送纯转发代表后来收到真实原帖，只追加指向且不重打分", async (t) => {
  const short = row("81201", "shorter", "RT @publisher: Open inference tools");
  const long = row("81202", "longer", "RT @publisher: Open inference tools and published deployment instructions");
  const refs = [retweetRef(short, "428201"), retweetRef(long, "428202")];
  const original = row("81200", "publisher", `Full original body with deployment instructions ${sharedLink}`);
  original.sources = [{ id: source.id, url: original.url }, ...refs];
  const { store, cfg, run, scored, stored } = setup(t);
  for (const post of [short, long]) {
    post.xPostEvidence = [{ id: post.url.split("/").at(-1), publishedAt: now, repostedId: "81200" }];
  }
  const date = await run([short, long]);
  ack(store, stored(long).id, now);
  const before = stored(long);
  const fields = ({ content, summary, score, status }) => ({ content, summary, score, status });

  await run([original], { at: next });

  const after = stored(long);
  assert.deepEqual(fields(after), fields(before));
  assert.equal(after.pushedAt, before.pushedAt);
  assert.equal(stored(original), undefined);
  assert.deepEqual(scored, [{ url: long.url, content: long.content }]);
  assert.equal(store.get(`gemini-score:${date}`), 1);
  assert.equal(store.get("lastCollect").scoringDeduplicated, 1);
  assertMerged(after, long, [short, original]);
  assert.deepEqual(digest(store, date, cfg, next).groups.hardcore, []);
  assert.deepEqual(alerts(store, cfg, next).alerts, []);
});

test("XB-X11 模型打分期间收到推送确认，已确认条目的四字段保留", async (t) => {
  const original = row("81211", "publisher", "Open research benchmark");
  const quote = row("81212", "reviewer", "Key caveats in the benchmark methodology", "81211");
  const update = row("81211", "publisher", "Open research benchmark with the new comparison data");
  const fields = ({ content, summary, score, status, pushedAt }) => ({ content, summary, score, status, pushedAt });
  const { store, cfg, run, scored, stored } = setup(t);
  const date = await run([original, quote]);
  const pending = digest(store, date, cfg, now).groups.hardcore.find(({ url }) => url === original.url);
  assert.ok(pending, "准备完成后必须生成可确认的晚报条目");

  let confirmed;
  await run([update], { at: next, beforeScore: () => {
    ack(store, pending.id, next);
    confirmed = fields(stored(update));
  } });

  assert.deepEqual(scored.map(({ url }) => url), [original.url, update.url]);
  assert.ok(confirmed, "必须在模型响应前完成确认");
  assert.equal(confirmed.pushedAt, next);
  assert.deepEqual(fields(stored(update)), confirmed);
  assert.deepEqual(digest(store, date, cfg, next).groups.hardcore, []);
});

test("XB-X12 旧库已推转发没有原生证据，晚到原帖提供转发指向后仍不重评", async (t) => {
  const repost = row("81222", "reader", "RT @publisher: Public inference code release");
  const original = row("81221", "publisher", `Published inference code with detailed setup ${sharedLink}`);
  original.sources = [{ id: source.id, url: original.url }, retweetRef(repost, "428222")];
  const { store, cfg, run, scored, stored } = setup(t);
  const date = await run([repost]);
  assert.equal(stored(repost).xPostEvidence, undefined);
  ack(store, stored(repost).id, now);
  assert.equal(store.get(`x-delivery:${stored(repost).id}`).repostedId, undefined);
  const fields = ({ content, summary, score, status, pushedAt }) => ({ content, summary, score, status, pushedAt });
  const before = fields(stored(repost));

  await run([original], { at: next });

  assert.deepEqual(scored, [{ url: repost.url, content: repost.content }]);
  assert.equal(store.get(`gemini-score:${date}`), 1);
  assert.equal(store.get("lastCollect").scoringDeduplicated, 1);
  assert.deepEqual(fields(stored(repost)), before);
  assertMerged(stored(repost), repost, [original]);
  assert.deepEqual(digest(store, date, cfg, next).groups.hardcore, []);
  assert.deepEqual(alerts(store, cfg, next).alerts, []);
});

test("XB-X13 历史评论引用评分失败，原帖晚到时改用原帖正文与评分语境", async (t) => {
  const quote = { ...row("81232", "reviewer", "A long review of new kernel fusion techniques", "81231"),
    scoreContext: "Reviewer observations on kernel fusion" };
  const original = row("81231", "publisher", "Kernel fusion update");
  for (const scoreContext of [undefined, `${original.content}\nPublisher configuration notes`]) {
    const { store, cfg, run, scored, stored } = setup(t);
    const date = await run([quote], { invalidScore: true });
    assert.equal(stored(quote).score, null);

    await run([{ ...original, scoreContext }], { at: next });

    assert.deepEqual(scored, [{ url: quote.url, content: quote.scoreContext },
      { url: original.url, content: scoreContext ?? original.content }]);
    assert.equal(store.get(`gemini-score:${date}`), 2);
    assert.equal(stored(original).content, original.content);
    assert.deepEqual(digest(store, date, cfg, next).groups.hardcore.map(({ url }) => url), [original.url]);
  }
});

test("XB-R1-1 原帖接替未评分或可疑引用时沿用主键，引用重采两轮均不重复计数", async (t) => {
  const quote = row("81242", "reviewer", "Deployment timings from an independent test", "81241");
  const original = row("81241", "publisher", "Open inference kernel release");
  for (const initialStatus of ["未评分", "可疑"]) {
    await t.test(initialStatus, async (t) => {
      const { store, cfg, run, scored, stored } = setup(t);
      const initial = initialStatus === "可疑" ? { ...quote, suspicious: ["来源证据不足"] } : quote;
      const date = await run([initial], { invalidScore: true });
      const previous = stored(quote);
      assert.equal(previous.status, initialStatus);

      await run([original], { at: next });

      assert.equal(stored(original).id, previous.id);
      assert.equal(scored.at(-1).url, original.url);
      assertMerged(stored(original), original, [quote]);
      assert.equal(store.get("lastCollect").scoringDeduplicated, 0);
      const attempts = scored.slice();
      const quotaUsed = store.get(`gemini-score:${date}`);
      for (const at of ["2026-11-20T00:00:00.000Z", "2026-11-20T00:30:00.000Z"]) {
        await run([quote], { at });
        assert.deepEqual(scored, attempts);
        assert.equal(store.get(`gemini-score:${date}`), quotaUsed);
        assert.equal(store.get("lastCollect").scoringDeduplicated, 0);
        assertMerged(stored(original), original, [quote]);
        assert.deepEqual(digest(store, date, cfg, at).groups.hardcore.map(({ url }) => url), [original.url]);
      }
    });
  }
});

test("XB-R1-1 原帖接替历史引用后仍评分失败，空采集轮重试新代表", async (t) => {
  const quote = row("81252", "reviewer", "Results from testing the released tools", "81251");
  const original = row("81251", "publisher", "Release of local inference tools");
  const { store, cfg, run, scored, stored } = setup(t);
  const date = await run([quote], { invalidScore: true });
  const previous = stored(quote);
  await run([original], { at: next, invalidScore: true });
  assert.equal(stored(original).id, previous.id);
  assert.equal(stored(original).score, null);
  assertMerged(stored(original), original, [quote]);

  const at = "2026-11-20T00:00:00.000Z";
  await run([], { at });

  assert.deepEqual(scored.map(({ url }) => url), [quote.url, original.url, original.url]);
  assert.equal(store.get(`gemini-score:${date}`), 3);
  assert.equal(stored(original).score, 9);
  assertMerged(stored(original), original, [quote]);
  assert.deepEqual(digest(store, date, cfg, at).groups.hardcore.map(({ url }) => url), [original.url]);
});

test("XB-R1-1 换代表当轮也重采旧引用时，只计一次省下的评分", async (t) => {
  for (const [originalId, quoteId] of [["81255", "81256"], ["99999", "100000"]]) {
    await t.test(`${originalId} ← ${quoteId}`, async (t) => {
      const original = row(originalId, "publisher", "Open inference kernel release");
      const quote = row(quoteId, "reviewer", "Deployment timings from an independent test", originalId);
      const { store, run, scored, stored } = setup(t);
      await run([quote], { invalidScore: true });

      await run([quote, original], { at: next });

      assert.deepEqual(scored.map(({ url }) => url), [quote.url, original.url]);
      assert.equal(store.get("lastCollect").scoringDeduplicated, 1);
      assertMerged(stored(original), original, [quote]);
    });
  }
});

test("XB-R1-2 原帖提供原生转发证据后优先，独立历史和同批顺序均选原帖", async (t) => {
  const original = row("81261", "publisher", "Inference toolkit released");
  const repost = row("81262", "reader", `RT @publisher: ${original.content}`);
  original.sources = [{ id: source.id, url: original.url }, retweetRef(repost, "428262")];
  for (const order of ["历史转发", "同批原帖先到", "同批转发先到"]) {
    await t.test(order, async (t) => {
      const { store, cfg, run, scored, stored } = setup(t);
      const history = order === "历史转发";
      if (history) {
        await run([repost], { invalidScore: true });
        assert.equal(stored(repost).status, "未评分");
        assert.equal(stored(repost).xPostEvidence, undefined);
      }
      const rows = history ? [original] : order === "同批原帖先到" ? [original, repost] : [repost, original];
      const date = await run(rows, { at: next });
      assert.deepEqual(scored, history
        ? [{ url: repost.url, content: repost.content }, { url: original.url, content: original.content }]
        : [{ url: original.url, content: original.content }]);
      assert.equal(store.get(`gemini-score:${date}`), history ? 2 : 1);
      assertMerged(stored(original), original, [repost]);
      assert.equal(store.get("lastCollect").scoringDeduplicated, history ? 0 : 1);
      assert.deepEqual(digest(store, date, cfg, next).groups.hardcore.map(({ url }) => url), [original.url]);
    });
  }
});
