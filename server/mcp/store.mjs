// MCP 服务和工具的数据表（设计 10「数据」）。和会话库共用 workbench.db，表自己建。
//
// 密钥（服务的环境变量、请求头）也存在这里：数据库在 server/data/，不进仓库；
// 对外（接口、日志）只给名字，不给值。

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { checkServerUrl } from './client.mjs';
import { hasManualAuthorization, OAuthFiles, withoutTokens } from './oauth-files.mjs';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS mcp_servers (
  id         TEXT PRIMARY KEY,
  alias      TEXT NOT NULL UNIQUE,
  transport  TEXT NOT NULL,
  command    TEXT NOT NULL DEFAULT '',
  args       TEXT NOT NULL DEFAULT '[]',
  cwd        TEXT NOT NULL DEFAULT '',
  env        TEXT NOT NULL DEFAULT '{}',
  url        TEXT NOT NULL DEFAULT '',
  headers    TEXT NOT NULL DEFAULT '{}',
  enabled    INTEGER NOT NULL DEFAULT 1,
  on_remote  INTEGER NOT NULL DEFAULT 0,
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL
);
-- state：review 新出现待看 / enabled / disabled / changed 说明或参数变了待确认（自动停用）
-- previous：变成 changed 之前用户确认过的那一版（给新旧对比）
CREATE TABLE IF NOT EXISTS mcp_tools (
  server_id    TEXT NOT NULL,
  name         TEXT NOT NULL,
  title        TEXT NOT NULL DEFAULT '',
  description  TEXT NOT NULL DEFAULT '',
  input_schema TEXT NOT NULL,
  annotations  TEXT NOT NULL DEFAULT '{}',
  hash         TEXT NOT NULL,
  state        TEXT NOT NULL,
  approval     TEXT NOT NULL DEFAULT 'ask',
  previous     TEXT,
  updated_at   REAL NOT NULL,
  PRIMARY KEY (server_id, name)
);
CREATE TABLE IF NOT EXISTS mcp_oauth_cleanup (server_id TEXT PRIMARY KEY);
`;

export class McpInputError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

const ALIAS = /^[a-z0-9]{1,12}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_().]*$/;
const TCHAR = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// 这些请求头由客户端自己管，用户不能覆盖
const RESERVED_HEADERS = /^(host|content-type|content-length|accept|connection|transfer-encoding|mcp-.*)$/i;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parse(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export function toolHash(tool) {
  return createHash('sha256')
    .update(JSON.stringify([tool.title ?? '', tool.description ?? '', tool.inputSchema ?? {}]))
    .digest('hex')
    .slice(0, 16);
}

/** 校验 { 名字: 值 } 形式的密钥表；值为 null 表示删掉（只在修改时用）。 */
function checkSecrets(value, kind, { allowNull }) {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new McpInputError(`${kind}必须是对象`);
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (kind === '环境变量' ? !ENV_NAME.test(key) : !TCHAR.test(key)) throw new McpInputError(`${kind}名「${key}」不合法`);
    if (kind === '请求头' && RESERVED_HEADERS.test(key)) throw new McpInputError(`请求头「${key}」由工作台自己设置，不能改`);
    if (item === null && allowNull) out[key] = null;
    else if (typeof item !== 'string' || item.length > 8192 || /[\r\n\0]/.test(item)) {
      throw new McpInputError(`${kind}「${key}」的值必须是一行文字`);
    }
    else out[key] = item;
  }
  return out;
}

/**
 * 校验添加 / 修改服务的请求。partial = 修改（只含要改的项）。
 * 返回规范化后的字段（env / headers 里 null = 删掉这一项）。
 */
export function checkServerInput(input, { partial = false, current = null, checkCwd = true } = {}) {
  if (!isObject(input)) throw new McpInputError('请求体必须是 JSON 对象');
  const allowed = ['alias', 'transport', 'command', 'args', 'cwd', 'env', 'url', 'headers', 'enabled', 'onRemote', 'oauth'];
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) throw new McpInputError(`不认识的字段：${key}`);
  }
  const out = {};
  const transport = input.transport ?? current?.transport;
  if (partial && Object.hasOwn(input, 'transport') && input.transport !== current?.transport) {
    throw new McpInputError('不能改连接方式；删掉重新加');
  }
  if (transport !== 'stdio' && transport !== 'http') throw new McpInputError('transport 只能是 stdio 或 http');
  if (!partial) out.transport = transport;

  if (!partial || Object.hasOwn(input, 'alias')) {
    if (typeof input.alias !== 'string' || !ALIAS.test(input.alias)) {
      throw new McpInputError('简称只能是小写字母和数字，最长 12 个（会成为工具名的前缀）');
    }
    out.alias = input.alias;
  }
  for (const key of ['enabled', 'onRemote']) {
    if (Object.hasOwn(input, key)) {
      if (typeof input[key] !== 'boolean') throw new McpInputError(`${key} 必须是 true 或 false`);
      out[key] = input[key];
    }
  }

  if (transport === 'stdio') {
    for (const key of ['url', 'headers', 'oauth']) {
      if (Object.hasOwn(input, key)) throw new McpInputError(`本机服务没有 ${key}`);
    }
    if (!partial || Object.hasOwn(input, 'command')) {
      if (typeof input.command !== 'string' || input.command.trim() === '' || input.command.length > 1000) {
        throw new McpInputError('要填启动命令');
      }
      out.command = input.command.trim();
    }
    if (!partial || Object.hasOwn(input, 'args')) {
      const args = input.args ?? [];
      if (!Array.isArray(args) || args.length > 100 || args.some((item) => typeof item !== 'string' || item.length > 4000 || item.includes('\0'))) {
        throw new McpInputError('参数必须是字符串数组（每个参数一项，不用加引号）');
      }
      out.args = args;
    }
    if (!partial || Object.hasOwn(input, 'cwd')) {
      const cwd = typeof input.cwd === 'string' ? input.cwd.trim() : (input.cwd ?? '');
      if (typeof cwd !== 'string') throw new McpInputError('工作目录必须是路径');
      if (cwd !== '') {
        if (!isAbsolute(cwd)) throw new McpInputError('工作目录要写完整路径');
        if (checkCwd && (!existsSync(cwd) || !statSync(cwd).isDirectory())) throw new McpInputError(`找不到这个文件夹：${cwd}`);
        out.cwd = resolve(cwd);
      } else out.cwd = '';
    }
    const env = checkSecrets(input.env, '环境变量', { allowNull: partial });
    if (env !== undefined) out.env = env;
  } else {
    for (const key of ['command', 'args', 'cwd', 'env']) {
      if (Object.hasOwn(input, key)) throw new McpInputError(`远程服务没有 ${key}`);
    }
    if (!partial || Object.hasOwn(input, 'url')) {
      if (typeof input.url !== 'string') throw new McpInputError('要填地址');
      try {
        out.url = checkServerUrl(input.url.trim());
      } catch (error) {
        throw new McpInputError(error.message);
      }
    }
    const headers = checkSecrets(input.headers, '请求头', { allowNull: partial });
    if (headers !== undefined) out.headers = headers;
    if (Object.hasOwn(input, 'oauth')) {
      if (!isObject(input.oauth)) throw new McpInputError('OAuth 设置必须是对象');
      out.oauth = {};
      for (const [key, value] of Object.entries(input.oauth)) {
        if (key === 'scopes') {
          if (!Array.isArray(value) || value.length > 100 || value.some((scope) =>
            typeof scope !== 'string' || scope.length > 256 || !/^[\x21\x23-\x5b\x5d-\x7e]+$/.test(scope))) {
            throw new McpInputError('OAuth 权限范围必须是有效的字符串数组');
          }
          out.oauth.scopes = [...new Set(value)];
        } else if (key === 'clientId' || key === 'clientSecret') {
          if (partial && value === null) out.oauth[key] = null;
          else if (typeof value === 'string' && value.trim() && value.length <= 4096 && !/[\x00-\x1f\x7f]/.test(value)) {
            out.oauth[key] = key === 'clientId' ? value.trim() : value;
          } else throw new McpInputError('OAuth 客户端编号和密钥必须是一行文字');
        } else throw new McpInputError('OAuth 设置含有未知字段');
      }
    }
  }
  return out;
}

export function checkCredentialNames(value, kind) {
  if (value === undefined) return [];
  if (!isObject(value) || Object.values(value).some((item) => item !== null)) {
    throw new McpInputError(`${kind}只能声明名称，值必须为 null`);
  }
  checkSecrets(value, kind, { allowNull: true });
  const names = Object.keys(value);
  if ((kind === '请求头' || process.platform === 'win32') && new Set(names.map((key) => key.toLowerCase())).size !== names.length) {
    throw new McpInputError(`${kind}名称不能重复`);
  }
  if (names.includes('__proto__')) throw new McpInputError(`${kind}名称不合法`);
  return names;
}

function mergeSecrets(current, patch) {
  if (patch === undefined) return current;
  const out = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete out[key];
    else out[key] = value;
  }
  return out;
}

function updateOAuth(previous, patch, { urlChanged, manualChanged }) {
  const config = urlChanged ? {} : previous;
  const { clientId, clientSecret, scopes } = config;
  const client = mergeSecrets({
    ...(clientId ? { clientId } : {}),
    ...(clientSecret && (!Object.hasOwn(patch ?? {}, 'clientId') || patch.clientId === clientId) ? { clientSecret } : {}),
    ...(scopes?.length ? { scopes } : {})
  }, patch);
  if (!client.scopes?.length) delete client.scopes;
  if (client.clientSecret && !client.clientId) {
    if (patch?.clientSecret) throw new McpInputError('要先填写 OAuth 客户端编号');
    delete client.clientSecret;
  }
  if (urlChanged || client.clientId !== clientId || client.clientSecret !== clientSecret) return client;
  if (manualChanged || JSON.stringify(client.scopes) !== JSON.stringify(scopes)) {
    const next = { ...withoutTokens(previous), ...client };
    if (!client.scopes) delete next.scopes;
    return next;
  }
  return previous;
}

export class McpStore {
  /** @param {import('node:sqlite').DatabaseSync} db 会话库的连接 */
  constructor(db, { dataDir } = {}) {
    this.db = db;
    this.oauthFiles = new OAuthFiles(dataDir);
    db.exec(SCHEMA);
    const columns = new Set(db.prepare('PRAGMA table_info(mcp_servers)').all().map(({ name }) => name));
    for (const [name, type] of [['owner_plugin', 'TEXT'], ['owner_meta', 'TEXT'], ['owner_locked', 'INTEGER NOT NULL DEFAULT 0'],
      ['owner_synced', 'INTEGER NOT NULL DEFAULT 0']]) {
      if (!columns.has(name)) db.exec(`ALTER TABLE mcp_servers ADD COLUMN ${name} ${type}`);
    }
    const p = (sql) => db.prepare(sql);
    this.sql = {
      servers: p('SELECT * FROM mcp_servers ORDER BY created_at, id'),
      server: p('SELECT * FROM mcp_servers WHERE id = ?'),
      byAlias: p('SELECT id FROM mcp_servers WHERE alias = ?'),
      owned: p('SELECT * FROM mcp_servers WHERE owner_plugin = ?'),
      oauthCleanupPending: p('SELECT 1 FROM mcp_oauth_cleanup WHERE server_id = ?'),
      insertServer: p(`INSERT INTO mcp_servers (id, alias, transport, command, args, cwd, env, url, headers, enabled, on_remote, created_at, updated_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      deleteServer: p('DELETE FROM mcp_servers WHERE id = ?'),
      deleteTools: p('DELETE FROM mcp_tools WHERE server_id = ?'),
      tools: p('SELECT * FROM mcp_tools WHERE server_id = ? ORDER BY name'),
      allTools: p('SELECT * FROM mcp_tools ORDER BY server_id, name'),
      tool: p('SELECT * FROM mcp_tools WHERE server_id = ? AND name = ?'),
      insertTool: p(`INSERT INTO mcp_tools (server_id, name, title, description, input_schema, annotations, hash, state, approval, previous, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, 'review', 'ask', NULL, ?)`),
      updateTool: p(`UPDATE mcp_tools SET title = ?, description = ?, input_schema = ?, annotations = ?, hash = ?, state = ?, approval = ?, previous = ?, updated_at = ?
                     WHERE server_id = ? AND name = ?`),
      deleteTool: p('DELETE FROM mcp_tools WHERE server_id = ? AND name = ?')
    };
    this.cleanPluginOAuth();
  }

  #transaction(run) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** 内部用：带密钥值。 */
  getServer(id, { readOAuth = true } = {}) {
    const row = this.sql.server.get(String(id));
    return row ? toServer(row, readOAuth ? this.oauthFiles : null,
      row.owner_plugin && this.sql.oauthCleanupPending.get(row.id)) : undefined;
  }

  hasServer(id) {
    return Boolean(this.sql.server.get(id));
  }

  listServers({ readOAuth = true } = {}) {
    return this.sql.servers.all().map((row) => toServer(row, readOAuth ? this.oauthFiles : null,
      row.owner_plugin && this.sql.oauthCleanupPending.get(row.id)));
  }

  // 插件行与附属服务由 PluginStore 在同一个 SQLite 事务里提交。
  configurePlugin(plugin, specs, { locked }) {
    const previous = new Map(this.sql.owned.all(plugin.id).map((row) => [parse(row.owner_meta, {}).id, row]));
    const ids = [];
    for (const { id: componentId, name, config, envKeys, headerKeys } of specs) {
      const row = previous.get(componentId);
      if (locked && !row) continue;
      previous.delete(componentId);
      const { alias, transport, command = '', args = [], cwd = '', url = '', oauth } = config;
      const clash = this.sql.byAlias.get(alias);
      if (clash && clash.id !== row?.id) throw new McpInputError(`简称「${alias}」已经有了`, 409);
      const meta = JSON.stringify({ id: componentId, name, pluginName: plugin.name, envKeys, headerKeys, oauth });
      const id = row?.id ?? `mcp_${randomBytes(6).toString('hex')}`;
      const now = Math.max(Date.now(), (row?.updated_at ?? 0) + 1);
      if (!row) {
        this.sql.insertServer.run(id, alias, transport, command, JSON.stringify(args), cwd, '{}', url, '{}', 0, 0, now, now);
      } else {
        const changed = transport !== row.transport || url !== row.url || command !== row.command;
        const oldMeta = parse(row.owner_meta, {});
        const keep = (data, keys) => JSON.stringify(Object.fromEntries(Object.entries(parse(data, {})).filter(([key]) => keys.includes(key))));
        const env = changed ? '{}' : keep(row.env, envKeys);
        const headers = changed ? '{}' : keep(row.headers, headerKeys);
        if (row.transport === 'http' && (changed || oauth?.clientId !== oldMeta.oauth?.clientId)) {
          this.#queueOAuthCleanup(id);
        }
        this.db.prepare(`UPDATE mcp_servers SET alias = ?, transport = ?, command = ?, args = ?, cwd = ?, env = ?, url = ?,
                         headers = ?, enabled = 0, on_remote = 0, updated_at = ? WHERE id = ?`)
          .run(alias, transport, command, JSON.stringify(args), cwd, env, url, headers, now, id);
        this.#resetPluginApprovals(id);
        ids.push(id);
      }
      this.db.prepare('UPDATE mcp_servers SET owner_plugin = ?, owner_locked = ?, owner_meta = ?, owner_synced = 0 WHERE id = ?')
        .run(plugin.id, Number(locked), meta, id);
    }
    for (const row of previous.values()) {
      this.#deleteOwned(row);
      ids.push(row.id);
    }
    return ids;
  }

  lockPlugin(pluginId) {
    const rows = this.sql.owned.all(pluginId);
    for (const { id, updated_at: updatedAt } of rows) {
      this.db.prepare('UPDATE mcp_servers SET owner_locked = 1, owner_synced = 0, enabled = 0, on_remote = 0, updated_at = ? WHERE id = ?')
        .run(Math.max(Date.now(), updatedAt + 1), id);
      this.#resetPluginApprovals(id);
    }
    return rows.map(({ id }) => id);
  }

  deletePlugin(pluginId) {
    const rows = this.sql.owned.all(pluginId);
    for (const row of rows) this.#deleteOwned(row);
    return rows.map(({ id }) => id);
  }

  #resetPluginApprovals(id) {
    this.db.prepare("UPDATE mcp_tools SET approval = 'ask' WHERE server_id = ? AND approval <> 'ask'").run(id);
  }

  #deleteOwned({ id }) {
    this.#queueOAuthCleanup(id);
    this.sql.deleteTools.run(id);
    this.sql.deleteServer.run(id);
  }

  #queueOAuthCleanup(id) {
    this.db.prepare('INSERT OR IGNORE INTO mcp_oauth_cleanup VALUES (?)').run(id);
  }

  cleanPluginOAuth() {
    for (const { server_id: id } of this.db.prepare('SELECT server_id FROM mcp_oauth_cleanup').all()) {
      try {
        this.oauthFiles.save(id, {});
      } catch (error) {
        console.warn(`MCP 登录文件清理失败：${error.code ?? error.name}`);
        continue;
      }
      this.db.prepare('DELETE FROM mcp_oauth_cleanup WHERE server_id = ?').run(id);
    }
  }

  addServer(input) {
    const clean = checkServerInput(input);
    if (this.sql.byAlias.get(clean.alias)) throw new McpInputError(`简称「${clean.alias}」已经有了`, 409);
    const id = `mcp_${randomBytes(6).toString('hex')}`;
    const now = Date.now();
    const oauth = clean.oauth && updateOAuth({}, clean.oauth, {});
    if (oauth && Object.keys(oauth).length) this.oauthFiles.save(id, oauth);
    try {
      this.sql.insertServer.run(
        id, clean.alias, clean.transport, clean.command ?? '', JSON.stringify(clean.args ?? []), clean.cwd ?? '',
        JSON.stringify(clean.env ?? {}), clean.url ?? '', JSON.stringify(clean.headers ?? {}),
        clean.enabled === false ? 0 : 1, clean.onRemote ? 1 : 0, now, now
      );
    } catch (error) {
      if (oauth && Object.keys(oauth).length) this.oauthFiles.save(id, {});
      throw error;
    }
    return this.getServer(id);
  }

  /** 改服务；返回 { server, configChanged }（启动命令、地址、密钥变了要重启连接）。 */
  updateServer(id, input, { previewRevision } = {}) {
    const current = this.getServer(id);
    if (!current) return undefined;
    if (current.ownerPlugin) {
      if (current.pluginLocked) throw new McpInputError('插件已停用', 409);
      if (isObject(input) && Object.keys(input).some((key) => !['env', 'headers', 'oauth', 'onRemote', 'enabled'].includes(key))) {
        throw new McpInputError('插件提供的 MCP 配置为只读', 409);
      }
      if (input?.enabled === true && !current.enabled && previewRevision !== current.updatedAt) {
        throw new McpInputError('请先预览并确认插件服务的启动配置', 409);
      }
      if (isObject(input?.oauth) && (Object.hasOwn(input.oauth, 'scopes')
        || (current.ownerOAuth?.clientId && Object.hasOwn(input.oauth, 'clientId')))) {
        throw new McpInputError('插件提供的 OAuth 客户端设置为只读', 409);
      }
      for (const [key, names] of [['env', current.requiredEnvKeys], ['headers', current.requiredHeaderKeys]]) {
        if (isObject(input?.[key]) && Object.keys(input[key]).some((name) => !names.includes(name))) {
          throw new McpInputError('只能填写插件已声明的凭据名称', 409);
        }
      }
      if (input?.enabled === true && Object.keys(input).some((key) => key !== 'enabled')) {
        throw new McpInputError('请先保存设置，再预览并启用服务', 409);
      }
    }
    const clean = checkServerInput(input, { partial: true, current });
    if (clean.alias && clean.alias !== current.alias && this.sql.byAlias.get(clean.alias)) {
      throw new McpInputError(`简称「${clean.alias}」已经有了`, 409);
    }
    const next = {
      ...current,
      ...clean,
      env: mergeSecrets(current.env, clean.env),
      headers: mergeSecrets(current.headers, clean.headers)
    };
    const files = this.oauthFiles.forConfig(current.ownerOAuth);
    const previous = next.transport === 'http' ? files.load(id) : {};
    const oauth = updateOAuth(previous, clean.oauth, {
      urlChanged: next.url !== current.url,
      manualChanged: hasManualAuthorization(next) !== hasManualAuthorization(current)
    });
    const configChanged = oauth !== previous || ['command', 'cwd', 'url'].some((key) => next[key] !== current[key])
      || JSON.stringify(next.args) !== JSON.stringify(current.args)
      || JSON.stringify(next.env) !== JSON.stringify(current.env)
      || JSON.stringify(next.headers) !== JSON.stringify(current.headers);
    const synced = current.pluginToolsSynced && next.enabled && !configChanged;
    if (oauth !== previous) files.save(id, oauth);
    try {
      this.db.prepare(`UPDATE mcp_servers SET alias = ?, command = ?, args = ?, cwd = ?, env = ?, url = ?, headers = ?,
                     enabled = ?, on_remote = ?, updated_at = ?, owner_synced = ? WHERE id = ?`).run(
        next.alias, next.command, JSON.stringify(next.args), next.cwd, JSON.stringify(next.env), next.url,
        JSON.stringify(next.headers), next.enabled ? 1 : 0, next.onRemote ? 1 : 0, Math.max(Date.now(), current.updatedAt + 1),
        Number(Boolean(synced)), id
      );
    } catch (error) {
      if (oauth !== previous) files.save(id, previous);
      throw error;
    }
    return { server: this.getServer(id), configChanged };
  }

  deleteServer(id) {
    const server = this.getServer(id);
    if (!server) return false;
    if (server.ownerPlugin) throw new McpInputError('请在插件页卸载', 409);
    const oauth = server.transport === 'http' ? this.oauthFiles.load(id) : {};
    if (server.transport === 'http') this.oauthFiles.save(id, {});
    try {
      return this.#transaction(() => {
        this.sql.deleteTools.run(id);
        return this.sql.deleteServer.run(id).changes > 0;
      });
    } catch (error) {
      if (Object.keys(oauth).length) this.oauthFiles.save(id, oauth);
      throw error;
    }
  }

  listTools(serverId) {
    return (serverId === undefined ? this.sql.allTools.all() : this.sql.tools.all(serverId)).map(toTool);
  }

  getTool(serverId, name) {
    const row = this.sql.tool.get(serverId, name);
    return row ? toTool(row) : undefined;
  }

  /**
   * 拉到工具列表后同步：新工具 → review；说明 / 参数变了 → changed（自动停用，记下原来那版）；
   * 服务那边没有了 → 删掉。返回 { added, changed, removed } 名字列表。
   */
  syncTools(serverId, tools) {
    return this.#transaction(() => {
      const server = this.sql.server.get(serverId);
      if (server?.owner_plugin && (!server.enabled || server.owner_locked || this.sql.oauthCleanupPending.get(serverId))) {
        throw new McpInputError('这个插件的 MCP 服务已关闭', 409);
      }
      const now = Date.now();
      const existing = new Map(this.sql.tools.all(serverId).map((row) => [row.name, toTool(row)]));
      const summary = { added: [], changed: [], removed: [] };
      for (const tool of tools) {
        const hash = toolHash(tool);
        const old = existing.get(tool.name);
        existing.delete(tool.name);
        const values = [tool.title ?? '', tool.description ?? '', JSON.stringify(tool.inputSchema ?? {}), JSON.stringify(tool.annotations ?? {}), hash];
        if (!old) {
          this.sql.insertTool.run(serverId, tool.name, ...values, now);
          summary.added.push(tool.name);
          continue;
        }
        if (old.hash === hash) {
          // 只是标注之类变了：照存，状态不动
          this.sql.updateTool.run(...values, old.state, old.approval, old.previous ? JSON.stringify(old.previous) : null, old.updatedAt, serverId, tool.name);
          continue;
        }
        let state = old.state;
        let previous = old.previous;
        if (old.state === 'enabled' || old.state === 'disabled') {
          state = 'changed';
          previous = { title: old.title, description: old.description, inputSchema: old.inputSchema, wasEnabled: old.state === 'enabled' };
        }
        // 变了的工具"总是允许"也作废：用户看过的不是这一版
        this.sql.updateTool.run(...values, state, 'ask', previous ? JSON.stringify(previous) : null, now, serverId, tool.name);
        if (state === 'changed') summary.changed.push(tool.name);
      }
      for (const name of existing.keys()) {
        this.sql.deleteTool.run(serverId, name);
        summary.removed.push(name);
      }
      if (server?.owner_plugin) this.db.prepare('UPDATE mcp_servers SET owner_synced = 1 WHERE id = ?').run(serverId);
      return summary;
    });
  }

  /** 用户审查：state 只能设成 enabled / disabled（changed 被确认后清掉旧版）；approval 是 ask / always。 */
  updateTool(serverId, name, patch) {
    const server = this.sql.server.get(serverId);
    if (server?.owner_locked || (server?.owner_plugin && this.sql.oauthCleanupPending.get(serverId))) {
      throw new McpInputError('插件已停用', 409);
    }
    if (server?.owner_plugin && (!server.enabled || !server.owner_synced)) {
      throw new McpInputError('请先启用并刷新这个插件服务的工具列表', 409);
    }
    if (!isObject(patch)) throw new McpInputError('请求体必须是 JSON 对象');
    for (const key of Object.keys(patch)) {
      if (key !== 'state' && key !== 'approval') throw new McpInputError(`不能改 ${key}`);
    }
    const tool = this.getTool(serverId, name);
    if (!tool) return undefined;
    const state = patch.state ?? tool.state;
    const approval = patch.approval ?? tool.approval;
    if (Object.hasOwn(patch, 'state') && !['enabled', 'disabled'].includes(patch.state)) {
      throw new McpInputError('state 只能是 enabled 或 disabled');
    }
    if (!['ask', 'always'].includes(approval)) throw new McpInputError('approval 只能是 ask 或 always');
    const previous = Object.hasOwn(patch, 'state') ? null : (tool.previous ? JSON.stringify(tool.previous) : null);
    this.db.prepare('UPDATE mcp_tools SET state = ?, approval = ?, previous = ?, updated_at = ? WHERE server_id = ? AND name = ?')
      .run(state, approval, previous, Date.now(), serverId, name);
    return this.getTool(serverId, name);
  }
}

function toServer(row, oauthFiles, oauthCleanupPending) {
  const meta = parse(row.owner_meta, {}) ?? {};
  const pluginLocked = Boolean(row.owner_locked || oauthCleanupPending);
  const oauth = row.transport === 'http'
    ? (pluginLocked || !oauthFiles ? (meta.oauth ?? {}) : oauthFiles.forConfig(meta.oauth).load(row.id)) : null;
  return {
    id: row.id,
    alias: row.alias,
    transport: row.transport,
    command: row.command,
    args: parse(row.args, []),
    cwd: row.cwd,
    env: parse(row.env, {}),
    url: row.url,
    headers: parse(row.headers, {}),
    enabled: row.enabled === 1,
    onRemote: row.on_remote === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.owner_plugin && {
      ownerPlugin: row.owner_plugin, ownerPluginName: meta.pluginName, ownerServiceName: meta.name,
      pluginLocked, ownerOAuth: meta.oauth,
      pluginToolsSynced: Boolean(row.owner_synced),
      requiredEnvKeys: meta.envKeys, requiredHeaderKeys: meta.headerKeys
    }),
    ...(oauth && { oauth: {
      clientId: oauth.clientId ?? oauth.registration?.clientId ?? null,
      hasClientSecret: Boolean(oauth.clientSecret ?? oauth.registration?.clientSecret),
      scopes: oauth.scopes ?? []
    } })
  };
}

function toTool(row) {
  return {
    serverId: row.server_id,
    name: row.name,
    title: row.title,
    description: row.description,
    inputSchema: parse(row.input_schema, { type: 'object' }),
    annotations: parse(row.annotations, {}),
    hash: row.hash,
    state: row.state,
    approval: row.approval,
    previous: row.previous ? parse(row.previous, null) : null,
    updatedAt: row.updated_at
  };
}

/** 给界面看的服务信息：密钥只给名字。 */
export function publicServer(server) {
  const { env, headers, oauth, ownerOAuth, pluginToolsSynced: _pluginToolsSynced, ...rest } = server;
  return {
    ...rest, envKeys: Object.keys(env ?? {}), headerKeys: Object.keys(headers ?? {}),
    ...(ownerOAuth?.clientId && { fixedOAuthClient: true }),
    ...(oauth && { oauth: { clientId: oauth.clientId, hasClientSecret: oauth.hasClientSecret, scopes: oauth.scopes } })
  };
}
