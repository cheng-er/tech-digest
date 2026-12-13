import { homedir } from 'node:os';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { loadLocalConfig, readFeishuCredentials } from '../src/local-config.mjs';

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'tech-digest-config-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'config'));
  const setLocal = values => writeFileSync(join(root, 'config', 'local.json'), `\uFEFF${JSON.stringify(values)}`);
  const load = (env = {}, overrides = {}) => loadLocalConfig({ root, env, overrides });
  return { root, setLocal, load };
}

test('local.json is optional and the state, Feishu credential path and timezone have documented defaults', t => {
  const { root, load } = sandbox(t);
  assert.deepEqual(load(), {
    root,
    stateDir: join(root, 'state'),
    chatId: '',
    credentialsFile: join(homedir(), '.agent-secrets', 'feishu-news-app.json'),
    proxy: undefined,
    timeZone: 'Asia/Shanghai',
  });
  assert.throws(() => readFeishuCredentials(load()), { code: 'DIGEST_NOT_CONFIGURED', message: 'DIGEST_NOT_CONFIGURED' });
  assert.equal(load({ NEWS_HOME_STATE: 'legacy state' }).stateDir, resolve('legacy state'));
});

test('explicit overrides and environment settings take precedence over the optional local file', t => {
  const { root, setLocal, load } = sandbox(t);
  const proxy = 'http://127.0.0.1:21234';
  setLocal({ stateDir: 'local state', chatId: ' oc_local ', credentialsFile: 'local.json', proxy, timeZone: 'UTC' });
  assert.deepEqual(load({ NEWS_HOME_STATE: 'legacy state' }), {
    root, stateDir: join(root, 'local state'), chatId: 'oc_local', credentialsFile: 'local.json', proxy, timeZone: 'UTC',
  });
  const env = { TECH_DIGEST_STATE: 'env state', TECH_DIGEST_CHAT_ID: 'oc_env', TECH_DIGEST_CREDENTIALS: 'env.json' };
  assert.deepEqual(load(env), {
    root, stateDir: resolve('env state'), chatId: 'oc_env', credentialsFile: 'env.json', proxy, timeZone: 'UTC',
  });
  assert.deepEqual(load(env, { stateDir: 'explicit state', chatId: 'oc_override', credentialsFile: 'override.json' }), {
    root, stateDir: resolve('explicit state'), chatId: 'oc_override', credentialsFile: 'override.json', proxy, timeZone: 'UTC',
  });
});

test('blank environment settings fall back to local.json, legacy state, or defaults', t => {
  const { setLocal, load } = sandbox(t);
  for (const value of ['', '   ', '\t\r\n']) {
    const blank = {
      TECH_DIGEST_CHAT_ID: value,
      TECH_DIGEST_CREDENTIALS: value,
      TECH_DIGEST_STATE: value,
      NEWS_HOME_STATE: value,
    };
    assert.deepEqual(load(blank), load());
    assert.equal(load({ ...blank, NEWS_HOME_STATE: ' legacy state ' }).stateDir, resolve('legacy state'));
  }
  setLocal({ stateDir: 'local state', chatId: 'oc_local', credentialsFile: 'local.json' });
  assert.deepEqual(load({
    TECH_DIGEST_CHAT_ID: '   ',
    TECH_DIGEST_CREDENTIALS: '   ',
    TECH_DIGEST_STATE: '   ',
    NEWS_HOME_STATE: 'legacy state',
  }), load());
});

test('nonblank environment settings are trimmed before resolving paths', t => {
  const { load } = sandbox(t);
  const config = load({
    TECH_DIGEST_CHAT_ID: ' oc_env ',
    TECH_DIGEST_CREDENTIALS: ' env.json ',
    TECH_DIGEST_STATE: ' env state ',
    NEWS_HOME_STATE: 'legacy state',
  });
  assert.equal(config.chatId, 'oc_env');
  assert.equal(config.credentialsFile, 'env.json');
  assert.equal(config.stateDir, resolve('env state'));
});

test('invalid config values fail with an error code that excludes input values and local paths', t => {
  const { root, setLocal, load } = sandbox(t);
  for (const invalid of [null, [], { chatId: 9 }, { chatId: null }, { credentialsFile: 42 }, { stateDir: '' },
    { timeZone: 'secret-invalid-zone' }, { timeZone: null }, { proxy: 'https://localhost:8000' }]) {
    setLocal(invalid);
    assert.throws(() => load(), { code: 'DIGEST_CONFIG_INVALID', message: 'DIGEST_CONFIG_INVALID' });
  }
  writeFileSync(join(root, 'config', 'local.json'), '{secret-malformed');
  assert.throws(() => load(), { code: 'DIGEST_CONFIG_INVALID', message: 'DIGEST_CONFIG_INVALID' });
});

test('Feishu credentials are read only for configured sends and all credential errors are redacted', t => {
  const { root, setLocal, load } = sandbox(t);
  const credentialsFile = 'fake-secret-location.json';
  const path = join(root, credentialsFile);
  const chatId = 'oc_local';
  setLocal({ chatId, credentialsFile });
  assert.throws(() => readFeishuCredentials(load()), { message: 'DIGEST_NOT_CONFIGURED', code: 'DIGEST_NOT_CONFIGURED' });
  assert.throws(() => readFeishuCredentials(load({}, { credentialsFile: 'config' })), { message: 'DIGEST_CREDENTIALS_UNREADABLE', code: 'DIGEST_CREDENTIALS_UNREADABLE' });
  for (const invalid of ['{"appSecret":"fake-secret-value"', '{"appId":"fake-id-value","appSecret":" "}']) {
    writeFileSync(path, invalid);
    assert.throws(() => readFeishuCredentials(load()), { message: 'DIGEST_CREDENTIALS_INVALID', code: 'DIGEST_CREDENTIALS_INVALID' });
    assert.throws(() => readFeishuCredentials(load({}, { chatId: '' })), { message: 'DIGEST_NOT_CONFIGURED', code: 'DIGEST_NOT_CONFIGURED' });
    assert.throws(() => readFeishuCredentials(load({}, { credentialsFile: '' })), { message: 'DIGEST_NOT_CONFIGURED', code: 'DIGEST_NOT_CONFIGURED' });
  }
  const credentials = { appId: 'fake-id-value', appSecret: 'fake-secret-value' };
  writeFileSync(path, `\uFEFF${JSON.stringify({ ...credentials, unused: 'omit' })}`);
  assert.deepEqual(readFeishuCredentials(load()), credentials);
});

test('null Feishu configuration reports the fixed unconfigured error', () => {
  assert.throws(() => readFeishuCredentials(null), { message: 'DIGEST_NOT_CONFIGURED', code: 'DIGEST_NOT_CONFIGURED' });
});
