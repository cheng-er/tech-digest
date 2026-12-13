import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { test } from 'node:test';
import tls from 'node:tls';
import { Client, defaultHttpInstance } from '@larksuiteoapi/node-sdk';
import { createSdkApi, deriveFeishuUuid, sendFeishuCard } from '../src/feishu-api.mjs';
import { FEISHU_BODY_LIMIT } from '../src/feishu-format.mjs';
import { createFeishuProxy, validateFeishuProxy } from '../src/feishu-proxy.mjs';
import { openFakeFeishu } from './fixtures/feishu-server.mjs';

const credentials = { appId: 'td2_http_test', appSecret: 'TD2_TEST_ONLY' };
const proxy = 'http://localhost:21234';
const chatId = 'oc_news_test';
const uuid = 'pq-ba7816bf8f01cfea414140de5dae2223b00361a3';
const card = { schema: '2.0', body: { elements: [{ tag: 'markdown', content: '测试' }] } };

test('installed Feishu SDK exposes the HTTP named imports to Node ESM', () => {
  assert.equal(typeof Client, 'function');
  assert.equal(typeof defaultHttpInstance.request, 'function');
});

test('SDK sends only HTTP cards to the configured chat with a stable UUID', async t => {
  const { domain, requests } = await openFakeFeishu(t);
  const api = createSdkApi(credentials, domain);
  t.after(() => api.close());
  const result = { kind: 'sent', code: 'FEISHU_OK', messageId: 'om_fake' };
  assert.equal(deriveFeishuUuid('abc'), uuid);
  assert.notEqual(deriveFeishuUuid('def'), uuid);
  assert.deepEqual(await sendFeishuCard(api, chatId, card, deriveFeishuUuid('abc')), result);
  assert.deepEqual(await sendFeishuCard(api, chatId, card, deriveFeishuUuid('abc')), result);
  assert.deepEqual(requests.filter(request => request.url.includes('/im/v1/')), Array(2).fill({
    method: 'POST',
    url: '/open-apis/im/v1/messages?receive_id_type=chat_id',
    authorization: 'Bearer fake-tenant-token',
    body: { receive_id: chatId, msg_type: 'interactive', content: JSON.stringify(card), uuid },
  }));
  assert.deepEqual(requests[0], {
    method: 'POST', url: '/open-apis/auth/v3/tenant_access_token/internal', authorization: undefined,
    body: { app_id: credentials.appId, app_secret: credentials.appSecret },
  });
});

test('SDK classifies rate limits from HTTP status and Feishu business code without logging secrets', async t => {
  const replies = [
    { statusCode: 429, msg: credentials.appSecret },
    { code: 230020, msg: credentials.appSecret },
    { statusCode: 400, code: 230001, msg: credentials.appSecret },
    { statusCode: 502, code: 502, msg: credentials.appSecret },
  ];
  const { domain } = await openFakeFeishu(t, { onMessage: () => replies.shift() });
  const api = createSdkApi({ ...credentials, appId: 'td2_http_errors' }, domain);
  t.after(() => api.close());
  const send = () => sendFeishuCard(api, chatId, card, uuid);
  assert.deepEqual(await send(), { kind: 'unsent', code: 'FEISHU_RATE_LIMIT' });
  assert.deepEqual(await send(), { kind: 'unsent', code: 'FEISHU_RATE_LIMIT' });
  assert.deepEqual(await send(), { kind: 'rejected', code: 'FEISHU_230001' });
  assert.deepEqual(await send(), { kind: 'unknown', code: 'FEISHU_TRANSPORT_OR_HTTP_ERROR' });
});

test('card send preserves rejection, network failure, timeout and abort classifications', async () => {
  const controller = new AbortController();
  const send = createMessage => sendFeishuCard({ createMessage }, chatId, card, uuid, { signal: controller.signal, timeoutMs: 10 });
  assert.deepEqual(await send(async () => ({ code: 230001 })), { kind: 'rejected', code: 'FEISHU_230001' });
  assert.deepEqual(await send(async () => ({ code: 0 })), { kind: 'unknown', code: 'FEISHU_ACCEPTED_WITHOUT_MESSAGE_ID' });
  assert.deepEqual(await send(async () => { throw { response: { status: 429 } }; }), { kind: 'unsent', code: 'FEISHU_RATE_LIMIT' });
  assert.deepEqual(await send(async () => ({ code: 99991400 })), { kind: 'unsent', code: 'FEISHU_RATE_LIMIT' });
  assert.deepEqual(await send(async () => { throw new Error('connection reset'); }), { kind: 'unknown', code: 'FEISHU_TRANSPORT_OR_HTTP_ERROR' });
  let requestSignal;
  assert.deepEqual(await send((_, __, ___, ____, currentSignal) => {
    requestSignal = currentSignal;
    return new Promise(() => {});
  }), { kind: 'unknown', code: 'FEISHU_TRANSPORT_OR_HTTP_ERROR' });
  assert.ok(requestSignal instanceof AbortSignal);
  assert.notEqual(requestSignal, controller.signal);
  assert.equal(requestSignal.aborted, true);
  controller.abort();
  assert.deepEqual(await send(() => assert.fail('already aborted')), { kind: 'unsent', code: 'REQUEST_ABORTED_BEFORE_SEND' });
});

test('24 KB HTTP envelope limit rejects before invoking the SDK', async () => {
  assert.equal(FEISHU_BODY_LIMIT, 24000);
  const oversized = { content: '中'.repeat(8_000) };
  let calls = 0;
  const api = { createMessage() { calls++; } };
  assert.deepEqual(await sendFeishuCard(api, chatId, oversized, uuid), { kind: 'rejected', code: 'FEISHU_BODY_TOO_LARGE' });
  assert.equal(calls, 0);
});

test('a Feishu proxy must be an explicit loopback HTTP port', () => {
  assert.equal(validateFeishuProxy(proxy), proxy);
  assert.equal(validateFeishuProxy('http://127.0.0.1:65535'), 'http://127.0.0.1:65535');
  for (const invalid of [undefined, 'http://localhost', 'https://localhost:21234', 'http://10.0.0.1:21234',
    'http://localhost:65536', 'http://localhost:0', 'http://localhost:1/', 'http://localhost:1\n',
    'http://user@localhost:1', 'http://localhost:1?target=other']) {
    assert.throws(() => validateFeishuProxy(invalid), /CONFIG_INVALID/);
  }
});

test('the SDK uses the loopback CONNECT proxy for auth and card HTTP traffic', async t => {
  const { domain, requests } = await openFakeFeishu(t);
  const target = new URL(domain);
  const tunnels = [];
  const sockets = new Set();
  const proxyServer = http.createServer();
  proxyServer.on('connect', (request, client, head) => {
    tunnels.push(request.url);
    if (request.url !== target.host) return client.destroy();
    const upstream = net.connect(Number(target.port), target.hostname);
    sockets.add(client);
    sockets.add(upstream);
    for (const socket of [client, upstream]) {
      socket.on('error', () => {});
      socket.once('close', () => sockets.delete(socket));
    }
    upstream.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
  });
  proxyServer.listen(0, '127.0.0.1');
  await once(proxyServer, 'listening');
  const api = createSdkApi({ ...credentials, appId: 'td2_proxy_test' }, domain, `http://localhost:${proxyServer.address().port}`);
  t.after(() => {
    api.close();
    proxyServer.close();
    for (const socket of sockets) socket.destroy();
  });
  assert.deepEqual(await sendFeishuCard(api, chatId, card, uuid), { kind: 'sent', code: 'FEISHU_OK', messageId: 'om_fake' });
  assert.deepEqual(tunnels, [target.host, target.host]);
  assert.equal(requests.length, 2);
});

test('the proxy preserves TLS validation and the target server name', async t => {
  const transport = createFeishuProxy(proxy);
  const tunnelSocket = new EventEmitter();
  const securedSocket = new EventEmitter();
  securedSocket.setTimeout = () => {};
  const proxyRequest = new EventEmitter();
  proxyRequest.setTimeout = () => {};
  proxyRequest.end = () => proxyRequest.emit('connect', { statusCode: 200 }, tunnelSocket, Buffer.alloc(0));
  const request = t.mock.method(http, 'request', () => proxyRequest);
  const connect = t.mock.method(tls, 'connect', () => {
    queueMicrotask(() => securedSocket.emit('secureConnect'));
    return securedSocket;
  });
  const send = t.mock.method(defaultHttpInstance, 'request', async config => config);
  syncBuiltinESMExports();
  try {
    const { httpsAgent, httpAgent, proxy } = await transport.httpInstance.request({ method: 'post' });
    assert.equal(proxy, false);
    assert.equal(httpAgent.protocol, 'http:');
    assert.equal(httpsAgent.protocol, 'https:');
    assert.equal(send.mock.callCount(), 1);
    const hostname = 'feishu.example.test';
    const socket = await new Promise((resolve, reject) => {
      httpsAgent.createConnection({ hostname, rejectUnauthorized: true }, (error, result) => error ? reject(error) : resolve(result));
    });
    assert.equal(socket, securedSocket);
    assert.deepEqual(request.mock.calls[0].arguments, [{
      host: '127.0.0.1', port: 21234, method: 'CONNECT', path: `${hostname}:443`,
      headers: { Host: `${hostname}:443` }, agent: false,
    }]);
    assert.deepEqual(connect.mock.calls[0].arguments, [{
      hostname, rejectUnauthorized: true, socket: tunnelSocket, servername: hostname,
    }]);
  } finally {
    transport.close();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
