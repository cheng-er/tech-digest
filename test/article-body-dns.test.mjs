import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import http from "node:http";
import https from "node:https";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createArticleBodySupplement, isPublicIpAddress, isSafeArticleUrl } from "../src/article-body.mjs";

const articleUrl = "https://reader.example.test/story";
const article = "The public benchmark compares latency, memory use, and measured tool reliability.";
const html = `<article><p>${article}</p></article>`;
const publicV4 = { address: "93.184.216.34", family: 4 };
const publicV6 = { address: "2606:4700::1111", family: 6 };
const documentResponse = () => new Response(html, { headers: { "content-type": "text/html" } });
const addressesOf = (...addresses) => addresses.map((address) => ({
  address, family: address.includes(":") ? 6 : 4,
}));

async function enrich({ url = articleUrl, sourceId = "hn", settings, ...context } = {}) {
  const rows = [{ url, content: "Technical notes", title: "AI benchmark" }];
  const supplement = createArticleBodySupplement({
    store: { get: (_key, fallback) => fallback, items: () => [] },
    cfg: { articleBody: { enabled: true, perHostMinIntervalMs: 0, ...settings } },
    ...context,
  });
  const result = await supplement.enrich({ id: sourceId }, rows);
  return { result, content: rows[0].content };
}

test("DNS guard rejects private, mixed, empty, and malformed lookup results before HTTP", async () => {
  for (const records of [
    ...["127.0.0.1", "10.0.0.1", "169.254.169.254", "::1", "::ffff:127.0.0.1"]
      .map((address) => addressesOf(address)),
    [publicV4, ...addressesOf("192.168.1.1")],
    [],
    Array(1),
    [{ address: "not an IP", family: 4 }],
    [{ ...publicV4, family: 6 }],
  ]) {
    const calls = [];
    const { result, content } = await enrich({
      lookup: async (hostname, options) => {
        calls.push(["lookup", hostname, options]);
        return records;
      },
      fetcher: async (url) => {
        calls.push(["request", url]);
        return documentResponse();
      },
    });
    assert.deepEqual(calls, [["lookup", "reader.example.test", { all: true }]], JSON.stringify(records));
    assert.equal(result.requested, 0);
    assert.equal(result.failed, 1);
    assert.equal(content, "Technical notes");
  }
});

test("public IP validation excludes non-routable IPv4 and non-global or special-purpose IPv6", () => {
  for (const { address, family } of addressesOf(
    "0.1.2.3", "100.64.0.1", "172.31.0.1", "192.0.0.9", "192.0.2.1", "192.88.99.1",
    "198.18.0.1", "198.51.100.1", "203.0.113.1", "224.0.0.1", "240.0.0.1", "255.255.255.255",
    "::", "fc00::1", "fe80::1", "ff00::1", "2001::123", "2001:db8::1", "2002::1", "3ffe::1",
    "3fff::1", "::ffff:93.184.216.34", "2606:4700::1111%eth0",
  )) {
    assert.equal(isPublicIpAddress(address, family), false, address);
  }
  for (const { address, family } of [publicV4, publicV6]) {
    assert.equal(isPublicIpAddress(address, family), true, address);
  }
});

test("DNS guard checks same-host and cross-host redirects before requesting their targets", async () => {
  for (const location of ["/landing", "https://other.example.test/landing"]) {
    const calls = [];
    const { result, content } = await enrich({
      lookup: async (hostname, options) => {
        calls.push(["lookup", hostname, options]);
        return calls.length === 1 ? [publicV4] : [publicV6, ...addressesOf("192.168.1.1")];
      },
      fetcher: async (url, options) => {
        calls.push(["request", url, options.redirect]);
        return url === articleUrl ? new Response(null, { status: 302, headers: { location } }) : documentResponse();
      },
    });
    assert.deepEqual(calls, [
      ["lookup", "reader.example.test", { all: true }],
      ["request", articleUrl, "manual"],
      ["lookup", new URL(location, articleUrl).hostname, { all: true }],
    ]);
    assert.equal(result.requested, 1);
    assert.equal(result.failed, 1);
    assert.equal(content, "Technical notes");
  }
});

test("Fake-IP opt-in covers the IPv4 pool boundaries and keeps other special ranges blocked", () => {
  const allowFakeIp = { allowFakeIpRange: true };
  for (const address of ["198.18.0.0", "198.18.0.1", "198.19.255.255"]) {
    assert.equal(isPublicIpAddress(address, 4), false, address);
    assert.equal(isPublicIpAddress(address, 4, allowFakeIp), true, address);
  }
  for (const { address, family } of addressesOf(
    "0.1.2.3", "10.0.0.1", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.31.0.1",
    "192.0.0.9", "192.0.2.1", "192.88.99.1", "192.168.1.1", "198.51.100.1", "203.0.113.1",
    "224.0.0.1", "255.255.255.255", "::1", "::ffff:198.18.0.74", "fc00::1", "fe80::1", "2001:db8::1",
  )) {
    assert.equal(isPublicIpAddress(address, family, allowFakeIp), false, address);
  }
  assert.equal(isPublicIpAddress("198.18.0.74", 6, allowFakeIp), false);
});

test("Fake-IP opt-in leaves literal IP URLs blocked before lookup or HTTP", async () => {
  for (const url of ["http://198.18.0.74/a", "https://198.18.0.74/", "https://[::ffff:198.18.0.74]/"]) {
    assert.equal(isSafeArticleUrl(url), false, url);
    const calls = [];
    const { result, content } = await enrich({
      url,
      settings: { allowFakeIpRange: true },
      lookup: async () => {
        calls.push("lookup");
        return addressesOf("198.18.0.74");
      },
      fetcher: async () => {
        calls.push("request");
        return documentResponse();
      },
    });
    assert.deepEqual(calls, [], url);
    assert.equal(result.requested, 0, url);
    assert.equal(content, "Technical notes", url);
  }
});

test("the default and explicit false reject a Fake-IP DNS answer before HTTP", async (t) => {
  const fetcher = t.mock.fn(async () => documentResponse());
  for (const settings of [{}, { allowFakeIpRange: false }]) {
    const { result, content } = await enrich({
      settings,
      lookup: async () => addressesOf("198.18.0.74"),
      fetcher,
    });
    assert.equal(result.requested, 0);
    assert.equal(result.failed, 1);
    assert.equal(content, "Technical notes");
  }
  assert.equal(fetcher.mock.callCount(), 0);
});

test("Fake-IP opt-in rejects real private or reserved DNS answers before HTTP", async (t) => {
  const fetcher = t.mock.fn(async () => documentResponse());
  for (const address of ["127.0.0.1", "10.0.0.1", "169.254.169.254", "192.168.1.1", "198.51.100.1", "fc00::1"]) {
    const { result, content } = await enrich({
      settings: { allowFakeIpRange: true },
      lookup: async () => addressesOf("198.18.0.74", address),
      fetcher,
    });
    assert.equal(result.requested, 0, address);
    assert.equal(result.failed, 1, address);
    assert.equal(content, "Technical notes", address);
  }
  assert.equal(fetcher.mock.callCount(), 0);
});

test("Fake-IP opt-in revalidates the DNS answer on every redirect", async () => {
  const landing = "https://archive.example.test/story";
  for (const [address, accepted] of [["198.18.0.138", true], ["169.254.169.254", false]]) {
    const lookups = [];
    const requests = [];
    const { result, content } = await enrich({
      settings: { allowFakeIpRange: true },
      lookup: async (hostname) => {
        lookups.push(hostname);
        return addressesOf(hostname === "reader.example.test" ? "198.18.0.74" : address);
      },
      fetcher: async (url) => {
        requests.push(url);
        return url === articleUrl ? new Response(null, { status: 302, headers: { location: landing } }) : documentResponse();
      },
    });
    assert.deepEqual(lookups, ["reader.example.test", "archive.example.test"], address);
    assert.deepEqual(requests, accepted ? [articleUrl, landing] : [articleUrl], address);
    assert.equal(result.succeeded, Number(accepted), address);
    assert.equal(result.failed, Number(!accepted), address);
    assert.equal(content, accepted ? `Technical notes\n\n原文摘录：\n${article}` : "Technical notes", address);
  }
});

function mockTransport(t, transport, calls, { status = 200, headers, body } = {}) {
  t.mock.method(transport, "request", (url, options, receive) => {
    const request = new EventEmitter();
    request.end = () => {
      calls.push({ url, options });
      const stream = new PassThrough();
      stream.statusCode = status;
      stream.headers = headers;
      receive(stream);
      stream.end(body);
    };
    return request;
  });
}

test("the default README transport pins an opted-in Fake-IP while preserving TLS identity", async (t) => {
  const calls = [];
  const fakeIp = addressesOf("198.18.0.74");
  const lookup = t.mock.method(dns, "lookup", async () => fakeIp);
  t.mock.method(globalThis, "fetch", async () => { throw Error("Unexpected global fetch"); });
  mockTransport(t, https, calls, { headers: { "content-type": "text/plain" }, body: `# Project\n\n${article}` });
  const { result, content } = await enrich({
    url: "https://github.com/research-lab/demo",
    sourceId: "github-trending",
    settings: { allowFakeIpRange: true },
  });
  assert.deepEqual(lookup.mock.calls.map(({ arguments: args }) => args), [["raw.githubusercontent.com", { all: true }]]);
  assert.deepEqual(calls.map(({ url }) => String(url)), ["https://raw.githubusercontent.com/research-lab/demo/HEAD/README.md"]);
  const { options } = calls[0];
  assert.equal(options.rejectUnauthorized, true);
  assert.deepEqual(await new Promise((resolve) => options.lookup(
    "raw.githubusercontent.com", { all: true }, (...args) => resolve(args),
  )), [null, fakeIp]);
  assert.equal(result.succeeded, 1);
  assert.match(content, /原文摘录：\n# Project\n\nThe public benchmark/);
});

test("default HTTP and HTTPS pin the validated addresses and keep the URL host for TLS", async (t) => {
  const start = "http://reader.example.test:8080/story";
  const lookups = [];
  const calls = [];
  t.mock.method(dns, "lookup", async (hostname, options) => {
    lookups.push([hostname, options]);
    return lookups.length === 1 ? [publicV4] : [publicV4, publicV6];
  });
  // Prevent all traffic even when testing the pre-fix implementation.
  t.mock.method(globalThis, "fetch", async () => { throw Error("Unexpected global fetch"); });
  mockTransport(t, http, calls, {
    status: 302, headers: { location: "https://archive.example.test/story" },
  });
  mockTransport(t, https, calls, { headers: { "content-type": "text/html" }, body: html });
  const { result, content } = await enrich({ url: start });
  assert.deepEqual(lookups, [
    ["reader.example.test", { all: true }],
    ["archive.example.test", { all: true }],
  ]);
  assert.deepEqual(calls.map(({ url }) => String(url)), [start, "https://archive.example.test/story"]);
  for (const { options } of calls) {
    assert.equal(options.agent, false);
    assert.equal(options.headers["Accept-Encoding"], "identity");
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(Object.hasOwn(options, "hostname"), false);
  }
  const { options } = calls[1];
  assert.equal(options.rejectUnauthorized, true);
  assert.deepEqual(await new Promise((resolve) => options.lookup(
    "archive.example.test", { all: true }, (...args) => resolve(args),
  )), [null, [publicV4, publicV6]]);
  assert.deepEqual(await new Promise((resolve) => options.lookup(
    "archive.example.test", { all: false }, (...args) => resolve(args),
  )), [null, publicV4.address, publicV4.family]);
  assert.equal(result.succeeded, 1);
  assert.match(content, /public benchmark/);
});

test("default transport enforces the streaming byte limit without content-length", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async () => { throw Error("Unexpected global fetch"); });
  mockTransport(t, https, calls, { headers: { "content-type": "text/html" }, body: html });
  const { result, content } = await enrich({
    lookup: async () => [publicV4],
    settings: { maxBytes: 20 },
  });
  assert.equal(calls.length, 1);
  assert.equal(result.failed, 1);
  assert.equal(content, "Technical notes");
});

test("default transport never requests private DNS answers", async (t) => {
  const calls = [];
  const lookup = t.mock.method(dns, "lookup", async () => addressesOf("10.0.0.1"));
  t.mock.method(globalThis, "fetch", async () => { throw Error("Unexpected global fetch"); });
  mockTransport(t, https, calls, { headers: { "content-type": "text/html" }, body: html });
  const { result, content } = await enrich();
  assert.equal(lookup.mock.callCount(), 1);
  assert.deepEqual(calls, []);
  assert.equal(result.failed, 1);
  assert.equal(content, "Technical notes");
});

test("a stalled DNS lookup reaches the deadline without calling the fetcher", async (t) => {
  const keepAlive = setTimeout(() => {}, 1000);
  t.after(() => clearTimeout(keepAlive));
  let lookedUp = false;
  let fetched = false;
  const { result, content } = await enrich({
    settings: { timeoutMs: 10 },
    lookup: () => {
      lookedUp = true;
      return new Promise(() => {});
    },
    fetcher: async () => {
      fetched = true;
      return documentResponse();
    },
  });
  assert.equal(lookedUp, true);
  assert.equal(fetched, false);
  assert.equal(result.failed, 1);
  assert.equal(content, "Technical notes");
});
