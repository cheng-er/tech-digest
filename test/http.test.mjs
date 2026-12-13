import assert from "node:assert/strict";
import test from "node:test";
import { request } from "../src/http.mjs";

test("HTTP requests default to a 20 second timeout", async (t) => {
  const timer = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", () => timer.signal);
  const content = await request("https://example.test", {
    fetcher: async (_url, { signal }) => {
      assert.equal(signal, timer.signal);
      return new Response("ok");
    },
  });
  assert.equal(content, "ok");
  assert.deepEqual(timeout.mock.calls.map((call) => call.arguments), [[20000]]);
});

test("HTTP requests abort at the configured timeout", async (t) => {
  const timer = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", () => timer.signal);
  await assert.rejects(request("https://example.test", {
    timeoutMs: 60000,
    fetcher: async (_url, { signal }) => {
      timer.abort(new DOMException("Time expired", "TimeoutError"));
      signal.throwIfAborted();
      return new Response("ok");
    },
  }), { name: "TimeoutError" });
  assert.deepEqual(timeout.mock.calls.map((call) => call.arguments), [[60000]]);
});

test("HTTP requests still honor an earlier caller abort", async (t) => {
  const timer = new AbortController();
  const caller = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => timer.signal);
  await assert.rejects(request("https://example.test", {
    signal: caller.signal,
    fetcher: async (_url, { signal }) => {
      caller.abort();
      signal.throwIfAborted();
      return new Response("ok");
    },
  }), { name: "AbortError" });
  assert.equal(timer.signal.aborted, false);
});
