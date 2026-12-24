import { randomBytes } from 'node:crypto';
import { resolveRemoteConfig } from './config.mjs';
import { checkApiKey, loadKeyFile, saveKeyFile } from './key-file.mjs';
import { checkTopUpUrl, detectTopUp, knownTopUp } from './top-up.mjs';

/*
 * 多家外部接口：同一时间只用一家（当前那家）。
 * 列表存在会话库设置 remoteProviders 里，每家的密钥单独存一个文件。
 * 当前那家照旧镜像到老的 remote 设置和 remote-api-key（config.remote 不变），
 * 所以路由、主管、诊断这些读 config.remote 的地方都不用改。
 */

const LIST_KEY = 'remoteProviders';
const MAX_PROVIDERS = 20;
const PRESETS = new Set(['deepseek', 'openai', 'openrouter', 'siliconflow', 'dashscope', 'moonshot', 'zhipu', 'ollama', 'lmstudio', 'custom']);
const HOST_PRESETS = [
  ['deepseek.com', 'deepseek', 'DeepSeek'],
  ['openai.com', 'openai', 'OpenAI'],
  ['openrouter.ai', 'openrouter', 'OpenRouter'],
  ['siliconflow.cn', 'siliconflow', '硅基流动'],
  ['siliconflow.com', 'siliconflow', '硅基流动'],
  ['aliyuncs.com', 'dashscope', '通义千问'],
  ['moonshot.cn', 'moonshot', 'Kimi'],
  ['moonshot.ai', 'moonshot', 'Kimi'],
  ['bigmodel.cn', 'zhipu', '智谱 GLM']
];

export const providerKeyFile = (id) => `remote-api-key-${id}`;
const newId = () => randomBytes(4).toString('hex');
/** 自动识别认不出时，隔这么久才再问一次 */
const TOP_UP_RETRY_MS = 60 * 60 * 1000;

const sameOrigin = (a, b) => {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
};

/** 本机上的服务（Ollama、LM Studio 等）通常没有密钥，不填也算配好。和 config.mjs 允许 http 的范围一致。 */
function isLocalService(baseUrl) {
  try {
    return ['127.0.0.1', 'localhost'].includes(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

/** 换了服务（地址的源变了）：用户填的充值页和识别结果都作废 */
function dropTopUp(provider) {
  delete provider.topUpUrl;
  delete provider.topUpGuess;
}

function guess(baseUrl) {
  let host = '';
  try {
    host = new URL(baseUrl).hostname;
  } catch { /* 地址无效时当自定义 */ }
  const hit = HOST_PRESETS.find(([suffix]) => host === suffix || host.endsWith(`.${suffix}`));
  return hit ? { preset: hit[1], name: hit[2] } : { preset: 'custom', name: host || '自定义' };
}

function read(store) {
  const saved = store.getSetting(LIST_KEY);
  if (saved && Array.isArray(saved.list)) return { active: saved.active ?? null, list: saved.list };
  return null;
}

function write(store, state) {
  store.setSetting(LIST_KEY, { active: state.active, list: state.list });
}

/** 当前那家的密钥是否由界面管（环境变量 / config.local.json 指定的不能写进列表的文件） */
const keyFromUi = (config) => !config.remoteOverrides?.apiKey;

/**
 * 读列表，同时把老接口（初始设置页）对当前那家的改动同步进来；第一次读时把现有配置迁成第一家。
 */
export function loadProviders(config, store) {
  let state = read(store);
  let dirty = false;
  if (!state) {
    state = { active: null, list: [] };
    dirty = true;
  }
  const remote = config.remote;
  let active = state.list.find((item) => item.id === state.active);
  if (!active && state.active !== null) {
    state.active = null;
    dirty = true;
  }
  if (remote.baseUrl) {
    if (!active) {
      active = { id: newId(), ...guess(remote.baseUrl), baseUrl: remote.baseUrl, model: remote.model };
      state.list.push(active);
      state.active = active.id;
      dirty = true;
    } else if (active.baseUrl !== remote.baseUrl || active.model !== remote.model) {
      if (!sameOrigin(active.baseUrl, remote.baseUrl)) dropTopUp(active);
      active.baseUrl = remote.baseUrl;
      active.model = remote.model;
      dirty = true;
    }
    if (keyFromUi(config) && loadKeyFile(config.dataDir, providerKeyFile(active.id)) !== remote.apiKey) {
      saveKeyFile(config.dataDir, providerKeyFile(active.id), remote.apiKey);
    }
  }
  if (dirty) write(store, state);
  return state;
}

function view(config, state) {
  const locked = ['baseUrl', 'model', 'apiKey'].filter((field) => config.remoteOverrides?.[field]);
  return {
    active: state.active,
    route: config.route,
    locked,
    providers: state.list.map((item) => {
      const isActive = item.id === state.active;
      let host = '';
      try {
        host = new URL(item.baseUrl).host;
      } catch { /* 留空 */ }
      const keySet = isActive ? config.remote.apiKey !== '' : loadKeyFile(config.dataDir, providerKeyFile(item.id)) !== '';
      const keyOptional = isLocalService(item.baseUrl);
      return {
        id: item.id, name: item.name, preset: item.preset, baseUrl: item.baseUrl, model: item.model, host,
        topUpUrl: item.topUpUrl ?? '', keySet, keyOptional, active: isActive,
        configured: (keySet || keyOptional) && item.model !== '' && item.baseUrl !== ''
      };
    })
  };
}

function cleanText(value, label, max = 200) {
  if (typeof value !== 'string') throw new Error(`${label}必须是字符串`);
  const text = value.trim();
  if (text.length > max) throw new Error(`${label}太长了`);
  return text;
}

/** 校验一份草稿（新增或修改），返回规范化后的字段 */
function checkDraft(body, previous) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error('请求体必须是 JSON 对象');
  const out = {};
  for (const field of Object.keys(body)) {
    if (!['name', 'preset', 'baseUrl', 'model', 'apiKey', 'topUpUrl'].includes(field)) throw new Error(`不认识的字段 ${field}`);
  }
  if (body.preset !== undefined) {
    if (!PRESETS.has(body.preset)) throw new Error('不认识的预设');
    out.preset = body.preset;
  }
  if (body.name !== undefined) out.name = cleanText(body.name, '名字', 40);
  if (body.model !== undefined) out.model = cleanText(body.model, '模型名');
  if (body.baseUrl !== undefined) {
    const baseUrl = cleanText(body.baseUrl, '地址', 500);
    if (baseUrl === '') throw new Error('请填写地址');
    // 和老接口同一套地址规则：https（本机除外）、不带凭据和查询
    out.baseUrl = resolveRemoteConfig({}, { baseUrl, model: 'x' }).baseUrl;
  }
  if (body.apiKey !== undefined) out.apiKey = checkApiKey(body.apiKey);
  if (body.topUpUrl !== undefined) out.topUpUrl = checkTopUpUrl(body.topUpUrl);
  const merged = { ...previous, ...out };
  if (!merged.baseUrl) throw new Error('请填写地址');
  if (!merged.name) merged.name = guess(merged.baseUrl).name;
  if (!merged.preset) merged.preset = guess(merged.baseUrl).preset;
  return { fields: out, merged };
}

/** 把某一家写成当前那家（经由老接口的 updateSettings，沿用它的锁定和清理逻辑） */
function applyActive(config, store, provider, apiKey, applySettings) {
  const body = {};
  if (!config.remoteOverrides?.baseUrl) body.baseUrl = provider.baseUrl;
  if (!config.remoteOverrides?.model) body.model = provider.model;
  if (keyFromUi(config)) body.apiKey = apiKey;
  return applySettings(body);
}

function fail(message, status = 400) {
  return { status, json: { error: message } };
}

/**
 * /api/remote/providers 系列。applySettings(body) 走老的 updateSettings（会触发路由目标变化的清理）。
 * fetchModels({ baseUrl, apiKey }) 拉模型列表。
 */
export async function handleProvidersApi(method, pathname, body, config, store, { applySettings, fetchModels, detect = detectTopUp }) {
  const rest = pathname.slice('/api/remote/providers'.length);
  if (rest === '' || rest === '/') {
    if (method === 'GET') return { status: 200, json: view(config, loadProviders(config, store)) };
    if (method !== 'POST') return { status: 405, headers: { allow: 'GET, POST' }, json: { error: '此接口仅支持 GET、POST' } };
    const state = loadProviders(config, store);
    if (state.list.length >= MAX_PROVIDERS) return fail(`最多接 ${MAX_PROVIDERS} 家`);
    let draft;
    try {
      draft = checkDraft(body, {});
    } catch (error) {
      return fail(error.message);
    }
    const { apiKey = '', ...rest2 } = draft.merged;
    const provider = { id: newId(), name: rest2.name, preset: rest2.preset, baseUrl: rest2.baseUrl, model: rest2.model ?? '' };
    if (rest2.topUpUrl) provider.topUpUrl = rest2.topUpUrl;
    saveKeyFile(config.dataDir, providerKeyFile(provider.id), apiKey);
    state.list.push(provider);
    // 还没有当前那家时，新加的这家直接当当前
    if (state.active === null && provider.model) {
      const out = applyActive(config, store, provider, apiKey, applySettings);
      if (out.status !== 200) {
        state.list.pop();
        saveKeyFile(config.dataDir, providerKeyFile(provider.id), '');
        return out;
      }
      state.active = provider.id;
    }
    write(store, state);
    return { status: 200, json: { ...view(config, state), id: provider.id } };
  }

  if (rest === '/models') {
    if (method !== 'POST') return { status: 405, headers: { allow: 'POST' }, json: { error: '此接口仅支持 POST' } };
    // 草稿地址 + 密钥拉模型列表；带 id 且没给密钥时用那家已存的密钥
    let target;
    try {
      const baseUrl = cleanText(body?.baseUrl ?? '', '地址', 500);
      if (!baseUrl) return fail('请填写地址');
      let apiKey = checkApiKey(body?.apiKey ?? '');
      if (!apiKey && typeof body?.id === 'string') {
        const state = loadProviders(config, store);
        const saved = state.list.find((item) => item.id === body.id);
        // 换了服务（地址的源变了）就不带旧密钥
        if (saved && new URL(resolveRemoteConfig({}, { baseUrl, model: 'x' }).baseUrl).origin === new URL(saved.baseUrl).origin) {
          apiKey = saved.id === state.active ? config.remote.apiKey : loadKeyFile(config.dataDir, providerKeyFile(saved.id));
        }
      }
      target = { baseUrl: resolveRemoteConfig({}, { baseUrl, model: 'x' }).baseUrl, apiKey };
    } catch (error) {
      return fail(error.message);
    }
    return { status: 200, json: await fetchModels(target) };
  }

  const match = /^\/([0-9a-f]{8})(\/activate|\/top-up)?$/.exec(rest);
  if (!match) return null;
  const [, id, action] = match;
  const activate = action === '/activate';
  const state = loadProviders(config, store);
  const index = state.list.findIndex((item) => item.id === id);
  if (index < 0) return fail('没有这一家', 404);
  const provider = state.list[index];
  const isActive = state.active === id;
  const savedKey = () => (isActive ? config.remote.apiKey : loadKeyFile(config.dataDir, providerKeyFile(id)));

  if (action === '/top-up') {
    if (method !== 'GET') return { status: 405, headers: { allow: 'GET' }, json: { error: '此接口仅支持 GET' } };
    return { status: 200, json: await topUpFor(config, store, provider, detect) };
  }

  if (activate) {
    if (method !== 'POST') return { status: 405, headers: { allow: 'POST' }, json: { error: '此接口仅支持 POST' } };
    if (isActive) return { status: 200, json: view(config, state) };
    if (!provider.model) return fail('这一家还没选模型');
    const key = loadKeyFile(config.dataDir, providerKeyFile(id));
    const out = applyActive(config, store, provider, key, applySettings);
    if (out.status !== 200) return out;
    state.active = id;
    write(store, state);
    return { status: 200, json: view(config, state) };
  }

  if (method === 'DELETE') {
    if (isActive) {
      if (config.route === 'remote') return fail('正在用这一家，先切到别的接口或本地模型再删');
      const out = applySettings({
        ...(config.remoteOverrides?.baseUrl ? {} : { baseUrl: '' }),
        ...(config.remoteOverrides?.model ? {} : { model: '' }),
        ...(keyFromUi(config) ? { apiKey: '' } : {})
      });
      if (out.status !== 200) return out;
      state.active = null;
    }
    state.list.splice(index, 1);
    saveKeyFile(config.dataDir, providerKeyFile(id), '');
    write(store, state);
    return { status: 200, json: view(config, state) };
  }

  if (method !== 'POST') return { status: 405, headers: { allow: 'POST, DELETE' }, json: { error: '此接口仅支持 POST、DELETE' } };
  let draft;
  try {
    draft = checkDraft(body, provider);
  } catch (error) {
    return fail(error.message);
  }
  // 换了服务又没给新密钥：旧密钥不能带过去
  let key = draft.fields.apiKey ?? savedKey();
  if (draft.fields.apiKey === undefined && draft.fields.baseUrl && new URL(draft.fields.baseUrl).origin !== new URL(provider.baseUrl).origin) key = '';
  const next = { id, name: draft.merged.name, preset: draft.merged.preset, baseUrl: draft.merged.baseUrl, model: draft.merged.model ?? '' };
  const moved = !sameOrigin(provider.baseUrl, next.baseUrl);
  const topUpUrl = draft.fields.topUpUrl ?? (moved ? '' : provider.topUpUrl);
  if (topUpUrl) next.topUpUrl = topUpUrl;
  if (!moved && provider.topUpGuess) next.topUpGuess = provider.topUpGuess;
  if (isActive) {
    if (!next.model && config.route === 'remote') return fail('正在用这一家，模型名不能清空');
    const out = applyActive(config, store, next, key, applySettings);
    if (out.status !== 200) return out;
  }
  saveKeyFile(config.dataDir, providerKeyFile(id), key);
  state.list[index] = next;
  write(store, state);
  return { status: 200, json: view(config, state) };
}

/**
 * 这一家的充值页：用户填的 > 官方内置 > 自动识别（结果记在这一家上，认不出的隔一小时再问）。
 * 识别要联网，等待期间列表可能被改，写回前重新读一遍，地址变了就不写。
 */
async function topUpFor(config, store, provider, detect) {
  if (provider.topUpUrl) return { url: provider.topUpUrl, source: 'user', name: provider.name };
  const known = knownTopUp(provider.baseUrl);
  if (known) return { url: known.url, source: 'known', name: known.name };
  const cached = provider.topUpGuess;
  if (cached && (cached.url || Date.now() - cached.at < TOP_UP_RETRY_MS)) {
    return { url: cached.url, source: cached.url ? 'detected' : null, name: provider.name };
  }
  const url = await detect(provider.baseUrl);
  const state = loadProviders(config, store);
  const current = state.list.find((item) => item.id === provider.id);
  if (current && current.baseUrl === provider.baseUrl) {
    current.topUpGuess = { url, at: Date.now() };
    write(store, state);
  }
  return { url, source: url ? 'detected' : null, name: provider.name };
}
