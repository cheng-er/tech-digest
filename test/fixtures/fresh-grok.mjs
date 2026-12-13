import { readFileSync } from "node:fs";

const payload = JSON.parse(process.argv[2]);
const prompt = readFileSync(process.argv.at(-1), "utf8");
const official = prompt.includes("OFFICIAL ACCOUNT SEARCH QUERIES");
const entries = official ? payload.official : payload.hardcore;
if (entries === false) {
  process.exitCode = 1;
} else {
  const text = JSON.stringify(entries.map(([handle, id]) => ({
    url: `https://x.com/${handle}/status/${id}`, author: "@" + handle,
    posted_at: "2026-11-18T22:00:00Z", likes: 999, reposts: null,
    replies: null, views: null, summary_zh: "公开资讯", why_hardcore: "AI release",
  })));
  console.log(JSON.stringify({ text }));
}
