import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createLocalToolProbe, effectiveProfile, loadProfiles, matchProfile } from '../profiles.mjs';
import { openChatStream } from '../remote.mjs';
import { runToolLoop } from '../tools/loop.mjs';
import { buildToolset, describeToolset } from '../tools/registry.mjs';

const profiles = loadProfiles(fileURLToPath(new URL('../profiles/', import.meta.url)));

async function listen(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return server.address().port;
}

test('generic direct probes authenticated /props for tool templates and caches by model file', async (t) => {
  const llamaApiKey = 'test-only';
  let template = '{% if tools %}{{ tools | tojson }}{% endif %}';
  let status = 200;
  const received = [];
  const port = await listen(t, (req, res) => {
    received.push([req.method, req.url, req.headers.authorization === `Bearer ${llamaApiKey}`]);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ chat_template: template }));
  });
  let local = { state: 'starting' };
  const probeLocalTools = createLocalToolProbe({ llama: { host: '127.0.0.1', port }, llamaApiKey }, () => local);
  const resolve = (model) => effectiveProfile(profiles, { route: 'direct', model, local, probeLocalTools });
  const setModel = (model) => { local = { state: 'running', params: { model } }; };
  assert.equal((await resolve('first.gguf')).capabilities.tools, false);
  assert.equal(received.length, 0);
  setModel('first.gguf');
  assert.equal((await resolve('first.gguf')).capabilities.tools, true);
  template = '{{ messages[0].content }}';
  assert.equal((await resolve('first.gguf')).capabilities.tools, true);
  setModel('second.gguf');
  assert.equal((await resolve('second.gguf')).capabilities.tools, false);
  template = '<tool_call>';
  assert.equal((await resolve('second.gguf')).capabilities.tools, false);
  setModel('third.gguf');
  status = 503;
  assert.equal((await resolve('third.gguf')).capabilities.tools, false);
  status = 200;
  assert.equal((await resolve('third.gguf')).capabilities.tools, true);
  const known = 'deepseek-chat';
  setModel(known);
  assert.notEqual(matchProfile(profiles, known).id, 'generic');
  assert.equal(await resolve(known), matchProfile(profiles, known));
  assert.deepEqual(received, Array.from({ length: 4 }, () => ['GET', '/props', true]));
});

class Response extends EventEmitter {
  events = [];
  writeHead() { this.headersSent = true; }
  flushHeaders() {}
  write(chunk) {
    for (const line of chunk.split('\n')) {
      if (line.startsWith('data: ')) this.events.push(JSON.parse(line.slice(6)));
    }
  }
  end() { this.writableEnded = true; }
}

test('generic remote retries tool-related 4xx without tools, emits a notice, and updates tool status', async (t) => {
  const received = [];
  const port = await listen(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.url.startsWith('/api/')) return void res.writeHead(404).end(); // 查实际上下文长度
    const body = JSON.parse(Buffer.concat(chunks));
    received.push({ model: body.model, tools: Object.hasOwn(body, 'tools'), choice: Object.hasOwn(body, 'tool_choice') });
    if (body.model === 'bad-input' || body.model === 'bad-server' || body.model === 'retry-fails' || body.tools) {
      res.writeHead(body.model === 'bad-server' ? 500 : 422, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: body.model === 'bad-input' ? 'Invalid messages' : 'FUNCTION tools not supported' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"choices":[{"delta":{"content":"fallback answer"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  const host = '127.0.0.1';
  const remote = { configured: true, host, baseUrl: `http://${host}:${port}/v1`, model: 'unrecognized-chat' };
  const resolve = (target = remote) => effectiveProfile(profiles, { route: 'remote', model: target.model, remote: target });
  const config = { tools: { workspace: '.', filesOnRemote: true } };
  const toolsFor = (profile) => buildToolset({ config, route: 'remote', profile });
  const profile = await resolve();
  assert.equal(profile.capabilities.tools, true);
  assert.ok(describeToolset(toolsFor(profile)).available.some(({ name }) => name === 'read_file'));
  const res = new Response();
  await runToolLoop({ messages: [{ role: 'user', content: 'hello' }] }, new EventEmitter(), res, {
    remote, profile, toolset: toolsFor(profile), extraPayload: { tool_choice: 'auto' }
  });
  assert.deepEqual(received.map(({ tools }) => tools), [true, false]);
  assert.equal(received[1].choice, false);
  assert.ok(res.events.some(({ type }) => type === 'x_tool_capabilities_changed'));
  const text = res.events.map((event) => event.delta?.text ?? event.content_block?.text ?? '').join('');
  assert.match(text, /工作台提示.*不支持工具调用/);
  assert.match(text, /fallback answer/);
  const declined = await resolve();
  assert.equal(declined.capabilities.tools, false);
  const status = describeToolset(toolsFor(declined));
  assert.deepEqual(status.available, []);
  assert.match(status.blocked, /不支持工具调用/);
  assert.equal((await resolve({ ...remote, baseUrl: `${remote.baseUrl}-other` })).capabilities.tools, true);
  assert.equal((await resolve({ ...remote, model: 'another-model' })).capabilities.tools, true);
  const known = { ...remote, model: 'deepseek-chat' };
  assert.equal(await resolve(known), matchProfile(profiles, known.model));

  const payload = { model: remote.model, tools: [{ type: 'function' }], tool_choice: 'auto' };
  const stream = await openChatStream(remote, payload, undefined, { allowToolFallback: true });
  assert.equal(stream.toolsOmitted, true);
  for await (const chunk of stream.chunks) assert.ok(chunk.choices);
  assert.deepEqual(received.at(-1), { model: remote.model, tools: false, choice: false });
  for (const model of ['bad-input', 'bad-server']) {
    const target = { ...remote, model };
    const stream = await openChatStream(target, { ...payload, model }, undefined, { allowToolFallback: true });
    assert.equal(stream.ok, false);
    assert.equal(received.filter((entry) => entry.model === model).length, 1);
    assert.equal((await resolve(target)).capabilities.tools, true);
  }
  const failingTarget = { ...remote, model: 'retry-fails' };
  const failingProfile = await resolve(failingTarget);
  const failure = new Response();
  await runToolLoop({ messages: [{ role: 'user', content: 'hello' }] }, new EventEmitter(), failure, {
    remote: failingTarget, profile: failingProfile, toolset: toolsFor(failingProfile)
  });
  assert.deepEqual(received.filter(({ model }) => model === 'retry-fails').map(({ tools }) => tools), [true, false]);
  assert.ok(failure.events.some(({ type }) => type === 'x_tool_capabilities_changed'));
  assert.ok(failure.events.some(({ type }) => type === 'error'));
  assert.equal((await resolve(failingTarget)).capabilities.tools, false);
});
