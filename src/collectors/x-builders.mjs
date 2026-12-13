import { request } from "../http.mjs";
import { parse } from "../parsers.mjs";

export async function collect(s, ctx) {
  const feed = JSON.parse(await request(s.url, { fetcher: ctx.fetcher }));
  const age = Date.parse(ctx.now) - Date.parse(feed?.generatedAt);
  if (!Number.isFinite(age) || age < 0) throw Error("Invalid source feed timestamp");
  if (age > s.maxFeedAgeHours * 3600000) throw Error("Source feed is stale");
  return parse(s, feed);
}
