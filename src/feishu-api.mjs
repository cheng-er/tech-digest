import { createHash } from 'node:crypto';
import { Client, defaultHttpInstance } from '@larksuiteoapi/node-sdk';
import { bodyBytes, FEISHU_BODY_LIMIT, messageBody } from './feishu-format.mjs';
import { createFeishuProxy, feishuHttp } from './feishu-proxy.mjs';

const safeLogger = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };

export function createSdkApi(credentials, domain, proxy) {
  const transport = proxy === undefined ? undefined : createFeishuProxy(proxy);
  const baseHttp = transport?.httpInstance ?? defaultHttpInstance;
  return {
    createMessage(chatId, kind, content, uuid, signal) {
      const client = new Client({
        appId: credentials.appId,
        appSecret: credentials.appSecret,
        domain,
        logger: safeLogger,
        httpInstance: feishuHttp(config => baseHttp.request({ ...config, signal, proxy: false, maxRedirects: 0 })),
      });
      return client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: messageBody(chatId, kind, content, uuid),
      });
    },
    close() { transport?.close(); },
  };
}

export function deriveFeishuUuid(clientId) {
  return `pq-${createHash('sha256').update(clientId).digest('hex').slice(0, 40)}`;
}

export function classifyFeishuSend(response) {
  if (!response || typeof response !== 'object') return { kind: 'unknown', code: 'FEISHU_NO_BUSINESS_RESPONSE' };
  if (typeof response.code !== 'number') return { kind: 'unknown', code: 'FEISHU_NO_BUSINESS_CODE' };
  if (response.code === 230020 || response.code === 99991400) return { kind: 'unsent', code: 'FEISHU_RATE_LIMIT' };
  if (response.code !== 0) return { kind: 'rejected', code: `FEISHU_${response.code}` };
  const messageId = response.data?.message_id;
  if (typeof messageId === 'string' && messageId) return { kind: 'sent', code: 'FEISHU_OK' };
  return { kind: 'unknown', code: 'FEISHU_ACCEPTED_WITHOUT_MESSAGE_ID' };
}

export function classifyFeishuError(error) {
  const code = error?.response?.data?.code;
  const status = error?.response?.status ?? error?.status;
  if (status === 429 || code === 230020 || code === 99991400) return { kind: 'unsent', code: 'FEISHU_RATE_LIMIT' };
  if (status >= 500) return { kind: 'unknown', code: 'FEISHU_TRANSPORT_OR_HTTP_ERROR' };
  if (typeof code === 'number' && code !== 0) return { kind: 'rejected', code: `FEISHU_${code}` };
  return { kind: 'unknown', code: 'FEISHU_TRANSPORT_OR_HTTP_ERROR' };
}

export async function sendFeishuCard(api, chatId, card, uuid, { signal, timeoutMs = 15_000 } = {}) {
  if (!chatId) return { kind: 'rejected', code: 'FEISHU_NO_CHAT' };
  if (signal?.aborted) return { kind: 'unsent', code: 'REQUEST_ABORTED_BEFORE_SEND' };
  if (!api?.createMessage) return { kind: 'rejected', code: 'FEISHU_API_UNSUPPORTED' };
  if (bodyBytes(messageBody(chatId, 'card', card, uuid)) > FEISHU_BODY_LIMIT) {
    return { kind: 'rejected', code: 'FEISHU_BODY_TOO_LARGE' };
  }

  const controller = new AbortController();
  let rejectStop;
  const stopped = new Promise((_, reject) => { rejectStop = reject; });
  const abort = () => {
    controller.abort();
    rejectStop(new Error('FEISHU_ABORTED'));
  };
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, timeoutMs);
  try {
    const response = await Promise.race([api.createMessage(chatId, 'card', card, uuid, controller.signal), stopped]);
    const result = classifyFeishuSend(response);
    return result.kind === 'sent' ? { ...result, messageId: response.data.message_id } : result;
  } catch (error) {
    return classifyFeishuError(error);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}
