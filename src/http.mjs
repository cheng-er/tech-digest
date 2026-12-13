export async function requestResponse(
  url,
  { fetcher = fetch, headers = {}, method = "GET", body, contentType, signal, redirect, timeoutMs = 20000 } = {},
) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const r = await fetcher(url, {
    method,
    body,
    ...(redirect ? { redirect } : {}),
    headers: {
      "User-Agent": "news-home/0.1 (public AI news collector)",
      Accept: "*/*",
      ...headers,
    },
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  });
  if (redirect === "manual" && r.status >= 300 && r.status < 400) return r;
  if (!r.ok) throw Error(`HTTP ${r.status}`);
  if (contentType && !contentType.test(r.headers.get("content-type") ?? "")) {
    await r.body?.cancel();
    throw Error("Unexpected content type");
  }
  return r;
}
export async function request(url, options) {
  return (await requestResponse(url, options)).text();
}
