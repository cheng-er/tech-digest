import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import net from 'node:net';

export function guardLoopback(t) {
  const connect = net.Socket.prototype.connect;
  const blocked = [];
  t.mock.method(net.Socket.prototype, 'connect', function (...args) {
    const [options] = Array.isArray(args[0]) ? args[0] : net._normalizeArgs(args);
    const host = options.host ?? options.hostname ?? 'localhost';
    if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
      blocked.push(host);
      throw new Error('OFFLINE_CONNECTION_BLOCKED');
    }
    return connect.apply(this, args);
  });
  t.after(() => assert.deepEqual(blocked, []));
}

export async function openFakeFeishu(t, { onMessage = () => ({ code: 0, data: { message_id: 'om_fake' } }) } = {}) {
  guardLoopback(t);
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString('utf8');
    const body = text ? JSON.parse(text) : null;
    const record = { method: request.method, url: request.url, authorization: request.headers.authorization, body };
    requests.push(record);

    let result;
    if (request.url === '/open-apis/auth/v3/tenant_access_token/internal') {
      result = { code: 0, tenant_access_token: 'fake-tenant-token', expire: 7200 };
    } else if (request.url === '/open-apis/im/v1/messages?receive_id_type=chat_id') {
      result = onMessage(record);
    } else {
      response.statusCode = 404;
      result = { code: 404 };
    }
    const { statusCode = response.statusCode, ...payload } = result;
    response.writeHead(statusCode, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(payload));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { domain: `http://127.0.0.1:${server.address().port}`, requests };
}
