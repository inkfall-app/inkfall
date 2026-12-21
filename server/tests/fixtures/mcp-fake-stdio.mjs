// 假的本机 MCP 服务（只给 mcp.test.mjs 用）。第一个参数选模式：
//   modern        新版（2026-07-28），无握手，每个请求查 _meta
//   legacy        旧版，探测请求回 -32601，要先 initialize
//   legacy-silent 旧版，握手之前的请求一概不回
//   legacy-crash  旧版，握手之前收到不认识的请求就退出
import { createInterface } from 'node:readline';
import { fakeContent } from './mcp-fake-content.mjs';

const mode = process.argv[2] ?? 'modern';
const modern = mode === 'modern';
const contentCapabilities = process.env.FAKE_NO_CONTENT ? {} : { resources: {}, prompts: {} };
const V = 'io.modelcontextprotocol/protocolVersion';
let initialized = false;
let pingAnswered = false;
let lastCancel = null;
let serverRequestId = 900;

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message, data) => send({ jsonrpc: '2.0', id, error: { code, message, data } });
const text = (value) => ({ content: [{ type: 'text', text: value }] });

process.stderr.write(`fake ${mode} started\n`);

const TOOLS_PAGE_1 = [
  // FAKE_ECHO_NOTE：模拟服务更新后说明变了（实测"变了 → 新旧对比"用）
  { name: 'echo', description: `原样返回参数${process.env.FAKE_ECHO_NOTE ?? ''}`, inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
  { name: 'slow', description: '永远不回', inputSchema: { type: 'object' } }
];
const TOOLS_PAGE_2 = [
  { name: 'add', inputSchema: { type: 'object', properties: { a: { type: 'integer' }, b: { type: 'integer' } } } },
  { name: 'fail', inputSchema: { type: 'object' } },
  { name: 'ask', inputSchema: { type: 'object' } },
  { name: 'last_cancel', inputSchema: { type: 'object' } },
  { name: 'die', inputSchema: { type: 'object' } },
  { name: 'meta', inputSchema: { type: 'object' } },
  { name: 'got_ping', inputSchema: { type: 'object' } },
  // stdio 上 x-mcp-header 可以忽略：标错了也不该被剔除
  { name: 'stdio_header', inputSchema: { type: 'object', properties: { list: { type: 'array', items: { type: 'string', 'x-mcp-header': 'Bad' } } } } }
];

function onRequest(message) {
  const { id, method } = message;
  const params = message.params ?? {};
  if (modern) {
    if (params._meta?.[V] !== '2026-07-28') return fail(id, -32022, 'Unsupported protocol version', { supported: ['2026-07-28'], requested: params._meta?.[V] });
    if (!params._meta['io.modelcontextprotocol/clientCapabilities']) return fail(id, -32021, 'Missing client capabilities');
  } else if (!initialized && method !== 'initialize') {
    if (mode === 'legacy-silent') return undefined;
    if (mode === 'legacy-crash') {
      process.stderr.write(`unknown method before init: ${method}\n`);
      process.exit(3);
    }
    return fail(id, -32601, `Method not found: ${method}`);
  }

  switch (method) {
    case 'server/discover':
      if (!modern) return fail(id, -32601, 'Method not found');
      return reply(id, {
        supportedVersions: ['2026-07-28'],
        capabilities: { tools: {}, ...contentCapabilities },
        instructions: '假服务的说明',
        _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'fake-modern', version: '1.0.0' } }
      });
    case 'initialize':
      if (modern) return fail(id, -32601, 'initialize is not a method in 2026-07-28');
      return reply(id, {
        protocolVersion: '2025-06-18',
        capabilities: { tools: { listChanged: true }, ...contentCapabilities },
        serverInfo: { name: `fake-${mode}`, version: '0.9.0' },
        instructions: '旧版假服务'
      });
    case 'ping':
      return reply(id, {});
    case 'tools/list':
      if (params.cursor === 'page2') return reply(id, { tools: TOOLS_PAGE_2 });
      return reply(id, { tools: TOOLS_PAGE_1, nextCursor: 'page2' });
    case 'tools/call':
      return onCall(id, params);
    default: {
      const result = fakeContent(method, params);
      if (result) return reply(id, result);
      return fail(id, -32601, `Method not found: ${method}`);
    }
  }
}

function onCall(id, params) {
  const args = params.arguments ?? {};
  switch (params.name) {
    case 'echo': return reply(id, text(JSON.stringify(args)));
    case 'slow': return undefined;
    case 'add': return reply(id, { ...text(String(args.a + args.b)), structuredContent: { sum: args.a + args.b } });
    case 'fail': return reply(id, { ...text('出错了：故意的'), isError: true });
    case 'ask': return reply(id, { resultType: 'input_required', inputRequests: { q: { method: 'elicitation/create', params: { message: '你是谁？' } } } });
    case 'last_cancel': return reply(id, text(JSON.stringify(lastCancel)));
    case 'die':
      process.stderr.write('dying on purpose\n');
      process.exit(7);
      return undefined;
    case 'meta': return reply(id, text(JSON.stringify(params._meta ?? null)));
    case 'got_ping': return reply(id, text(String(pingAnswered)));
    case 'argv': return reply(id, text(JSON.stringify(process.argv.slice(2))));
    default: return fail(id, -32602, `Unknown tool: ${params.name}`);
  }
}

function onNotification(message) {
  if (message.method === 'notifications/initialized') {
    initialized = true;
    // 旧版服务器可以反过来发请求：发个 ping，再发个"工具变了"
    send({ jsonrpc: '2.0', id: `srv-${serverRequestId++}`, method: 'ping' });
    send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
  } else if (message.method === 'notifications/cancelled') {
    lastCancel = message.params ?? null;
  }
}

// FAKE_START_DELAY_MS：模拟启动很慢的服务（npx 首次下载、加载大依赖）；这期间收到的消息先攒着
function listen() {
  const rl = createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const message = JSON.parse(line);
    if (typeof message.method === 'string' && message.id !== undefined) onRequest(message);
    else if (typeof message.method === 'string') onNotification(message);
    else if (typeof message.id === 'string' && message.id.startsWith('srv-')) pingAnswered = Object.hasOwn(message, 'result');
  });
  rl.on('close', () => process.exit(0));
}
setTimeout(listen, Number(process.env.FAKE_START_DELAY_MS ?? 0));
