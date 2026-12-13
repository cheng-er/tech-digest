import * as http from 'node:http';
import * as https from 'node:https';
import * as tls from 'node:tls';
import { isIP } from 'node:net';
import { defaultHttpInstance } from '@larksuiteoapi/node-sdk';

export function validateFeishuProxy(value) {
  if (typeof value !== 'string') throw new Error('CONFIG_INVALID');
  const match = /^http:\/\/(127\.0\.0\.1|localhost):([1-9]\d{0,4})$/.exec(value);
  if (!match || Number(match[2]) > 65535) throw new Error('CONFIG_INVALID');
  return value;
}

export function feishuHttp(request) {
  return {
    request,
    post: (url, data, options = {}) => request({ method: 'post', url, data, ...options }),
  };
}

function tunnel(proxy, options, secure, callback) {
  const target = String(options.hostname ?? options.host);
  const port = Number(options.port ?? (secure ? 443 : 80));
  const authority = `${isIP(target) === 6 ? `[${target}]` : target}:${port}`;
  const endpoint = new URL(proxy);
  let settled = false;
  const fail = () => {
    if (settled) return;
    settled = true;
    callback(new Error('FEISHU_PROXY_CONNECT_FAILED'));
  };
  const request = http.request({
    host: '127.0.0.1', port: Number(endpoint.port) || 80, method: 'CONNECT', path: authority,
    headers: { Host: authority }, agent: false,
  });
  request.setTimeout(10_000, () => { request.destroy(); fail(); });
  request.once('error', fail);
  request.once('connect', (response, socket, head) => {
    request.setTimeout(0);
    if (response.statusCode !== 200) {
      socket.destroy();
      fail();
      return;
    }
    if (head.length) socket.unshift(head);
    if (!secure) {
      settled = true;
      callback(null, socket);
      return;
    }
    const secured = tls.connect({ ...options, socket, servername: options.servername ?? (isIP(target) ? undefined : target) });
    secured.setTimeout(10_000, () => { secured.destroy(); fail(); });
    secured.once('error', fail);
    secured.once('secureConnect', () => {
      secured.setTimeout(0);
      if (settled) {
        secured.destroy();
        return;
      }
      settled = true;
      callback(null, secured);
    });
  });
  request.end();
}

export function createFeishuProxy(proxy) {
  validateFeishuProxy(proxy);
  const httpAgent = new http.Agent({ keepAlive: false });
  const httpsAgent = new https.Agent({ keepAlive: false });
  httpAgent.createConnection = (options, callback) => tunnel(proxy, options, false, callback);
  httpsAgent.createConnection = (options, callback) => tunnel(proxy, options, true, callback);
  const httpInstance = feishuHttp(config => defaultHttpInstance.request({ ...config, httpAgent, httpsAgent, proxy: false }));
  return {
    httpInstance,
    close() { httpAgent.destroy(); httpsAgent.destroy(); },
  };
}
