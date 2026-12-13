const mode = process.argv[2];
if (mode === "timeout") setTimeout(() => {}, 60000);
else if (mode === "login") {
  process.stderr.write("not logged in");
  process.exitCode = 1;
} else if (mode === "stderr") {
  process.stderr.write(process.argv[3]);
  process.exitCode = 1;
} else if (mode === "bad") console.log("not json");
else {
  const a = [
    {
      url: "https://x.com/tester/status/12345",
      author: "@tester",
      posted_at: "2026-11-16T00:00:00Z",
      likes: 999999,
      reposts: 100,
      replies: 100,
      views: 99999,
      summary_zh: "假的摘要",
      why_hardcore: "evidence",
    },
  ];
  if (mode === "builders") {
    a[0].url = "https://x.com/bcherny/status/12346";
    a[0].author = "@bcherny";
  }
  if (mode === "badlink") a[0].url = "https://evil.test/tester/status/12345";
  console.log(
    JSON.stringify({
      total_cost_usd: 1.25,
      text:
        mode === "prose"
          ? "Leading [not an array] prose " +
            JSON.stringify(a) +
            " trailing TOOLS: search"
          : JSON.stringify(a),
    }),
  );
}
