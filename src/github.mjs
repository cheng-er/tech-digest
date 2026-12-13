import { request } from "./http.mjs";
export async function enrich(item, ctx) {
  if (!item.repo) return item;
  const { store, date, cfg } = ctx;
  snapshot(item, ctx);
  const cached = store.get("repo-evidence:" + item.repo);
  if (cached?.date === date) {
    Object.assign(item.heat, cached.heat);
    item.evidenceStatus = "verified";
    flagGrowth(item, cfg);
    return item;
  }
  const headers = ctx.credentials.github
    ? { Authorization: `Bearer ${ctx.credentials.github}` }
    : {};
  try {
    const base = "https://api.github.com/repos/" + item.repo;
    const [contributors, releases] = await Promise.all([
      request(base + "/contributors?per_page=100&anon=false", {
        fetcher: ctx.fetcher,
        headers,
      }),
      request(base + "/releases?per_page=5", { fetcher: ctx.fetcher, headers }),
    ]);
    const c = JSON.parse(contributors),
      r = JSON.parse(releases);
    if (!Array.isArray(c) || !Array.isArray(r))
      throw Error("Invalid repository metadata");
    item.heat.contributors = c.length;
    item.heat.releases = r.length;
    item.evidenceStatus = "verified";
    flagGrowth(item, cfg);
    store.set("repo-evidence:" + item.repo, {
      date,
      heat: {
        contributors: item.heat.contributors,
        releases: item.heat.releases,
      },
    });
  } catch {
    item.evidenceStatus = "unverified";
    item.suspicious.push("贡献者/发布信息核查失败");
  }
  return item;
}

export function snapshot(item, ctx) {
  const { store, date } = ctx;
  const prev = store.db
    .prepare(
      "SELECT date,stars FROM snapshots WHERE repo=? AND date<? ORDER BY date DESC LIMIT 1",
    )
    .get(item.repo, date);
  const stars = item.heat.stars;
  store.db
    .prepare("INSERT OR REPLACE INTO snapshots VALUES(?,?,?)")
    .run(item.repo, date, stars);
  item.heat.dailyGrowth = prev
    ? (stars - prev.stars) /
      Math.max(1, (new Date(date) - new Date(prev.date)) / 86400000)
    : null;
}

function flagGrowth(item, cfg) {
  const growth = item.heat.dailyGrowth ?? item.heat.starsToday ?? 0;
  if (
    growth >= cfg.github.suspiciousDailyGrowth &&
    (item.heat.contributors < cfg.github.minContributors ||
      item.heat.releases < cfg.github.minReleases)
  )
    item.suspicious.push("高增速但贡献者或发布证据不足");
}
