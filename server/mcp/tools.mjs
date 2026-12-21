// MCP 工具 → 工作台工具（设计 10「进工具循环」）：名字、说明、审批、结果转换。

import { createHash } from 'node:crypto';
import { ToolError } from '../tools/files.mjs';
import { McpLocalError, RpcError } from './jsonrpc.mjs';
import { imageText, kb, resourceLinkText, resourceToText } from './content.mjs';

const MAX_NAME = 64;
const MAX_RESULT_CHARS = 20_000;
const MAX_DESCRIPTION = 2000;

/** mcp_<简称>_<原名>：只留字母数字 _ -；改过或超长就截断再加短指纹，保证不撞。 */
export function mcpToolName(alias, name) {
  const base = `mcp_${alias}_${name}`;
  const clean = base.replace(/[^A-Za-z0-9_-]/g, '_');
  if (clean === base && clean.length <= MAX_NAME) return clean;
  const tag = createHash('sha256').update(base).digest('hex').slice(0, 6);
  return `${clean.slice(0, MAX_NAME - 7)}_${tag}`;
}

/** tools/call 的结果 → 给模型看的文字。 */
export function formatResult(result) {
  const parts = [];
  for (const item of result.content ?? []) {
    switch (item.type) {
      case 'text':
        if (typeof item.text === 'string') parts.push(item.text);
        break;
      case 'image':
        parts.push(imageText(item));
        break;
      case 'audio':
        parts.push(`[音频 ${item.mimeType ?? ''} 约 ${kb(item.data)} KB，当前模型听不了]`);
        break;
      case 'resource_link':
        parts.push(resourceLinkText(item));
        break;
      case 'resource': {
        const res = item.resource ?? {};
        if (typeof res.text === 'string') parts.push(`[资源 ${res.uri ?? ''}]\n${res.text}`);
        else parts.push(`[资源 ${res.uri ?? ''}（${res.mimeType ?? '二进制'}，约 ${kb(res.blob)} KB，没有文字内容）]`);
        break;
      }
      default:
        parts.push(`[不认识的内容类型：${String(item.type)}]`);
    }
  }
  if (result.structuredContent !== undefined && !parts.some((part) => part.trim() !== '')) {
    parts.push(JSON.stringify(result.structuredContent, null, 1));
  }
  const text = parts.join('\n');
  return {
    content: text.length ? text.slice(0, MAX_RESULT_CHARS).toWellFormed() : '（工具没有返回内容）',
    untrusted: text.length > 0,
    ...(text.length > MAX_RESULT_CHARS ? { notes: [`结果有 ${text.length} 字，只给出前 ${MAX_RESULT_CHARS} 字`] } : {}),
    isError: result.isError === true
  };
}

const DENIED = {
  deny: '用户拒绝了这次调用。不要换别的办法去做同一件事；需要的话问用户原因。',
  timeout: '5 分钟内用户没有批准，按拒绝处理。',
  cancelled: '这次调用被取消了（用户停止了回复）。',
  unavailable: '这个工具每次调用都要用户批准，但当前没有能批准的界面。'
};

function externalError(error, source) {
  const rpc = error instanceof RpcError;
  const content = rpc ? error.message : error?.externalText;
  if (typeof content !== 'string' || !content) return;
  const status = rpc ? `（${error.code}）` : error.httpStatus ? `（HTTP ${error.httpStatus}）` : '';
  return { content, source, untrusted: true, isError: true, notes: [`MCP 服务返回错误${status}`] };
}

function currentPluginServer(expected, manager) {
  const server = manager.store.getServer(expected.id);
  if (server?.enabled && !server.pluginLocked && server.updatedAt === expected.updatedAt) return server;
}

/**
 * 把 manager.toolsFor 的结果变成工具注册表能用的工具。
 * 调用前问用户（approval = ask）：ctx.approve({ ... }) → 'once' | 'always' | 'deny' | 'timeout' | 'cancelled'。
 */
export function toWorkbenchTools(usable, manager) {
  const taken = new Set();
  return usable.map(({ server, tool }) => {
    let name = mcpToolName(server.alias, tool.name);
    if (taken.has(name)) name = `${name.slice(0, MAX_NAME - 7)}_${createHash('sha256').update(`${server.id}/${tool.name}`).digest('hex').slice(0, 6)}`;
    taken.add(name);
    const description = `${tool.description || tool.title || tool.name}`.slice(0, MAX_DESCRIPTION);
    const currentTool = () => {
      const current = manager.store.getTool(server.id, tool.name);
      if (current?.state !== 'enabled') return;
      if (!server.ownerPlugin || (current.hash === tool.hash && currentPluginServer(server, manager)?.pluginToolsSynced)) {
        return current;
      }
    };
    const requireCurrent = () => {
      const current = currentTool();
      if (current) return current;
      throw new ToolError(server.ownerPlugin ? '插件的 MCP 服务已停用或配置已变化' : '这个工具已被停用');
    };
    return {
      name,
      group: 'mcp',
      capability: 'mcp',
      core: false,
      readOnly: tool.annotations?.readOnlyHint === true, // 只是服务自己说的，不当真（规范：标注不可信）
      // 外部资料外壳只包真正从服务拿到的结果（run 返回 untrusted），拒绝之类的提示不包
      looseArgs: true, // 参数只查是对象，其余交给服务器
      mcp: { serverId: server.id, alias: server.alias, tool: tool.name },
      ...(server.ownerPlugin && { isAvailable: () => Boolean(currentTool()) }),
      description: `（外部 MCP 服务「${server.alias}」提供，调用前要经用户批准）${description}`,
      parameters: tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : { type: 'object' },
      async run(args, ctx) {
        // 每次都读最新的设置：同一轮里刚点了"总是允许"，后面的调用就不再问
        const current = requireCurrent();
        if (current.approval !== 'always') {
          const decision = ctx.approve
            ? await ctx.approve({
              server: server.alias, serverId: server.id, tool: tool.name, toolTitle: tool.title || '', workbenchName: name,
              description: tool.description.slice(0, 500), input: args
            })
            : 'unavailable';
          ctx.checkCapability?.();
          if (decision !== 'always' && decision !== 'once') return { content: DENIED[decision] ?? DENIED.deny, isError: true, denied: decision };
          if (server.ownerPlugin) requireCurrent();
          if (decision === 'always') manager.store.updateTool(server.id, tool.name, { approval: 'always' });
        }
        ctx.checkCapability?.();
        let result;
        try {
          result = await manager.callTool(server.id, tool.name, args, {
            signal: ctx.signal, ctx,
            onProgress: ctx.mcpSend && ctx.toolCallId
              ? (progress) => ctx.mcpSend({ type: 'x_tool_progress', toolCallId: ctx.toolCallId, ...progress })
              : undefined
          });
        } catch (error) {
          const output = externalError(error, `${name} ${server.alias}`);
          if (output) return output;
          if (error instanceof McpLocalError && error.kind === 'auth') throw new ToolError(error.message);
          if (error instanceof McpLocalError) throw new ToolError(`MCP 服务「${server.alias}」：${error.message}`);
          throw new ToolError(`MCP 服务「${server.alias}」：${error.message}`);
        }
        return { ...formatResult(result), source: `${name} ${server.alias}` };
      }
    };
  });
}

/** 模型主动读资源时，每次都要用户批准。 */
export function readMcpResourceTool(servers, manager, route, options) {
  const name = 'read_mcp_resource';
  const byAlias = new Map(servers.map((server) => [server.alias, server]));
  const visibleServers = () => servers.filter((server) => !server.ownerPlugin || currentPluginServer(server, manager));
  const serverProblem = (alias) => {
    const server = byAlias.get(alias);
    const current = server && manager.store.getServer(server.id);
    if (!current || current.alias !== alias) return `没有可用的 MCP 服务「${alias}」`;
    const problem = manager.resourceServerProblem(current, route, options);
    if (problem) return problem;
    if (server.ownerPlugin && server.updatedAt !== current.updatedAt) return '插件的 MCP 配置已变化';
    return null;
  };
  const checkServer = (alias) => {
    const problem = serverProblem(alias);
    if (problem) throw new ToolError(problem);
    return byAlias.get(alias).id;
  };
  return {
    name,
    group: 'mcp',
    historyProblem: (args) => serverProblem(args?.server),
    core: false,
    readOnly: true,
    capability: 'mcp',
    ...(servers.some((server) => server.ownerPlugin) && { isAvailable: () => visibleServers().length > 0 }),
    get description() {
      const aliases = visibleServers().map((server) => server.alias).join('、');
      return `读取用户的 MCP 服务中的资源。可用的服务简称：${aliases}。每次读取前都要经用户批准。`;
    },
    parameters: {
      type: 'object',
      properties: {
        server: { type: 'string', description: 'MCP 服务的简称' },
        uri: { type: 'string', description: '资源的 URI' }
      },
      required: ['server', 'uri']
    },
    async run({ server, uri }, ctx) {
      if (!uri.trim()) throw new ToolError('要指定资源 URI');
      const id = checkServer(server);
      const decision = ctx.signal?.aborted ? 'cancelled'
        : ctx.approve ? await ctx.approve({
          server, serverId: id, tool: name, toolTitle: '读取 MCP 资源', workbenchName: name,
          description: '读取指定 URI 的资源并交给模型。', input: { uri }, allowAlways: false
        }) : 'unavailable';
      ctx.checkCapability?.();
      if (ctx.signal?.aborted) return { content: DENIED.cancelled, isError: true, denied: 'cancelled' };
      if (decision !== 'once') return { content: DENIED[decision] ?? DENIED.deny, isError: true, denied: decision };

      checkServer(server);
      try {
        const { contents } = await manager.readResource(id, uri, { signal: ctx.signal, ctx });
        const { text, notes } = resourceToText(contents, MAX_RESULT_CHARS, { separateNotes: true });
        return { content: text || '（资源没有返回内容）', notes, untrusted: text.length > 0 };
      } catch (error) {
        if (error instanceof McpLocalError && error.kind === 'cancelled') {
          return { content: DENIED.cancelled, isError: true, denied: 'cancelled' };
        }
        const output = externalError(error, `${name} ${server}`);
        if (output) return output;
        if (error instanceof McpLocalError && error.kind === 'auth') throw new ToolError(error.message);
        throw new ToolError(`MCP 服务「${server}」：${error.message}`);
      }
    }
  };
}
