// 所有 MCP 服务（设计 10 第 2 步）：按需连接、闲置关闭、状态和日志、工具列表和数据库同步。
//
// 建工具列表只读数据库（不为了列工具去起进程）；真要调用时才连接。
// 服务说工具变了（list_changed）→ 重新拉、同步：新工具待审，变了的自动停用。

import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { McpClient } from './client.mjs';
import { isObject } from './jsonrpc.mjs';
import { McpInputError, publicServer } from './store.mjs';
import { serveInteraction } from './interaction.mjs';
import { McpOAuth } from './oauth.mjs';
import { expiredWithoutRefresh, hasManualAuthorization, withoutTokens } from './oauth-files.mjs';

const LOG_LINES = 200;

function remoteProblem(server, route, mcpOnRemote) {
  if (route !== 'remote') return null;
  if (!mcpOnRemote) return '走外部接口时 MCP 工具默认关闭（tools.mcpOnRemote 可打开）';
  return server.onRemote ? null : '这个服务没有允许走外部接口时使用';
}

export class McpManager extends EventEmitter {
  /**
   * store：McpStore。options.clientFactory(config, clientOptions) 给测试替换；idleMs：多久没用就关。
   */
  constructor(store, {
    idleMs = 10 * 60_000, clientFactory, clientOptions = {}, oauthOptions = {}, workspace = '', mcpOnRemote = () => false, approvals
  } = {}) {
    super();
    this.store = store;
    this.idleMs = idleMs;
    this.clientFactory = clientFactory ?? ((config, options) => new McpClient(config, options));
    this.clientOptions = clientOptions;
    this.oauthOptions = oauthOptions;
    this.workspace = workspace;
    this.mcpOnRemote = mcpOnRemote;
    this.approvals = approvals;
    this.entries = new Map(); // serverId → { client, state, error, connecting, timer, logs, info, warnings }
  }

  entry(id) {
    let entry = this.entries.get(id);
    if (!entry) {
      entry = {
        client: null, state: 'stopped', error: '', connecting: null, timer: null, logs: [], info: null, warnings: [],
        contentVersion: 0, refreshTimer: null, syncing: null, active: 0,
        detected: null, reconnectTimer: null, reconnectDelay: 1000, reconnectWanted: false, oauth: null, stopping: null
      };
      this.entries.set(id, entry);
    }
    return entry;
  }

  log(id, stream, text) {
    const entry = this.entry(id);
    const safe = (value) => entry.oauth?.redact(String(value)) ?? String(value);
    entry.logs.push({ at: Date.now(), stream: safe(stream), text: safe(text).slice(0, 2000) });
    if (entry.logs.length > LOG_LINES) entry.logs.splice(0, entry.logs.length - LOG_LINES);
  }

  logs(id) {
    return [...(this.entries.get(id)?.logs ?? [])];
  }

  clientConfig(server) {
    return server.transport === 'stdio'
      ? { transport: 'stdio', command: server.command, args: server.args, cwd: server.cwd, env: server.env }
      : { transport: 'http', url: server.url, headers: server.headers };
  }

  authorization(server, entry = this.entry(server.id)) {
    if (server.transport !== 'http' || server.pluginLocked) return null;
    entry.oauth ??= new McpOAuth(server, this.store.oauthFiles.forConfig(server.ownerOAuth), this.oauthOptions);
    entry.oauth.alias = server.alias;
    return entry.oauth;
  }

  checkPluginConnection(server) {
    if (server?.pluginLocked) throw new McpInputError('插件已停用', 409);
    if (server?.ownerPlugin && !server.enabled) throw new McpInputError('请先在 MCP 设置中确认并启用这个插件服务', 409);
  }

  issueEnablePreview(server) {
    if (!server?.ownerPlugin) throw new McpInputError('只有插件服务需要单独确认启用', 400);
    if (server.pluginLocked) throw new McpInputError('插件已停用', 409);
    const token = randomBytes(16).toString('hex');
    this.entry(server.id).preview = { token, revision: server.updatedAt, expires: Date.now() + 5 * 60_000 };
    return token;
  }

  /** 连上（已连就直接用）。同一个服务同时只连一次。 */
  async ensure(id, { background = false } = {}) {
    const entry = this.entry(id);
    if (entry.stopping) await entry.stopping;
    const server = this.store.getServer(id);
    if (!server) throw new McpInputError('没有这个 MCP 服务', 404);
    this.checkPluginConnection(server);
    if (background && (!entry.reconnectWanted || !server.enabled)) throw new McpInputError('这个 MCP 服务已停止');
    if (entry.client && entry.state === 'ready' && entry.client.isAlive()) {
      if (!background) this.touch(id);
      return entry.client;
    }
    if (entry.connecting) return entry.connecting;
    entry.connecting = (async () => {
      entry.state = 'connecting';
      entry.error = '';
      try {
        if (!entry.client) {
          const client = this.clientFactory(this.clientConfig(server), {
            ...this.clientOptions, workspace: this.workspace, detected: entry.detected, oauth: this.authorization(server, entry)
          });
          entry.warnings = client.warnings ?? [];
          client.on('log', ({ stream, text }) => {
            if (entry.client === client) this.log(id, stream, text);
          });
          client.on('exit', (info) => {
            if (entry.client !== client) return;
            this.log(id, 'client', `服务进程退出（${info.code ?? info.signal ?? '?'}）`);
            if (entry.state === 'ready') entry.state = 'stopped';
            clearTimeout(entry.refreshTimer);
            clearTimeout(entry.timer);
          });
          client.on('disconnect', () => {
            if (entry.client !== client || entry.state !== 'ready') return;
            entry.state = 'stopped';
            entry.error = 'MCP SSE 流已断开';
            this.log(id, 'client', entry.error);
            this.reconnect(id, entry);
          });
          client.on('toolsChanged', () => {
            if (entry.client !== client) return;
            clearTimeout(entry.refreshTimer);
            entry.refreshTimer = setTimeout(async () => {
              try {
                await entry.syncing?.catch(() => {});
                if (entry.client !== client || entry.state !== 'ready') return;
                this.log(id, 'client', '服务的工具列表变了，重新同步');
                await this.syncTools(id, entry, client);
              } catch (error) {
                if (entry.client === client) this.log(id, 'error', `同步失败：${error.message}`);
              }
            }, 1000);
            entry.refreshTimer.unref?.();
          });
          client.on('notification', ({ method }) => {
            if (entry.client !== client || ![
              'notifications/resources/list_changed', 'notifications/prompts/list_changed', 'notifications/resources/updated'
            ].includes(method)) return;
            entry.contentVersion++;
            this.log(id, 'client', `服务内容变更：${method}（版本 ${entry.contentVersion}）`);
          });
          entry.client = client;
        }
        const client = entry.client;
        const info = await client.connect();
        if (entry.client !== client) throw new Error('MCP 连接已停止');
        entry.info = info;
        entry.detected = client.detected;
        entry.reconnectWanted = info.transport === 'sse';
        entry.state = 'ready';
        clearTimeout(entry.reconnectTimer);
        entry.reconnectTimer = null;
        entry.reconnectDelay = 1000;
        this.log(id, 'client', `已连接（${entry.info.era === 'modern' ? '新版' : '旧版'} ${entry.info.protocolVersion}${entry.info.serverInfo?.name ? `，${entry.info.serverInfo.name} ${entry.info.serverInfo.version}` : ''}）`);
        if (!background || (!entry.timer && !entry.active)) this.touch(id);
        return entry.client;
      } catch (error) {
        if (entry.stopping || entry.state === 'stopped') throw error;
        entry.state = 'error';
        entry.error = error.message;
        this.log(id, 'error', `连接失败：${error.message}`);
        const client = entry.client;
        entry.client = null;
        if (client) entry.detected = client.detected;
        await client?.close().catch(() => {});
        throw error;
      } finally {
        entry.connecting = null;
      }
    })();
    return entry.connecting;
  }

  reconnect(id, entry) {
    if (!entry.reconnectWanted || entry.reconnectTimer || entry.stopping || entry.oauth?.status().auth?.startsWith('needs_')) return;
    entry.reconnectTimer = setTimeout(async () => {
      entry.reconnectTimer = null;
      try {
        await this.ensure(id, { background: true });
      } catch (error) {
        if (entry.stopping || this.entries.get(id) !== entry || entry.state === 'stopped' || error.kind === 'auth') return;
        entry.reconnectDelay = Math.min(entry.reconnectDelay * 2, 30_000);
        this.reconnect(id, entry);
      }
    }, entry.reconnectDelay);
    entry.reconnectTimer.unref?.();
  }

  touch(id) {
    const entry = this.entry(id);
    clearTimeout(entry.timer);
    if (this.idleMs > 0 && !entry.active) {
      entry.timer = setTimeout(() => {
        this.log(id, 'client', `${Math.round(this.idleMs / 60_000)} 分钟没用，关闭连接`);
        this.stop(id).catch(() => {});
      }, this.idleMs);
      entry.timer.unref?.();
    }
  }

  /** 连上、拉工具、同步进数据库。返回 { summary, rejected }。 */
  async refresh(id) {
    const client = await this.ensure(id);
    const entry = this.entry(id);
    if (entry.client !== client) throw new McpInputError('MCP 连接已停止', 409);
    return this.syncTools(id, entry, client);
  }

  async syncTools(id, entry, client) {
    if (entry.syncing) return entry.syncing;
    entry.syncing = this.syncToolList(id, entry, client);
    try {
      return await entry.syncing;
    } finally {
      entry.syncing = null;
    }
  }

  async syncToolList(id, entry, client) {
    const { tools, rejected } = await client.listTools();
    if (entry.client !== client) throw new Error('MCP 连接已停止');
    const summary = this.store.syncTools(id, tools);
    const parts = [
      summary.added.length ? `新工具 ${summary.added.length} 个（待审）` : '',
      summary.changed.length ? `变了 ${summary.changed.length} 个（已停用，待确认）：${summary.changed.join('、')}` : '',
      summary.removed.length ? `没有了 ${summary.removed.length} 个` : '',
      rejected.length ? `剔除 ${rejected.length} 个不合规的` : ''
    ].filter(Boolean);
    this.log(id, 'client', `工具 ${tools.length} 个${parts.length ? `；${parts.join('；')}` : ''}`);
    this.emit('toolsSynced', { id, summary, rejected });
    return { summary, rejected, count: tools.length };
  }

  async stop(id) {
    const entry = this.entries.get(id);
    if (!entry) return;
    if (entry.stopping) return entry.stopping;
    clearTimeout(entry.timer);
    clearTimeout(entry.refreshTimer);
    clearTimeout(entry.reconnectTimer);
    entry.timer = null;
    entry.reconnectTimer = null;
    entry.reconnectDelay = 1000;
    entry.reconnectWanted = false;
    const client = entry.client;
    entry.client = null;
    entry.info = null;
    if (entry.state !== 'error') entry.state = 'stopped';
    entry.stopping = (async () => {
      await client?.close();
      await entry.connecting?.catch(() => {});
    })();
    try {
      await entry.stopping;
    } finally {
      entry.stopping = null;
    }
  }

  async updateServer(id, input, { previewToken } = {}) {
    const before = this.store.getServer(id);
    const entry = this.entries.get(id);
    const preview = entry?.preview;
    const previewRevision = preview && preview.expires > Date.now() && preview.token === previewToken ? preview.revision : undefined;
    const { server, configChanged } = this.store.updateServer(id, input, { previewRevision });
    if (entry && before.ownerPlugin) {
      entry.preview = null;
      if (configChanged || !server.enabled) this.approvals?.cancelForServer(id);
    }
    if (entry && (configChanged || !server.enabled)) {
      entry.oauth?.dispose();
      entry.oauth = null;
      if (before.url !== server.url) entry.detected = null;
      await this.stop(id);
    }
    return server;
  }

  async revokePluginServers(ids) {
    await Promise.all(ids.map(async (id) => {
      this.approvals?.cancelForServer(id);
      const entry = this.entries.get(id);
      if (!entry) return;
      entry.oauth?.dispose();
      entry.oauth = null;
      entry.preview = null;
      entry.detected = null;
      entry.error = '';
      entry.state = 'stopped';
      entry.contentVersion++;
      try {
        await this.stop(id);
      } catch (error) {
        this.log(id, 'error', `断开插件 MCP 服务失败：${error.name}`);
      }
      if (!this.store.hasServer(id) && this.entries.get(id) === entry) this.entries.delete(id);
    }));
  }

  async remove(id) {
    if (this.store.getServer(id)?.ownerPlugin) throw new McpInputError('请在插件页卸载', 409);
    this.entries.get(id)?.oauth?.dispose();
    const stopping = this.stop(id);
    const removed = this.store.deleteServer(id);
    await stopping;
    this.entries.delete(id);
    return removed;
  }

  async startOAuth(id, redirectUri) {
    this.checkContentServer(id);
    const oauth = this.authorization(this.store.getServer(id));
    if (!oauth) throw new McpInputError('只有远程 MCP 服务支持 OAuth');
    if (!oauth.manual && !oauth.hasChallenge && !oauth.token) {
      try {
        await this.ensure(id);
      } catch (error) {
        if (error.kind !== 'auth') throw error;
      }
    }
    this.checkContentServer(id);
    return oauth.start(redirectUri);
  }

  async finishOAuth(params) {
    const states = params.getAll('state');
    const oauth = states.length === 1 && states[0]
      ? [...this.entries.values()].find((entry) => entry.oauth?.pending?.state === states[0])?.oauth : null;
    if (!oauth) throw new McpInputError('登录请求无效或已过期，请重新登录');
    this.checkContentServer(oauth.id);
    await oauth.finish(params);
    if (this.entries.get(oauth.id)?.oauth !== oauth) throw new McpInputError('登录已取消', 409);
    await this.stop(oauth.id);
    await this.refresh(oauth.id);
  }

  async logoutOAuth(id, forgetClient) {
    const server = this.store.getServer(id);
    if (!server) throw new McpInputError('没有这个 MCP 服务', 404);
    if (server.pluginLocked) throw new McpInputError('插件已停用', 409);
    const oauth = this.authorization(server);
    if (!oauth) throw new McpInputError('只有远程 MCP 服务支持 OAuth');
    oauth.logout(forgetClient);
    await this.stop(id);
  }

  clearExpiredOAuth(id, now = Date.now()) {
    const server = this.store.getServer(id, { readOAuth: false });
    if (!server || server.transport !== 'http' || server.pluginLocked || hasManualAuthorization(server)) return false;
    const oauth = this.entries.get(id)?.oauth;
    if (oauth) return oauth.clearExpiredToken(now);
    const files = this.store.oauthFiles;
    const data = files.load(id);
    if (!expiredWithoutRefresh(data, now)) return false;
    files.save(id, withoutTokens(data));
    return true;
  }

  /** 调一个工具。serverId + 服务那边的原名。 */
  async callTool(serverId, name, args, { signal, ctx, onProgress } = {}) {
    const server = this.store.getServer(serverId);
    this.checkPluginConnection(server);
    if (!server?.enabled) throw new Error('这个 MCP 服务已停用');
    if (server.ownerPlugin && !server.pluginToolsSynced) throw new McpInputError('请先刷新插件服务的工具列表', 409);
    ctx?.checkCapability?.();
    const problem = this.toolRouteProblem(serverId, ctx?.route);
    if (problem) throw new McpInputError(problem, 403);
    signal?.throwIfAborted();
    const client = await this.ensure(serverId);
    ctx?.checkCapability?.();
    signal?.throwIfAborted();
    return this.withActiveClient(serverId, client, () => client.callTool(name, args, {
      signal, onProgress, ctx: this.interactionContext(serverId, ctx)
    }));
  }

  toolRouteProblem(id, route, mcpOnRemote = this.mcpOnRemote()) {
    const server = this.store.getServer(id);
    if (!server?.enabled || server.pluginLocked) return '这个 MCP 服务已停用';
    return remoteProblem(server, route, mcpOnRemote);
  }

  interactionContext(id, ctx) {
    if (!ctx?.mcpSend || !ctx.mcpHub || ctx.modeSignal?.aborted) return undefined;
    const server = this.store.getServer(id);
    const pluginProblem = server?.ownerPlugin ? () => {
      const current = this.store.getServer(id);
      return current?.enabled && !current.pluginLocked && current.updatedAt === server.updatedAt
        ? null : '插件的 MCP 服务已停用或配置已变化';
    } : undefined;
    return {
      interact: (method, params, stream) => {
        if (method === 'sampling/createMessage') ctx.logToolSizes?.();
        return serveInteraction(method, params, {
          ...stream, server: server?.alias, serverId: id, sessionId: ctx.sessionId, pluginProblem, hub: ctx.mcpHub, send: ctx.mcpSend,
          route: ctx.route, complete: ctx.mcpComplete, log: (text) => this.log(id, 'client', text),
          problem: () => {
            const unavailable = ctx.modeSignal?.aborted ? '只读模式不提供 MCP 交互' : pluginProblem?.();
            if (unavailable) return unavailable;
            const current = this.store.getServer(id);
            if (!current?.enabled) return '这个 MCP 服务已停用';
            return remoteProblem(current, ctx.route, this.mcpOnRemote());
          }
        });
      }
    };
  }

  async withActiveClient(id, client, run) {
    const entry = this.entry(id);
    if (entry.client !== client) throw new McpInputError('MCP 连接已停止', 409);
    entry.active++;
    clearTimeout(entry.timer);
    entry.timer = null;
    try {
      const result = await run();
      if (entry.client !== client) throw new McpInputError('MCP 连接已停止', 409);
      return result;
    } finally {
      entry.active--;
      if (entry.client === client || (!entry.active && entry.state === 'ready')) this.touch(id);
    }
  }

  async setWorkspace(workspace) {
    if (workspace === this.workspace) return;
    this.workspace = workspace;
    await Promise.all([...this.entries].map(async ([id, entry]) => {
      try {
        await entry.client?.setWorkspace(workspace);
      } catch (error) {
        if (entry.client) this.log(id, 'error', `发送根目录变更失败：${error.message}`);
      }
    }));
  }

  /** 资源和提示模板的日志只记方法、目标和大小。 */
  async withContentClient(id, method, name, run, size) {
    const target = name === undefined ? method : `${method} ${JSON.stringify(name.slice(0, 500))}`;
    let client;
    try {
      this.checkContentServer(id);
      client = await this.ensure(id);
      this.checkContentServer(id);
      const result = await this.withActiveClient(id, client, () => run(client));
      this.log(id, 'client', `${target}：${size(result)}`);
      return result;
    } catch (error) {
      this.log(id, 'error', `${target} 失败`);
      throw error;
    } finally {
      if (client && this.entries.get(id)?.client === client) this.touch(id);
    }
  }

  checkContentServer(id) {
    const server = this.store.getServer(id);
    if (!server) throw new McpInputError('没有这个 MCP 服务', 404);
    this.checkPluginConnection(server);
    if (!server.enabled) throw new McpInputError('这个 MCP 服务已停用');
  }

  listResources(id, options) {
    return this.withContentClient(id, 'resources/list', undefined,
      (client) => client.listResources(options), (items) => `${items.length} 个资源`);
  }

  listResourceTemplates(id, options) {
    return this.withContentClient(id, 'resources/templates/list', undefined,
      (client) => client.listResourceTemplates(options), (items) => `${items.length} 个资源模板`);
  }

  readResource(id, uri, { signal, ctx } = {}) {
    return this.withContentClient(id, 'resources/read', uri,
      (client) => {
        ctx?.checkCapability?.();
        signal?.throwIfAborted();
        const problem = this.toolRouteProblem(id, ctx?.route);
        if (problem) throw new McpInputError(problem, 403);
        return client.readResource(uri, { signal, ctx: this.interactionContext(id, ctx) });
      }, ({ contents }) => {
        const chars = contents.reduce((sum, item) => sum + (item.text ?? item.blob).length, 0);
        return `${contents.length} 项，正文及编码共 ${chars} 字`;
      });
  }

  listPrompts(id, options) {
    return this.withContentClient(id, 'prompts/list', undefined,
      (client) => client.listPrompts(options), (items) => `${items.length} 个提示模板`);
  }

  getPrompt(id, name, args, options) {
    return this.withContentClient(id, 'prompts/get', name,
      (client) => client.getPrompt(name, args, options), ({ messages }) => {
        const chars = messages.reduce((sum, { content }) => sum
          + (content.text ?? content.data ?? content.resource?.text ?? content.resource?.blob ?? '').length, 0);
        return `${messages.length} 条消息，正文及编码共 ${chars} 字`;
      });
  }

  resourceServerProblem(server, route, { mcpOnRemote = false } = {}) {
    if (server?.pluginLocked) return '插件已停用';
    if (!server?.enabled) return '这个 MCP 服务已停用';
    const problem = remoteProblem(server, route, mcpOnRemote);
    if (problem) return problem;
    const entry = this.entries.get(server.id);
    const caps = entry?.client?.capabilities ?? entry?.info?.capabilities;
    return caps && !isObject(caps.resources) ? '这个服务没有提供资源' : null;
  }

  resourceServersFor(route, options) {
    return this.store.listServers().filter((server) => !this.resourceServerProblem(server, route, options));
  }

  /**
   * 这次对话能用的 MCP 工具（只读数据库，不连接）。
   * route = 'remote' 时：要全局开关 mcpOnRemote 和服务自己的 onRemote 都开着。
   * 返回 { usable: [{ server, tool }], excluded: [{ server, tool, reason }] }。
   */
  toolsFor(route, { mcpOnRemote = false } = {}) {
    const usable = [];
    const excluded = [];
    const servers = new Map(this.store.listServers().map((server) => [server.id, server]));
    for (const tool of this.store.listTools()) {
      const server = servers.get(tool.serverId);
      if (!server || server.pluginLocked) continue;
      const reason = !server.enabled ? '服务已停用'
        : server.ownerPlugin && !server.pluginToolsSynced ? '插件服务的工具列表尚未刷新'
          : tool.state === 'review' ? '新工具，还没审查'
          : tool.state === 'changed' ? '说明或参数变了，等确认'
            : tool.state !== 'enabled' ? '已停用'
              : remoteProblem(server, route, mcpOnRemote);
      if (reason) excluded.push({ server, tool, reason });
      else usable.push({ server, tool });
    }
    return { usable, excluded };
  }

  status(id, server = this.store.getServer(id)) {
    const entry = this.entries.get(id);
    const auth = server && this.authorization(server)?.status() || { auth: 'none' };
    const needsLogin = server?.enabled && ['needs_login', 'needs_client'].includes(auth.auth);
    return {
      state: needsLogin ? auth.auth : (entry?.state ?? 'stopped'),
      error: needsLogin ? auth.authError : (entry?.error ?? ''),
      era: entry?.info?.era ?? null,
      transport: entry?.info?.transport ?? (entry?.detected === 'sse' ? 'sse' : entry?.detected ? 'streamable-http' : null),
      protocolVersion: entry?.info?.protocolVersion ?? null,
      serverInfo: entry?.info?.serverInfo ?? null,
      instructions: entry?.info?.instructions ?? '',
      warnings: entry?.warnings ?? [],
      contentVersion: entry?.contentVersion ?? 0,
      ...auth
    };
  }

  /** 给界面：服务（密钥只给名字）+ 状态 + 工具。 */
  describe() {
    return this.store.listServers().map((server) => ({
      ...publicServer(server),
      status: this.status(server.id, server),
      tools: server.pluginLocked || (server.ownerPlugin && !server.pluginToolsSynced) ? [] : this.store.listTools(server.id)
    }));
  }

  async dispose() {
    for (const entry of this.entries.values()) entry.oauth?.dispose();
    await Promise.all([...this.entries.keys()].map((id) => this.stop(id).catch(() => {})));
  }
}
