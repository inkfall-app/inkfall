import { createHash, randomBytes } from 'node:crypto';
import { expiredWithoutRefresh, hasManualAuthorization, withoutTokens } from './oauth-files.mjs';
import { OAuthHttp } from './oauth-http.mjs';
import { McpLocalError } from './jsonrpc.mjs';

const STATE_MS = 10 * 60_000;
const REFRESH_EARLY_MS = 60_000;
const NO_CLIENT = '请在授权服务注册客户端，并在工作台填写客户端编号';
const MANUAL_AUTH = '已手动设置 Authorization 请求头，OAuth 登录已停用';

function oauthError(message) {
  return new McpLocalError(message, 'auth');
}

function scopeList(value) {
  const parts = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/ +/) : [];
  return [...new Set(parts.filter((item) => typeof item === 'string' && /^[\x21\x23-\x5b\x5d-\x7e]{1,256}$/.test(item)))].slice(0, 100);
}

function canonicalResource(url) {
  return url.origin + (url.pathname === '/' ? '' : url.pathname);
}

/** 逗号可能在引号内，也可能分隔不同的认证方式。只取 Bearer 的参数。 */
export function bearerChallenge(header) {
  const result = {};
  let scheme = '';
  for (const part of (header ?? '').match(/(?:[^",]+|"(?:[^"\\]|\\.)*")+/g) ?? []) {
    let text = part.trim();
    if (!/^\S+\s*=/.test(text)) {
      const match = /^(\S+)(?:\s+(.*))?$/.exec(text);
      if (!match) continue;
      scheme = match[1].toLowerCase();
      text = match[2] ?? '';
    }
    if (scheme !== 'bearer') continue;
    const match = /^(resource_metadata|scope|error)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s]+))$/i.exec(text);
    if (match) result[match[1].toLowerCase()] = match[2]?.replace(/\\(.)/g, '$1') ?? match[3];
  }
  return result;
}

function endpointAuth(metadata, client) {
  const methods = metadata.token_endpoint_auth_methods_supported ?? ['client_secret_basic'];
  if (!client.clientSecret) return 'none';
  for (const method of ['client_secret_basic', 'client_secret_post']) {
    if (Array.isArray(methods) && methods.includes(method)) return method;
  }
  throw oauthError('授权服务不支持客户端密钥的提交方式');
}

function formEncode(text) {
  return new URLSearchParams([['', text]]).toString().slice(1);
}

function plainSecret(value, max = 8192) {
  return typeof value === 'string' && value.length <= max && value.length > 0 && !/[\x00-\x1f\x7f]/.test(value);
}

export class McpOAuth {
  constructor(server, files, { now = Date.now, lookup } = {}) {
    this.id = server.id;
    this.alias = server.alias;
    this.url = new URL(server.url);
    this.resource = canonicalResource(this.url);
    this.manual = hasManualAuthorization(server);
    this.files = files;
    this.now = now;
    this.http = new OAuthHttp(server.url, { lookup });
    this.lifetime = new AbortController();
    this.pending = null;
    this.stateTimer = null;
    this.starting = null;
    this.refreshing = null;
    this.attempt = 0;
    this.challenge = null;
    this.problem = null;
    this.data = files.load(server.id);
    this.secrets = new Set();
    this.rememberSecrets(this.data);
  }

  rememberSecrets(data) {
    for (const secret of [data.access_token, data.refresh_token, data.clientSecret, data.registration?.clientSecret]) {
      if (secret) this.secrets.add(secret);
    }
    while (this.secrets.size > 32) this.secrets.delete(this.secrets.values().next().value);
  }

  redact(text) {
    for (const secret of [...this.secrets].sort((a, b) => b.length - a.length)) {
      if (!secret) continue;
      for (const value of new Set([secret, encodeURIComponent(secret), formEncode(secret)])) {
        text = text.replaceAll(value, '[已隐藏]');
      }
    }
    return text;
  }

  redactJson(value) {
    if (!this.secrets.size) return value;
    if (typeof value === 'string') return this.redact(value);
    if (Array.isArray(value)) return value.map((item) => this.redactJson(item));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [this.redact(key), this.redactJson(item)]));
    }
    return value;
  }

  save(data) {
    this.lifetime.signal.throwIfAborted();
    this.rememberSecrets(data);
    this.data = this.files.save(this.id, data) ?? data;
  }

  get token() {
    return this.data.binding?.resource === this.resource ? this.data.access_token : undefined;
  }

  get hasChallenge() {
    return Boolean(this.challenge);
  }

  status() {
    if (this.manual) return { auth: 'none', authError: MANUAL_AUTH };
    const { expires_at: expiresAt } = this.data;
    if (this.problem) {
      const scopes = scopeList(this.challenge?.scope).map((item) => this.redact(item));
      return { auth: this.problem.auth, authError: this.problem.message, ...(scopes.length && { authScopes: scopes }) };
    }
    if (this.token) return { auth: 'logged_in', ...(expiresAt != null && { expiresAt }) };
    return { auth: 'none' };
  }

  loginError() {
    return oauthError(`MCP 服务「${this.alias}」需要登录，请在设置 → MCP 里登录`);
  }

  needsLogin(message = '服务要求 OAuth 登录') {
    this.problem = { auth: 'needs_login', message };
  }

  dispose() {
    this.clearPending();
    this.lifetime.abort(oauthError('登录已取消'));
  }

  clearPending() {
    clearTimeout(this.stateTimer);
    this.pending = null;
  }

  logout(forgetClient) {
    this.attempt++;
    this.clearPending();
    const needsLogin = this.token || this.challenge || this.problem;
    this.save(forgetClient ? {} : withoutTokens(this.data));
    this.problem = null;
    if (needsLogin && !this.manual) this.needsLogin('已退出登录');
  }

  clearExpiredToken(now) {
    const saved = this.files.load(this.id);
    if (this.pending || this.starting || !expiredWithoutRefresh(saved, now) ||
        !expiredWithoutRefresh(this.data, now) || saved.access_token !== this.data.access_token) return false;
    this.save(withoutTokens(saved));
    this.needsLogin();
    return true;
  }

  async discover() {
    const { origin, pathname } = this.url;
    const root = origin + '/.well-known/oauth-protected-resource';
    const headerUrl = this.challenge?.resource_metadata;
    const binding = this.data.binding;
    const metadata = headerUrl ? [[headerUrl, this.resource]]
      : binding?.metadataUrl ? [[binding.metadataUrl, binding.metadataResource ?? this.resource]]
        : [[root + (pathname === '/' ? '' : pathname), this.resource], ...(pathname === '/' ? [] : [[root, origin]])];
    const { signal } = this.lifetime;
    let prm, metadataUrl, metadataResource;
    for (const [candidate, expected] of metadata) {
      prm = await this.http.json(candidate, signal, { allowMissing: true });
      if (!prm) continue;
      const resource = typeof prm.resource === 'string' ? URL.parse(prm.resource) : null;
      if (!resource || resource.username || resource.password || resource.hash || resource.search || canonicalResource(resource) !== expected) {
        throw oauthError('受保护资源元数据的 resource 和 MCP 服务地址不符');
      }
      metadataUrl = new URL(candidate).href;
      metadataResource = expected;
      break;
    }
    const issuer = Array.isArray(prm?.authorization_servers) ? prm.authorization_servers[0] : null;
    if (!issuer) throw oauthError('找不到受保护资源的授权服务');
    const issuerUrl = await this.http.validate(issuer, signal);
    if (issuerUrl.href.includes('?')) throw oauthError('授权服务的发行者地址不能含查询参数');
    const path = issuerUrl.pathname.replace(/\/$/, '');
    const base = issuerUrl.origin;
    let as;
    for (const candidate of [
      `${base}/.well-known/oauth-authorization-server${path}`,
      `${base}/.well-known/openid-configuration${path}`,
      ...(path ? [`${base}${path}/.well-known/openid-configuration`] : [])
    ]) {
      as = await this.http.json(candidate, signal, { allowMissing: true });
      if (as) break;
    }
    if (!as) throw oauthError('找不到授权服务的元数据');
    if (as.issuer !== issuer) throw oauthError('授权服务元数据的 issuer 与发现的发行者不符');
    if (!Array.isArray(as.code_challenge_methods_supported) || !as.code_challenge_methods_supported.includes('S256')) {
      throw oauthError('授权服务没有声明支持 PKCE S256');
    }
    const authorization = await this.http.validate(as.authorization_endpoint, signal);
    const token = await this.http.validate(as.token_endpoint, signal);
    return { as, authorization, tokenEndpoint: token.href, metadataUrl, metadataResource, scopes: scopeList(prm.scopes_supported) };
  }

  async register(as, redirectUri) {
    const data = await this.http.json(as.registration_endpoint, this.lifetime.signal, {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Model Workbench', token_endpoint_auth_method: 'none', redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'], response_types: ['code']
      })
    });
    if (!plainSecret(data.client_id, 4096) || (data.client_secret !== undefined && !plainSecret(data.client_secret))) {
      throw oauthError('授权服务没有返回有效的客户端注册信息');
    }
    if ((data.redirect_uris && (!Array.isArray(data.redirect_uris) || !data.redirect_uris.includes(redirectUri)))
      || (data.token_endpoint_auth_method && data.token_endpoint_auth_method !== 'none')) {
      throw oauthError('授权服务没有按要求注册回调地址或客户端认证方式');
    }
    return { clientId: data.client_id, ...(data.client_secret && { clientSecret: data.client_secret }), issuer: as.issuer, redirectUri };
  }

  async start(redirectUri) {
    this.lifetime.signal.throwIfAborted();
    if (this.manual) throw oauthError(MANUAL_AUTH);
    if (this.starting) return this.starting;
    const attempt = ++this.attempt;
    this.clearPending();
    const previousProblem = this.problem;
    this.starting = this.prepare(redirectUri, attempt);
    try {
      return await this.starting;
    } catch (error) {
      if (attempt === this.attempt && !this.lifetime.signal.aborted
        && (this.problem === previousProblem || this.problem?.auth !== 'needs_client')) {
        this.needsLogin(error.message);
      }
      throw error;
    } finally {
      this.starting = null;
    }
  }

  async prepare(redirectUri, attempt) {
    const { as, authorization, tokenEndpoint, metadataUrl, metadataResource, scopes } = await this.discover();
    this.checkAttempt(attempt);
    const { binding, clientId, clientSecret, registration } = this.data;
    if (binding && binding.issuer !== as.issuer) this.save(withoutTokens(this.data));
    if (clientId && binding && binding.issuer !== as.issuer) {
      this.problem = { auth: 'needs_client', message: '授权服务的发行者已变更，请清除旧客户端并填写新客户端编号' };
      throw oauthError(this.problem.message);
    }
    let client = clientId ? { clientId, clientSecret } : registration;
    if (!clientId && (client?.issuer !== as.issuer || client?.redirectUri !== redirectUri)) {
      if (!as.registration_endpoint) {
        this.problem = { auth: 'needs_client', message: NO_CLIENT };
        throw oauthError(NO_CLIENT);
      }
      client = await this.register(as, redirectUri);
    }
    this.checkAttempt(attempt);
    let data = this.data;
    if (binding && (binding.issuer !== as.issuer || binding.tokenEndpoint !== tokenEndpoint || (!clientId && client !== registration))) {
      data = withoutTokens(data);
    }
    const authMethod = clientId ? endpointAuth(as, client) : 'none';
    const nextBinding = { issuer: as.issuer, tokenEndpoint, resource: this.resource, metadataUrl, metadataResource, authMethod };
    this.save({ ...data, ...(!clientId && { registration: client }), binding: nextBinding });
    const challengeScopes = scopeList(this.challenge?.scope);
    const suggested = this.data.scopes?.length ? this.data.scopes : scopes;
    const primary = challengeScopes.length ? challengeScopes : suggested;
    const scope = scopeList([...primary, ...scopeList(data.requestedScope), ...scopeList(data.scope)]).join(' ');
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    this.pending = {
      state, attempt, verifier, redirectUri, client, binding: nextBinding, scope,
      issRequired: as.authorization_response_iss_parameter_supported === true, expires: this.now() + STATE_MS
    };
    this.stateTimer = setTimeout(() => this.clearPending(), STATE_MS);
    this.stateTimer.unref?.();
    this.needsLogin();
    for (const [key, value] of Object.entries({
      response_type: 'code', client_id: client.clientId, redirect_uri: redirectUri, code_challenge: challenge,
      code_challenge_method: 'S256', state, scope, resource: this.resource
    })) {
      if (value) authorization.searchParams.set(key, value);
      else authorization.searchParams.delete(key);
    }
    if ([...authorization.searchParams].some(([key, value]) => /^(client_secret|access_token|refresh_token)$/i.test(key) || this.secrets.has(value))) {
      this.clearPending();
      throw oauthError('授权地址含有客户端凭据');
    }
    return { authorizationUrl: authorization.href };
  }

  checkAttempt(attempt) {
    this.lifetime.signal.throwIfAborted();
    if (attempt !== this.attempt) throw oauthError('这次登录已取消');
  }

  async finish(params) {
    const pending = this.pending;
    this.clearPending();
    if (!pending || pending.expires <= this.now()) throw oauthError('登录请求无效或已过期，请重新登录');
    const { attempt, binding, client, verifier, redirectUri, scope, issRequired } = pending;
    this.checkAttempt(attempt);
    const iss = params.get('iss');
    if (['iss', 'code', 'error'].some((key) => params.getAll(key).length > 1)) throw oauthError('登录回调参数重复');
    if ((iss !== null && iss !== binding.issuer) || (iss === null && issRequired)) {
      throw oauthError('登录回调的发行者与授权服务不符');
    }
    if (params.has('error')) throw oauthError(`授权服务拒绝登录：${this.redact(params.get('error')).slice(0, 200)}`);
    const code = params.get('code');
    if (!plainSecret(code)) throw oauthError('登录回调缺少有效的授权码');
    const tokens = await this.exchange(binding, client, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri });
    this.checkAttempt(attempt);
    this.save({ ...withoutTokens(this.data), ...tokens, scope: tokens.scope ?? scope, requestedScope: scope, binding });
    this.challenge = null;
    this.problem = null;
  }

  async exchange(binding, client, params) {
    const headers = { 'content-type': 'application/x-www-form-urlencoded' };
    const body = new URLSearchParams({ ...params, resource: binding.resource });
    if (binding.authMethod === 'client_secret_basic') {
      headers.authorization = `Basic ${Buffer.from(`${formEncode(client.clientId)}:${formEncode(client.clientSecret)}`).toString('base64')}`;
    } else {
      body.set('client_id', client.clientId);
      if (binding.authMethod === 'client_secret_post') body.set('client_secret', client.clientSecret);
    }
    const result = await this.http.json(binding.tokenEndpoint, this.lifetime.signal, { headers, body: body.toString() });
    if (typeof result.access_token !== 'string' || result.access_token.length > 8192 || !/^[A-Za-z0-9._~+/-]+=*$/.test(result.access_token)
      || typeof result.token_type !== 'string' || result.token_type.toLowerCase() !== 'bearer') {
      throw oauthError('授权服务没有返回有效的 Bearer 令牌');
    }
    const seconds = result.expires_in;
    const expires = typeof seconds === 'number' && seconds >= 0 ? this.now() + seconds * 1000 : null;
    return {
      access_token: result.access_token, token_type: 'Bearer',
      ...(plainSecret(result.refresh_token) && { refresh_token: result.refresh_token }),
      ...(Number.isSafeInteger(expires) && { expires_at: expires }),
      ...(typeof result.scope === 'string' && { scope: scopeList(result.scope).join(' ') })
    };
  }

  async refresh(token) {
    if (token !== this.token) return this.token;
    if (!this.refreshing) {
      const snapshot = this.data;
      this.refreshing = this.refreshTokens(snapshot).finally(() => { this.refreshing = null; });
    }
    return this.refreshing;
  }

  async refreshTokens(snapshot) {
    const { binding, clientId, clientSecret, registration, refresh_token: token, scope, requestedScope } = snapshot;
    try {
      if (!token || !binding) throw oauthError('没有可用的刷新令牌');
      const result = await this.exchange(binding, clientId ? { clientId, clientSecret } : registration,
        { grant_type: 'refresh_token', refresh_token: token });
      if (this.data !== snapshot) return this.token;
      this.save({ ...withoutTokens(snapshot), refresh_token: token, scope, requestedScope, ...result });
      return this.token;
    } catch (error) {
      if (this.data !== snapshot) return this.token;
      this.save({ ...withoutTokens(snapshot), ...(scope && { scope }), ...(requestedScope && { requestedScope }) });
      this.needsLogin('登录过期或刷新失败，请重新登录');
      throw this.loginError();
    }
  }

  /** 所有 MCP HTTP 请求共用，包括 SSE 的 GET、POST 与通知。 */
  async fetch(fetchImpl, url, options, { closing = false } = {}) {
    if (new URL(url).origin !== this.url.origin) throw oauthError('MCP 请求地址不在同一个站点');
    const lifetime = this.lifetime.signal;
    const signal = options.signal ? AbortSignal.any([options.signal, lifetime]) : lifetime;
    const send = (token) => {
      signal.throwIfAborted();
      return fetchImpl(url, {
        ...options, signal, redirect: 'error',
        headers: token ? { ...options.headers, authorization: `Bearer ${token}` } : options.headers
      });
    };
    const abandon = (response) => response.body?.cancel().catch(() => {});
    let token = this.manual ? undefined : this.token;
    if (closing) return token || this.manual || !this.problem ? send(token) : new Response(null, { status: 401 });
    const expires = this.data.expires_at;
    if (token && expires != null && expires <= this.now() + REFRESH_EARLY_MS
      && (this.data.refresh_token || expires <= this.now())) {
      token = await this.refresh(token);
    }
    let response = await send(token);
    let challenge = bearerChallenge(response.headers.get('www-authenticate'));
    if (response.status === 401 && token && !this.manual && challenge.error !== 'insufficient_scope') {
      await abandon(response);
      this.challenge = { ...this.challenge, ...challenge };
      // 发现地址变化时先重新授权，旧发行者的刷新凭据只用于原令牌端点。
      if (!challenge.resource_metadata || challenge.resource_metadata === this.data.binding?.metadataUrl) {
        token = await this.refresh(token);
        response = await send(token);
        challenge = bearerChallenge(response.headers.get('www-authenticate'));
      }
    }
    const stepUp = [401, 403].includes(response.status) && challenge.error === 'insufficient_scope';
    if (response.status !== 401 && !stepUp) return response;
    await abandon(response);
    if (this.manual) throw oauthError('手动设置的 Authorization 请求头被服务拒绝，请检查设置');
    signal.throwIfAborted();
    this.challenge = { ...this.challenge, ...challenge };
    if (response.status === 401 && !stepUp && token && token === this.token) {
      const { scope, requestedScope } = this.data;
      this.save({ ...withoutTokens(this.data), ...(scope && { scope }), ...(requestedScope && { requestedScope }) });
    }
    if (stepUp) this.needsLogin('服务要求增加登录权限');
    else if (!this.problem || (token && this.problem.auth !== 'needs_client')) this.needsLogin();
    throw this.loginError();
  }
}
