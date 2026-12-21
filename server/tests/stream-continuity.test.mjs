import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { handleRemoteBody, createSseDataParser, openChatStream, RemoteStreamInterrupted } from '../remote.mjs';
import { runToolLoop } from '../tools/loop.mjs';

const remote = { model: 'configured', baseUrl: 'http://localhost:1/v1', host: 'localhost' };
const profile = { thinking: { toggle: 'none', output: 'native' }, capabilities: { contextLength: 4096 } };
const body = { messages: [{ role: 'user', content: 'test' }] };
const chunk = (delta, finish_reason = null) => ({ id: 'demo', model: 'reported', choices: [{ delta, finish_reason }] });
const frame = (data) => 'data: ' + (typeof data === 'string' ? data : JSON.stringify(data)) + '\n\n';
const sample = frame(chunk({ content: '半句' }));
const terminal = frame(chunk({}, 'stop'));

function fakeResponse() {
  const events = [];
  return Object.assign(new EventEmitter(), {
    events,
    writeHead(status) { this.headersSent = true; this.status = status; },
    flushHeaders() {},
    write(frame) { events.push(JSON.parse(frame.split('data: ')[1])); },
    end() { this.writableEnded = true; }
  });
}

async function chat(toolMode) {
  const req = new EventEmitter();
  const res = fakeResponse();
  if (toolMode) {
    const toolset = {
      ctx: { route: 'remote', sessionId: 'demo' }, tools: [], isReadOnly: () => true,
      currentTools: () => [], blockReason: () => 'disabled'
    };
    await runToolLoop(body, req, res, { remote, profile, toolset });
  } else {
    await handleRemoteBody(body, req, res, { remote, profile });
  }
  assert.ok(res.writableEnded);
  return res.events;
}

test('SSE 支持 BOM、UTF-8 跨分片、CR、LF、CRLF 和末尾哨兵', () => {
  for (const eol of ['\r', '\r\n', '\n']) {
    const events = [];
    const parser = createSseDataParser((item) => events.push(item));
    const data = ['\uFEFFdata: 墨', 'data: 雨', '', ': ping', '', 'data: [DONE]', ''].join(eol);
    for (const byte of Buffer.from(data)) parser.write(Buffer.from([byte]));
    parser.end();
    assert.deepEqual(events, ['墨\n雨']);
    assert.equal(parser.done, true);
  }
});

for (const tools of [false, true]) {
  const mode = tools ? '工具循环' : '普通聊天';
  test(mode + '：提前 EOF 保留正文且明确报断流，不伪造结束', async (t) => {
    t.mock.method(globalThis, 'fetch', async () => new Response(sample));
    const events = await chat(tools);
    assert.equal(events.find((event) => event.type === 'message_start').message.model, 'reported');
    assert.equal(events.at(-1).error?.type, 'stream_interrupted');
    assert.ok(events.some((event) => event.delta?.text === '半句'));
    assert.ok(!events.some((event) => event.type === 'message_stop'));
  });
  test(mode + '：拒绝信号不会被后续普通结束帧覆盖', async (t) => {
    t.mock.method(globalThis, 'fetch', async () => new Response(sample + frame(chunk({ refusal: 'test' })) + terminal));
    const events = await chat(tools);
    assert.equal(events.at(-2).delta.stop_reason, 'refusal');
  });
  test(mode + '：结束原因和 [DONE] 任一可收尾，保留用量，哨兵后的内容不再渲染', async (t) => {
    const usage = frame({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 4 } });
    let data;
    t.mock.method(globalThis, 'fetch', async () => new Response(data));
    for (const tail of [terminal + usage, usage + frame('[DONE]') + sample, terminal + usage + frame('[DONE]')]) {
      data = sample + tail;
      const events = await chat(tools);
      assert.equal(events.find((event) => event.type === 'message_start').message.model, 'reported');
      assert.equal(events.at(-1).type, 'message_stop');
      assert.equal(events.at(-2).delta.stop_reason, 'end_turn');
      assert.equal(events.at(-2).usage.output_tokens, 4);
      assert.equal(events.filter((event) => event.delta?.text === '半句').length, 1);
    }
  });
}

test('云端鉴权、额度、大小和限流状态可区分，两条聊天线路一致', async (t) => {
  let status;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: { message: 'test' } }, { status }));
  for (status of [401, 402, 403, 413, 429, 503]) {
    const expected = status === 503 ? 502 : status;
    const res = fakeResponse();
    await handleRemoteBody(body, new EventEmitter(), res, { remote, profile });
    assert.equal(res.status, expected);
    const result = await openChatStream(remote, {}, new AbortController().signal);
    assert.equal(result.status, expected);
  }
});

test('没有有效回答的响应也不能当成功，读到一半的网络异常可区分', async (t) => {
  let source;
  t.mock.method(globalThis, 'fetch', async () => new Response(source));
  for (const data of ['', ': ping\n\n', frame('[DONE]'), frame({ usage: {} }), new ReadableStream({
    start(controller) { controller.error(new TypeError('closed')); }
  })]) {
    source = data;
    const result = await openChatStream(remote, {}, new AbortController().signal);
    await assert.rejects(async () => {
      for await (const item of result.chunks) void item;
    }, RemoteStreamInterrupted);
  }
});

test('不执行缺失结束原因、被截断或被拒绝的工具调用', async (t) => {
  const call = { tool_calls: [{ index: 0, id: 'test', function: { name: 'test_only', arguments: '{}' } }] };
  let data;
  t.mock.method(globalThis, 'fetch', async () => new Response(data));
  for (const finish of [null, 'length', 'content_filter']) {
    data = frame(chunk(call, finish)) + frame('[DONE]');
    const events = await chat(true);
    assert.ok(!events.some((event) => event.content_block?.type === 'tool_use'));
    if (!finish) assert.equal(events.at(-1).error?.type, 'stream_interrupted');
    else assert.equal(events.at(-2).delta.stop_reason, finish === 'length' ? 'max_tokens' : 'refusal');
  }
});
