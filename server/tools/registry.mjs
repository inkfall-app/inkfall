import { BlockedError, fileTools, ToolError } from './files.mjs';
import { categoryProjector, localDiscoveryPolicy } from './discovery-policy.mjs';
import { searchInput, webSearchProblem, webTools } from './web.mjs';
import { DEFAULT_DOC_HOSTS } from './web-origin.mjs';
import { memoryTools } from './memory.mjs';
import { skillTools } from './skills.mjs';
import { reciprocalRankFusion } from '../semantic.mjs';
import { mcpToolName, readMcpResourceTool, toWorkbenchTools } from '../mcp/tools.mjs';
import { canReadWorkspaceImage, lookAtImageTool, readImageTextTool } from './vision.mjs';
import { execTools, fileCallRecord } from './exec-files.mjs';
import { createCommandTool, commandCallRecord } from './exec-command.mjs';
import { DEFAULT_EXEC_LIMITS } from './exec-limits.mjs';
import { DEFAULT_IMPORT_EXCLUDE } from './exec-wsl.mjs';
import { execGrantPolicy, execTrustedActive } from './exec-grants.mjs';
import { validId } from '../sessions/store.mjs';
import { outsideToolSource, toolSource } from './untrusted.mjs';
import { localTaskAvailable, proposeTaskTool } from './local-task.mjs';
import { extras } from '../extras.mjs';

// 工具注册表：决定当前这次对话给模型哪些工具、校验参数、执行、记日志。
// 设计见 docs/design/05-工具循环.md。

const MAX_LOG = 50;
// search_sessions 多个词时，补充"只含部分关键词"的对话最多几条
const PARTIAL_LIMIT = 5;
const LOG_RESULT_CHARS = 2000;
const calls = [];

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const sessionTools = [
  {
    name: 'search_sessions',
    group: 'sessions',
    core: true,
    readOnly: true,
    capability: 'read',
    description:
      '搜索用户过去在工作台里的聊天记录（标题、提问、回答）。用户提到"之前聊过""上次说的"时用。' +
      '多个词用空格隔开。按字面匹配；语义检索开着时同时按意思找（同义词、中英文都能搜到），两路合并排序。' +
      '不包含当前这个对话。只返回标题和命中片段，不返回完整对话。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '关键词，例如 "显存 llama" 或 "会话存储"' }
      },
      required: ['query']
    },
    async run(args, ctx) {
      // 正在进行的这个对话也在库里，不算"过去的聊天记录"
      const search = (query) => {
        let found;
        try {
          found = ctx.store.searchSessions(query);
        } catch (error) {
          throw new ToolError(error.message);
        }
        return ctx.sessionId ? found.filter((item) => item.id !== ctx.sessionId) : found;
      };
      const format = (item) => {
        const day = new Date(item.updatedAt).toISOString().slice(0, 10);
        return `- ${item.title || '（无标题）'}（${day}）${item.snippet ? `\n  ${item.snippet}` : ''}`;
      };

      const results = search(args.query);
      const terms = String(args.query).trim().split(/\s+/).filter(Boolean);
      // 多个词时另外按单个词搜，补上"只含部分词"的对话。
      // 实测（2026-11-17）：模型会中英混搭「鹈鹕 pelican」，漏掉只写了中文的对话；
      // 在结果里提示它分开再搜，3 次里只有 1 次照做，所以由工具直接补上。
      let partial = [];
      if (terms.length > 1) {
        const seen = new Set(results.map((item) => item.id));
        for (const term of terms) {
          for (const item of search(term)) {
            if (!seen.has(item.id)) {
              seen.add(item.id);
              partial.push(item);
            }
          }
        }
        partial = partial.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, PARTIAL_LIMIT);
      }

      // 语义检索（设计 07）：开着就和字面结果按排名合并成一个列表；没开就照旧，末尾说明
      let semanticNote = '';
      if (ctx.semantic) {
        const semantic = await ctx.semantic.search(String(args.query), { excludeId: ctx.sessionId });
        if (semantic.ok) {
          const merged = reciprocalRankFusion([[...results, ...partial], semantic.sessions]).slice(0, 10);
          const note = `按字面和按意思混合检索，越靠前越相关${semantic.note ? `；${semantic.note}` : ''}`;
          if (merged.length === 0) {
            return { content: `聊天记录里没有找到和「${args.query}」相关的对话（不含当前这个对话）。[${note}]` };
          }
          return { content: `${merged.map(format).join('\n')}\n[${note}]` };
        }
        semanticNote = `\n[${semantic.note}，只按字面匹配]`;
      }

      if (results.length === 0 && partial.length === 0) {
        return { content: `聊天记录里没有找到「${args.query}」（不含当前这个对话）。${semanticNote}` };
      }
      const sections = [];
      if (results.length > 0) {
        const shown = results.slice(0, 10);
        const more = results.length > shown.length
          ? `\n[已显示前 ${shown.length} 条，共找到 ${results.length}${results.length >= 50 ? '+' : ''} 条；加更多关键词可以缩小范围]`
          : '';
        sections.push(shown.map(format).join('\n') + more);
      } else {
        sections.push(`没有同时包含「${terms.join('」「')}」的对话。`);
      }
      if (partial.length > 0) {
        sections.push(`只包含其中部分关键词的对话（最多 ${PARTIAL_LIMIT} 条）：\n${partial.map(format).join('\n')}`);
      }
      return { content: sections.join('\n\n') + semanticNote };
    }
  }
];

/** 按 schema 检查参数；不合法时返回给模型看的原因，合法返回 null。不做任何修正。 */
export function validateArgs(tool, args) {
  if (!isObject(args)) return '参数必须是一个 JSON 对象';
  // MCP 工具的 schema 可能很复杂（嵌套、oneOf 等）：只查是对象，其余交给服务器（设计 10）
  if (tool.looseArgs) return null;
  const { properties = {}, required = [] } = tool.parameters;
  for (const key of required) {
    if (!Object.hasOwn(args, key)) return `缺少必填参数 ${key}`;
  }
  for (const [key, value] of Object.entries(args)) {
    const spec = properties[key];
    if (!spec) return `不认识的参数 ${key}（可用的参数：${Object.keys(properties).join('、')}）`;
    // 命令入口检查内存及时限，并在错误里给出本轮上限。
    if (tool.name === 'run_command' && (key === 'memory_mb' || key === 'timeout_ms')) continue;
    const ok =
      spec.type === 'string' ? typeof value === 'string'
        : spec.type === 'integer' ? Number.isSafeInteger(value)
          : spec.type === 'number' ? Number.isFinite(value)
            : spec.type === 'boolean' ? typeof value === 'boolean'
              : spec.type === 'object' ? isObject(value)
                : true;
    if (!ok) return `参数 ${key} 的类型不对，应该是 ${spec.type}`;
    if (typeof spec.minimum === 'number' && value < spec.minimum) {
      return `参数 ${key} 不能小于 ${spec.minimum}`;
    }
  }
  return null;
}

/** 两字片段打分的工具查找（零依赖；工具上百后换向量检索）。 */
export function searchTools(tools, query, limit = 3) {
  const text = String(query ?? '').toLowerCase().replace(/\s+/g, '');
  const grams = new Set();
  for (let i = 0; i < text.length - 1; i++) grams.add(text.slice(i, i + 2));
  if (text.length === 1) grams.add(text);
  return tools
    .filter((tool) => tool.isAvailable?.() !== false)
    .map((tool) => {
      const haystack = `${tool.name} ${tool.description}`.toLowerCase();
      let score = 0;
      for (const gram of grams) if (haystack.includes(gram)) score += 1;
      return { tool, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((item) => item.tool);
}

function metaTools(deferred, reasonFor, capabilityOf, command) {
  return [
    {
      name: 'tool_search',
      group: 'meta',
      core: true,
      readOnly: true,
      capability: 'read',
      description:
        '查找当前没有列出来的工具。需要某种能力而现有工具做不到时用。' +
        '返回最多 3 个候选工具的名称、说明和参数格式；找到后用 call_tool 调用。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '用几个关键词描述需要的能力，例如 "网页 读取"' }
        },
        required: ['query']
      },
      async run(args) {
        const found = searchTools(deferred.filter((tool) => !reasonFor(tool)), args.query);
        if (found.length === 0) return { content: '没有找到匹配的工具，换几个关键词再试；确实没有就直接告诉用户做不到。' };
        return {
          content: JSON.stringify(found.map((tool) => ({
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters
          })), null, 1),
          untrusted: found.some((tool) => tool.group === 'mcp'),
          outsideSource: found.some((tool) => tool.group === 'mcp') ? toolSource('tool_search', args) : undefined
        };
      }
    },
    {
      name: 'call_tool',
      group: 'meta',
      core: true,
      readOnly: true,
      capability: 'read',
      description: '调用未在列表中展开的工具。已知工具名和参数格式时可直接用 call_tool；不确定或定义有变化时先用 tool_search 查询。调用时会重新检查可用性和权限。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '已知的工具名，不确定时用 tool_search 查询' },
          arguments: { type: 'object', description: '符合该工具当前定义的参数对象' }
        },
        required: ['name', 'arguments']
      },
      async run(args, ctx) {
        const target = args.name === 'run_command' ? command : deferred.find((tool) => tool.name === args.name);
        if (!target) throw new ToolError(`没有这个工具：${args.name}。先用 tool_search 查找。`);
        const problem = validateArgs(target, args.arguments);
        if (problem) throw new ToolError(target.privateFileCall ? '文件操作参数不符合工具定义' : `${target.name}：${problem}`);
        const result = await runAllowed(target, args.arguments, ctx, reasonFor, capabilityOf);
        return { ...result, untrusted: result.untrusted ?? target.untrusted };
      }
    }
  ];
}

/**
 * 这次对话可用的工具。返回 { tools, unavailable, ctx }。
 * extraTools / extraCtx 只给测试用（放进非常驻工具验证披露机制；替换联网工具的 fetch 和 DNS）。
 */
export function buildToolset({
  config, store, route, profile, sessionId = null, semantic = null, mcp = null,
  webOrigins, images = [], uploads = null, vision = null, ocr = null, skills = null, extraTools = [], extraCtx = {},
  readOnly = false, modeSignal, getRoute = () => route, execFiles, execScope = execFiles?.scope.signal, execWsl,
  execRemote = true, remoteExecSignal, remote = config.remote,
  localModel, getLocalModel = () => localModel, localRunCurrent = () => true, discoveryPolicy = localDiscoveryPolicy
}) {
  const isReadOnly = () => readOnly || modeSignal?.aborted === true;
  const remoteExecProblem = () => {
    if (!config.tools.execOnRemote) return '外部路由不提供执行工具（tools.execOnRemote 未开启）';
    if (!config.tools.filesOnRemote) return '外部路由的执行工具需要先开启文件读取（tools.filesOnRemote）';
    if (!execRemote) return '当前会话未开启云端执行';
    if (remoteExecSignal?.aborted) return '本轮云端执行权限已撤销';
    if (!remote?.configured || !remote.host || !remote.model ||
        (remote.apiKey && (remote.host.includes(remote.apiKey) || remote.model.includes(remote.apiKey)))) {
      return '外部接口的外发目标不可用';
    }
    if (config.remote?.baseUrl !== remote.baseUrl || config.remote?.model !== remote.model) return '外发目标已变化';
    return null;
  };
  const ctx = {
    ...extras.toolContext(config),
    route, workspace: config.tools.workspace, store, sessionId, semantic,
    images, uploads, vision, ocr, modeSignal, readOnly, execFiles, execScope, execWsl,
    canReadWorkspaceImage: () => ctx.workspace === config.tools.workspace &&
      canReadWorkspaceImage(ctx.workspace, route, config.tools.filesOnRemote),
    allowRemoteVisionFallback: () => !isReadOnly() && (!execEnabled || ctx.execTrusted),
    memoryBudget: { used: 0, limit: 3 },
    // 技能库（设计 16）；skillReads 记这一轮 skill_view 读过的「名字/文件」，改技能前要读过
    skills, skillReads: new Set(),
    execImportExclude: config.exec?.importExclude ?? DEFAULT_IMPORT_EXCLUDE,
    execLimits: Object.freeze({ ...DEFAULT_EXEC_LIMITS, ...config.exec?.limits }),
    // 信任模式（设计 15 乙）：命令在 Windows 本机运行，按建工具集时的设置固定。
    execTrusted: execTrustedActive(config.tools),
    getSearchRemote: () => config.remote, searchBudget: { used: 0 },
    remoteExecSignal,
    remoteExecBaseUrl: route === 'remote' ? remote?.baseUrl : undefined,
    outbound: route === 'remote' && !remoteExecProblem() ? Object.freeze({ model: remote.model, host: remote.host }) : undefined,
    ...extraCtx
  };
  const commandTool = createCommandTool(ctx.execLimits, ctx.execTrusted);
  const getExecGrantPolicy = () => execGrantPolicy(config, getRoute(), getLocalModel());
  const grantPolicy = execGrantPolicy(config, route, localModel);
  // 本会话放行：云端一直可用；本地模型要在设置里打开 execLocalGrants
  ctx.execLocalGrants = route === 'direct' && config.tools.execLocal === true && config.tools.execLocalGrants === true;
  // 隔离环境里断网、默认内存的命令不弹确认（读过外部资料时照旧问）
  ctx.execAutoOffline = config.tools.execAutoOffline === true;
  // 放手模式（用户逐个对话开启）不受 execLocalGrants 限制：本地模型也能用
  const releaseOn = Boolean(execFiles?.grants && validId(sessionId) && execFiles.grants.release(sessionId, grantPolicy));
  if (execFiles && validId(sessionId) && !isReadOnly() && !execScope?.aborted && grantPolicy === getExecGrantPolicy() &&
      (ctx.outbound || ctx.execLocalGrants || releaseOn)) {
    ctx.execGrantBinding = execFiles.grants.bind(sessionId, grantPolicy, execRemote, false);
    ctx.getExecGrantPolicy = getExecGrantPolicy;
  }
  const execEnabled = (route === 'direct' ? config.tools.execLocal === true : Boolean(ctx.outbound)) &&
    (config.tools.execFiles || config.tools.execCommand) && Boolean(config.tools.workspace);
  ctx.webGated = execEnabled;
  ctx.webOrigins = webOrigins;
  ctx.webDocHosts = config.tools.webDocHosts ?? DEFAULT_DOC_HOSTS;
  const blockAll = !profile.capabilities.tools ? (profile.toolBlockReason ?? '当前模型档案没有开启工具能力')
    : null;
  const capabilityOf = (tool) => tool.capability === 'vision'
    ? (vision?.provider === 'local' ? 'read' : 'network')
    : tool.capability;
  const reasonFor = (tool, history = false, args) => {
    const settings = config.tools;
    const capability = capabilityOf(tool);
    if (capability === 'write' || capability === 'execute') {
      if (getRoute() !== route) return '外部路由不提供写入或执行工具（路由已变化）';
      if (route === 'direct' && settings.execLocal !== true) return '本机模型默认不能改文件或运行命令（设置 → 工具里可以打开）';
      if (route === 'remote') {
        const problem = remoteExecProblem();
        if (problem) return problem;
      }
    } else if (!['read', 'write-memory', 'network', 'mcp'].includes(capability)) {
      return '未声明有效的工具能力';
    }
    if (isReadOnly() && capability !== 'read') return '只读模式不提供此工具';
    if (blockAll) return blockAll;
    if (tool.privateFileCall && (!settings.execFiles || !execFiles?.journal || execScope?.aborted || ctx.workspace !== settings.workspace)) {
      return '工作区文件写入未启用或配置已变化';
    }
    if (tool === commandTool) {
      if (!settings.execCommand) return '隔离命令未启用（tools.execCommand）';
      if (!settings.workspace || execScope?.aborted || ctx.workspace !== settings.workspace) return '未选择工作区或执行配置已变化';
      if (!execFiles?.journal) return '文件快照存储不可用';
      if (execTrustedActive(settings) !== ctx.execTrusted) return '信任模式设置已变化';
      if (!ctx.execTrusted) {
        const problem = execWsl ? execWsl.problem() : 'WSL2 隔离后端不可用';
        if (problem) return problem;
      } else if (process.platform !== 'win32') {
        return '信任模式只支持 Windows';
      }
    }
    const execSearch = execEnabled && route === 'remote' && tool.name === 'web_search';
    // 信任模式下命令本身就能联网，执行回合不再暂停联网和 MCP；读外部资料后照样降权。
    // fetch_url 不暂停：模型自己写的网址由 web-origin.mjs 逐个把关（信任模式同样适用）。
    if (!history && execEnabled && !ctx.execTrusted && !execSearch && tool.name !== 'fetch_url' &&
        (capability === 'network' || capability === 'mcp')) {
      return '能改文件或跑命令时，这个工具暂停使用';
    }
    if (tool.name === 'recall_tool_result' && settings.archiveResults === false) return '工具结果归档已关闭';
    if (tool.group === 'skills' && !skills) return '技能库不可用';
    if (tool.group === 'task' && (!localTaskAvailable(route, config) || !validId(sessionId))) return '固定任务仅本机直连可用';
    if (tool === readImageTextTool) {
      if (!ocr || ocr.problem) return ocr?.problem ?? '本机 OCR 不可用';
      if (!history && images.length === 0 && !ctx.canReadWorkspaceImage()) return '这轮没有附件图片或可读工作区';
    }
    if (tool === lookAtImageTool) {
      if (!vision || vision.available === false || (vision.localConfigured === false && vision.provider === 'local' && !ctx.allowRemoteVisionFallback())) {
        return '没有配置看图模型';
      }
      if (!history && (images.length === 0 || profile.capabilities.vision) && !ctx.canReadWorkspaceImage()) return '这轮无需辅助看图';
    }
    if (tool.group === 'files') {
      if (!settings.workspace) return '没有指定工作区文件夹（tools.workspace）';
      if (route === 'remote' && !settings.filesOnRemote) {
        return '外部接口的文件类工具已关闭（开启 tools.filesOnRemote 后文件内容会发给外部服务）';
      }
    }
    if (tool.group === 'web' && !settings.web && !tool.excludedReason) return '联网工具已关闭（tools.web）';
    if (tool.name === 'web_search') {
      if (execSearch) {
        const problem = remoteExecProblem();
        if (problem) return problem;
      }
      return webSearchProblem(config, execSearch ? ctx.outbound.host : undefined);
    }
    if (route === 'remote') {
      if ((tool.group === 'memory' || tool.group === 'skills') && !settings.memoryOnRemote) {
        return '走外部接口时记忆工具默认关闭（记忆会发给外部服务；tools.memoryOnRemote 可打开）';
      }
      if (tool.group === 'sessions' && !settings.sessionsOnRemote) {
        return '走外部接口时聊天记录搜索默认关闭（聊天记录摘录会发给外部服务；tools.sessionsOnRemote 可打开）';
      }
      if (capability === 'mcp' && !settings.mcpOnRemote) return '走外部接口时 MCP 工具默认关闭（tools.mcpOnRemote 可打开）';
    }
    if (extensionTools.has(tool)) {
      const problem = extras.unavailable(tool, { route, config });
      if (problem) return problem;
    }
    if (tool.excludedReason) return tool.excludedReason;
    if (tool.mcp) {
      const problem = mcp.toolRouteProblem?.(tool.mcp.serverId, route, settings.mcpOnRemote === true);
      if (problem) return problem;
    }
    if (tool.isAvailable?.() === false) return '工具已停用或配置已变化';
    return (history && tool.historyProblem?.(args)) || null;
  };

  // MCP 的披露只读数据库。保留受限项的元数据，便于解释硬调为何被拒。
  const mcpTools = [];
  let projectCategories;
  if (mcp) {
    const options = { get mcpOnRemote() { return config.tools.mcpOnRemote === true; } };
    const { usable, excluded } = mcp.toolsFor(route, options);
    const converted = toWorkbenchTools(usable, mcp);
    mcpTools.push(...converted);
    if (route === 'direct') projectCategories = categoryProjector(discoveryPolicy, usable, converted, mcp);
    for (const { server, tool, reason } of excluded) {
      mcpTools.push({ name: mcpToolName(server.alias, tool.name), group: 'mcp', capability: 'mcp', excludedReason: reason });
    }
    const servers = blockAll || isReadOnly() ? [] : mcp.resourceServersFor(route, options);
    if (servers.length) mcpTools.push(readMcpResourceTool(servers, mcp, route, options));
  }

  const candidates = [...fileTools, ...execTools, commandTool, ...sessionTools, ...memoryTools, ...skillTools, ...extras.tools, ...webTools,
    lookAtImageTool, readImageTextTool, proposeTaskTool, ...mcpTools, ...extraTools];
  const registered = new Map(candidates.map((tool) => [tool.name, tool]));
  const mcpFallback = { group: 'mcp', capability: 'mcp', excludedReason: '当前没有可用的 MCP 工具' };
  const workbenchTool = (name) => registered.get(name)
    ?? (name === 'read_mcp_resource' || name?.startsWith('mcp_') ? mcpFallback : undefined);
  const blockReason = (name, history = false, args) => {
    if (name === 'recall_tool_result' && config.tools.archiveResults === false) return '工具结果归档已关闭';
    const tool = workbenchTool(name);
    if (tool) return reasonFor(tool, history, args);
    return history ? '当前没有登记此工具' : null;
  };
  const unavailable = [];
  const available = [];
  for (const tool of candidates) {
    if (tool === lookAtImageTool && (images.length === 0 || profile.capabilities.vision) && !ctx.canReadWorkspaceImage()) continue;
    const reason = reasonFor(tool);
    if (reason) {
      const { description: _, ...entry } = listed(tool);
      unavailable.push({ ...entry, reason });
    }
    else available.push(tool);
  }
  const core = available.filter((tool) => tool.core);
  const deferred = available.filter((tool) => !tool.core);
  const tools = deferred.length > 0 ? [...core, ...metaTools(deferred, reasonFor, capabilityOf, core.includes(commandTool) ? commandTool : null)] : core;
  return {
    tools, deferred, unavailable, ctx, blockReason, reasonFor, capabilityOf, isReadOnly,
    currentLocalTask: () => route === 'direct' && getRoute() === route && !execScope?.aborted &&
      config.llama?.host === '127.0.0.1' && config.tools.workspace === ctx.workspace &&
      getLocalModel() === localModel && localRunCurrent(),
    blocked: blockAll, execEnabled,
    archive: tools.length > 0 && config.tools.archiveResults !== false,
    currentTools(list = tools) {
      const current = list.filter((tool) => !reasonFor(tool) &&
        (tool.group !== 'meta' || tool.name === 'recall_tool_result' || deferred.some((item) => !reasonFor(item))));
      return projectCategories ? projectCategories(current, deferred, reasonFor, getRoute, isReadOnly) : current;
    }
  };
}

// label / groupLabel 只有扩展工具带：界面上没有对应翻译时用它显示
const listed = (tool) => ({ name: tool.name, group: tool.group, description: tool.description,
  ...(tool.label ? { label: tool.label } : {}), ...(tool.groupLabel ? { groupLabel: tool.groupLabel } : {}) });
const extensionTools = new Set(extras.tools);

export function describeToolset(toolset) {
  return {
    available: [...toolset.tools, ...(toolset.archive ? [recallTool(new Map())] : [])]
      .map(listed),
    archiveResults: toolset.archive,
    blocked: toolset.blocked,
    deferred: toolset.deferred.filter((tool) => tool.isAvailable?.() !== false)
      .map(listed),
    unavailable: toolset.unavailable
  };
}

/** 取回往轮被归档的工具结果。archived：本次请求里 编号 → 原文或执行状态。 */
export function recallTool(archived, historyReason) {
  return {
    name: 'recall_tool_result',
    group: 'meta',
    core: true,
    readOnly: true,
    capability: 'read',
    historyReason,
    description:
      '取回之前某次工具调用的完整结果。之前几轮里较长的工具结果只留了一行"结果已归档"的说明，原文不在对话里。' +
      '执行记录只能取回状态存根。其他工具只在对话里缺少所需细节时取回；文件、网页可能已经变化，要最新内容请重新调用原来的工具。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '归档说明里写的编号，例如 call_00_abc123' }
      },
      required: ['id']
    },
    async run(args) {
      const reason = historyReason?.(args.id);
      if (reason) throw new GateError('recall_tool_result', reason);
      const result = archived.get(args.id);
      if (result === undefined) {
        const known = [...archived.keys()].filter((id) => !historyReason?.(id));
        throw new ToolError(
          `没有编号为 ${args.id} 的归档结果。` +
          (known.length > 0 ? `现有编号：${known.join('、')}` : '这段对话里没有被归档的结果。')
        );
      }
      const entry = typeof result === 'string' ? { content: result } : result;
      if (entry.execHistory) return entry;
      return { ...entry, untrusted: true, source: `recall_tool_result ${entry.source ?? args.id}`,
        outsideSource: entry.outsideSource ? `recall_tool_result ${entry.outsideSource}` : undefined };
    }
  };
}

/** OpenAI function calling 格式的工具列表。 */
export function toOpenAITools(tools) {
  return tools.map((tool) => ({
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters }
  }));
}

function gateMessage(name, reason) {
  return `【工作台提示】工具 ${name} 已禁用：${reason}。`;
}

/** 工具并发完成后，发结果前重查权限，防止已经收好的结果晚到。 */
export function lateToolBlock(toolset, name, args, enteringReadOnly) {
  const target = name === 'call_tool' && typeof args?.name === 'string' ? args.name : name;
  const reason = toolset.blockReason(target)
    ?? (name === 'recall_tool_result'
      ? toolset.tools.find((item) => item.name === name)?.historyReason?.(args?.id)
      : null)
    ?? (name === 'tool_search' && enteringReadOnly ? '会话已切入只读模式，请重新搜索工具' : null);
  return reason && gateMessage(target, reason);
}

class GateError extends ToolError {
  constructor(name, reason) {
    super(gateMessage(name, reason));
  }
}

async function runAllowed(tool, args, ctx, reasonFor, capabilityOf) {
  const checkCapability = () => {
    const reason = reasonFor?.(tool);
    if (reason) throw new GateError(tool.name, reason);
  };
  checkCapability();
  const capability = capabilityOf?.(tool) ?? tool.capability;
  const signals = [ctx.signal, capability !== 'read' ? ctx.modeSignal : undefined].filter(Boolean);
  const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
  try {
    const result = await tool.run(args, { ...ctx, signal, checkCapability });
    const sourceArgs = tool.name === 'web_search' ? searchInput(args, ctx.getSearchRemote?.()?.apiKey) : args;
    const outsideSource = result.outsideSource ?? (!result.denied &&
      outsideToolSource(tool.name, sourceArgs, { group: tool.group, origin: result.source }));
    return outsideSource ? { ...result, outsideSource } : result;
  } finally {
    checkCapability();
  }
}

/**
 * 执行一次调用。永不抛错：出错也返回 { content, isError: true }，让模型自己换做法。
 * rawArguments 是模型给的 JSON 字符串。
 */
export function executeTool(toolset, name, rawArguments) {
  const turn = toolset.ctx.execTurn;
  let target = name;
  if (turn && name === 'call_tool') {
    try { target = JSON.parse(rawArguments)?.name; } catch { /* 由执行入口报告参数错误 */ }
  }
  if (!turn || !['write_file', 'edit_file', 'run_command', 'read_file', 'list_dir', 'search_files'].includes(target)) {
    return executeOneTool(toolset, name, rawArguments);
  }
  const result = turn.toolQueue.then(async () => {
    const output = await executeOneTool(toolset, name, rawArguments, turn.toolsDisabled ? target : undefined);
    if (turn.toolsDisabled) return output;
    const previous = turn.repeatError;
    const text = JSON.stringify([output.content, output.notes?.[0]?.replace(/，\d+ ms$/u, '')]);
    const count = previous?.target === target && previous.text === text ? previous.count + 1 : 1;
    turn.repeatError = output.isError ? { target, text, count } : null;
    if (!output.isError) return output;
    if (count === 5) {
      turn.toolsDisabled = true;
      return { ...output, turnNotice: '同样的错误已出现 5 次，本轮的工作区文件和命令工具已停用。' };
    }
    if (count === 3) return { ...output, turnNotice: '同样的错误已出现 3 次，先停下来向用户说明情况。' };
    return output;
  });
  turn.toolQueue = result.catch(() => {});
  return result;
}

async function executeOneTool(toolset, name, rawArguments, disabledTarget) {
  const started = Date.now();
  let args;
  let result;
  let logSizes = false;
  let fileLog;
  let commandLog;
  let searchCount;
  let searchDisplay;
  let blocked = false;
  let fileCall = fileCallRecord(name);
  let commandCall = commandCallRecord(name);
  let search = name === 'web_search';
  const key = toolset.ctx.getSearchRemote?.()?.apiKey;
  const tool = toolset.tools.find((item) => item.name === name);
  try {
    if (disabledTarget) throw new GateError(disabledTarget, '连续 5 次出现同样的错误，本轮执行工具已停用');
    const reason = toolset.blockReason?.(name);
    if (reason) throw new GateError(name, reason);
    try {
      args = rawArguments === '' ? {} : JSON.parse(rawArguments);
    } catch {
      throw new ToolError('参数不是合法的 JSON');
    }
    fileCall = fileCallRecord(name, args);
    commandCall = commandCallRecord(name, args);
    search ||= name === 'call_tool' && args?.name === 'web_search';
    if (name === 'call_tool' && typeof args?.name === 'string') {
      const targetReason = toolset.blockReason?.(args.name);
      if (targetReason) throw new GateError(args.name, targetReason);
    }
    if (toolset.isReadOnly?.() && (name === 'tool_search' || name === 'call_tool') &&
        !toolset.deferred.some((item) => !toolset.reasonFor(item))) {
      throw new GateError(name, '只读模式下没有可用的待披露工具');
    }
    if (!tool) throw new ToolError(`没有这个工具：${name}`);
    const problem = validateArgs(tool, args);
    if (problem) throw new ToolError(fileCall || commandCall ? '执行操作参数不符合工具定义'
      : search ? '搜索参数不符合工具定义（query 为文字，count 为 1–10 的整数）' : problem);
    const output = await runAllowed(tool, args, { ...toolset.ctx, logToolSizes: () => { logSizes = true; } },
      toolset.reasonFor, toolset.capabilityOf);
    fileLog = output.fileLog;
    commandLog = output.commandLog;
    searchCount = output.searchCount;
    searchDisplay = output.searchDisplay;
    const untrusted = output.untrusted ?? tool.untrusted ?? false;
    result = {
      content: output.content,
      untrusted,
      ...(output.outsideSource ? { outsideSource: output.outsideSource } : {}),
      ...(output.workspaceRead ? { workspaceRead: true } : {}),
      // 'deny' | 'timeout' | 'cancelled' | 'unavailable'；旧写法 true 当作拒绝
      ...(output.denied ? { denied: output.denied === true ? 'deny' : output.denied } : {}),
      ...(untrusted ? { source: output.source ?? (search
        ? toolSource('web_search', searchInput(name === 'call_tool' ? args.arguments : args, key))
        : toolSource(name, args)) } : {}),
      ...(output.notes?.length ? { notes: output.notes } : {}),
      ...(output.execStatus ? { execStatus: output.execStatus } : {}),
      isError: Boolean(output.isError),
      // remember 记下的编号：界面卡片上的「撤销」用
      ...(typeof output.memoryId === 'string' ? { memoryId: output.memoryId } : {}),
      // remember 改写旧记忆的快照编号：卡片上的「撤销改写」用
      ...(typeof output.memoryRevisionId === 'string' ? { memoryRevisionId: output.memoryRevisionId } : {}),
      // skill_manage 的版本编号：界面卡片上的「撤销」用
      ...(typeof output.skillVersionId === 'string' ? { skillVersionId: output.skillVersionId } : {})
    };
  } catch (error) {
    if (error instanceof GateError) { blocked = true; args = null; }
    result = {
      ...(blocked || error instanceof BlockedError ? { blocked: true } : {}),
      content: error instanceof GateError ? error.message
        : `错误：${error instanceof ToolError ? error.message : `工具内部出错（${error.message}）`}`,
      isError: true,
      untrusted: false
    };
  }
  const elapsedMs = Date.now() - started;
  const searchArgs = search && !blocked ? searchInput(name === 'call_tool' ? args?.arguments : args, key) : null;
  const loggedArgs = blocked ? null
    : commandCall ? { ...(commandCall.input.arguments ?? commandCall.input), ...commandLog }
      : fileCall ? { ...(fileCall.input.arguments ?? fileCall.input), ...fileLog }
      : search ? searchArgs
        : logSizes ? { chars: rawArguments.length } : isObject(args) ? args : null;
  const loggedResult = commandCall ? commandLog?.status ?? (blocked ? 'blocked' : 'error')
    : searchCount !== undefined ? `成功，${searchCount} 条结果`
      : logSizes ? `MCP 采样工具结果 ${result.content.length} 字` : result.content;
  const loggedName = commandCall?.tool ?? fileCall?.tool ?? (search ? 'web_search' : name);
  calls.push({
    ts: new Date().toISOString(),
    name: loggedName,
    arguments: loggedArgs,
    isError: result.isError,
    elapsedMs,
    result: loggedResult.length > LOG_RESULT_CHARS
      ? `${loggedResult.slice(0, LOG_RESULT_CHARS)}…[日志截断]`
      : loggedResult
  });
  if (calls.length > MAX_LOG) calls.splice(0, calls.length - MAX_LOG);
  // 落盘的日志（设计 05 第 5 步）：记日志出错不能影响工具本身
  try {
    toolset.ctx.store?.logToolCall?.({
      name: loggedName, args: loggedArgs, isError: result.isError, elapsedMs, result: loggedResult,
      sessionId: toolset.ctx.sessionId ?? null
    });
  } catch (error) {
    console.error(`工具日志写入失败：${error.message}`);
  }
  const resultArgs = search ? (name === 'call_tool' ? { name: 'web_search', arguments: searchArgs } : searchArgs) : args;
  return { ...result, args: blocked ? null : commandCall?.input ?? fileCall?.input ?? resultArgs ?? null, elapsedMs,
    ...(searchDisplay ? { searchDisplay } : {}) };
}

export function recentToolCalls() {
  return structuredClone(calls);
}
