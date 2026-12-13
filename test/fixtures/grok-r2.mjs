import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";

const [mode, ...args] = process.argv.slice(2);
const promptPath = args.at(-1);
assert.equal(args.at(-2), "--prompt-file");
assert.equal(path.dirname(promptPath), process.cwd());
assert.match(fs.readFileSync(promptPath, "utf8"), /Use only your X search tools/);
fs.writeFileSync("invocation.json", JSON.stringify({
  args, cwd: process.cwd(), inheritedFixture: process.env.SOL_R1_GROK_ENV_CANARY, envKeys: Object.keys(process.env),
}));
const valid = {
  url: "https://x.com/tester/status/12345",
  author: "@tester",
  posted_at: "2026-11-16T00:00:00Z",
  likes: 99999,
  reposts: 9999,
  replies: 999,
  views: 9999999,
  summary_zh: "Grok伪造摘要",
  why_hardcore: "technical",
};
if (mode === "timeout") {
  setInterval(() => {}, 1000);
} else if (mode === "login") {
  console.error("You are not logged in");
  process.exitCode = 1;
} else {
  let text = JSON.stringify([valid]);
  if (mode === "truncated-inner") text='[{"url":"https://x.com/tester/status/12345","notes":[]';
  if (mode === "empty") text='[]';
  if (mode === "bad-types") text=JSON.stringify([null,42,"bad",{...valid,url:[valid.url]},{...valid,url:{nested:valid.url}},{...valid,url:123},valid]);
  if (mode === "mixed") text = JSON.stringify([{ ...valid, url: [valid.url] }, valid]);
  if (mode === "broken-inner") text = '[{"url": "https://x.com/tester/status/12345",\nTOOLS: ["x_keyword_search"]';
  if (mode === "prose") text = 'Discovery: [not JSON]\n' + text + '\nTOOLS: ["x_keyword_search"]';
  if (mode === "multiple") text = JSON.stringify([valid, {
    ...valid, url: "https://x.com/other/status/12346", author: "@other",
  }, { ...valid, url: "https://example.test/not-an-x-post" }]);
  if (mode === "bad-outer") console.log("not JSON");
  else console.log(JSON.stringify({ total_cost_usd: 0.123456, text }));
}
