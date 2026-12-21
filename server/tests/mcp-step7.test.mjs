import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { OAUTH_CALLBACK, rejectForeignRequest } from '../guard.mjs';
import { ApprovalHub } from '../mcp/approvals.mjs';
import { McpManager } from '../mcp/manager.mjs';
import { OAuthHttp } from '../mcp/oauth-http.mjs';
import { bearerChallenge } from '../mcp/oauth.mjs';
import { handleMcpApi } from '../mcp/routes.mjs';
import { McpInputError, McpStore } from '../mcp/store.mjs';
import { toWorkbenchTools } from '../mcp/tools.mjs';
import {
  json, localServer, oauthProvider, protectedMcp, readBody, REFRESH, SECRET, sseMcp, TOKEN
} from './fixtures/mcp-fake-step7.mjs';

const AUTH_URL = '/api/mcp/servers';

async function workbench(t, options = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'wb-mcp-step7-'));
  const db = new DatabaseSync(':memory:');
  const store = new McpStore(db, { dataDir });
  const manager = new McpManager(store, { idleMs: 0, ...options });
  const approvals = new ApprovalHub();
  t.after(async () => {
    await manager.dispose();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const base = await localServer(t, async (req, res) => {
    const rawPath = req.url.split('?')[0];
    const denied = rejectForeignRequest(req.headers, { method: req.method, path: rawPath });
    if (denied) return json(res, { error: denied }, 403);
    const text = await readBody(req);
    try {
      const result = await handleMcpApi(req, rawPath, text ? JSON.parse(text) : null, { manager, approvals });
      if (!result) return res.writeHead(404).end();
      if (result.html !== undefined) return res.writeHead(result.status, result.headers).end(result.html);
      return res.writeHead(result.status, { ...result.headers, 'content-type': 'application/json' }).end(JSON.stringify(result.json));
    } catch (error) {
      if (!(error instanceof McpInputError)) throw error;
      return json(res, { error: error.message }, error.statusCode);
    }
  });
  const api = (path, method = 'GET', body, headers) => fetch(base + path, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body) }), headers
  });
  const add = async (url, options = {}) => {
    const res = await api(AUTH_URL, 'POST', { alias: 'demo', transport: 'http', url, ...options });
    assert.equal(res.status, 201);
    return (await res.json()).server;
  };
  const start = async ({ id }) => {
    const result = await api(`${AUTH_URL}/${id}/oauth/start`, 'POST');
    const body = await result.json();
    if (!result.ok) return { ...body, status: result.status };
    assert.equal(result.headers.get('cache-control'), 'no-store');
    return new URL(body.authorizationUrl);
  };
  const callback = (query, options = {}) => api(`${OAUTH_CALLBACK}?${new URLSearchParams(query)}`,
    options.method ?? 'GET', undefined, options.headers);
  return { db, store, manager, approvals, base, api, add, start, callback, tokenFile: (id) => store.oauthFiles.file(id) };
}

const login = async (app, url, params = {}) => {
  const res = await app.callback({ state: url.searchParams.get('state'), code: 'example-code', ...params }, {
    headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' }
  });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /登录成功，可以关闭这个页面/);
  return res.headers;
};

const scopes = (url) => new Set(url.searchParams.get('scope')?.split(' ') ?? []);

test('OAuth 按头发现，动态注册、PKCE、权限升级、密钥隔离和退出登录', async (t) => {
  const provider = await oauthProvider(t, { granted: 'tools:read', issRequired: true });
  const settings = { prm: 'header', scope: 'tools:read tools:extra', reflect: true };
  const mcp = await protectedMcp(t, provider, settings);
  const app = await workbench(t);
  const server = await app.add(mcp.url);
  assert.equal(server.status.state, 'needs_login');
  assert.equal(server.status.auth, 'needs_login');
  assert.deepEqual(server.status.authScopes, ['tools:read', 'tools:extra']);
  await assert.rejects(app.manager.callTool(server.id, 'echo', {}), {
    message: 'MCP 服务「demo」需要登录，请在设置 → MCP 里登录'
  });
  const url = await app.start(server);
  const redirect = app.base + OAUTH_CALLBACK;
  assert.equal(url.origin + url.pathname, provider.base + '/authorize');
  assert.equal(url.searchParams.get('tenant'), 'demo');
  for (const [key, value] of Object.entries({
    response_type: 'code', client_id: 'registered-client', redirect_uri: redirect,
    scope: 'tools:read tools:extra', code_challenge_method: 'S256', resource: mcp.url
  })) assert.equal(url.searchParams.get(key), value);
  assert.equal(Buffer.from(url.searchParams.get('state'), 'base64url').length, 32);
  const registration = provider.requests.find(({ path }) => path === '/register');
  assert.deepEqual(JSON.parse(registration.raw), {
    client_name: 'Model Workbench', token_endpoint_auth_method: 'none', redirect_uris: [redirect],
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code']
  });
  const headers = await login(app, url, { iss: provider.issuer });
  assert.match(headers.get('content-security-policy'), /default-src 'none'; frame-ancestors 'none'/);
  assert.equal(headers.get('referrer-policy'), 'no-referrer');
  assert.equal(headers.get('cache-control'), 'no-store');
  const tokenRequest = provider.requests.find(({ path }) => path === '/token');
  const form = new URLSearchParams(tokenRequest.raw);
  assert.equal(form.get('grant_type'), 'authorization_code');
  assert.equal(form.get('resource'), mcp.url);
  assert.equal(form.get('redirect_uri'), redirect);
  assert.equal(form.get('client_id'), 'registered-client');
  assert.equal(createHash('sha256').update(form.get('code_verifier')).digest('base64url'), url.searchParams.get('code_challenge'));
  assert.equal(tokenRequest.auth, undefined);
  assert.ok(mcp.requests.some(({ path, auth }) => path === '/tenant/mcp' && auth === `Bearer ${TOKEN}.1`));
  assert.ok(mcp.requests.filter(({ path }) => path === '/metadata').every(({ auth }) => !auth));
  const [listed] = (await (await app.api('/api/mcp')).json()).servers;
  assert.equal(listed.status.auth, 'logged_in');
  assert.equal(listed.status.transport, 'streamable-http');
  assert.ok(Number.isSafeInteger(listed.status.expiresAt));
  assert.deepEqual(listed.oauth, { clientId: 'registered-client', hasClientSecret: false, scopes: [] });
  assert.match(listed.tools[0].description, /已隐藏/);
  const file = app.tokenFile(server.id);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(saved.access_token, `${TOKEN}.1`);
  assert.equal(saved.refresh_token, REFRESH);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  for (const source of [
    listed, app.manager.logs(server.id), app.db.prepare('SELECT * FROM mcp_servers').all(),
    app.db.prepare('SELECT * FROM mcp_tools').all()
  ]) assert.doesNotMatch(JSON.stringify(source), /synthetic\.(access|refresh)\.token/);

  settings.stepUp = 'tools:write';
  app.store.updateTool(server.id, 'echo', { state: 'enabled', approval: 'always' });
  const [tool] = toWorkbenchTools(app.manager.toolsFor('direct').usable, app.manager);
  await assert.rejects(tool.run({ text: '你好' }, {}), { message: 'MCP 服务「demo」需要登录，请在设置 → MCP 里登录' });
  assert.equal(app.manager.status(server.id).auth, 'needs_login');
  assert.deepEqual(app.manager.status(server.id).authScopes, ['tools:write']);
  const stepUp = await app.start(server);
  assert.ok(stepUp instanceof URL, JSON.stringify(stepUp));
  assert.deepEqual(scopes(stepUp), new Set(['tools:read', 'tools:extra', 'tools:write']));
  assert.equal(provider.requests.filter(({ path }) => path === '/register').length, 1);
  delete settings.stepUp;
  await login(app, stepUp, { iss: provider.issuer });
  const logout = await app.api(`${AUTH_URL}/${server.id}/oauth/logout`, 'POST');
  assert.equal(logout.status, 200);
  assert.equal((await logout.json()).server.status.auth, 'needs_login');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).registration.clientId, 'registered-client');
  assert.doesNotMatch(readFileSync(file, 'utf8'), /synthetic\.(access|refresh)\.token/);
  await app.api(`${AUTH_URL}/${server.id}/oauth/logout`, 'POST', { forgetClient: true });
  assert.equal(existsSync(file), false);
  await login(app, await app.start(server), { iss: provider.issuer });
  assert.equal((await app.api(`${AUTH_URL}/${server.id}`, 'DELETE')).status, 200);
  assert.equal(existsSync(file), false);
});

for (const [name, as, mcpOptions, visited] of [
  ['租户路径插入 OIDC', { discovery: '/.well-known/openid-configuration/tenant' }, {},
    ['/.well-known/oauth-authorization-server/tenant', '/.well-known/openid-configuration/tenant']],
  ['租户路径追加 OIDC', { discovery: '/tenant/.well-known/openid-configuration' }, { prm: 'root' },
    ['/.well-known/oauth-authorization-server/tenant', '/.well-known/openid-configuration/tenant', '/tenant/.well-known/openid-configuration']],
  ['根路径 OIDC', { issuerPath: '', discovery: '/.well-known/openid-configuration' }, {},
    ['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration']]
]) {
  test(`OAuth well-known 顺序：${name}`, async (t) => {
    const provider = await oauthProvider(t, { ...as, dcr: false });
    const mcp = await protectedMcp(t, provider, mcpOptions);
    const app = await workbench(t);
    const server = await app.add(mcp.url, { oauth: { clientId: 'public-client' } });
    const url = await app.start(server);
    assert.equal(url.searchParams.get('client_id'), 'public-client');
    assert.equal(url.searchParams.get('scope'), 'tools:read');
    assert.deepEqual(provider.requests.map(({ path }) => path), visited);
    assert.deepEqual(mcp.requests.filter(({ path }) => path.includes('well-known')).map(({ path }) => path),
      mcpOptions.prm === 'root' ? ['/.well-known/oauth-protected-resource/tenant/mcp', mcp.location] : [mcp.location]);
    await login(app, url);
  });
}

for (const [method, expected] of [
  ['client_secret_basic', (request) => {
    assert.equal(request.auth, `Basic ${Buffer.from(`manual-client:${SECRET}`).toString('base64')}`);
    assert.equal(new URLSearchParams(request.raw).has('client_secret'), false);
  }],
  ['client_secret_post', (request) => {
    assert.equal(request.auth, undefined);
    assert.equal(new URLSearchParams(request.raw).get('client_id'), 'manual-client');
    assert.equal(new URLSearchParams(request.raw).get('client_secret'), SECRET);
  }]
]) {
  test(`OAuth 手填客户端和密钥：${method}`, async (t) => {
    const provider = await oauthProvider(t, { methods: [method] });
    const mcp = await protectedMcp(t, provider, { prmScopes: [] });
    const app = await workbench(t);
    const server = await app.add(mcp.url, { oauth: { clientId: 'manual-client', clientSecret: SECRET, scopes: ['custom'] } });
    const url = await app.start(server);
    assert.equal(url.searchParams.get('scope'), 'custom');
    await login(app, url);
    expected(provider.requests.find(({ path }) => path === '/token'));
    assert.ok(provider.requests.every(({ path }) => path !== '/register'));
    const [listed] = (await (await app.api('/api/mcp')).json()).servers;
    assert.deepEqual(listed.oauth, { clientId: 'manual-client', hasClientSecret: true, scopes: ['custom'] });
    for (const source of [listed, app.db.prepare('SELECT * FROM mcp_servers').all(), app.manager.logs(server.id)]) {
      assert.doesNotMatch(JSON.stringify(source), new RegExp(SECRET));
    }
    assert.equal(JSON.parse(readFileSync(app.tokenFile(server.id), 'utf8')).clientSecret, SECRET);
  });
}

for (const [providerOptions, mcpOptions, reason, status] of [
  [{ dcr: false }, {}, /注册客户端/, 409],
  [{ wrongIssuer: true }, {}, /issuer/, 502],
  [{ pkce: ['plain'] }, {}, /S256/, 502],
  [{}, { resource: 'http://127.0.0.1/other' }, /resource/, 502],
  [{}, { prmResponse: (res) => res.end(' '.repeat(1024 * 1024 + 1)) }, /超过 1 MB/, 502]
]) {
  test(`OAuth 发现失败：${reason.source}`, async (t) => {
    const provider = await oauthProvider(t, providerOptions);
    const mcp = await protectedMcp(t, provider, mcpOptions);
    const app = await workbench(t);
    const server = await app.add(mcp.url);
    const reply = await app.start(server);
    assert.equal(reply.status, status);
    assert.match(reply.error, reason);
    assert.equal(app.manager.status(server.id).auth, status === 409 ? 'needs_client' : 'needs_login');
    assert.equal(existsSync(app.tokenFile(server.id)), false);
    assert.ok(provider.requests.every(({ path }) => path !== '/token' && path !== '/register'));
  });
}

test('OAuth 回调仅放行指定 GET，拒绝未知、过期、重复 state，校验 iss，转义授权错误', async (t) => {
  const provider = await oauthProvider(t, { issRequired: true });
  const mcp = await protectedMcp(t, provider, { prmScopes: [] });
  let now = Date.now();
  const app = await workbench(t, { oauthOptions: { now: () => now } });
  const server = await app.add(mcp.url);
  const query = async () => ({ state: (await app.start(server)).searchParams.get('state') });
  const opts = { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' } };
  const consumed = await query();
  const escaped = await app.callback({ ...consumed, iss: provider.issuer, error: '<script>&"\'' }, opts);
  assert.equal(escaped.status, 400);
  const page = await escaped.text();
  assert.match(page, /&lt;script&gt;&amp;&quot;&#39;/);
  assert.doesNotMatch(page, /<script>/);
  for (const params of [consumed, { state: 'unknown' }]) {
    assert.match(await (await app.callback(params, opts)).text(), /无效或已过期/);
  }
  const expired = await query();
  now += 600_000;
  assert.match(await (await app.callback(expired, opts)).text(), /无效或已过期/);
  const mismatched = await app.callback({ ...await query(), iss: provider.issuer + '/', error: 'do-not-show' }, opts);
  const mismatchPage = await mismatched.text();
  assert.match(mismatchPage, /发行者/);
  assert.doesNotMatch(mismatchPage, /do-not-show/);
  assert.match(await (await app.callback({ ...await query(), code: 'example-code' }, opts)).text(), /发行者/);
  assert.equal((await app.callback({ state: 'unknown' }, { ...opts, method: 'POST' })).status, 403);
  assert.equal((await app.callback({ state: 'unknown' }, { method: 'POST' })).status, 405);
  assert.equal((await app.callback({ state: 'unknown' }, { ...opts, method: 'HEAD' })).status, 403);
  assert.equal((await app.api('/api/mcp', 'GET', undefined, opts.headers)).status, 403);
  assert.match(rejectForeignRequest({ ...opts.headers, host: 'example.org' }, { method: 'GET', path: OAUTH_CALLBACK }), /本机地址/);
  assert.ok(provider.requests.every(({ path }) => path !== '/token'));
  const url = await app.start(server);
  assert.equal(url.searchParams.has('scope'), false);
  await login(app, url, { iss: provider.issuer });
  assert.equal((await app.callback({ state: url.searchParams.get('state'), iss: provider.issuer, code: 'example-code' }, opts)).status, 400);
  assert.equal(provider.requests.filter(({ path }) => path === '/token').length, 1);
});

test('OAuth 提前刷新、同一令牌并发 401 只刷新一次、失败撤凭据', async (t) => {
  const as = { expiresIn: 180 };
  const serverOptions = { prm: 'header' };
  const provider = await oauthProvider(t, as);
  const mcp = await protectedMcp(t, provider, serverOptions);
  let now = Date.now();
  const app = await workbench(t, { oauthOptions: { now: () => now } });
  const server = await app.add(mcp.url);
  await login(app, await app.start(server));
  const call = () => app.manager.callTool(server.id, 'echo', { text: '回声' });
  now += 120_000;
  assert.equal((await call()).content[0].text, '回声');
  assert.equal(mcp.requests.at(-1).auth, `Bearer ${TOKEN}.2`);
  serverOptions.rejectAccess = `Bearer ${TOKEN}.2`;
  await Promise.all([call(), call()]);
  assert.equal(mcp.requests.at(-1).auth, `Bearer ${TOKEN}.3`);
  const refreshRequests = () => provider.requests.filter(({ path, raw }) =>
    path === '/token' && new URLSearchParams(raw).get('grant_type') === 'refresh_token');
  assert.equal(refreshRequests().length, 2);
  for (const request of refreshRequests()) {
    const body = new URLSearchParams(request.raw);
    assert.equal(request.auth, undefined);
    assert.equal(body.get('resource'), mcp.url);
    assert.equal(body.get('refresh_token'), REFRESH);
  }
  as.refreshFail = true;
  serverOptions.rejectAccess = `Bearer ${TOKEN}.3`;
  await assert.rejects(call(), /需要登录/);
  assert.equal(app.manager.status(server.id).auth, 'needs_login');
  assert.match(app.manager.status(server.id).authError, /刷新失败/);
  const saved = JSON.parse(readFileSync(app.tokenFile(server.id), 'utf8'));
  assert.equal(saved.access_token, undefined);
  assert.equal(saved.refresh_token, undefined);
  assert.equal(saved.registration.clientId, 'registered-client');
  assert.doesNotMatch(JSON.stringify(app.manager.logs(server.id)), /synthetic\.(access|refresh)\.token/);
});

test('OAuth 发现地址防内网解析，授权和 MCP 请求均不跟跳转', async (t) => {
  let hits = 0;
  const sink = await localServer(t, (_, res) => { hits++; res.end(); });
  const network = new OAuthHttp('https://remote.example/mcp', {
    lookup: async () => [{ address: '1.1.1.1', family: 4 }, { address: '192.168.1.1', family: 4 }]
  });
  const signal = new AbortController().signal;
  await assert.rejects(network.json('https://metadata.example/x', signal), /不允许访问/);
  await assert.rejects(network.json('https://[::1]/x', signal), /内网/);
  await assert.rejects(network.json(sink, signal), /HTTPS/);
  const as = { tokenRedirect: sink };
  const provider = await oauthProvider(t, as);
  const options = { prm: 'header', redirectMcp: sink };
  const mcp = await protectedMcp(t, provider, options);
  const app = await workbench(t);
  const server = await app.add(mcp.url);
  let url = await app.start(server);
  const failure = await app.callback({ state: url.searchParams.get('state'), code: 'example-code' });
  assert.equal(failure.status, 400);
  assert.match(await failure.text(), /HTTP 302/);
  delete as.tokenRedirect;
  url = await app.start(server);
  await login(app, url);
  await assert.rejects(app.manager.callTool(server.id, 'echo', {}), /连不上/);
  assert.equal(hits, 0);
});

test('OAuth 手动 Authorization 覆盖，改服务地址撤销未完成的登录和原客户端', async (t) => {
  const provider = await oauthProvider(t);
  const mcp = await protectedMcp(t, provider, { manual: true });
  const app = await workbench(t);
  const server = await app.add(mcp.url, { headers: { Authorization: 'Basic synthetic-manual' }, oauth: { clientId: 'old-client' } });
  assert.equal(server.status.auth, 'none');
  assert.match(server.status.authError, /手动设置/);
  assert.equal((await app.start(server)).status, 400);
  assert.equal(provider.requests.length, 0);
  assert.equal(mcp.requests[0].auth, 'Basic synthetic-manual');
  const path = `${AUTH_URL}/${server.id}`;
  await app.api(path, 'PATCH', { headers: { Authorization: null } });
  const url = await app.start(server);
  assert.equal(url.searchParams.get('client_id'), 'old-client');
  await app.api(path, 'PATCH', { url: mcp.url + '/new' });
  assert.equal(existsSync(app.tokenFile(server.id)), false);
  assert.equal((await app.callback({ state: url.searchParams.get('state'), code: 'example-code' })).status, 400);
  assert.ok(provider.requests.every(({ path }) => path !== '/token'));
});

test('WWW-Authenticate 只解析 Bearer，兼容引号、逗号和大小写', () => {
  assert.deepEqual(bearerChallenge('Basic realm="foo,Bearer bar", bEaReR scope = "a b", resource_metadata="https://example.com/a,b", error=insufficient_scope, Digest realm="demo"'), {
    scope: 'a b', resource_metadata: 'https://example.com/a,b', error: 'insufficient_scope'
  });
});

async function until(condition, ms = 3500) {
  const end = performance.now() + ms;
  while (!condition()) {
    if (performance.now() > end) assert.fail('等候测试事件超时');
    await delay(15);
  }
}

test('HTTP+SSE 探测、相对地址、资源、追问、进度、取消、重连与传输记忆', async (t) => {
  const mcp = await sseMcp(t);
  const app = await workbench(t, { idleMs: 2000 });
  const server = await app.add(mcp.url);
  assert.equal(server.status.transport, 'sse');
  assert.equal(server.status.era, 'legacy');
  assert.equal(server.status.protocolVersion, '2024-11-05');
  assert.deepEqual(mcp.requests.slice(0, 4).map(({ method, path, message }) => [method, path, message.method]), [
    ['POST', '/sse', 'server/discover'], ['POST', '/sse', 'initialize'], ['GET', '/sse', undefined], ['POST', '/message', 'initialize']
  ]);
  assert.equal(mcp.requests[2].accept, 'text/event-stream');
  assert.equal(server.tools[0].name, 'echo');
  const progress = [];
  const result = await app.manager.callTool(server.id, 'echo', { text: '你好' }, { onProgress: (event) => progress.push(event) });
  assert.equal(result.content[0].text, '你好');
  assert.deepEqual(progress, [{ progress: 1, total: 1 }]);
  assert.equal((await app.manager.readResource(server.id, 'demo://example')).contents[0].text, '示例资源');
  assert.equal((await app.manager.listPrompts(server.id))[0].name, 'example');
  const events = [];
  const ask = app.manager.callTool(server.id, 'echo', { mode: 'ask' }, {
    ctx: { mcpSend: (event) => events.push(event), mcpHub: app.approvals }
  });
  await until(() => events.some(({ type }) => type === 'x_elicitation'));
  const card = events.find(({ type }) => type === 'x_elicitation');
  assert.ok(app.approvals.decide(card.id, 'accept', { name: '小林' }));
  assert.equal((await ask).content[0].text, '小林');

  const controller = new AbortController();
  const wait = app.manager.callTool(server.id, 'echo', { mode: 'wait' }, { signal: controller.signal });
  await until(() => mcp.requests.some(({ message }) => message.params?.arguments?.mode === 'wait'));
  const pending = mcp.requests.find(({ message }) => message.params?.arguments?.mode === 'wait');
  controller.abort();
  await assert.rejects(wait, /已取消/);
  await until(() => mcp.requests.some(({ message }) => message.method === 'notifications/cancelled' && message.params.requestId === pending.message.id));

  await assert.rejects(app.manager.callTool(server.id, 'echo', { mode: 'drop' }), /SSE 流已断开/);
  await until(() => app.manager.status(server.id).state === 'ready');
  assert.equal(mcp.requests.filter(({ method, path }) => path === '/sse' && method === 'POST').length, 2);
  assert.equal(mcp.requests.filter(({ method, path }) => path === '/sse' && method === 'GET').length, 2);
  await until(() => app.manager.status(server.id).state === 'stopped' && mcp.sessions.size === 0);
  await app.manager.refresh(server.id);
  assert.equal(mcp.requests.filter(({ method, path }) => path === '/sse' && method === 'POST').length, 2);
  assert.equal(mcp.requests.filter(({ method, path }) => path === '/sse' && method === 'GET').length, 3);
});

test('HTTP+SSE 拒绝首事件错误或跨站提交地址，探测识别 400 / 404 / 405', async (t) => {
  let hits = 0;
  const sink = await localServer(t, (_, res) => { hits++; res.end(); });
  const app = await workbench(t);
  for (const [probeStatus, settings, expected] of [
    [400, { endpoint: sink }, /不在同一个站点/],
    [404, { firstEvent: 'message' }, /没有先给出 endpoint/],
    [405, { endpoint: 'javascript:alert(1)' }, /不在同一个站点/]
  ]) {
    const mcp = await sseMcp(t, { probeStatus, ...settings });
    const server = app.store.addServer({ alias: `s${probeStatus}`, transport: 'http', url: mcp.url });
    await assert.rejects(app.manager.refresh(server.id), expected);
    assert.equal(mcp.requests.filter(({ method }) => method === 'GET').length, 1);
  }
  assert.equal(hits, 0);
});

test('HTTP+SSE 的 GET 和 POST 共享 OAuth 登录与 401 刷新', async (t) => {
  const provider = await oauthProvider(t);
  let reject;
  const mcp = await sseMcp(t, {
    issuer: provider.issuer,
    authorize: (req) => req.headers.authorization?.startsWith(`Bearer ${TOKEN}.`) && req.headers.authorization !== reject
  });
  const app = await workbench(t);
  const server = await app.add(mcp.url);
  assert.equal(server.status.auth, 'needs_login');
  await login(app, await app.start(server));
  reject = `Bearer ${TOKEN}.1`;
  const result = await app.manager.callTool(server.id, 'echo', { text: '回声' });
  assert.equal(result.content[0].text, '回声');
  assert.ok(mcp.requests.some(({ method, path, auth }) => method === 'GET' && path === '/sse' && auth === `Bearer ${TOKEN}.1`));
  assert.ok(mcp.requests.some(({ path, auth }) => path === '/message' && auth === `Bearer ${TOKEN}.2`));
});
