import { validateProfile } from '../profiles.mjs';

const marker = /^(?:<(?:\/?[a-z][a-z0-9_.:-]*|\|[a-z][a-z0-9_.:-]*\|)>|\[\/?[a-z][a-z0-9_.:-]*\])$/i;
const capabilityKeys = ['tools', 'thinking', 'vision', 'search', 'contextLength'];
const samplingRanges = {
  temperature: [0, 2],
  top_p: [0, 1],
  top_k: [0, Number.MAX_SAFE_INTEGER],
  min_p: [0, 1],
  repeat_penalty: [0, 2],
  presence_penalty: [-2, 2],
  frequency_penalty: [-2, 2]
};

function fields(value, path, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(path + ' 必须是 JSON 对象');
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(path + '.' + key + ' 不在白名单内');
  }
  return value;
}

function checkMatch(match) {
  if (!Array.isArray(match) || match.length < 1 || match.length > 10) {
    throw new Error('match 必须包含 1 至 10 个精确模型名');
  }
  const names = new Set();
  for (const name of match) {
    if (typeof name !== 'string' || !name || name.length > 255 || name !== name.trim()
        || name !== name.toWellFormed() || /[\\/*?[\]{}\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(name)) {
      throw new Error('match 只接受精确模型名，不能含路径、通配符或控制字符');
    }
    const key = name.toLowerCase();
    if (names.has(key)) throw new Error('match 含重复模型名');
    names.add(key);
  }
}

function checkThinking(thinking) {
  fields(thinking, 'thinking', ['toggle', 'output', 'history', 'tags', 'kwargs']);
  if (thinking.tags !== undefined) {
    const tags = fields(thinking.tags, 'thinking.tags', ['open', 'close']);
    for (const key of ['open', 'close']) {
      const value = tags[key];
      if (typeof value !== 'string' || value.length > 64 || value !== value.trim() || !marker.test(value)) {
        throw new Error('thinking.tags.' + key + ' 必须是简短的标记');
      }
    }
  }
  if (thinking.kwargs !== undefined) {
    fields(thinking.kwargs, 'thinking.kwargs', ['on', 'off']);
    for (const state of ['on', 'off']) {
      const path = 'thinking.kwargs.' + state;
      const kwargs = fields(thinking.kwargs[state], path, ['enable_thinking', 'reasoning_effort']);
      if (kwargs.enable_thinking !== undefined && typeof kwargs.enable_thinking !== 'boolean') {
        throw new Error(path + '.enable_thinking 必须是布尔值');
      }
      if (kwargs.reasoning_effort !== undefined
          && !['none', 'minimal', 'low', 'medium', 'high'].includes(kwargs.reasoning_effort)) {
        throw new Error(path + '.reasoning_effort 不在允许的取值内');
      }
    }
  }
}

export function compileProfileFragment(fragment, generic, id) {
  fields(fragment, '$', ['match', 'capabilities', 'thinking', 'request', 'sampling']);
  const { match, capabilities = {}, thinking = {}, request = {}, sampling = {} } = fragment;
  checkMatch(match);
  fields(capabilities, 'capabilities', capabilityKeys);
  checkThinking(thinking);
  fields(request, 'request', ['maxTokensDefault', 'thinkingBudget']);
  fields(sampling, 'sampling', Object.keys(samplingRanges));
  for (const [key, value] of Object.entries(sampling)) {
    const [min, max] = samplingRanges[key];
    if (!Number.isFinite(value) || value < min || value > max || (key === 'top_k' && !Number.isSafeInteger(value))) {
      throw new Error('sampling.' + key + ' 超出允许的取值范围');
    }
  }

  const profile = {
    id, match,
    capabilities: { ...generic.capabilities, ...capabilities },
    thinking: { ...generic.thinking, ...thinking },
    request: { ...generic.request, ...request },
    sampling: { ...generic.sampling, ...sampling },
    systemPreamble: ''
  };
  validateProfile(profile, id);
  return {
    profile,
    summary: {
      id, match, capabilities,
      settings: Object.entries({ thinking, request, sampling }).flatMap(([key, value]) =>
        Object.keys(value).length ? [key] : [])
    }
  };
}
