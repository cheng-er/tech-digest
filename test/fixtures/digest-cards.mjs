export function fullDigest() {
  const make = (direction, count, hosts) => Array.from({ length: count }, (_, index) => ({
    id: `${direction}-${index}`,
    direction,
    title: `${direction} ${index + 1} · 实现和基准`,
    url: `https://${hosts[index % hosts.length]}/${direction}/${index}`,
    source: 'hf-papers',
    summary: '这条技术摘要包含实验数据、对照方法和可复现细节。'.repeat(8),
    heat: { downloads: 1000, likes: index },
    score: 9.3,
  }));
  return {
    schemaVersion: 1,
    date: '2026-12-06',
    timezone: 'Asia/Shanghai',
    groups: {
      hardcore: make('hardcore', 8, ['example.test', 'x.com', 'twitter.com']),
      tools: make('tools', 6, ['github.com', 'huggingface.co']),
    },
    sources: Array.from({ length: 17 }, (_, i) => ({
      id: `source-${i}`,
      status: i === 0 ? '失败' : '正常',
      error: i === 0 ? 'HTTP 503' : null,
    })),
    llm: { lastModel: 'test-model' },
    lastCollect: { at: '2026-12-06T10:30:00.000Z' },
  };
}
