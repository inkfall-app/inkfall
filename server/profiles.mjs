import { serviceContext } from './service-context.mjs';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { remoteSupportsTools } from './remote.mjs';

function isObject(value) {
  return value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value);
}

export function validateProfile(profile, file) {
  function fail(field, message) {
    throw new Error(`模型档案 ${file}：${field} ${message}`);
  }

  function object(value, field) {
    if (!isObject(value)) fail(field, '必须是 JSON 对象');
  }

  function string(value, field, allowEmpty = false) {
    if (typeof value !== 'string' ||
        (!allowEmpty && value.trim() === '') ||
        value.includes('\0')) {
      fail(field, allowEmpty
        ? '必须是字符串，且不能包含空字符'
        : '必须是非空字符串，且不能包含空字符');
    }
  }

  function integer(value, field) {
    if (!Number.isSafeInteger(value) || value < 1) {
      fail(field, '必须是正安全整数');
    }
  }

  function enumeration(value, field, allowed) {
    if (!allowed.includes(value)) {
      fail(field, `必须是 ${allowed.join(' | ')}`);
    }
  }

  object(profile, '$');
  string(profile.id, 'id');

  if (!Array.isArray(profile.match)) {
    fail('match', '必须是字符串数组');
  }
  profile.match.forEach((value, index) => {
    string(value, `match[${index}]`);
  });

  object(profile.capabilities, 'capabilities');
  for (const key of ['tools', 'thinking', 'vision', 'search']) {
    if (typeof profile.capabilities[key] !== 'boolean') {
      fail(`capabilities.${key}`, '必须是布尔值');
    }
  }
  integer(profile.capabilities.contextLength, 'capabilities.contextLength');

  object(profile.thinking, 'thinking');
  enumeration(profile.thinking.toggle, 'thinking.toggle', [
    'chat_template_kwargs',
    'reasoning_effort',
    'anthropic',
    'none'
  ]);
  enumeration(profile.thinking.output, 'thinking.output', [
    'think-tags',
    'native'
  ]);
  enumeration(profile.thinking.history, 'thinking.history', [
    'strip',
    'keep'
  ]);
  const { tags, kwargs } = profile.thinking;
  if (tags !== undefined) {
    enumeration(profile.thinking.output, 'thinking.output for thinking.tags', ['think-tags']);
    object(tags, 'thinking.tags');
    string(tags.open, 'thinking.tags.open');
    string(tags.close, 'thinking.tags.close');
    if (tags.open.startsWith(tags.close) || tags.close.startsWith(tags.open)) {
      fail('thinking.tags', '开闭标签不能互为前缀');
    }
  }
  if (kwargs !== undefined) {
    enumeration(profile.thinking.toggle, 'thinking.toggle for thinking.kwargs', ['chat_template_kwargs']);
    object(kwargs, 'thinking.kwargs');
    object(kwargs.on, 'thinking.kwargs.on');
    object(kwargs.off, 'thinking.kwargs.off');
  }

  object(profile.request, 'request');
  integer(profile.request.maxTokensDefault, 'request.maxTokensDefault');
  integer(profile.request.thinkingBudget, 'request.thinkingBudget');
  enumeration(profile.request.reminder, 'request.reminder', [
    'prefix-last-user',
    'none'
  ]);

  object(profile.sampling, 'sampling');
  for (const [key, value] of Object.entries(profile.sampling)) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      fail(`sampling.${key}`, '必须是有限数字');
    }
  }

  string(profile.systemPreamble, 'systemPreamble', true);
}

export function loadProfiles(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    throw new Error(`无法读取模型档案目录 ${dir}：${error.message}`);
  }

  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name)
    .sort();

  const profiles = [];
  const ids = new Set();

  for (const name of files) {
    const file = join(dir, name);
    let source;
    try {
      source = readFileSync(file, 'utf8');
    } catch (error) {
      throw new Error(`模型档案 ${file}：$ 读取失败：${error.message}`);
    }

    let profile;
    try {
      profile = JSON.parse(source.replace(/^\uFEFF/, ''));
    } catch (error) {
      throw new Error(`模型档案 ${file}：$ JSON 无效：${error.message}`);
    }

    validateProfile(profile, file);

    if (ids.has(profile.id)) {
      throw new Error(`模型档案 ${file}：id 重复：${profile.id}`);
    }

    ids.add(profile.id);
    profiles.push(profile);
  }

  if (!ids.has('generic')) {
    throw new Error(`模型档案目录 ${dir}：id 缺少 generic 档案`);
  }

  return profiles;
}

// 每份内置档案集合拥有独立的插件注册表。调用方可继续复用启动时加载的档案集合。
const pluginProfiles = new WeakMap();

function builtinMatch(profiles, name) {
  return profiles.find((profile) => profile.id !== 'generic' &&
    profile.match.some((pattern) => name.includes(pattern.toLowerCase())));
}

function pluginMatch(profiles, name, excludedId) {
  for (const [pluginId, matches] of pluginProfiles.get(profiles) ?? []) {
    if (pluginId === excludedId) continue;
    const match = matches.get(name);
    if (match) return match;
  }
  return undefined;
}

export function findPluginProfileConflict(profiles, pluginId, contributions) {
  const matches = new Map();
  for (const profile of contributions) {
    for (const model of profile.match) {
      const name = model.toLowerCase();
      const other = builtinMatch(profiles, name) ?? pluginMatch(profiles, name, pluginId) ?? matches.get(name);
      if (other) return { model, profile: profile.id, other: other.id };
      matches.set(name, profile);
    }
  }
  return null;
}

export function setPluginProfiles(profiles, pluginId, contributions = []) {
  let plugins = pluginProfiles.get(profiles);
  if (!contributions.length) {
    plugins?.delete(pluginId);
    return;
  }
  if (!plugins) {
    plugins = new Map();
    pluginProfiles.set(profiles, plugins);
  }
  const matches = new Map();
  for (const profile of contributions) {
    for (const model of profile.match) matches.set(model.toLowerCase(), profile);
  }
  plugins.set(pluginId, matches);
}

export function matchProfile(profiles, modelName) {
  const generic = profiles.find((profile) => profile.id === 'generic');
  if (!generic) {
    throw new Error('模型档案 id 缺少 generic 档案');
  }

  if (typeof modelName !== 'string' || modelName === '') {
    return generic;
  }

  // 同时处理 Windows 和 POSIX 路径，不依赖当前平台。
  const name = modelName.split(/[\\/]/).at(-1).toLowerCase();
  if (name === '') return generic;

  return builtinMatch(profiles, name) ?? pluginMatch(profiles, name) ?? generic;
}

export function publicProfile(profile, contextLength) {
  const capabilities = { ...profile.capabilities };
  if (Number.isSafeInteger(contextLength) && contextLength > 0) {
    capabilities.contextLength = Math.min(capabilities.contextLength, contextLength);
  }
  // serviceContext：长度是本机服务报的，太小时页面提示去那边调大
  return {
    id: profile.id,
    capabilities,
    ...(profile.serviceContext ? { serviceContext: true } : {})
  };
}

export function createLocalToolProbe(config, getLocalStatus) {
  const cache = new Map();
  return (model) => {
    if (!cache.has(model)) {
      const before = getLocalStatus?.();
      if (before && (before.state !== 'running' || before.params?.model !== model)) return Promise.resolve(false);
      const request = (async () => {
        try {
          const response = await fetch(`http://${config.llama.host}:${config.llama.port}/props`, {
            headers: config.llamaApiKey ? { authorization: `Bearer ${config.llamaApiKey}` } : {},
            redirect: 'error', signal: AbortSignal.timeout(2000)
          });
          if (!response.ok) {
            await response.body?.cancel();
            cache.delete(model);
            return false;
          }
          const { chat_template: template } = await response.json();
          const after = getLocalStatus?.();
          if (after && (after.state !== 'running' || after.params?.model !== model || after.startedAt !== before.startedAt)) {
            cache.delete(model);
            return false;
          }
          if (typeof template !== 'string') return false;
          return /\btool_calls?\b|\btool_use\b/i.test(template) ||
            /(?:{{|{%)[^}]*\btools\b[^}]*[}%]}/.test(template);
        } catch {
          cache.delete(model);
          return false;
        }
      })();
      cache.set(model, request);
    }
    return cache.get(model);
  };
}

export async function effectiveProfile(profiles, { route, model, remote, local, probeLocalTools }) {
  let profile = matchProfile(profiles, model);
  // 本机的 Ollama、LM Studio 自己说了实际长度，就以它为准，档案里的只是估计
  const contextLength = route === 'remote' ? await serviceContext({ baseUrl: remote?.baseUrl, model }) : null;
  if (contextLength) profile = { ...profile, serviceContext: true, capabilities: { ...profile.capabilities, contextLength } };
  if (profile.id !== 'generic') return profile;
  const tools = route === 'remote'
    ? Boolean(remote?.configured && remoteSupportsTools(remote))
    : Boolean(model && local?.state === 'running' && local.params?.model === model && await probeLocalTools?.(model));
  return {
    ...profile,
    capabilities: { ...profile.capabilities, tools },
    toolBlockReason: tools ? undefined : route === 'remote'
      ? (remote?.configured ? '此云端模型不支持工具调用' : '尚未配置外部接口')
      : '未检测到本地模型的聊天模板支持工具调用'
  };
}

export function profileStatus(profiles, config, local, profile) {
  const remote = config.route === 'remote';
  const model = remote ? config.remote.model : (local?.model ?? null);
  return {
    profile: publicProfile(profile ?? matchProfile(profiles, model), remote ? undefined : local?.ctx),
    model: model === null ? null : model.split(/[\\/]/).at(-1)
  };
}
