import { homedir } from 'node:os';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateFeishuProxy } from './feishu-proxy.mjs';

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));
const defaultCredentialsFile = join(homedir(), '.agent-secrets', 'feishu-news-app.json');
const nonempty = value => typeof value === 'string' && Boolean(value.trim());
const trimmedEnv = value => typeof value === 'string' ? value.trim() || undefined : value;
const configError = code => Object.assign(new Error(code), { code });

function readLocalFile(root) {
  try {
    return JSON.parse(readFileSync(join(root, 'config', 'local.json'), 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw configError('DIGEST_CONFIG_INVALID');
  }
}

export function loadLocalConfig({ root = repositoryRoot, env = process.env, overrides = {} } = {}) {
  root = root instanceof URL ? fileURLToPath(root) : resolve(root);
  const local = readLocalFile(root);
  if (!local || typeof local !== 'object' || Array.isArray(local)) throw configError('DIGEST_CONFIG_INVALID');
  const { chatId: localChatId = '', credentialsFile: localCredentialsFile = defaultCredentialsFile,
    timeZone: localTimeZone = 'Asia/Shanghai' } = local;

  const chatId = overrides.chatId ?? trimmedEnv(env.TECH_DIGEST_CHAT_ID) ?? localChatId;
  const credentialsFile = overrides.credentialsFile ?? trimmedEnv(env.TECH_DIGEST_CREDENTIALS) ?? localCredentialsFile;
  const proxy = overrides.proxy ?? local.proxy;
  const timeZone = overrides.timeZone ?? localTimeZone;
  const stateOverride = overrides.stateDir ?? (trimmedEnv(env.TECH_DIGEST_STATE) || undefined);
  const localState = stateOverride === undefined ? local.stateDir : undefined;
  const legacyState = trimmedEnv(env.NEWS_HOME_STATE);
  if (typeof chatId !== 'string' || typeof credentialsFile !== 'string' ||
    (localState !== undefined && !nonempty(localState)) ||
    (stateOverride !== undefined && !nonempty(stateOverride)) || !nonempty(timeZone)) {
    throw configError('DIGEST_CONFIG_INVALID');
  }
  try {
    new Intl.DateTimeFormat('en', { timeZone });
    if (proxy !== undefined) validateFeishuProxy(proxy);
  } catch {
    throw configError('DIGEST_CONFIG_INVALID');
  }

  let stateDir = join(root, 'state');
  if (stateOverride) stateDir = resolve(stateOverride);
  else if (localState !== undefined) stateDir = resolve(root, localState);
  else if (legacyState) stateDir = resolve(legacyState);
  return { root, stateDir, chatId: chatId.trim(), credentialsFile: credentialsFile.trim(), proxy, timeZone };
}

export function readFeishuCredentials(localConfig) {
  const { root = repositoryRoot, chatId, credentialsFile } = localConfig ?? {};
  if (!nonempty(chatId) || !nonempty(credentialsFile)) throw configError('DIGEST_NOT_CONFIGURED');
  let raw;
  try {
    raw = readFileSync(resolve(root, credentialsFile), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw configError('DIGEST_NOT_CONFIGURED');
    throw configError('DIGEST_CREDENTIALS_UNREADABLE');
  }
  let credentials;
  try {
    credentials = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    throw configError('DIGEST_CREDENTIALS_INVALID');
  }
  if (!nonempty(credentials?.appId) || !nonempty(credentials?.appSecret)) throw configError('DIGEST_CREDENTIALS_INVALID');
  return { appId: credentials.appId, appSecret: credentials.appSecret };
}
