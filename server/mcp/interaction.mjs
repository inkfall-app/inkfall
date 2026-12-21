import { isIP } from 'node:net';
import { ERROR, RpcError, isObject } from './jsonrpc.mjs';
import { McpInputError } from './store.mjs';

const SECRET = /password|密码|token|secret|api[\s_-]*key/i;
const FORMATS = new Set(['email', 'uri', 'date', 'date-time', 'password']);
const URL_LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);
const EMAIL = /^(?:[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*|"[^"\r\n]*")@([^\s@]+)$/i;

function invalidSchema() {
  return new RpcError(ERROR.INVALID_PARAMS, '追问表单的结构不符合 MCP 规范');
}

function choices(raw) {
  if (Array.isArray(raw.oneOf)) {
    if (!raw.oneOf.length || raw.oneOf.some((item) => !isObject(item)
      || typeof item.const !== 'string' || typeof item.title !== 'string')
      || new Set(raw.oneOf.map((item) => item.const)).size !== raw.oneOf.length) throw invalidSchema();
    return { oneOf: raw.oneOf.map(({ const: value, title }) => ({ const: value, title })) };
  }
  const values = raw.enum;
  if (!Array.isArray(values) || !values.length || values.some((item) => typeof item !== 'string')
    || new Set(values).size !== values.length) throw invalidSchema();
  if (Array.isArray(raw.enumNames) && raw.enumNames.length === values.length
    && raw.enumNames.every((title) => typeof title === 'string')) {
    return { oneOf: values.map((value, index) => ({ const: value, title: raw.enumNames[index] })) };
  }
  return { enum: values };
}

function bounds(raw, field, min, max, integer) {
  for (const key of [min, max]) {
    if (!Object.hasOwn(raw, key)) continue;
    const value = raw[key];
    if (!Number.isFinite(value) || (integer && (!Number.isInteger(value) || value < 0))) throw invalidSchema();
    field[key] = value;
  }
  if (field[min] > field[max]) throw invalidSchema();
}

function formField(raw) {
  if (!isObject(raw)) throw invalidSchema();
  const field = { type: raw.type };
  for (const key of ['title', 'description']) {
    if (typeof raw[key] === 'string') field[key] = raw[key];
  }
  switch (raw.type) {
    case 'string':
      if (Object.hasOwn(raw, 'enum') || Object.hasOwn(raw, 'oneOf')) Object.assign(field, choices(raw));
      if (FORMATS.has(raw.format)) field.format = raw.format;
      bounds(raw, field, 'minLength', 'maxLength', true);
      break;
    case 'integer':
    case 'number':
      bounds(raw, field, 'minimum', 'maximum', false);
      break;
    case 'array':
      if (!isObject(raw.items) || (raw.items.type !== undefined && raw.items.type !== 'string')) throw invalidSchema();
      if (Object.hasOwn(raw.items, 'anyOf') && !Array.isArray(raw.items.anyOf)) throw invalidSchema();
      field.items = raw.items.anyOf
        ? { anyOf: choices({ oneOf: raw.items.anyOf }).oneOf }
        : { type: 'string', ...choices(raw.items) };
      bounds(raw, field, 'minItems', 'maxItems', true);
      break;
    case 'boolean':
      break;
    default:
      throw invalidSchema();
  }
  if (Object.hasOwn(raw, 'default') && validValue(field, raw.default)) field.default = raw.default;
  return field;
}

export function normalizeForm(raw) {
  if (!isObject(raw) || raw.type !== 'object' || !isObject(raw.properties)) throw invalidSchema();
  const properties = Object.fromEntries(Object.entries(raw.properties).map(([key, field]) => [key, formField(field)]));
  const required = raw.required ?? [];
  if (!Array.isArray(required) || required.some((key) => typeof key !== 'string' || !Object.hasOwn(properties, key))) {
    throw invalidSchema();
  }
  const sensitiveWarning = Object.entries(properties).some(([key, field]) => field.format === 'password'
    || [key, field.title, field.description].some((text) => typeof text === 'string' && SECRET.test(text)));
  return { schema: { type: 'object', properties, required: [...new Set(required)] }, sensitiveWarning };
}

function inRange(value, min, max) {
  return (min === undefined || value >= min) && (max === undefined || value <= max);
}

function validFormat(value, format) {
  if (format === 'email') {
    // JSON Schema 的 email 允许普通域名和 IP 字面量。
    const match = EMAIL.exec(value);
    if (!match) return false;
    const domain = match[1];
    return domain.startsWith('[') && domain.endsWith(']')
      ? isIP(domain.slice(1, -1).replace(/^IPv6:/i, '')) !== 0
      : domain.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label));
  }
  if (format === 'uri') return !/\s/.test(value) && URL.canParse(value);
  if (format === 'date' || format === 'date-time') {
    const date = value.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
    const parsed = new Date(date);
    if (!Number.isFinite(+parsed) || parsed.toISOString().slice(0, 10) !== date) return false;
    if (format === 'date') return value === date;
    return /^\d{4}-\d{2}-\d{2}[Tt](?:[01]\d|2[0-3]):[0-5]\d:(?:[0-5]\d|60)(?:\.\d+)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value);
  }
  return true;
}

function inChoices(field, value) {
  if (field.enum) return field.enum.includes(value);
  const titled = field.oneOf ?? field.anyOf;
  return !titled || titled.some((item) => item.const === value);
}

function validValue(field, value) {
  switch (field.type) {
    case 'string':
      return typeof value === 'string' && inChoices(field, value)
        && inRange([...value].length, field.minLength, field.maxLength) && validFormat(value, field.format);
    case 'integer':
    case 'number':
      return Number.isFinite(value) && (field.type !== 'integer' || Number.isInteger(value))
        && inRange(value, field.minimum, field.maximum);
    case 'array':
      return Array.isArray(value) && inRange(value.length, field.minItems, field.maxItems)
        && new Set(value).size === value.length && value.every((item) => typeof item === 'string' && inChoices(field.items, item));
    case 'boolean':
      return typeof value === 'boolean';
  }
}

function validateForm(schema, content) {
  if (!isObject(content)) throw new McpInputError('追问答案必须是 JSON 对象');
  for (const name of schema.required) {
    if (!Object.hasOwn(content, name)) throw new McpInputError(`缺少必填项「${name}」`);
  }
  for (const [name, value] of Object.entries(content)) {
    const field = Object.hasOwn(schema.properties, name) && schema.properties[name];
    if (!field || !validValue(field, value)) throw new McpInputError(`「${name}」不符合表单要求`);
  }
  return content;
}

async function elicit(params, { server, serverId, sessionId, hub, send, signal, completed, log, pluginProblem }) {
  const mode = params.mode ?? 'form';
  if (typeof params.message !== 'string') throw new RpcError(ERROR.INVALID_PARAMS, '追问缺少提示文字');
  const info = { server, ...(serverId && { serverId }), message: params.message, mode };
  let validate;
  if (mode === 'form') {
    Object.assign(info, normalizeForm(params.requestedSchema));
    validate = (content) => validateForm(info.schema, content);
  } else if (mode === 'url') {
    const url = typeof params.url === 'string' && URL.canParse(params.url) ? new URL(params.url) : null;
    if (!url || (url.protocol !== 'https:' && !(url.protocol === 'http:' && URL_LOCAL.has(url.hostname)))) {
      log('已拒绝追问网址：仅接受 HTTPS 或本机 HTTP');
      return { action: 'decline' };
    }
    Object.assign(info, { url: params.url, host: url.host });
  } else {
    throw new RpcError(ERROR.INVALID_PARAMS, '不支持这种追问方式');
  }
  const { decision, content } = await hub.elicit(info, { send, signal, completed, sessionId }, validate);
  if (pluginProblem?.()) return { action: 'cancel' };
  return { action: decision, ...(content === undefined ? {} : { content }) };
}

function samplingText(block) {
  if (block?.type === 'text' && typeof block.text === 'string') return block.text;
  if (block?.type === 'image') return '[图片]';
  if (block?.type === 'audio') return '[音频]';
  throw new RpcError(ERROR.INVALID_PARAMS, '采样消息的内容格式不对');
}

async function sample(params, { server, serverId, sessionId, hub, send, signal, route, complete, problem, log }) {
  if (Object.hasOwn(params, 'tools') || Object.hasOwn(params, 'toolChoice')) {
    throw new RpcError(ERROR.INVALID_PARAMS, '不支持带工具的采样');
  }
  const blocked = problem();
  if (blocked) throw new RpcError(ERROR.INVALID_REQUEST, blocked);
  if (!complete) throw new RpcError(ERROR.INTERNAL, '当前对话没有采样入口');
  const { messages, systemPrompt = '', maxTokens, temperature, stopSequences } = params;
  if (!Array.isArray(messages) || !messages.length || typeof systemPrompt !== 'string'
    || !Number.isSafeInteger(maxTokens) || maxTokens < 1) throw new RpcError(ERROR.INVALID_PARAMS, '采样参数不合法');
  const plain = messages.map((item) => {
    const { role, content } = item ?? {};
    if (role !== 'user' && role !== 'assistant') throw new RpcError(ERROR.INVALID_PARAMS, '采样消息的角色不合法');
    return { role, content: Array.isArray(content) ? content.map(samplingText).join('\n') : samplingText(content) };
  });
  log(`采样请求：${plain.length} 条消息，输入 ${systemPrompt.length + plain.reduce((sum, item) => sum + item.content.length, 0)} 字，最多 ${Math.min(maxTokens, 4096)} token`);
  const { decision } = await hub.sample({
    server, ...(serverId && { serverId }), systemPrompt, messages: plain, maxTokens, route: route === 'remote' ? '外部接口' : '本地模型'
  }, { send, signal, sessionId });
  if (decision !== 'once' || signal.aborted) throw new RpcError(-1, '用户拒绝或取消了采样');
  const changed = problem();
  if (changed) throw new RpcError(ERROR.INVALID_REQUEST, changed);
  let result;
  try {
    result = await complete({
      systemPrompt, messages: plain, maxTokens: Math.min(maxTokens, 4096),
      temperature: Number.isFinite(temperature) ? temperature : undefined,
      stopSequences: Array.isArray(stopSequences) && stopSequences.every((item) => typeof item === 'string') ? stopSequences : undefined,
      signal
    });
  } catch {
    if (signal.aborted) throw new RpcError(-1, '用户取消了采样');
    throw new RpcError(ERROR.INTERNAL, '模型采样失败');
  }
  if (signal.aborted) throw new RpcError(-1, '用户取消了采样');
  const lateProblem = problem();
  if (lateProblem) throw new RpcError(ERROR.INVALID_REQUEST, lateProblem);
  if (typeof result?.text !== 'string') throw new RpcError(ERROR.INTERNAL, '模型采样失败');
  log(`采样完成：输出 ${result.text.length} 字`);
  return { role: 'assistant', content: { type: 'text', text: result.text }, model: 'workbench', stopReason: result.stopReason };
}

export function serveInteraction(method, params, options) {
  if (!options.hub || !options.send) throw new RpcError(ERROR.INVALID_REQUEST, '当前没有能显示卡片的对话');
  const blocked = options.signal?.aborted ? '这次 MCP 交互已取消' : options.pluginProblem?.();
  if (blocked) throw new RpcError(ERROR.INVALID_REQUEST, blocked);
  if (method === 'elicitation/create') return elicit(params, options);
  return sample(params, options);
}
