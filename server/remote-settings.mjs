import { resolveRemoteConfig } from './config.mjs';
import { checkApiKey, loadKeyFile, saveKeyFile } from './key-file.mjs';
import { handleProvidersApi } from './remote-providers.mjs';

export const REMOTE_KEY_FILE = 'remote-api-key';
const SETTINGS_KEY = 'remote';
const fields = { baseUrl: '地址', model: '模型名', apiKey: '密钥' };
const MODEL_LIST_TTL_MS = 10 * 60 * 1000;
const modelLists = new WeakMap();

/** 会话库只存地址和模型名。密钥和看图密钥一样存在 dataDir 下的单独文件里。 */
export function readSavedRemote(dataDir, store) {
  const saved = store.getSetting(SETTINGS_KEY);
  return {
    baseUrl: saved?.baseUrl,
    model: saved?.model,
    apiKey: loadKeyFile(dataDir, REMOTE_KEY_FILE)
  };
}

function status({ remote, remoteOverrides }) {
  const { baseUrl, model, host, apiKey, configured } = remote;
  const source = (field) => remoteOverrides[field]?.source ?? (remote[field] ? 'ui' : '');
  return {
    baseUrl, model, host,
    keySet: apiKey !== '',
    keySource: source('apiKey'),
    sources: { baseUrl: source('baseUrl'), model: source('model') },
    configured
  };
}

function checkEditable(config, field) {
  const override = config.remoteOverrides[field];
  if (override?.source === 'env') {
    throw new Error(`${fields[field]}来自环境变量 ${override.variable}，请在环境变量中修改`);
  }
  if (override?.source === 'config') {
    throw new Error(`${fields[field]}来自 config.local.json，请在该文件中修改`);
  }
}

function updateSettings(config, store, body, onTargetChange) {
  const patch = {};
  let key;
  let next;
  try {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error('请求体必须是 JSON 对象');
    }
    for (const [field, value] of Object.entries(body)) {
      if (!Object.hasOwn(fields, field)) throw new Error('此接口只接受地址、模型名和密钥');
      checkEditable(config, field);
      if (field === 'apiKey') {
        key = checkApiKey(value);
        continue;
      }
      if (typeof value !== 'string') throw new Error(`${fields[field]}必须是字符串`);
      patch[field] = value.trim();
    }
    if (key !== undefined) patch.apiKey = key;
    next = resolveRemoteConfig(config.remoteOverrides, { ...config.remote, ...patch });
    if (config.route === 'remote' && !next.configured) {
      throw new Error('先切回本地模型再清除');
    }
  } catch (error) {
    return { status: 400, json: { error: error.message } };
  }
  if (Object.keys(patch).length > 0) {
    const { baseUrl, model } = { ...store.getSetting(SETTINGS_KEY), ...patch };
    if (key !== undefined) saveKeyFile(config.dataDir, REMOTE_KEY_FILE, key);
    try {
      store.setSetting(SETTINGS_KEY, { baseUrl, model });
    } catch (error) {
      if (key !== undefined) saveKeyFile(config.dataDir, REMOTE_KEY_FILE, config.remote.apiKey);
      throw error;
    }
    if (next.baseUrl !== config.remote.baseUrl || next.apiKey !== config.remote.apiKey) modelLists.delete(config);
    const changed = next.baseUrl !== config.remote.baseUrl || next.model !== config.remote.model;
    config.remote = next;
    if (changed) onTargetChange?.();
  }
  return { status: 200, json: status(config) };
}

function updateKey(config, body) {
  let key;
  try {
    checkEditable(config, 'apiKey');
    key = checkApiKey(body?.apiKey);
  } catch (error) {
    return { status: 400, json: { error: error.message } };
  }
  saveKeyFile(config.dataDir, REMOTE_KEY_FILE, key);
  if (key !== config.remote.apiKey) modelLists.delete(config);
  config.remote = Object.freeze({ ...config.remote, apiKey: key });
  return { status: 200, json: status(config) };
}

export async function fetchRemoteModels({ baseUrl, apiKey }, signal = AbortSignal.timeout(10_000)) {
  if (!baseUrl) return { ok: false, error: '请先保存外部接口地址' };
  const timedOut = { ok: false, error: '连接外部接口超时' };
  let response;
  try {
    response = await fetch(`${baseUrl}/models`, {
      method: 'GET',
      headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
      redirect: 'error',
      signal
    });
  } catch {
    return signal.aborted ? timedOut : { ok: false, error: '无法连接外部接口，请检查地址' };
  }
  if (!response.ok) {
    // 上游可能在响应体里回显密钥，只报告状态码。
    await response.body?.cancel().catch(() => {});
    return { ok: false, error: `外部接口返回 HTTP ${response.status}` };
  }
  const body = await response.json().catch(() => null);
  if (signal.aborted) return timedOut;
  if (!Array.isArray(body?.data)) return { ok: false, error: '外部接口返回的模型列表格式无效' };
  const models = body.data.map((item) => item?.id)
    .filter((id) => typeof id === 'string' && id !== '' && (!apiKey || !id.includes(apiKey)));
  return { ok: true, models };
}

async function testDraftConnection(body, saved) {
  let target;
  try {
    if (typeof body?.baseUrl !== 'string' || typeof body?.model !== 'string' ||
        !body.baseUrl.trim() || !body.model.trim()) {
      return { ok: false, message: '请填写外部接口地址和模型名' };
    }
    const apiKey = checkApiKey(body.apiKey ?? '');
    target = resolveRemoteConfig({}, {
      baseUrl: body.baseUrl.trim(), model: body.model.trim(), apiKey
    });
    // 密钥已有服务地址时，换服务必须显式提供密钥。
    if (!apiKey && (!saved.baseUrl || new URL(target.baseUrl).origin === new URL(saved.baseUrl).origin)) {
      target = { ...target, apiKey: saved.apiKey };
    }
  } catch (error) {
    return { ok: false, message: error.message };
  }

  const signal = AbortSignal.timeout(10_000);
  const success = { ok: true, message: '连接成功' };
  const timeout = { ok: false, message: '连接外部接口超时' };
  if ((await fetchRemoteModels(target, signal)).ok) return success;
  if (signal.aborted) return timeout;
  try {
    const response = await fetch(`${target.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(target.apiKey ? { authorization: `Bearer ${target.apiKey}` } : {})
      },
      body: JSON.stringify({
        model: target.model, messages: [{ role: 'user', content: 'Hi' }], max_tokens: 1
      }),
      redirect: 'error',
      signal
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, message: `外部接口返回 HTTP ${response.status}` };
    }
    const result = await response.json().catch(() => null);
    if (signal.aborted) return timeout;
    if (Array.isArray(result?.choices)) return success;
    return { ok: false, message: '外部接口返回的对话格式无效' };
  } catch {
    return signal.aborted ? timeout : { ok: false, message: '无法连接外部接口，请检查地址' };
  }
}

async function listRemoteModels(config, refresh) {
  const remote = config.remote;
  if (!remote.configured) return { models: [] };

  let entry = modelLists.get(config);
  const expired = entry?.cachedAt !== undefined && Date.now() - entry.cachedAt >= MODEL_LIST_TTL_MS;
  if (refresh || !entry || expired) {
    entry = {};
    // 同时到达的普通查询共用一次请求。地址、密钥变更或刷新后，旧请求只更新自己的条目。
    entry.result = fetchRemoteModels(remote).then((result) => {
      if (result.ok) entry.cachedAt = Date.now();
      else if (modelLists.get(config) === entry) modelLists.delete(config);
      return result;
    });
    modelLists.set(config, entry);
  }

  const result = await entry.result;
  if (!result.ok) return { models: [], error: result.error };
  return { models: [...new Set([remote.model, ...result.models])], cachedAt: entry.cachedAt };
}

/** 由 index.mjs 在来源检查和请求体解析后调用。 */
export async function handleRemoteSettingsApi(method, pathname, body, config, store, searchParams, onTargetChange) {
  if (pathname === '/api/remote/providers' || pathname.startsWith('/api/remote/providers/')) {
    return handleProvidersApi(method, pathname, body, config, store, {
      applySettings: (patch) => updateSettings(config, store, patch, onTargetChange),
      fetchModels: (target) => fetchRemoteModels(target)
    });
  }
  let allow;
  switch (pathname) {
    case '/api/remote/settings':
      if (method === 'GET') return { status: 200, json: status(config) };
      if (method === 'POST') return updateSettings(config, store, body, onTargetChange);
      allow = 'GET, POST';
      break;
    case '/api/remote/key':
      if (method === 'POST') return updateKey(config, body);
      allow = 'POST';
      break;
    case '/api/remote/test':
      if (method === 'POST') {
        // 外部接口设置页的空请求仍用已保存的地址列出可选模型。
        const json = body && !Array.isArray(body) && typeof body === 'object' &&
          Object.keys(body).length === 0
          ? await fetchRemoteModels(config.remote)
          : await testDraftConnection(body, config.remote);
        return { status: 200, json };
      }
      allow = 'POST';
      break;
    case '/api/remote/models':
      if (method === 'GET') {
        return { status: 200, json: await listRemoteModels(config, searchParams?.get('refresh') === '1') };
      }
      allow = 'GET';
      break;
    default:
      return null;
  }
  return { status: 405, headers: { allow }, json: { error: `此接口仅支持 ${allow}` } };
}
