// MCP 客户端核心（docs/design/10-MCP.md 第 1 步）：两代协议 × 两种连接，用自己写的假服务离线测。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  McpClient, checkServerUrl, encodeHeaderValue, headerParams
} from '../mcp/client.mjs';
import { buildEnv, escapeCmdArgument, LaunchError, resolveLaunch } from '../mcp/launch.mjs';
import { McpLocalError, RpcError } from '../mcp/jsonrpc.mjs';
import { BLOB_URI, TEXT_URI, fakeContent } from './fixtures/mcp-fake-content.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, 'fixtures', 'mcp-fake-stdio.mjs');
const V = 'io.modelcontextprotocol/protocolVersion';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const stdioClient = (mode, options = {}) => new McpClient(
  { transport: 'stdio', command: 'node', args: [FAKE, mode] },
  { closeGraceMs: 1000, ...options }
);
const textOf = (result) => result.content.map((item) => item.text).join('');

// ---------- 启动命令 ----------

test('启动命令：npx / node 用当前 node，.cmd 经 cmd.exe 且逐个转义，找不到就报错', { skip: process.platform !== 'win32' }, () => {
  const execPath = 'C:\\node\\node.exe';
  const files = new Set([
    'C:\\node\\node_modules\\npm\\bin\\npx-cli.js',
    'C:\\tools\\srv.cmd',
    'C:\\tools\\uvx.exe'
  ]);
  const options = {
    platform: 'win32', execPath, env: { Path: 'C:\\tools', PATHEXT: '.EXE;.CMD' }, exists: (file) => files.has(file)
  };

  const npx = resolveLaunch('npx', ['-y', '@modelcontextprotocol/server-everything'], options);
  assert.equal(npx.file, execPath);
  assert.deepEqual(npx.args, ['C:\\node\\node_modules\\npm\\bin\\npx-cli.js', '-y', '@modelcontextprotocol/server-everything']);
  assert.match(npx.warnings.join(), /没写版本号/);
  assert.deepEqual(resolveLaunch('npx', ['-y', '@modelcontextprotocol/server-everything@2026.1.2'], options).warnings, []);

  const node = resolveLaunch('node', ['server.js'], options);
  assert.equal(node.file, execPath);

  const uvx = resolveLaunch('uvx', ['mcp-server-fetch'], options);
  assert.equal(uvx.file, 'C:\\tools\\uvx.exe');
  assert.equal(uvx.windowsVerbatimArguments, false);
  assert.match(uvx.warnings.join(), /没写版本号/);

  const cmd = resolveLaunch('srv', ['a&b', 'say "hi"'], options);
  assert.equal(cmd.file, 'cmd.exe');
  assert.equal(cmd.windowsVerbatimArguments, true);
  assert.deepEqual(cmd.args.slice(0, 3), ['/d', '/s', '/c']);
  // & 和引号都被 ^ 转义，cmd 不会把它当成第二条命令
  assert.equal(cmd.args[3], '"C:\\tools\\srv.cmd ^"a^&b^" ^"say^ \\^"hi\\^"^""');
  assert.match(cmd.warnings.join(), /批处理/);

  assert.equal(escapeCmdArgument('x\\'), '^"x\\\\^"');
  assert.throws(() => resolveLaunch('nope', [], options), LaunchError);
  assert.throws(() => resolveLaunch('', [], options), LaunchError);
  assert.throws(() => resolveLaunch('node', [1], options), LaunchError);
});

test('子进程环境：只给系统必需的变量 + 服务自己的，工作台的密钥不传过去', () => {
  const base = { Path: 'C:\\bin', SystemRoot: 'C:\\Windows', OPENAI_API_KEY: 'sk-secret', RELAY_KEY: 'x' };
  const env = buildEnv({ GITHUB_TOKEN: 't', path: 'D:\\own' }, base, 'win32');
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.RELAY_KEY, undefined);
  assert.equal(env.SystemRoot, 'C:\\Windows');
  assert.equal(env.GITHUB_TOKEN, 't');
  // Windows 上变量名不分大小写：服务自己配的 path 顶掉系统的 PATH，只留一个
  assert.deepEqual(Object.keys(env).filter((key) => key.toLowerCase() === 'path'), ['path']);
  assert.equal(env.path, 'D:\\own');
});

// ---------- HTTP 头 ----------

test('x-mcp-header：只认 properties 直连、string/integer/boolean、不重复的合法头名', () => {
  const ok = headerParams({
    type: 'object',
    properties: {
      region: { type: 'string', 'x-mcp-header': 'Region' },
      opts: { type: 'object', properties: { verbose: { type: 'boolean', 'x-mcp-header': 'Verbose' } } },
      count: { type: ['integer', 'null'], 'x-mcp-header': 'Count' }
    }
  });
  assert.deepEqual(ok.params.map((item) => [item.name, item.path.join('.')]), [['Region', 'region'], ['Verbose', 'opts.verbose'], ['Count', 'count']]);
  const bad = (schema) => headerParams({ type: 'object', properties: schema }).error;
  assert.match(bad({ list: { type: 'array', items: { type: 'string', 'x-mcp-header': 'X' } } }), /不在 properties 直连/);
  assert.match(bad({ n: { type: 'number', 'x-mcp-header': 'N' } }), /只允许/);
  assert.match(bad({ a: { type: 'string', 'x-mcp-header': 'Dup' }, b: { type: 'string', 'x-mcp-header': 'dup' } }), /重复/);
  assert.match(bad({ a: { type: 'string', 'x-mcp-header': 'has space' } }), /不是合法的头名/);
  assert.match(bad({ a: { anyOf: [{ type: 'string', 'x-mcp-header': 'A' }] } }), /不在 properties 直连/);
  assert.match(headerParams({ type: 'string', 'x-mcp-header': 'Root' }).error, /不在 properties 直连/);
  // enum / default 里的东西是数据，不是 schema
  assert.deepEqual(headerParams({ type: 'object', default: { 'x-mcp-header': 'no' } }).params, []);
});

test('头值编码：照规范的例子', () => {
  assert.equal(encodeHeaderValue('us-west1'), 'us-west1');
  assert.equal(encodeHeaderValue('Hello, 世界'), '=?base64?SGVsbG8sIOS4lueVjA==?=');
  assert.equal(encodeHeaderValue(' padded '), '=?base64?IHBhZGRlZCA=?=');
  assert.equal(encodeHeaderValue('line1\nline2'), '=?base64?bGluZTEKbGluZTI=?=');
  assert.equal(encodeHeaderValue('=?base64?literal?='), '=?base64?PT9iYXNlNjQ/bGl0ZXJhbD89?=');
});

test('远程地址：只允许 https，本机地址可以 http', () => {
  assert.equal(checkServerUrl('https://example.com/mcp'), 'https://example.com/mcp');
  assert.equal(checkServerUrl('http://127.0.0.1:9000/mcp'), 'http://127.0.0.1:9000/mcp');
  assert.equal(checkServerUrl('http://localhost:9000/mcp'), 'http://localhost:9000/mcp');
  assert.throws(() => checkServerUrl('http://example.com/mcp'), /只能用 https/);
  assert.throws(() => checkServerUrl('file:///etc/passwd'), /只能用 https/);
  assert.throws(() => checkServerUrl('不是地址'), /格式不对/);
});

// ---------- 本机（stdio） ----------

test('stdio 新版：探测、翻页列工具、调用、_meta、执行错误、追问、协议错误', async () => {
  const client = stdioClient('modern');
  try {
    const info = await client.connect();
    assert.equal(info.era, 'modern');
    assert.equal(info.protocolVersion, '2026-07-28');
    assert.equal(info.serverInfo.name, 'fake-modern');
    assert.equal(info.instructions, '假服务的说明');

    const { tools, rejected } = await client.listTools();
    assert.equal(tools.length, 10); // 两页
    assert.deepEqual(rejected, []); // stdio 上不管 x-mcp-header
    assert.ok(tools.some((tool) => tool.name === 'stdio_header'));

    assert.equal(textOf(await client.callTool('echo', { text: '你好\n第二行' })), '{"text":"你好\\n第二行"}');
    const meta = JSON.parse(textOf(await client.callTool('meta')));
    assert.equal(meta[V], '2026-07-28');
    assert.equal(meta['io.modelcontextprotocol/clientInfo'].name, 'model-workbench');

    const add = await client.callTool('add', { a: 2, b: 3 });
    assert.deepEqual(add.structuredContent, { sum: 5 });
    assert.equal(add.isError, false);
    assert.equal((await client.callTool('fail')).isError, true);
    const ask = await client.callTool('ask');
    assert.equal(ask.isError, true);
    assert.equal(ask.inputRequired, true);
    await assert.rejects(client.callTool('nope'), (error) => error instanceof RpcError && error.code === -32602);
    await assert.rejects(client.callTool('echo', 'not an object'), McpLocalError);
  } finally {
    await client.close();
  }
});

test('stdio：超时发 notifications/cancelled；进程退出时报出 stderr，下次调用自动重启', async () => {
  const client = stdioClient('modern');
  const logs = [];
  client.on('log', (entry) => logs.push(entry));
  try {
    await client.connect();
    await assert.rejects(client.callTool('slow', {}, { timeoutMs: 300 }), (error) => error.kind === 'timeout');
    const cancel = JSON.parse(textOf(await client.callTool('last_cancel')));
    assert.equal(typeof cancel.requestId, 'number');
    assert.equal(cancel.reason, '超时');

    // 用户取消（AbortSignal）也发取消通知
    const controller = new AbortController();
    const pending = client.callTool('slow', {}, { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, (error) => error.kind === 'cancelled');
    assert.equal(JSON.parse(textOf(await client.callTool('last_cancel'))).reason, '用户取消');

    const firstPid = client.conn.pid;
    await assert.rejects(client.callTool('die'), (error) => error.kind === 'closed' && /dying on purpose/.test(error.message));
    assert.ok(logs.some((entry) => entry.stream === 'stderr' && entry.text === 'fake modern started'));
    assert.equal(textOf(await client.callTool('echo', { text: 'back' })), '{"text":"back"}');
    assert.notEqual(client.conn.pid, firstPid);
  } finally {
    await client.close();
  }
});

test('stdio 旧版：探测被拒 → initialize 握手；不带新版 _meta；回服务器的 ping；收到工具变更', async () => {
  const client = stdioClient('legacy');
  try {
    const info = await client.connect();
    assert.equal(info.era, 'legacy');
    assert.equal(info.protocolVersion, '2025-06-18');
    assert.equal(info.serverInfo.name, 'fake-legacy');
    await sleep(100);
    assert.equal(client.toolsChanged, true);
    const { tools } = await client.listTools();
    assert.equal(tools.length, 10);
    assert.equal(client.toolsChanged, false);
    const meta = JSON.parse(textOf(await client.callTool('meta')));
    assert.equal(typeof meta.progressToken, 'string');
    assert.equal(meta[V], undefined);
    assert.equal(textOf(await client.callTool('got_ping')), 'true');
    assert.equal(textOf(await client.callTool('echo', { text: 'old' })), '{"text":"old"}');
  } finally {
    await client.close();
  }
});

test('stdio 旧版：探测没人回（超时）或服务进程直接退出，都能退回旧版握手', async () => {
  const silent = stdioClient('legacy-silent', { timeouts: { discover: 300 } });
  try {
    assert.equal((await silent.connect()).era, 'legacy');
    assert.equal(textOf(await silent.callTool('echo', { text: 's' })), '{"text":"s"}');
  } finally {
    await silent.close();
  }
  const crash = stdioClient('legacy-crash');
  try {
    assert.equal((await crash.connect()).era, 'legacy');
    assert.equal(textOf(await crash.callTool('echo', { text: 'c' })), '{"text":"c"}');
  } finally {
    await crash.close();
  }
});

test('stdio：启动很慢的服务，探测超时也不会把新版当成旧版', async () => {
  const slow = (mode) => new McpClient(
    { transport: 'stdio', command: 'node', args: [FAKE, mode], env: { FAKE_START_DELAY_MS: '1200' } },
    { closeGraceMs: 1000, timeouts: { discover: 300 } }
  );
  const logs = [];
  const modern = slow('modern');
  modern.on('log', (entry) => logs.push(entry));
  try {
    const info = await modern.connect();
    assert.equal(info.era, 'modern');
    assert.equal(info.serverInfo.name, 'fake-modern');
    assert.equal(textOf(await modern.callTool('echo', { text: 'm' })), '{"text":"m"}');
    assert.ok(logs.some((entry) => entry.stream === 'client' && /同时按旧版握手/.test(entry.text)));
  } finally {
    await modern.close();
  }
  assert.ok(!logs.some((entry) => entry.stream === 'protocol'), JSON.stringify(logs.filter((entry) => entry.stream === 'protocol')));

  const legacy = slow('legacy');
  try {
    assert.equal((await legacy.connect()).era, 'legacy');
    assert.equal(textOf(await legacy.callTool('echo', { text: 'l' })), '{"text":"l"}');
  } finally {
    await legacy.close();
  }
  const silent = slow('legacy-silent');
  try {
    assert.equal((await silent.connect()).era, 'legacy');
    assert.equal(textOf(await silent.callTool('echo', { text: 's' })), '{"text":"s"}');
  } finally {
    await silent.close();
  }
});

test('stdio：真的经 cmd.exe 起 .cmd，特殊字符原样到达、不会被当成第二条命令', { skip: process.platform !== 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-cmd-'));
  const wrapper = join(dir, 'fake server.cmd'); // 路径里带空格
  const marker = join(dir, 'INJECTED.txt');
  writeFileSync(wrapper, `@"%FAKE_NODE%" "${FAKE}" %*\r\n`);
  const tricky = ['modern', `a&echo x>"${marker}"`, 'say "hi"', '100%', '%PATH%', 'x^y', 'tail\\'];
  const client = new McpClient(
    { transport: 'stdio', command: wrapper, args: tricky, env: { FAKE_NODE: process.execPath } },
    { closeGraceMs: 1000 }
  );
  try {
    assert.match(client.warnings.join(), /批处理/);
    assert.equal((await client.connect()).era, 'modern');
    assert.deepEqual(JSON.parse(textOf(await client.callTool('argv'))), tricky);
    assert.equal(existsSync(marker), false);
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stdio：关闭后进程确实退出', async () => {
  const client = stdioClient('modern');
  await client.connect();
  const conn = client.conn;
  assert.equal(conn.alive, true);
  await client.close();
  assert.equal(conn.alive, false);
  assert.equal(client.era, null);
});

test('stdio 两代：资源翻页、资源模板、文字和二进制资源、提示模板和参数，丢弃不合规的项', async () => {
  for (const mode of ['modern', 'legacy']) {
    const client = stdioClient(mode);
    try {
      const resources = await client.listResources();
      assert.deepEqual(resources.map((item) => item.uri), [TEXT_URI, BLOB_URI]);
      assert.equal(resources[0].title, undefined);
      assert.equal(resources[1].size, 4);
      assert.deepEqual(await client.listResourceTemplates(), [
        { name: '按编号取资源', title: '示例资源', uriTemplate: 'test://items/{id}' }
      ]);
      const { contents } = await client.readResource(TEXT_URI);
      assert.deepEqual(contents, [{ uri: TEXT_URI, mimeType: 'text/plain', text: '  你好，资源！\n' }]);
      assert.equal((await client.readResource(BLOB_URI)).contents[0].blob, 'QUJDRA==');

      const prompts = await client.listPrompts();
      assert.deepEqual(prompts.map((item) => item.name), ['greet', 'example']);
      assert.deepEqual(prompts[0].arguments, [{ name: 'who', description: '称呼', required: true }, { name: 'tone', required: false }]);
      assert.equal((await client.getPrompt('greet', { who: '小明' })).messages[0].content.text, '请问候小明。');
      assert.equal((await client.getPrompt('example')).messages.length, 4);
      await assert.rejects(client.getPrompt('greet', { who: 7 }), (error) => error.kind === 'config');
      await assert.rejects(client.readResource('test://ask'), (error) => error.kind === 'input_required' && /需要追问/.test(error.message));
    } finally {
      await client.close();
    }
  }
});

// ---------- 远程（HTTP） ----------

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { data += chunk; });
    req.on('end', () => resolve(data));
  });
}

function decodeHeader(value) {
  const match = /^=\?base64\?(.*)\?=$/.exec(value ?? '');
  return match ? Buffer.from(match[1], 'base64').toString('utf8') : value;
}

async function listen(handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}/mcp`, close: () => new Promise((resolve) => server.close(resolve)) };
}

const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};
const sse = (res, messages, comment = true) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (comment) res.write(': keep-alive\n\n');
  for (const message of messages) res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
  res.end();
};

function modernHttpServer() {
  const state = { seen: [], shiftyAnnotated: false };
  const tool = (name, properties = {}) => ({ name, inputSchema: { type: 'object', properties } });
  return listen(async (req, res) => {
    if (req.method !== 'POST') return json(res, 405, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'POST only' } });
    const body = JSON.parse(await readBody(req));
    const params = body.params ?? {};
    state.seen.push({ method: body.method, headers: req.headers });
    const error = (status, code, message, data) => json(res, status, { jsonrpc: '2.0', id: body.id, error: { code, message, data } });
    const ok = (result) => json(res, 200, { jsonrpc: '2.0', id: body.id, result });
    const accept = req.headers.accept ?? '';
    if (!accept.includes('application/json') || !accept.includes('text/event-stream')) return error(400, -32600, 'bad Accept');
    if (req.headers['mcp-protocol-version'] !== params._meta?.[V]) return error(400, -32020, 'MCP-Protocol-Version mismatch');
    if (params._meta?.[V] !== '2026-07-28') return error(400, -32022, 'unsupported', { supported: ['2026-07-28'] });
    if (req.headers['mcp-method'] !== body.method) return error(400, -32020, 'Mcp-Method mismatch');
    const name = body.method === 'resources/read' ? params.uri : params.name;
    if (['tools/call', 'resources/read', 'prompts/get'].includes(body.method) && decodeHeader(req.headers['mcp-name']) !== name) {
      return error(400, -32020, 'Mcp-Name mismatch');
    }

    switch (body.method) {
      case 'server/discover':
        return ok({ supportedVersions: ['2026-07-28'], capabilities: { tools: {}, resources: {}, prompts: {} }, _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'fake-http', version: '2' } } });
      case 'tools/list':
        if (params.cursor === 'c2') {
          return ok({
            tools: [
              tool('region_tool', {
                region: { type: 'string', 'x-mcp-header': 'Region' },
                opts: { type: 'object', properties: { verbose: { type: 'boolean', 'x-mcp-header': 'Verbose' } } }
              }),
              tool('shifty', { key: state.shiftyAnnotated ? { type: 'string', 'x-mcp-header': 'Shift' } : { type: 'string' } }),
              tool('bad_items', { list: { type: 'array', items: { type: 'string', 'x-mcp-header': 'L' } } }),
              tool('bad_number', { n: { type: 'number', 'x-mcp-header': 'N' } }),
              tool('bad_dup', { a: { type: 'string', 'x-mcp-header': 'A' }, b: { type: 'string', 'x-mcp-header': 'a' } })
            ]
          });
        }
        // 第一页用 SSE 回，前面带一条进度通知
        return sse(res, [
          { jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: 't', progress: 1 } },
          { jsonrpc: '2.0', id: body.id, result: { tools: [tool('echo', { text: { type: 'string' } }), tool('问候')], nextCursor: 'c2' } }
        ]);
      case 'tools/call': {
        const args = params.arguments ?? {};
        if (params.name === 'echo') {
          return sse(res, [
            { jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: '正在回声' } },
            { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify(args) }] } }
          ]);
        }
        if (params.name === '问候') return ok({ content: [{ type: 'text', text: `你好，${req.headers['mcp-name']}` }] });
        if (params.name === 'region_tool') {
          if (decodeHeader(req.headers['mcp-param-region']) !== args.region) return error(400, -32020, 'Region mismatch');
          if (req.headers['mcp-param-verbose'] !== String(args.opts?.verbose)) return error(400, -32020, 'Verbose mismatch');
          return ok({ content: [{ type: 'text', text: `region=${args.region}` }] });
        }
        if (params.name === 'shifty') {
          if (req.headers['mcp-param-shift'] !== args.key) {
            state.shiftyAnnotated = true; // 服务器更新了 schema，客户端该重新拉列表
            return error(400, -32020, 'Mcp-Param-Shift missing');
          }
          return ok({ content: [{ type: 'text', text: 'shifted' }] });
        }
        return ok({ content: [{ type: 'text', text: 'unknown' }], isError: true });
      }
      default: {
        const result = fakeContent(body.method, params);
        if (result) return ok(result);
        return error(404, -32601, `Method not found: ${body.method}`);
      }
    }
  }).then((handle) => ({ ...handle, state }));
}

test('HTTP 新版：探测、SSE 和 JSON 两种回复、翻页、剔除标错的工具、各种头、HeaderMismatch 后重拉再试', async () => {
  const fake = await modernHttpServer();
  const client = new McpClient({ transport: 'http', url: fake.url });
  const notes = [];
  client.on('notification', (message) => notes.push(message.method));
  try {
    const info = await client.connect();
    assert.equal(info.era, 'modern');
    assert.equal(info.serverInfo.name, 'fake-http');

    const { tools, rejected } = await client.listTools();
    assert.deepEqual(tools.map((item) => item.name), ['echo', '问候', 'region_tool', 'shifty']);
    assert.deepEqual(rejected.map((item) => item.name), ['bad_items', 'bad_number', 'bad_dup']);
    assert.ok(notes.includes('notifications/progress'));

    assert.equal(textOf(await client.callTool('echo', { text: 'hi' })), '{"text":"hi"}');
    assert.ok(notes.includes('notifications/message'));
    const echoCall = fake.state.seen.find((item) => item.method === 'tools/call');
    assert.equal(echoCall.headers['mcp-name'], 'echo');
    assert.equal(echoCall.headers['mcp-protocol-version'], '2026-07-28');

    assert.equal(textOf(await client.callTool('问候')), '你好，=?base64?6Zeu5YCZ?=');
    assert.equal(textOf(await client.callTool('region_tool', { region: '华东', opts: { verbose: true } })), 'region=华东');

    const listsBefore = fake.state.seen.filter((item) => item.method === 'tools/list').length;
    assert.equal(textOf(await client.callTool('shifty', { key: 'k1' })), 'shifted');
    assert.equal(fake.state.seen.filter((item) => item.method === 'tools/list').length, listsBefore + 2);

    await assert.rejects(client.request('nope/method'), (error) => error instanceof RpcError && error.code === -32601 && error.httpStatus === 404);
  } finally {
    await client.close();
    await fake.close();
  }
});

test('HTTP 新版：资源和提示模板方法带正确的头，中文 URI 用 base64 编码', async () => {
  const fake = await modernHttpServer();
  const client = new McpClient({ transport: 'http', url: fake.url });
  try {
    assert.equal((await client.listResources()).length, 2);
    assert.equal((await client.listResourceTemplates()).length, 1);
    assert.equal((await client.readResource(TEXT_URI)).contents[0].uri, TEXT_URI);
    assert.equal((await client.readResource(BLOB_URI)).contents[0].blob, 'QUJDRA==');
    assert.equal((await client.listPrompts()).length, 2);
    assert.equal((await client.getPrompt('greet', { who: '小明' })).messages[0].content.text, '请问候小明。');

    const reads = fake.state.seen.filter((item) => item.method === 'resources/read');
    assert.equal(reads[0].headers['mcp-method'], 'resources/read');
    assert.match(reads[0].headers['mcp-name'], /^=\?base64\?.+\?=$/);
    assert.equal(decodeHeader(reads[0].headers['mcp-name']), TEXT_URI);
    assert.equal(reads[1].headers['mcp-name'], BLOB_URI);
    const get = fake.state.seen.find((item) => item.method === 'prompts/get');
    assert.equal(get.headers['mcp-method'], 'prompts/get');
    assert.equal(get.headers['mcp-name'], 'greet');
    await assert.rejects(client.getPrompt('ask'), (error) => error.kind === 'input_required' && /需要追问/.test(error.message));
  } finally {
    await client.close();
    await fake.close();
  }
});

function legacyHttpServer() {
  const state = { sessions: new Set(), inits: 0, deleted: 0, waiting: new Map(), metaSeen: [] };
  return listen(async (req, res) => {
    if (req.method === 'DELETE') {
      state.sessions.delete(req.headers['mcp-session-id']);
      state.deleted++;
      res.writeHead(200).end();
      return;
    }
    if (req.method !== 'POST') return json(res, 405, {});
    const body = JSON.parse(await readBody(req));
    // 客户端回我们发出的请求
    if (body.method === undefined && body.id !== undefined) {
      state.waiting.get(body.id)?.(body);
      res.writeHead(202).end();
      return;
    }
    const error = (status, code, message) => json(res, status, { jsonrpc: '2.0', id: body.id ?? null, error: { code, message } });
    if (body.method === 'initialize') {
      state.inits++;
      const sid = `sess-${state.inits}`;
      state.sessions.add(sid);
      return json(res, 200, {
        jsonrpc: '2.0',
        id: body.id,
        result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'fake-legacy-http', version: '1' } }
      }, { 'mcp-session-id': sid });
    }
    const sid = req.headers['mcp-session-id'];
    if (!sid) return error(400, -32000, 'Bad Request: No valid session ID provided');
    if (!state.sessions.has(sid)) return error(404, -32001, 'Session not found');
    if (req.headers['mcp-protocol-version'] !== '2025-11-25') return error(400, -32000, 'Bad MCP-Protocol-Version');
    if (body.method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }
    state.metaSeen.push(body.params?._meta?.[V] ?? null);
    if (body.method === 'tools/list') {
      return json(res, 200, { jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'echo', inputSchema: { type: 'object' } }, { name: 'pinger', inputSchema: { type: 'object' } }] } });
    }
    if (body.method === 'tools/call' && body.params.name === 'pinger') {
      // 旧版：服务器在这次的 SSE 流里先问客户端一句 ping，等回了再给结果
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const answered = new Promise((resolve) => state.waiting.set('srv-ping', resolve));
      res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 'srv-ping', method: 'ping' })}\n\n`);
      const answer = await answered;
      res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: `pong:${JSON.stringify(answer.result)}` }] } })}\n\n`);
      res.end();
      return;
    }
    if (body.method === 'tools/call') {
      return json(res, 200, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify(body.params.arguments) }] } });
    }
    return error(200, -32601, 'Method not found');
  }).then((handle) => ({ ...handle, state }));
}

test('HTTP 旧版：探测 400 → initialize，带会话号；回流里的 ping；会话过期自动重新握手；关闭时 DELETE', async () => {
  const fake = await legacyHttpServer();
  const client = new McpClient({ transport: 'http', url: fake.url });
  try {
    const info = await client.connect();
    assert.equal(info.era, 'legacy');
    assert.equal(info.protocolVersion, '2025-11-25');
    assert.equal(client.conn.sessionId, 'sess-1');
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((item) => item.name), ['echo', 'pinger']);
    assert.equal(textOf(await client.callTool('echo', { x: 1 })), '{"x":1}');
    assert.equal(textOf(await client.callTool('pinger')), 'pong:{}');
    assert.ok(fake.state.metaSeen.every((item) => item === null)); // 旧版不带新版 _meta

    fake.state.sessions.clear();
    assert.equal(textOf(await client.callTool('echo', { y: 2 })), '{"y":2}');
    assert.equal(fake.state.inits, 2);
  } finally {
    await client.close();
    assert.equal(fake.state.deleted, 1);
    await fake.close();
  }
});

test('HTTP：要登录（401）、连不上，都给出看得懂的错误', async () => {
  const fake = await listen((req, res) => {
    res.writeHead(401, { 'www-authenticate': 'Bearer resource_metadata="x"' });
    res.end();
  });
  try {
    await assert.rejects(new McpClient({ transport: 'http', url: fake.url }).connect(), (error) => error.kind === 'auth');
  } finally {
    await fake.close();
  }
  await assert.rejects(
    new McpClient({ transport: 'http', url: fake.url }, { timeouts: { discover: 2000 } }).connect(),
    (error) => error.kind === 'transport' && /连不上/.test(error.message)
  );
});
