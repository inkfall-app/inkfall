// /api/mcp/* 和 /api/approvals/*（设计 10 第 2 步）。界面（第 3 步）和测试都走这里。
//
//   GET    /api/mcp                              服务 + 状态 + 工具；还在等的审批
//   POST   /api/mcp/preview                      添加前的确认信息（完整命令、警告），不保存
//   POST   /api/mcp/servers                      添加（随后连一次、拉工具，工具都是待审）
//   PATCH  /api/mcp/servers/:id                  改（启动命令 / 地址 / 密钥变了会断开重连）
//   DELETE /api/mcp/servers/:id
//   POST   /api/mcp/servers/:id/refresh          连上、重新拉工具
//   POST   /api/mcp/servers/:id/stop             断开（本机服务就是关进程）
//   GET    /api/mcp/servers/:id/logs
//   PATCH  /api/mcp/servers/:id/tools/:name      审查：{ state: enabled|disabled, approval: ask|always }
//   GET    /api/mcp/servers/:id/resources       资源和资源模板
//   GET    /api/mcp/servers/:id/resource?uri=…  读取资源正文
//   GET    /api/mcp/servers/:id/prompts         提示模板和参数
//   POST   /api/mcp/servers/:id/prompts/get     展开提示模板
//   GET    /api/approvals
//   POST   /api/approvals/:id                    { decision: once|always|deny|allow_session }

import { resolveLaunch } from './launch.mjs';
import { McpInputError, checkServerInput, publicServer } from './store.mjs';
import { promptToText, resourceToText } from './content.mjs';
import { isObject, McpLocalError, RpcError } from './jsonrpc.mjs';
import { OAUTH_CALLBACK } from '../guard.mjs';

export function isMcpPath(pathname) {
  return pathname === '/api/mcp' || pathname.startsWith('/api/mcp/')
    || pathname === '/api/approvals' || pathname.startsWith('/api/approvals/');
}

function method(req, ...allowed) {
  if (!allowed.includes(req.method)) {
    const error = new McpInputError(`此接口仅支持 ${allowed.join(' / ')}`, 405);
    error.allow = allowed.join(', ');
    throw error;
  }
}

function describeOne(manager, id) {
  return manager.describe().find((item) => item.id === id);
}

const HTML_ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function callbackPage(status, message) {
  const text = message.replace(/[&<>"']/g, (char) => HTML_ENTITIES[char]);
  return {
    status,
    html: `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>MCP 登录</title><p>${text}</p></html>`,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff'
    }
  };
}

/** 添加前给用户看的：真正会执行的命令、警告。 */
export function previewServer(input, { owner, launchOptions } = {}) {
  const clean = checkServerInput(input);
  if (clean.transport === 'stdio') {
    let launch;
    try {
      launch = resolveLaunch(clean.command, clean.args, launchOptions);
    } catch (error) {
      throw new McpInputError(error.message);
    }
    const warnings = [...launch.warnings];
    const envKeys = owner?.requiredEnvKeys ?? Object.keys(clean.env ?? {});
    if (envKeys.length) warnings.push(`会把这些环境变量交给这个程序：${envKeys.join('、')}`);
    warnings.push('这个程序会以你的身份在本机运行，能做你能做的任何事；只添加你信任的来源');
    return {
      transport: 'stdio', alias: clean.alias, display: launch.display, file: launch.file, args: launch.args,
      cwd: clean.cwd || '（工作台后端的目录）', envKeys, warnings
    };
  }
  const url = new URL(clean.url);
  const warnings = [];
  if (url.protocol === 'http:') warnings.push('本机 http 地址：数据不加密，只适合本机上跑的服务');
  const headerKeys = owner?.requiredHeaderKeys ?? Object.keys(clean.headers ?? {});
  if (headerKeys.length) warnings.push(`会在每个请求里带上这些请求头：${headerKeys.join('、')}`);
  warnings.push('工具说明和调用结果来自这个服务，可能含有引导模型的文字；工具要你审查后才会启用');
  return { transport: 'http', alias: clean.alias, url: owner ? url.href : `${url.origin}${url.pathname}`, headerKeys, warnings };
}

/**
 * 处理一个 MCP 接口请求。返回 { status, json }；不认识的路径返回 null。
 * 出错抛 McpInputError（带 statusCode）。
 */
export async function handleMcpApi(req, pathname, body, { manager, approvals }) {
  if (pathname === OAUTH_CALLBACK) {
    method(req, 'GET');
    try {
      const { searchParams } = new URL(req.url, 'http://127.0.0.1');
      await manager.finishOAuth(searchParams);
      return callbackPage(200, '登录成功，可以关闭这个页面');
    } catch (error) {
      const message = error instanceof McpInputError || (error instanceof McpLocalError && error.kind === 'auth')
        ? error.message : '登录或重新连接失败，请在设置 → MCP 里查看服务状态';
      return callbackPage(400, message);
    }
  }
  if (pathname === '/api/approvals') {
    method(req, 'GET');
    return { status: 200, json: { approvals: approvals.list() } };
  }
  if (pathname.startsWith('/api/approvals/')) {
    method(req, 'POST');
    const id = decodeURIComponent(pathname.slice('/api/approvals/'.length));
    if (typeof body?.decision !== 'string') throw new McpInputError('要指定 decision');
    if (!approvals.decide(id, body.decision, body.content)) throw new McpInputError('没有这个审批（可能已经超时或答过了）', 404);
    return { status: 200, json: { id, decision: body.decision } };
  }

  if (pathname === '/api/mcp') {
    method(req, 'GET');
    return { status: 200, json: { servers: manager.describe(), approvals: approvals.list() } };
  }
  if (pathname === '/api/mcp/preview') {
    method(req, 'POST');
    if (isObject(body) && Object.hasOwn(body, 'serverId')) {
      if (Object.keys(body).length !== 1 || typeof body.serverId !== 'string') throw new McpInputError('要指定服务编号');
      const server = manager.store.getServer(body.serverId);
      if (!server) throw new McpInputError('没有这个 MCP 服务', 404);
      if (!server.ownerPlugin || server.pluginLocked) {
        throw new McpInputError(server.pluginLocked ? '插件已停用' : '这个服务由用户手动配置', 409);
      }
      const preview = previewServer({ alias: server.alias, ...manager.clientConfig(server) }, {
        owner: server, launchOptions: {
          platform: manager.clientOptions.platform, execPath: manager.clientOptions.execPath, env: manager.clientOptions.baseEnv
        }
      });
      return {
        status: 200, json: { ...preview, previewToken: manager.issueEnablePreview(server) },
        headers: { 'cache-control': 'no-store' }
      };
    }
    return { status: 200, json: previewServer(body) };
  }
  if (pathname === '/api/mcp/servers') {
    method(req, 'POST');
    const server = manager.store.addServer(body);
    let refresh;
    try {
      const result = await manager.refresh(server.id);
      refresh = { ok: true, count: result.count, rejected: result.rejected };
    } catch (error) {
      refresh = { ok: false, error: error.message };
    }
    return { status: 201, json: { server: describeOne(manager, server.id), refresh } };
  }

  const match = /^\/api\/mcp\/servers\/([^/]+)(?:\/(refresh|stop|logs|tools|resources|resource|prompts\/get|prompts|oauth\/(?:start|logout))(?:\/(.+))?)?$/.exec(pathname);
  if (!match) return null;
  const id = decodeURIComponent(match[1]);
  const action = match[2];
  const current = manager.store.getServer(id);
  if (!current) throw new McpInputError('没有这个 MCP 服务', 404);

  if (!action) {
    method(req, 'PATCH', 'DELETE');
    if (req.method === 'DELETE') {
      await manager.remove(id);
      return { status: 200, json: { deleted: id } };
    }
    const { previewToken, ...input } = current.ownerPlugin && isObject(body) ? body : {};
    const server = current.ownerPlugin && isObject(body)
      ? await manager.updateServer(id, input, { previewToken }) : await manager.updateServer(id, body);
    return { status: 200, json: { server: describeOne(manager, id) ?? publicServer(server) } };
  }
  if (action === 'oauth/start' || action === 'oauth/logout') {
    if (match[3]) return null;
    method(req, 'POST');
    if (action === 'oauth/start') {
      const port = req.socket?.localPort;
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new McpInputError('找不到工作台的回调端口', 503);
      const redirectUri = `http://127.0.0.1:${port}${OAUTH_CALLBACK}`;
      try {
        return {
          status: 200,
          json: await manager.startOAuth(id, redirectUri),
          headers: { 'cache-control': 'no-store' }
        };
      } catch (error) {
        if (error instanceof McpInputError) throw error;
        const { auth, authError } = manager.status(id);
        const status = auth === 'needs_client' ? 409 : auth === 'none' && authError ? 400 : 502;
        const message = error instanceof McpLocalError && error.kind === 'auth' ? error.message : '启动 OAuth 登录失败';
        return { status, json: { error: message, auth, ...(authError && { authError }), ...(status === 409 && { redirectUri }) } };
      }
    }
    if (body != null && (!isObject(body) || Object.keys(body).some((key) => key !== 'forgetClient')
      || (Object.hasOwn(body, 'forgetClient') && typeof body.forgetClient !== 'boolean'))) {
      throw new McpInputError('forgetClient 必须是 true 或 false');
    }
    await manager.logoutOAuth(id, body?.forgetClient === true);
    return { status: 200, json: { server: describeOne(manager, id) } };
  }
  if (action === 'refresh') {
    method(req, 'POST');
    manager.checkPluginConnection(current);
    try {
      const result = await manager.refresh(id);
      return { status: 200, json: { server: describeOne(manager, id), refresh: { ok: true, count: result.count, rejected: result.rejected, summary: result.summary } } };
    } catch (error) {
      return { status: 200, json: { server: describeOne(manager, id), refresh: { ok: false, error: error.message } } };
    }
  }
  if (action === 'stop') {
    method(req, 'POST');
    await manager.stop(id);
    return { status: 200, json: { server: describeOne(manager, id) } };
  }
  if (action === 'logs') {
    method(req, 'GET');
    return { status: 200, json: { lines: manager.logs(id) } };
  }
  if (['resources', 'resource', 'prompts', 'prompts/get'].includes(action)) {
    if (match[3]) return null;
    try {
      return { status: 200, json: await contentApi(req, action, id, body, manager) };
    } catch (error) {
      if (error instanceof McpLocalError) throw new McpInputError(error.message, ['config', 'input_required'].includes(error.kind) ? 400 : 502);
      if (error instanceof RpcError) throw new McpInputError(`MCP 服务返回错误：${error.message}（${error.code}）`, 502);
      throw error;
    }
  }
  // tools/:name
  if (!match[3]) throw new McpInputError('要指定工具名', 404);
  method(req, 'PATCH');
  const name = decodeURIComponent(match[3]);
  const tool = manager.store.updateTool(id, name, body);
  if (!tool) throw new McpInputError('这个服务没有这个工具', 404);
  return { status: 200, json: { tool } };
}

async function contentApi(req, action, id, body, manager) {
  method(req, action === 'prompts/get' ? 'POST' : 'GET');
  switch (action) {
    case 'resources': {
      const resources = await manager.listResources(id);
      const templates = await manager.listResourceTemplates(id);
      return { resources, templates };
    }
    case 'resource': {
      const { searchParams } = new URL(req.url ?? '/', 'http://localhost');
      const uri = searchParams.get('uri');
      if (!uri?.trim()) throw new McpInputError('要指定资源 URI');
      const { contents } = await manager.readResource(id, uri);
      return { uri, ...resourceToText(contents) };
    }
    case 'prompts':
      return { prompts: await manager.listPrompts(id) };
    case 'prompts/get': {
      if (!isObject(body) || typeof body.name !== 'string' || !body.name.trim()) {
        throw new McpInputError('要指定提示模板名');
      }
      const { name, arguments: args = {} } = body;
      if (!isObject(args) || Object.values(args).some((value) => typeof value !== 'string' || value.length > 2000)) {
        throw new McpInputError('提示模板参数必须是对象，每项为不超过 2000 字的文字');
      }
      const prompt = (await manager.listPrompts(id)).find((item) => item.name === name);
      if (!prompt) throw new McpInputError('这个服务没有这个提示模板', 404);
      for (const arg of prompt.arguments) {
        if (arg.required && !Object.hasOwn(args, arg.name)) throw new McpInputError(`缺少必填参数「${arg.name}」`);
      }
      return promptToText(await manager.getPrompt(id, name, args));
    }
  }
}
