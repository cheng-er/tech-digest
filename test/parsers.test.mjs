import { config as testConfig } from '../src/config.mjs';
testConfig.llm.backend = 'off'; // Tests must never invoke a real CLI.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parse } from "../src/parsers.mjs";
import { sources } from "../src/config.mjs";
import fs from "node:fs";
const fixtures = JSON.parse(
  fs.readFileSync(new URL("./fixtures/parsers.json", import.meta.url), "utf8"),
);
fixtures["x-builders"] = {
  generatedAt: "2026-11-15T23:30:00Z",
  x: [{ handle: "example", tweets: [{
    id: "123", text: "AI model release", createdAt: "2026-11-15T23:00:00Z",
    url: "https://x.com/example/status/123", likes: 90, retweets: 4, replies: 1,
  }] }],
};
fixtures.ainews = `<rss><channel><item><title>[AINews] Official model release</title>
<pubDate>Sun, 15 Nov 2026 23:00:00 GMT</pubDate><link>https://latent.space/p/issue</link>
<content:encoded><![CDATA[<div><h1>AI Twitter Recap</h1></div><div><ul><li><p>
<b>Official model release.</b> <a href="https://blog.google/ai/launch">Release</a>
</p></li></ul></div>]]></content:encoded></item></channel></rss>`;
const fixtureFor = (source) => fixtures[source.id] ?? fixtures[source.type];
fixtures["anthropic-engineering"] = fs.readFileSync(new URL("./fixtures/c1-anthropic-engineering.html", import.meta.url), "utf8");
for (const s of sources.filter((s) => s.type !== "x"))
  test(`parse ${s.id}`, () => {
    const out = parse(s, fixtureFor(s));
    assert.ok(out.length > 0);
    assert.ok(out[0].title);
    assert.match(out[0].url, /^https:/);
    assert.equal(out[0].direction, s.direction);
  });
test("reject malformed payload", () =>
  assert.throws(() => parse({ type: "hn" }, "<html>blocked</html>")));

for (const source of sources.filter((s) => s.type !== "x"))
  test(`collector module ${source.id} with fixture HTTP`, async () => {
    const { collect } = await import(`../src/collectors/${source.id}.mjs`);
    const fixture = fixtureFor(source);
    const items = await collect(source, {
      now: "2026-11-16T00:00:00Z",
      cfg: (await import("../src/config.mjs")).config,
      credentials: {},
      fetcher: async () =>
        new Response(
          typeof fixture === "string" ? fixture : JSON.stringify(fixture),
        ),
    });
    assert.ok(items.length > 0);
  });

test("PR-01 Atom summary type=html (simonw real feed) yields plain text, not [object Object]", () => {
  const s = sources.find((x) => x.id === "simonw");
  const body = fs.readFileSync(new URL("./fixtures/simonw-atom.xml", import.meta.url), "utf8");
  const rows = parse(s, body);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.ok(!row.content.includes("[object Object]"), row.content.slice(0, 80));
    assert.ok(!/<\/?[a-z][^>]*>/i.test(row.content), "tags stripped: " + row.content.slice(0, 80));
    assert.ok(!/&(?:lt|gt|amp|quot);/.test(row.content), "entities decoded: " + row.content.slice(0, 80));
    assert.ok(row.content.length > 40);
  }
  assert.equal(rows[0].title, "External sandboxes for coding agents");
  assert.match(rows[0].content, /sandbox/i);
});

test("PR-01 RSS string description and Atom plain-string summary are unchanged", () => {
  const s = sources.find((x) => x.id === "simonw");
  const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Plain entry</title><link href="https://simonwillison.net/a/" rel="alternate"/><published>2026-11-17T00:00:00Z</published><summary>Plain summary text</summary></entry></feed>`;
  assert.equal(parse(s, atom)[0].content, "Plain summary text");
  const rss = `<rss><channel><item><title>AI model release</title><link>https://simonwillison.net/b/</link><description>Evidence here</description></item></channel></rss>`;
  assert.equal(parse(s, rss)[0].content, "Evidence here");
});

test("TD3 RSS compares encoded content and description by cleaned text length", () => {
  const s = sources.find((x) => x.id === "simonw");
  const entry = (id, description, full) => '<item><title>Engineering notes</title>' +
    '<link>https://example.com/' + id + '</link><description>' + description +
    '</description><content:encoded><![CDATA[' + full + ']]></content:encoded></item>';
  const rss = '<rss xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel>' +
    entry("long", "Abstract.", "<p>Full engineering notes include measurements &amp; methods.</p>") +
    entry("short", "An overview with actual evidence.", '<p class="needlessly-long-markup">Short.</p>') +
    entry("empty", "An overview.", "<p> </p>") + '</channel></rss>';
  assert.deepEqual(parse(s, rss).map((row) => row.content), [
    "Full engineering notes include measurements & methods.",
    "An overview with actual evidence.",
    "An overview.",
  ]);
});

test("TD3 Atom retains longer cleaned content and honors updated-only dates when configured", () => {
  const s = { ...sources.find((x) => x.id === "simonw"), useUpdatedDate: true };
  const atom = '<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Engineering notes</title>' +
    '<link href="https://example.com/entry" rel="alternate"/><updated>2026-12-06T00:00:00Z</updated>' +
    '<summary>Abstract.</summary><content type="html">&lt;p&gt;Full article with &amp;amp; data.&lt;/p&gt;</content>' +
    '</entry></feed>';
  const [row] = parse(s, atom);
  assert.equal(row.content, "Full article with & data.");
  assert.equal(row.publishedAt, "2026-12-06T00:00:00Z");
});

test("TD3 Atom compares inline XHTML and CDATA HTML content as text", () => {
  const s = sources.find((x) => x.id === "simonw");
  const entry = (id, content) => '<entry><title>Engineering notes</title>' +
    '<link href="https://example.com/' + id + '"/><summary>Abstract.</summary>' + content + '</entry>';
  const atom = '<feed xmlns="http://www.w3.org/2005/Atom">' +
    entry("xhtml", '<content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml">' +
      '<p>Measurements with <em>warm</em> and cold caches.</p></div></content>') +
    entry("cdata", '<content type="html"><![CDATA[<p>Measurements &amp; methods.</p>]]></content>') +
    '</feed>';
  assert.deepEqual(parse(s, atom).map((row) => row.content), [
    "Measurements with warm and cold caches.",
    "Measurements & methods.",
  ]);
});

test("TD3 follow-builders uses the post URL author to reject configured promotion patterns", () => {
  const s = sources.find((x) => x.id === "x-builders");
  const tweet = (id, handle, text) => ({
    id, text, url: "https://twitter.com/" + handle + "/status/" + id,
    createdAt: "2026-12-06T00:00:00Z", likes: 90, retweets: 4, replies: 1,
  });
  const rows = parse(s, { x: [
    { handle: "irrelevant", tweets: [
      tweet("100", "geoffreyhuntley", "Project update https://BAGS.FM/promo"),
      tweet("101", "GeoffreyHuntley", "Introducing a CREATOR   Coin"),
      tweet("102", "GeoffreyHuntley", "Introducing $hunt"),
      tweet("103", "GeoffreyHuntley", "The agent replay harness now supports retries"),
    ] },
    { handle: "GeoffreyHuntley", tweets: [
      tweet("104", "example", "An engineering analysis of the creator coin platform"),
    ] },
  ] });
  assert.deepEqual(rows.map((row) => row.url.split("/").at(-1)), ["103", "104"]);
});

test("CF1 point titles use prose, preserve inline links, and truncate whole code points", () => {
  const source = sources.find(({ id }) => id === "ainews");
  const link = '<a href="https://x.com/rasbt/status/2128932614069444731">source</a>';
  function title(markup, titleChars = 150) {
    const xml = fixtures.ainews.replace(/<li>[\s\S]*?<\/li>/, `<li>${markup}</li>`);
    return parse({ ...source, titleChars }, xml)[0].title;
  }
  assert.equal(title(`<p><b>Architecture</b>：架构😀测评。第二句。${link}</p>`, 3), "架构😀");
  assert.equal(title(`<strong>Tools:</strong> 工具👩🏽‍💻更新。${link}`, 3), "工具👩🏽‍💻");
  assert.equal(title(`<b>Architecture:</b> ${link}`), "Architecture");
  assert.equal(title(`<strong>Notes</strong>: The ${link} describes Qwen 4.1. Another sentence.`),
    "The source describes Qwen 4.1");
  assert.equal(title(`Uses <strong>inline emphasis</strong> here. More. ${link}`), "Uses inline emphasis here");
});
