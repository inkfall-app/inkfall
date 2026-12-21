import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ApprovalHub } from '../mcp/approvals.mjs';
import { McpManager } from '../mcp/manager.mjs';
import { handleMcpApi } from '../mcp/routes.mjs';
import { McpStore } from '../mcp/store.mjs';
import { readMcpResourceTool, toWorkbenchTools } from '../mcp/tools.mjs';
import { handlePluginApi } from '../plugins/routes.mjs';
import { PluginStore } from '../plugins/store.mjs';
import { searchTools } from '../tools/registry.mjs';
import { oauthProvider, protectedMcp } from './fixtures/mcp-fake-step7.mjs';

const pluginId = 'local.catalog';
const stdio = {
  transport: 'stdio', command: 'node', args: ['${pluginDir}/stdio/server.mjs', 'modern'],
  cwd: '${pluginDir}/stdio', env: { API_KEY: null }
};
const http = {
  transport: 'http', url: 'https://example.test/mcp',
  headers: { 'X-Token': null }, oauth: { clientId: 'catalog', scopes: ['tools:read'] }
};
const echo = { name: 'echo', description: 'Echo', inputSchema: { type: 'object' } };
const file = (path, data) => ({ path, base64: Buffer.from(data).toString('base64') });

function upload(configs = { stdio, http }, { permissions = ['mcp:configure'], version = '1' } = {}) {
  return { files: [
    file('plugin.json', JSON.stringify({
      schemaVersion: 1, id: pluginId, name: 'Catalog', description: 'Test', version, permissions,
      mcpServers: Object.keys(configs).map((id) => ({ id, name: id, file: `configs/${id}.json` }))
    })),
    ...Object.entries(configs).map(([id, input]) => file(`configs/${id}.json`, JSON.stringify(input))),
    file('stdio/server.mjs', readFileSync(new URL('./fixtures/mcp-fake-stdio.mjs', import.meta.url))),
    file('stdio/mcp-fake-content.mjs', readFileSync(new URL('./fixtures/mcp-fake-content.mjs', import.meta.url)))
  ] };
}

class FakeClient extends EventEmitter {
  constructor(config, counters) {
    super();
    this.config = config;
    this.counters = counters;
    this.alive = false;
  }

  async connect() {
    this.counters.connect++;
    this.alive = true;
    return { transport: this.config.transport === 'http' ? 'sse' : 'stdio', capabilities: { resources: {} } };
  }

  isAlive() { return this.alive; }
  async close() { this.alive = false; this.counters.close++; }
  async listTools() { return { tools: [this.counters.tool], rejected: [] }; }
  async listResources() { return []; }
}

function setup(t, { realClient = false } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'workbench-plugin-mcp-'));
  const db = new DatabaseSync(join(dataDir, 'workbench.db'));
  const store = new McpStore(db, { dataDir });
  const approvals = new ApprovalHub();
  const counters = { connect: 0, close: 0, tool: echo };
  const manager = new McpManager(store, {
    approvals, idleMs: 0,
    ...(realClient ? { clientOptions: { closeGraceMs: 1000 } } : {
      clientFactory: (config) => new FakeClient(config, counters)
    })
  });
  const startPluginStore = () => new PluginStore(db, { dataDir, profiles: [], mcpManager: manager });
  const plugins = startPluginStore();
  const plugin = (method, path, body, target = plugins) => handlePluginApi(method, '/api/plugins' + path, body, target);
  const api = (method, path, body) => handleMcpApi(
    { method, url: path, socket: { localPort: 8098 } }, path.split('?')[0], body, { manager, approvals }
  );
  const stage = (configs, options) => {
    const response = plugin('POST', '/stage', upload(configs, options));
    assert.equal(response.status, 200, JSON.stringify(response.json));
    return response.json;
  };
  const install = async (preview) => {
    const response = plugin('POST', '/install', { stageId: preview.stageId });
    assert.equal(response.status, 201, JSON.stringify(response.json));
    await response.pending;
    return response.json.plugin;
  };
  const toggle = async (enabled) => {
    const response = plugin('PATCH', '/' + pluginId, { enabled });
    await response.pending;
    return response;
  };
  const owner = (transport) => store.listServers().find((server) => server.ownerPlugin === pluginId && server.transport === transport);
  const enableService = async (id) => {
    const { json } = await api('POST', '/api/mcp/preview', { serverId: id });
    assert.ok(json.previewToken);
    await api('PATCH', '/api/mcp/servers/' + id, { enabled: true, previewToken: json.previewToken });
    return json;
  };
  t.after(async () => {
    await plugins.waitForShutdown(pluginId);
    await manager.dispose();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return { dataDir, db, store, manager, approvals, counters, plugin, api, stage, install, toggle, owner, enableService, startPluginStore };
}

test('bundled MCP validates its manifest permission, placeholders and credential declarations', (t) => {
  const { plugin } = setup(t);
  const cases = [
    [{ stdio: { ...stdio, env: { API_KEY: 'typed-value' } } }, undefined, /null/],
    [{ http: { ...http, headers: { 'X-Token': 'typed-value' } } }, undefined, /null/],
    [{ http: { ...http, oauth: { clientSecret: 'typed-value' } } }, undefined, /凭据值/],
    [{ http: { ...http, url: http.url + '?token=typed-value' } }, undefined, /查询串/],
    ...['onRemote', 'enabled', 'alias'].map((key) => [{ stdio: { ...stdio, [key]: false } }, undefined, new RegExp(key)]),
    [{ stdio: { ...stdio, args: ['${OtherDir}/test'] } }, undefined, /pluginDir/],
    [{ stdio: { ...stdio, cwd: '${OtherDir}' } }, undefined, /pluginDir/],
    [{ http: { ...http, url: 'https://example.test/${pluginDir}' } }, undefined, /占位符/],
    [{ stdio }, { permissions: [] }, /permissions/]
  ];
  for (const [configs, options, reason] of cases) {
    const response = plugin('POST', '/stage', upload(configs, options));
    assert.equal(response.status, 400, JSON.stringify(response.json));
    assert.match(response.json.reasons.join('\n'), reason);
    assert.doesNotMatch(JSON.stringify(response.json), /typed-value/);
  }
});

test('install and enable register only disabled records, with atomic alias conflict handling', async (t) => {
  const { dataDir, store, counters, stage, install, toggle, api, owner, enableService } = setup(t);
  const preview = stage();
  const local = preview.mcpServers.find(({ transport }) => transport === 'stdio');
  const remote = preview.mcpServers.find(({ transport }) => transport === 'http');
  const dir = join(dataDir, 'plugins', 'packages', pluginId, preview.fingerprint);
  assert.equal(local.file, process.execPath);
  assert.deepEqual(local.launchArgs, [dir + '/stdio/server.mjs', 'modern']);
  assert.equal(local.cwd, join(dir, 'stdio'));
  assert.deepEqual(local.envKeys, ['API_KEY']);
  assert.equal(remote.url, http.url);
  assert.deepEqual(remote.headerKeys, ['X-Token']);
  await install(preview);
  assert.equal(store.listServers().length, 0);
  const manual = store.addServer({ alias: remote.alias, transport: 'http', url: 'https://manual.test/', enabled: false });
  const collision = await toggle(true);
  assert.equal(collision.status, 409);
  assert.match(collision.json.error, new RegExp(remote.alias));
  assert.deepEqual(store.listServers(), [manual]);
  store.deleteServer(manual.id);

  assert.equal((await toggle(true)).status, 200);
  assert.ok(store.listServers().every((server) => server.ownerPlugin === pluginId && !server.enabled && !server.pluginLocked));
  assert.deepEqual(counters, { connect: 0, close: 0, tool: echo });
  const { id } = owner('stdio');
  const path = '/api/mcp/servers/' + id;
  const conflict = (pattern) => (error) => error.statusCode === 409 && pattern.test(error.message);
  await assert.rejects(api('POST', path + '/refresh'), conflict(/确认并启用/));
  await assert.rejects(api('PATCH', path, { enabled: true }), conflict(/先预览/));
  for (const patch of [{ command: 'other' }, { cwd: dataDir }, { url: http.url }, { alias: 'manual' }, { env: { OTHER: 'value' } }]) {
    await assert.rejects(api('PATCH', path, patch), conflict(/只读|已声明/));
  }
  await assert.rejects(api('DELETE', path), conflict(/插件页卸载/));
  await api('PATCH', path, { env: { API_KEY: 'configured' }, onRemote: true });
  const old = (await api('POST', '/api/mcp/preview', { serverId: id })).json;
  await api('PATCH', path, { onRemote: false });
  await assert.rejects(api('PATCH', path, { enabled: true, previewToken: old.previewToken }), conflict(/先预览/));
  const activation = await enableService(id);
  assert.deepEqual(activation.args, local.launchArgs);
  assert.doesNotMatch(JSON.stringify(await api('GET', '/api/mcp')), /configured/);
  assert.equal(counters.connect, 0);
  await api('POST', path + '/refresh');
  assert.equal(counters.connect, 1);
  assert.equal(store.getTool(id, 'echo').state, 'review');
  await toggle(true);
  assert.equal(store.getServer(id).enabled, true);
});

test('disable aborts reconnect, OAuth and unanswered approvals, locks all entry points, and re-enable only unlocks', async (t) => {
  const app = setup(t);
  const { store, manager, approvals, counters, api, stage, install, toggle, owner, enableService } = app;
  await install(stage());
  await toggle(true);
  const { id, alias } = owner('http');
  const path = '/api/mcp/servers/' + id;
  await enableService(id);
  await manager.refresh(id);
  await api('PATCH', path, { onRemote: true });
  store.updateTool(id, 'echo', { state: 'enabled' });
  const [tool] = toWorkbenchTools(manager.toolsFor('direct').usable, manager);
  const resource = readMcpResourceTool(manager.resourceServersFor('direct'), manager, 'direct', {});
  const hub = { mcpHub: approvals, mcpSend: () => {}, route: 'direct', mcpComplete: () => assert.fail('sampling after disable') };
  const events = [];
  const send = (event) => events.push(event);
  const approve = (info) => approvals.request(info, { send });
  const toolPending = tool.run({}, { approve });
  const resourcePending = resource.run({ server: alias, uri: 'doc://test' }, { approve });
  const interaction = manager.interactionContext(id, hub);
  const stream = { signal: new AbortController().signal };
  const sample = interaction.interact('sampling/createMessage', { messages: [{ role: 'user', content: { type: 'text', text: 'test' } }], maxTokens: 1 }, stream);
  const elicitParams = { message: 'test', requestedSchema: { type: 'object', properties: {} } };
  const elicit = interaction.interact('elicitation/create', elicitParams, stream);
  const samplingCancelled = assert.rejects(sample, /取消了采样/);
  assert.equal(approvals.list().length, 4);
  const [pendingTool] = approvals.list();
  store.updateTool(id, 'echo', { approval: 'always' });
  const entry = manager.entry(id);
  const previousOAuth = entry.oauth;
  previousOAuth.pending = { state: 'cancelled-state' };
  entry.client.emit('disconnect');
  assert.ok(entry.reconnectTimer);

  await toggle(false);
  assert.equal(counters.close, 1);
  assert.equal(entry.reconnectTimer, null);
  assert.equal(previousOAuth.lifetime.signal.aborted, true);
  assert.equal(previousOAuth.pending, null);
  assert.equal(approvals.list().length, 0);
  assert.equal(approvals.decide(pendingTool.id, 'always'), false);
  assert.equal((await toolPending).denied, 'cancelled');
  assert.equal((await resourcePending).denied, 'cancelled');
  await samplingCancelled;
  assert.deepEqual(await elicit, { action: 'cancel' });
  assert.equal(events.filter(({ type }) => type === 'x_approval_done').length, 2);
  assert.equal(store.getTool(id, 'echo').approval, 'ask');
  assert.equal(manager.describe().find((server) => server.id === id).tools.length, 0);
  assert.deepEqual(manager.toolsFor('direct'), { usable: [], excluded: [] });
  assert.deepEqual(searchTools([tool, resource], alias), []);
  assert.deepEqual(manager.resourceServersFor('direct'), []);
  for (const attempt of [
    () => manager.ensure(id), () => manager.ensure(id, { background: true }),
    () => api('POST', '/api/mcp/preview', { serverId: id }),
    () => api('POST', path + '/refresh'), () => api('PATCH', path, { enabled: true }),
    () => api('GET', path + '/resources'), () => api('GET', path + '/resource?uri=doc://test'),
    () => api('GET', path + '/prompts'), () => api('POST', path + '/prompts/get', { name: 'test' }),
    () => api('PATCH', path + '/tools/echo', { approval: 'always' }),
    () => api('POST', path + '/oauth/start'), () => api('POST', path + '/oauth/logout')
  ]) await assert.rejects(attempt(), (error) => error.statusCode === 409 && /插件已停用/.test(error.message));
  assert.throws(() => interaction.interact('elicitation/create', elicitParams, stream), /已停用/);
  assert.throws(() => interaction.interact('sampling/createMessage', {}, stream), /已停用/);
  await assert.rejects(manager.finishOAuth(new URLSearchParams({ state: 'cancelled-state' })), /已过期/);
  await toggle(true);
  assert.equal(store.getServer(id).enabled, false);
  assert.equal(store.getServer(id).pluginLocked, false);
  assert.equal(store.getServer(id).onRemote, false);
  assert.equal(counters.connect, 1);
  await enableService(id);
  await assert.rejects(tool.run({}, { approve }), /已停用或配置已变化/);
  assert.deepEqual(manager.toolsFor('direct').usable, []);
  await manager.refresh(id);
  assert.equal(manager.toolsFor('direct').usable.length, 1);
});

test('updates replace expanded paths, preserve compatible credentials, and use the existing tool fingerprint review', async (t) => {
  const { store, manager, counters, stage, install, toggle, owner, enableService, api } = setup(t);
  const first = await install(stage());
  await toggle(true);
  const local = owner('stdio');
  const remote = owner('http');
  const path = (id) => '/api/mcp/servers/' + id;
  await api('PATCH', path(local.id), { env: { API_KEY: 'local-value' } });
  await api('PATCH', path(remote.id), { headers: { 'X-Token': 'remote-value' }, oauth: { clientSecret: 'oauth-secret' } });
  await assert.rejects(api('PATCH', path(remote.id), { oauth: { clientId: 'new' } }), /只读/);
  await assert.rejects(api('PATCH', path(remote.id), { oauth: { scopes: ['other'] } }), /只读/);
  const login = { clientSecret: 'oauth-secret', access_token: 'old-login', binding: { resource: http.url } };
  store.oauthFiles.save(remote.id, login);
  await enableService(remote.id);
  await manager.refresh(remote.id);
  store.updateTool(remote.id, 'echo', { state: 'enabled', approval: 'always' });

  const second = await install(stage({
    stdio, http: { ...http, oauth: { ...http.oauth, scopes: ['tools:list'] } },
    extra: { ...http, url: 'https://extra.test/mcp' }
  }, { version: '2' }));
  assert.notEqual(first.fingerprint, second.fingerprint);
  assert.ok(owner('stdio').args[0].includes(second.fingerprint));
  assert.ok(owner('stdio').cwd.includes(second.fingerprint));
  assert.equal(owner('stdio').env.API_KEY, 'local-value');
  assert.equal(owner('http').headers['X-Token'], 'remote-value');
  assert.deepEqual(store.oauthFiles.load(remote.id), login);
  assert.deepEqual(owner('http').oauth.scopes, ['tools:list']);
  assert.ok(store.listServers().every((server) => !server.enabled && server.pluginLocked));
  assert.equal(store.getTool(remote.id, 'echo').approval, 'ask');
  assert.equal(counters.connect, 1);
  assert.equal(store.listServers().length, 2);
  await toggle(true);
  assert.equal(store.listServers().length, 3);
  await enableService(remote.id);
  assert.deepEqual(manager.toolsFor('direct').usable, []);
  counters.tool = { ...echo, description: 'New description' };
  const result = await manager.refresh(remote.id);
  assert.deepEqual(result.summary.changed, ['echo']);
  assert.equal(store.getTool(remote.id, 'echo').state, 'changed');
  assert.equal(store.getTool(remote.id, 'echo').previous.description, echo.description);

  await install(stage({ stdio: { ...stdio, command: process.execPath }, http: { ...http, url: http.url + '/other' } }, { version: '3' }));
  assert.deepEqual(owner('stdio').env, {});
  assert.deepEqual(owner('http').headers, {});
  assert.equal(existsSync(store.oauthFiles.file(remote.id)), false);
  assert.equal(counters.connect, 2);
});

test('a failed update rolls back owned records, and uninstall removes tools, credentials and files', async (t) => {
  const { db, store, manager, stage, install, toggle, owner, enableService, api, plugin, dataDir } = setup(t);
  const initial = await install(stage({ http }));
  await toggle(true);
  const { id } = owner('http');
  await api('PATCH', '/api/mcp/servers/' + id, { headers: { 'X-Token': 'user-value' } });
  await enableService(id);
  await manager.refresh(id);
  store.oauthFiles.save(id, { access_token: 'demo-login' });
  const next = stage({ http: { ...http, url: http.url + '/next' } }, { version: '2' });
  db.exec("CREATE TRIGGER refuse_owner BEFORE UPDATE ON mcp_servers BEGIN SELECT RAISE(ABORT, 'test rollback'); END;");
  assert.throws(() => plugin('POST', '/install', { stageId: next.stageId }), /test rollback/);
  assert.equal(owner('http').enabled, true);
  assert.equal(owner('http').headers['X-Token'], 'user-value');
  assert.equal(store.oauthFiles.load(id).access_token, 'demo-login');
  assert.equal(plugin('GET', '').json.plugins[0].fingerprint, initial.fingerprint);
  db.exec('DROP TRIGGER refuse_owner');
  await install(next);
  store.oauthFiles.save(id, { access_token: 'new-demo-login' });
  const removed = plugin('DELETE', '/' + pluginId);
  assert.equal(removed.status, 200);
  await removed.pending;
  assert.equal(store.getServer(id), undefined);
  assert.deepEqual(store.listTools(id), []);
  assert.equal(existsSync(store.oauthFiles.file(id)), false);
  assert.equal(existsSync(join(dataDir, 'plugins', 'packages', pluginId)), false);
});

test('startup recovery locks the MCP services of a changed package', async (t) => {
  const { dataDir, store, stage, install, toggle, owner, enableService, startPluginStore } = setup(t);
  const snapshot = await install(stage({ stdio }));
  await toggle(true);
  const { id } = owner('stdio');
  await enableService(id);
  writeFileSync(join(dataDir, 'plugins', 'packages', pluginId, snapshot.fingerprint, 'stdio', 'server.mjs'), '// changed');
  const recovered = startPluginStore();
  await recovered.waitForShutdown(pluginId);
  assert.equal(recovered.list()[0].enabled, false);
  assert.equal(store.getServer(id).enabled, false);
  assert.equal(store.getServer(id).pluginLocked, true);
});

test('an OAuth file that cannot be removed keeps an updated service locked until cleanup', async (t) => {
  const { store, manager, stage, install, toggle, owner } = setup(t);
  await install(stage({ http }));
  await toggle(true);
  const { id } = owner('http');
  store.oauthFiles.save(id, { access_token: 'old-demo-login', binding: { resource: http.url } });

  const files = store.oauthFiles;
  const save = files.save.bind(files);
  files.save = (id, data) => {
    if (!Object.keys(data).length) throw Object.assign(new Error('simulated busy file'), { code: 'EBUSY' });
    return save(id, data);
  };
  await install(stage({ http: { ...http, url: http.url + '/new' } }, { version: '2' }));
  await toggle(true);
  assert.equal(store.getServer(id).pluginLocked, true);
  assert.equal(store.oauthFiles.load(id).access_token, 'old-demo-login');
  await assert.rejects(manager.ensure(id), /插件已停用/);

  files.save = save;
  store.cleanPluginOAuth();
  assert.equal(existsSync(store.oauthFiles.file(id)), false);
  assert.equal(store.getServer(id).pluginLocked, false);
  assert.equal(store.getServer(id).enabled, false);
});

test('late resources and tool lists are discarded after the plugin is disabled', async (t) => {
  const { store, manager, stage, install, toggle, owner, enableService } = setup(t);
  await install(stage({ http }));
  await toggle(true);
  const { id } = owner('http');
  await enableService(id);
  const client = await manager.ensure(id);
  const resources = Promise.withResolvers();
  const tools = Promise.withResolvers();
  const reading = Promise.withResolvers();
  const syncing = Promise.withResolvers();
  client.listResources = () => { reading.resolve(); return resources.promise; };
  client.listTools = () => { syncing.resolve(); return tools.promise; };
  const read = assert.rejects(manager.listResources(id), /连接已停止/);
  const sync = assert.rejects(manager.refresh(id), /连接已停止/);
  await Promise.all([reading.promise, syncing.promise]);
  await toggle(false);
  resources.resolve([{ uri: 'doc://late', name: 'late' }]);
  tools.resolve({ tools: [echo], rejected: [] });
  await Promise.all([read, sync]);
  assert.deepEqual(store.listTools(id), []);
});

test('bundled HTTP reaches OAuth and MCP only after individual confirmation', async (t) => {
  const provider = await oauthProvider(t);
  const fake = await protectedMcp(t, provider);
  const { store, manager, api, stage, install, toggle, owner, enableService } = setup(t, { realClient: true });
  await install(stage({ http: { ...http, url: fake.url } }));
  await toggle(true);
  const { id } = owner('http');
  const path = '/api/mcp/servers/' + id;
  await assert.rejects(api('POST', path + '/oauth/start'), /确认并启用/);
  await enableService(id);
  assert.deepEqual(fake.requests, []);
  assert.deepEqual(provider.requests, []);
  await assert.rejects(manager.refresh(id), (error) => error.kind === 'auth');
  const start = await api('POST', path + '/oauth/start');
  const url = new URL(start.json.authorizationUrl);
  assert.equal(url.searchParams.get('client_id'), http.oauth.clientId);
  const callbackPath = '/api/mcp/oauth/callback?' + new URLSearchParams({
    state: url.searchParams.get('state'), code: 'example-code'
  });
  const callback = await api('GET', callbackPath);
  assert.equal(callback.status, 200, callback.html);
  assert.equal(manager.status(id).auth, 'logged_in');
  assert.equal(store.getTool(id, 'echo').state, 'review');
  const count = fake.requests.length + provider.requests.length;
  await toggle(false);
  assert.equal((await api('GET', callbackPath)).status, 400);
  assert.equal(fake.requests.length + provider.requests.length, count);
  assert.ok(store.oauthFiles.load(id).access_token);
});

test('bundled fake stdio runs from the installed copy after confirmation and shuts down on disable', async (t) => {
  const { manager, counters, stage, install, toggle, owner, enableService } = setup(t, { realClient: true });
  await install(stage({ stdio }));
  await toggle(true);
  const { id } = owner('stdio');
  assert.equal(manager.entries.size, 0);
  await enableService(id);
  assert.equal(manager.entry(id).client, null);
  await manager.refresh(id);
  assert.equal(manager.status(id).serverInfo.name, 'fake-modern');
  const client = manager.entry(id).client;
  assert.equal(client.isAlive(), true);
  await toggle(false);
  assert.equal(client.isAlive(), false);
  assert.equal(counters.connect, 0);
});
