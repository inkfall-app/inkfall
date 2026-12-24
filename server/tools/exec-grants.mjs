import { randomUUID } from 'node:crypto';
import { validId } from '../sessions/store.mjs';

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

/** 信任模式只对开启时的那个工作区生效（设计 15 乙）。 */
export function execTrustedActive(tools) {
  return Boolean(tools?.execCommand && tools.workspace && tools.execTrustedWorkspace === tools.workspace);
}

export function execGrantPolicy(config, route, localModel) {
  const { workspace, execFiles, execCommand, execLocal, execLocalGrants, execOnRemote, filesOnRemote } = config.tools;
  const trusted = execTrustedActive(config.tools);
  const target = route === 'remote'
    ? [config.remote?.model, config.remote?.host, config.remote?.baseUrl] : localModel;
  const { limits: _, ...execPolicy } = config.exec ?? {};
  return JSON.stringify([workspace, route, target, execFiles, execCommand, execOnRemote, filesOnRemote, canonical(execPolicy), trusted,
    route === 'direct' ? [execLocal === true, execLocalGrants === true] : null]);
}

export function fileGrantScope(paths, directories = []) {
  const parents = paths.map((path) => path.slice(0, Math.max(0, path.lastIndexOf('/'))));
  const values = [...new Set([...directories, ...parents])];
  return { kind: 'directory', values: values.filter((path) => !directories.some((other) =>
    other !== path && path.startsWith(`${other}/`))) };
}

/** 放手模式自定义时长范围（分钟） */
export const RELEASE_MIN_MINUTES = 5;
export const RELEASE_MAX_MINUTES = 1440;

/** 对话读过外部资料后仍按授权放行。和其他授权一起列出、撤销、失效。 */
export const OUTSIDE_SCOPE = Object.freeze({ kind: 'outside', values: Object.freeze(['*']) });

export class ExecGrants {
  #sessions = new Map();
  /**
   * 放手模式（设计 2026-12-18-放手模式）：会话 → { policy, until, trustOutside, paused }。
   * 只在内存里；策略变化、到期、清空会话、撤销执行权限都会结束。
   */
  #release = new Map();

  setRelease(session, policy, until) {
    this.#release.set(session, { policy, until, trustOutside: false, paused: null });
  }

  /** 生效中的放手状态；到期或策略不符时删除并返回 null */
  release(session, policy) {
    const state = this.#release.get(session);
    if (!state) return null;
    if (state.policy !== policy || (state.until !== null && Date.now() >= state.until)) {
      this.#release.delete(session);
      return null;
    }
    return state;
  }

  /** 用户选「本对话信任」：对话里有外部资料也不再暂停。放手没开时返回 false */
  trustOutside(session, policy) {
    const state = this.release(session, policy);
    if (!state) return false;
    state.trustOutside = true;
    state.paused = null;
    return true;
  }

  /** 记下因外部资料暂停（只给界面显示；是否暂停每次审批时按对话内容重新判断） */
  notePaused(session, sources) {
    const state = this.#release.get(session);
    if (state) state.paused = sources.length ? [...sources] : null;
  }

  clearRelease(session) {
    this.#release.delete(session);
  }

  bind(session, policy, execRemote, readOnly) {
    const current = this.#sessions.get(session);
    if (current?.policy === policy && current.execRemote === execRemote && current.readOnly === readOnly) return current;
    const binding = { session, policy, execRemote, readOnly, grants: new Map() };
    this.#sessions.set(session, binding);
    return binding;
  }

  matches(binding, { kind, values, packages = false, native = false }) {
    if (values.length === 0 || this.#sessions.get(binding.session) !== binding) return false;
    const grants = [...binding.grants.values()].filter((grant) =>
      grant.kind === kind && (kind !== 'program' || (grant.packages === packages && (grant.native ?? false) === native)));
    return values.every((value) => grants.some((grant) => grant.value === value ||
      (kind === 'directory' && (grant.value === '' || value.startsWith(`${grant.value}/`)))));
  }

  outsideTrusted(binding) {
    return this.matches(binding, OUTSIDE_SCOPE);
  }

  add(binding, { kind, values, packages = false, native = false }) {
    if (this.#sessions.get(binding.session) !== binding) return false;
    for (const value of values) {
      if ([...binding.grants.values()].some((grant) => grant.kind === kind && grant.value === value &&
          (kind !== 'program' || (grant.packages === packages && (grant.native ?? false) === native)))) continue;
      const id = `grant_${randomUUID()}`;
      binding.grants.set(id, { id, kind, value, ...(kind === 'program' && { packages, ...(native && { native }) }) });
    }
    return true;
  }

  list(session, policy) {
    const binding = this.#sessions.get(session);
    if (policy !== undefined && binding && binding.policy !== policy) {
      this.clear(session);
      return [];
    }
    return [...(binding?.grants.values() ?? [])];
  }

  delete(id) {
    for (const { grants } of this.#sessions.values()) {
      if (grants.delete(id)) return true;
    }
    return false;
  }

  clear(session, { remoteOnly = false } = {}) {
    if (session === undefined) {
      this.#sessions.clear();
      this.#release.clear();
    } else if (!remoteOnly || this.#sessions.get(session)?.execRemote) {
      this.#sessions.delete(session);
      this.#release.delete(session);
    }
  }
}

export function handleExecGrantsApi(method, pathname, query, grants, policy) {
  const match = /^\/api\/exec\/grants\/([^/]+)$/.exec(pathname);
  const headers = { 'cache-control': 'no-store' };
  if (pathname === '/api/exec/grants') {
    if (method !== 'GET') return { status: 405, headers: { ...headers, allow: 'GET' }, json: { error: '此接口仅支持 GET' } };
    const session = query.get('session');
    if (!validId(session)) return { status: 400, headers, json: { error: '需要提供有效的会话编号' } };
    return { status: 200, headers, json: { grants: grants.list(session, policy) } };
  }
  if (!match) return null;
  if (method !== 'DELETE') return { status: 405, headers: { ...headers, allow: 'DELETE' }, json: { error: '此接口仅支持 DELETE' } };
  if (!grants.delete(match[1])) return { status: 404, headers, json: { error: '没有这个会话授权' } };
  return { status: 204, headers };
}

/** 放手模式接口。body 由调用方解析好传入。 */
export function handleExecReleaseApi(method, pathname, query, body, grants, policy) {
  const headers = { 'cache-control': 'no-store' };
  const bad = (error) => ({ status: 400, headers, json: { error } });
  const state = (session) => {
    const current = grants.release(session, policy);
    return current
      ? { active: true, until: current.until, trustOutside: current.trustOutside, paused: current.paused }
      : { active: false, until: null, trustOutside: false, paused: null };
  };
  if (pathname === '/api/exec/release') {
    if (method === 'GET' || method === 'DELETE') {
      const session = query.get('session');
      if (!validId(session)) return bad('需要提供有效的会话编号');
      if (method === 'GET') return { status: 200, headers, json: state(session) };
      grants.clearRelease(session);
      return { status: 204, headers };
    }
    if (method === 'POST') {
      const { session, minutes } = body ?? {};
      if (!validId(session)) return bad('需要提供有效的会话编号');
      if (minutes !== null && !(Number.isInteger(minutes) && minutes >= RELEASE_MIN_MINUTES && minutes <= RELEASE_MAX_MINUTES)) {
        return bad(`时长要在 ${RELEASE_MIN_MINUTES}–${RELEASE_MAX_MINUTES} 分钟之间，或不限时`);
      }
      grants.setRelease(session, policy, minutes === null ? null : Date.now() + minutes * 60_000);
      return { status: 200, headers, json: state(session) };
    }
    return { status: 405, headers: { ...headers, allow: 'GET, POST, DELETE' }, json: { error: '不支持的请求方法' } };
  }
  if (pathname === '/api/exec/release/trust') {
    if (method !== 'POST') return { status: 405, headers: { ...headers, allow: 'POST' }, json: { error: '此接口仅支持 POST' } };
    const session = body?.session;
    if (!validId(session)) return bad('需要提供有效的会话编号');
    if (!grants.trustOutside(session, policy)) return { status: 409, headers, json: { error: '放手模式没有开启或已经结束' } };
    return { status: 200, headers, json: state(session) };
  }
  return null;
}
