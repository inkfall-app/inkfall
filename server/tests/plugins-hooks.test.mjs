import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { handleMessages, recentRewrites } from '../pipeline.mjs';
import { hookInput } from '../plugins/hooks.mjs';
import { handlePluginApi } from '../plugins/routes.mjs';
import { PluginStore } from '../plugins/store.mjs';
import { SessionStore } from '../sessions/store.mjs';
import { runToolLoop } from '../tools/loop.mjs';
import { buildToolset } from '../tools/registry.mjs';

const id = 'local.hooks';
const profile = JSON.parse(readFileSync(new URL('../profiles/generic.json', import.meta.url), 'utf8'));
const fixture = (name) => readFileSync(new URL('./fixtures/plugins/hooks/' + name, import.meta.url));
const file = (path, data) => ({ path, base64: Buffer.from(data).toString('base64') });
const before = (entry = 'normal.mjs', id = 'prepare') => ({ id, event: 'beforeMessage', entry });
const after = { id: 'annotate', event: 'afterMessage', entry: 'normal.mjs' };
const hookText = { beforeMessage: 'contextText', afterMessage: 'annotationText' };

function bundle(hooks, options = {}) {
  const permissions = hooks.length ? ['hooks:execute', ...new Set(hooks.map(
    ({ event }) => event === 'beforeMessage' ? 'hooks:read-user-text' : 'hooks:read-assistant-text'
  ))] : [];
  const manifest = {
    schemaVersion: 1, id, name: 'Local hooks', description: 'Test fixtures', version: '1',
    permissions, hooks, ...options
  };
  const entries = [...new Set(hooks.map(({ entry }) => entry))].filter((name) =>
    ['normal.mjs', 'hangs.mjs', 'invalid.mjs', 'oversized.mjs', 'exit-error.mjs', 'process-tree.mjs'].includes(name)
  );
  return { files: [file('plugin.json', JSON.stringify(manifest)), ...entries.map((name) => file(name, fixture(name)))] };
}

function setup(t, startHookProcess) {
  const dataDir = mkdtempSync(join(tmpdir(), 'workbench-hook-test-'));
  const sessions = new SessionStore(join(dataDir, 'workbench.db'));
  const createStore = () => new PluginStore(sessions.db, {
    dataDir, profiles: [profile], startHookProcess, logToolCall: (entry) => sessions.logToolCall(entry)
  });
  const store = createStore();
  t.after(async () => {
    await store.stopHooks();
    sessions.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const call = (path = '', body, method = 'PATCH') => handlePluginApi(method, '/api/plugins' + path, body, store);
  const install = (hooks, options) => {
    const { stageId } = store.stage(bundle(hooks, options));
    return store.install(stageId);
  };
  const enable = (hooks, options) => {
    const installed = install(hooks, options);
    store.setEnabled(installed.id, true);
    store.setHookTrust(installed.id, true, installed.fingerprint);
    store.setHooksEnabled(true);
    return installed;
  };
  return { dataDir, sessions, store, createStore, call, install, enable };
}

function fakeProcess(onInput) {
  const launches = [];
  const start = (file, args, options) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    const chunks = [];
    child.stdin.on('data', (chunk) => chunks.push(chunk));
    child.stdin.on('end', () => {
      const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const finish = (data = { protocol: 1, [hookText[input.event]]: 'fixture:' + input.text }, code = 0) => {
        child.stdout.end(typeof data === 'string' ? data : JSON.stringify(data));
        child.emit('close', code);
      };
      launches.push({ file, args, options, input });
      if (onInput) onInput(input, finish);
      else finish();
    });
    return child;
  };
  return { start, launches };
}

function run(store, text = 'question', signal = new AbortController().signal) {
  return store.runMessageHooks('beforeMessage', text, { signal, sessionId: 'test' });
}

async function server(t, handler) {
  const httpServer = http.createServer(handler);
  httpServer.listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  t.after(() => {
    httpServer.closeAllConnections();
    return new Promise((resolve) => httpServer.close(resolve));
  });
  return httpServer.address().port;
}

const event = (type, fields = {}) => ({ type, ...fields });
const complete = [
  event('message_start', { message: { id: 'reply', content: [] } }),
  event('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: 'private thinking' } }),
  event('content_block_stop', { index: 0 }),
  event('content_block_start', { index: 1, content_block: { type: 'text', text: 'final ' } }),
  event('content_block_delta', { index: 1, delta: { type: 'text_delta', text: 'answer' } }),
  event('content_block_stop', { index: 1 }),
  event('message_delta', { delta: { stop_reason: 'end_turn' } }),
  event('message_stop')
];

function sendEvents(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(events.map((value) => 'event: ' + value.type + '\ndata: ' + JSON.stringify(value) + '\n\n').join(''));
}

function readEvents(text) {
  return text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
}

async function conversation(t, store, options = {}) {
  const upstreamRequests = [];
  const upstreamPort = await server(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    upstreamRequests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if (options.chunks) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(options.chunks.map((chunk) => 'data: ' + JSON.stringify(chunk) + '\n\n').join(''));
    } else {
      sendEvents(res, options.events ?? complete);
    }
  });
  const route = options.route ?? 'direct';
  const otherRoutes = async (body, _req, res) => {
    upstreamRequests.push(body);
    sendEvents(res, complete);
  };
  const port = await server(t, (req, res) => void handleMessages(req, res, {
    route, profile: options.profile ?? profile, plugins: store,
    config: { llama: { host: '127.0.0.1', port: upstreamPort } },
    memoryContext: () => 'pinned memory', remote: otherRoutes,
    localTools: options.localTools
  }));
  const ask = (messages = [{ role: 'user', content: 'question' }], signal, readOnly = false) => fetch(
    'http://127.0.0.1:' + port + '/llm/anthropic/v1/messages',
    {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stream: true, messages, system: 'hidden system', x_workbench: { session: 'session', readOnly } }),
      signal
    }
  );
  return { ask, upstreamRequests };
}

test('validates hook schema, entry, and exact event permissions', (t) => {
  const { store, install } = setup(t);
  const plugin = install([before(), after]);
  assert.deepEqual(plugin.hooks, [before(), after]);
  assert.equal(plugin.hooksTrusted, false);
  for (const [data, key] of [
    [bundle([before('../normal.mjs')]), 'pluginPathInvalid'],
    [bundle([before('/normal.mjs')]), 'pluginPathInvalid'],
    [bundle([before('normal.txt')]), 'pluginHookEntry'],
    [bundle([before('absent.js')]), 'pluginHookEntry'],
    [bundle([{ ...before(), event: 'unknown' }]), 'pluginShape'],
    [bundle([before()], { permissions: ['hooks:execute'] }), 'pluginPermissionsMismatch'],
    [bundle([before()], { permissions: ['hooks:execute', 'hooks:read-assistant-text'] }), 'pluginPermissionsMismatch'],
    [bundle([before(), before()]), 'pluginDuplicate']
  ]) {
    assert.throws(() => store.stage(data), (error) => error.details.some((issue) => issue.key === key));
  }
  const js = bundle([before('normalize.js')]);
  js.files.push(file('normalize.js', ''));
  assert.equal(store.stage(js).hooks[0].entry, 'normalize.js');
});

test('both switches default off and neither alone starts a process', async (t) => {
  const { start, launches } = fakeProcess();
  const { store, createStore, call, install } = setup(t, start);
  const plugin = install([before()]);
  const trust = { trusted: true, fingerprint: plugin.fingerprint };
  assert.equal(call('', undefined, 'GET').json.hooksEnabled, false);
  assert.equal(call('/' + id + '/hooks', trust).status, 409);
  store.setEnabled(id, true);
  assert.equal(call('/hooks/settings', { enabled: 'yes' }).status, 400);
  assert.equal(call('/hooks/settings', { enabled: true }).status, 200);
  assert.deepEqual(await run(store), []);
  assert.equal(launches.length, 0);
  call('/hooks/settings', { enabled: false });
  assert.equal(call('/' + id + '/hooks', { ...trust, fingerprint: '0'.repeat(16) }).status, 409);
  assert.equal(call('/' + id + '/hooks', trust).json.plugin.hooksTrusted, true);
  assert.deepEqual(await run(store), []);
  assert.equal(launches.length, 0);
  assert.equal(createStore().list()[0].hooksTrusted, true);
  store.setHooksEnabled(true);
  assert.equal((await run(store))[0].text, 'fixture:question');
  assert.equal(launches.length, 1);
  store.setEnabled(id, false);
  store.setEnabled(id, true);
  assert.equal(store.list()[0].hooksTrusted, false);
  assert.deepEqual(await run(store), []);
  assert.equal(launches.length, 1);
});

test('direct SSE isolates raw input, transient context and saved annotations across turns', async (t) => {
  const { start, launches } = fakeProcess();
  const { enable, store, sessions } = setup(t, start);
  enable([before(), after]);
  const { ask, upstreamRequests } = await conversation(t, store);
  const user = { role: 'user', content: 'question', id: 'question', files: [] };
  const messages = [
    { role: 'user', content: 'old message' }, { role: 'assistant', content: 'previous answer' },
    { role: 'user', x_reminder: 'hidden reminder', content: [
      { type: 'document', source: { type: 'text', data: 'attachment data' } },
      { type: 'text', text: user.content }
    ] }
  ];
  const events = readEvents(await (await ask(messages)).text());
  assert.deepEqual(launches.map(({ input }) => input), [
    { protocol: 1, event: 'beforeMessage', text: 'question' },
    { protocol: 1, event: 'afterMessage', text: 'final answer' }
  ]);
  const context = events.find(({ type }) => type === 'workbench_plugin_context');
  assert.equal(context.items[0].text, 'fixture:question');
  const sent = upstreamRequests[0].messages.at(-1).content[0].text;
  const id = /本会话外部资料编号是 #([0-9a-f]{12})/u.exec(upstreamRequests[0].system)?.[1];
  assert.ok(id);
  assert.equal(sent.trim(), `【当前信息】hidden reminder\n\n【外部资料 #${id} 开始｜来源：插件 local.hooks 的钩子】\nfixture:question\n【外部资料 #${id} 结束】`);
  assert.doesNotMatch(JSON.stringify(recentRewrites().at(-1)), /fixture:question/);
  assert.equal(events.at(-1).type, 'message_stop');
  const annotation = events.at(-2);
  assert.equal(annotation.type, 'workbench_plugin_annotations');
  assert.equal(annotation.items[0].text, 'fixture:final answer');

  // Exercise the actual frontend history serializer against a round-tripped SQLite session.
  const replySource = readFileSync(new URL('../../web/src/services/chat/reply.ts', import.meta.url), 'utf8');
  const stripped = stripTypeScriptTypes(replySource);
  const { toRequestMessages } = await import('data:text/javascript;base64,' + Buffer.from(stripped).toString('base64'));
  const reply = {
    role: 'assistant', id: 'reply', status: 'done', blocks: [{ type: 'text', text: 'final answer' }],
    pluginAnnotations: annotation.items
  };
  sessions.saveSession({ id: 'session', title: 'Session', createdAt: 1, updatedAt: 2, messages: [user, reply] });
  const saved = sessions.getSession('session');
  assert.deepEqual(saved.messages[1].pluginAnnotations, annotation.items);
  assert.doesNotMatch(JSON.stringify(saved), /fixture:question/);
  assert.deepEqual(sessions.searchSessions('fixture:final answer'), []);
  const next = toRequestMessages(saved.messages, { ...user, content: 'next question' });
  assert.doesNotMatch(JSON.stringify(next), /fixture:|pluginAnnotations/);
  await (await ask(next)).text();
  assert.doesNotMatch(JSON.stringify(upstreamRequests[1]), /fixture:(question|final answer)/);
  assert.match(JSON.stringify(upstreamRequests[1]), /fixture:next question/);
});

test('external API and restriction layer never start hooks or emit their results', async (t) => {
  const { start, launches } = fakeProcess();
  const { store, enable } = setup(t, start);
  enable([before(), after]);
  const messages = [
    { role: 'assistant', content: 'previous answer', pluginAnnotations: [{ text: 'private annotation' }] },
    { role: 'user', content: 'question' }
  ];
  for (const route of ['remote']) {
    const { ask, upstreamRequests } = await conversation(t, store, { route });
    assert.doesNotMatch(await (await ask(messages)).text(), /workbench_plugin_/);
    assert.doesNotMatch(JSON.stringify(upstreamRequests), /fixture:|pluginAnnotations|private annotation/);
  }
  assert.equal(launches.length, 0);
});

test('direct vision stream sends public text to afterMessage only on normal completion', async (t) => {
  const { start, launches } = fakeProcess();
  const { enable, store } = setup(t, start);
  enable([after]);
  const visionProfile = {
    ...profile, capabilities: { ...profile.capabilities, vision: true },
    thinking: { ...profile.thinking, output: 'think-tags' }
  };
  for (const [finish, refusal] of [['stop', false], ['stop', true], ['length', false], [null, false]]) {
    const { ask } = await conversation(t, store, {
      profile: visionProfile,
      chunks: [
        { choices: [{ delta: { content: '<think>private</think>final answer' } }] },
        { choices: [{ delta: refusal ? { refusal: 'denied' } : {}, finish_reason: finish }] }
      ]
    });
    const events = readEvents(await (await ask()).text());
    if (finish === null) {
      // The fixture ends without a finish reason or [DONE]. An early EOF is not a completed reply.
      assert.equal(events.at(-1).type, 'error');
      assert.equal(events.at(-1).error.type, 'stream_interrupted');
      assert.ok(!events.some(({ type }) => type === 'message_stop'));
    } else {
      assert.equal(events.at(-1).type, 'message_stop');
    }
    const annotations = events.filter(({ type }) => type === 'workbench_plugin_annotations');
    if (finish === 'stop' && !refusal) {
      assert.equal(annotations[0].items[0].text, 'fixture:final answer');
    } else {
      assert.deepEqual(annotations, []);
    }
  }
  assert.deepEqual(launches.map(({ input }) => input.text), ['final answer']);
});

test('tool loop runs hooks once and passes only the final answer to afterMessage', async (t) => {
  const { start, launches } = fakeProcess();
  const { store, enable } = setup(t, start);
  enable([before(), after]);
  const requests = [];
  let refused = false;
  const options = {
    localTools: async (body, req, res, profile, meta, replyHooks) => {
      await runToolLoop(body, req, res, {
        remote: { model: 'local' }, profile, replyHooks, boundary: meta.boundary,
        toolset: buildToolset({
          config: { tools: {} }, route: 'direct', profile: { capabilities: { tools: true } },
          extraTools: [{
            name: 'echo', description: 'Test tool', core: true, capability: 'read', parameters: { type: 'object' },
            run: async () => ({ content: 'tool result' })
          }]
        }),
        openStream: async (_remote, payload) => {
          requests.push(structuredClone(payload));
          return { ok: true, chunks: [{ choices: [requests.length === 1 ? {
            delta: { content: 'intermediate', tool_calls: [{ id: 'call', function: { name: 'echo', arguments: '{}' } }] },
            finish_reason: 'tool_calls'
          } : {
            delta: { content: 'done', reasoning_content: 'hidden', ...(refused && { refusal: 'denied' }) },
            finish_reason: 'stop'
          }] }] };
        }
      });
      return true;
    }
  };
  const { ask } = await conversation(t, store, options);
  const events = readEvents(await (await ask()).text());
  assert.equal(requests.length, 2);
  assert.deepEqual(launches.map(({ input }) => input.text), ['question', 'done']);
  for (const request of requests) {
    assert.match(request.messages.find(({ role }) => role === 'user').content, /fixture:question/);
  }
  assert.equal(events.filter(({ type }) => type === 'workbench_plugin_context').length, 1);
  assert.equal(events.at(-2).items[0].text, 'fixture:done');

  refused = true;
  assert.doesNotMatch(await (await ask()).text(), /workbench_plugin_annotations/);
  assert.deepEqual(launches.map(({ input }) => input.text), ['question', 'done', 'question']);
});

test('length limit, error and response ending without message_stop skip afterMessage', async (t) => {
  const { start, launches } = fakeProcess();
  const { enable, store } = setup(t, start);
  enable([after]);
  for (const events of [
    [...complete.slice(0, -2), event('message_delta', { delta: { stop_reason: 'max_tokens' } }), complete.at(-1)],
    [...complete.slice(0, -1), event('error', { error: { message: 'upstream error' } }), complete.at(-1)],
    complete.slice(0, -1)
  ]) {
    const { ask } = await conversation(t, store, { events });
    assert.doesNotMatch(await (await ask()).text(), /workbench_plugin_annotations/);
  }
  assert.equal(launches.length, 0);
});

test('hook results are logged as metadata and run in installation and manifest order', async (t) => {
  const outputs = ['not JSON', { protocol: 1, contextText: '私'.repeat(3000) }, ''];
  const { start, launches } = fakeProcess((_input, finish) => finish(outputs.shift()));
  const { enable, store, sessions } = setup(t, start);
  const first = enable([before('normal.mjs', 'first'), before('normal.mjs', 'second')], { id: 'z.earlier' });
  const second = enable([before('normal.mjs', 'last')], { id: 'a.later' });
  assert.deepEqual(await run(store, 'private question'), []);
  assert.deepEqual(launches.map(({ options }) => options.env.WORKBENCH_PLUGIN_ID), [first.id, first.id, second.id]);
  const logs = sessions.recentToolCalls().reverse();
  assert.deepEqual(logs.map(({ kind, name, args, result, isError, sessionId }) =>
    [kind, name, args, result, isError, sessionId]), [
    ['hook', 'first', { pluginId: first.id, event: 'beforeMessage' }, 'invalidOutput', true, 'test'],
    ['hook', 'second', { pluginId: first.id, event: 'beforeMessage' }, 'outputTooLarge', true, 'test'],
    ['hook', 'last', { pluginId: second.id, event: 'beforeMessage' }, 'empty', false, 'test']
  ]);
  assert.ok(logs.every(({ elapsedMs }) => Number.isInteger(elapsedMs) && elapsedMs >= 0));
  assert.doesNotMatch(JSON.stringify(logs), /private question|not JSON|私/);
});

const deferred = () => Promise.withResolvers();

test('revocation drops late output, including results from earlier hooks in the stage', async (t) => {
  const started = deferred();
  let calls = 0;
  const { start } = fakeProcess((_input, finish) => {
    if (calls++ === 0) finish();
    else started.resolve(finish);
  });
  const { enable, store, sessions } = setup(t, start);
  enable([before(), before('normal.mjs', 'later')]);
  const pending = run(store);
  const finish = await started.promise;
  store.setHooksEnabled(false);
  store.setHooksEnabled(true);
  finish();
  assert.deepEqual(await pending, []);
  assert.equal(store.list()[0].hooksTrusted, true);
  assert.equal(sessions.recentToolCalls()[0].result, 'cancelled');
});

test('a client stop during afterMessage discards its late result', async (t) => {
  const started = deferred();
  const { start } = fakeProcess((_input, finish) => started.resolve(finish));
  const { enable, store, sessions } = setup(t, start);
  enable([after]);
  const { ask } = await conversation(t, store);
  const controller = new AbortController();
  const response = await ask(undefined, controller.signal);
  const finish = await started.promise;
  controller.abort();
  await assert.rejects(response.text(), { name: 'AbortError' });
  await until(() => sessions.recentToolCalls().some(({ result }) => result === 'cancelled'));
  finish();
  assert.equal(sessions.recentToolCalls()[0].result, 'cancelled');
});

test('install updates reset trust, discards stale consent, and uninstall removes data', async (t) => {
  const { start, launches } = fakeProcess();
  const { dataDir, enable, store, call, install } = setup(t, start);
  const first = enable([before()]);
  await run(store);
  const data = join(dataDir, 'plugins', 'data', id);
  assert.ok(existsSync(data));
  const next = install([before()], { version: '2' });
  assert.notEqual(first.fingerprint, next.fingerprint);
  assert.equal(next.enabled, false);
  assert.equal(next.hooksTrusted, false);
  store.setEnabled(id, true);
  assert.equal(call('/' + id + '/hooks', { trusted: true, fingerprint: first.fingerprint }).status, 409);
  assert.deepEqual(await run(store), []);
  assert.equal(launches.length, 1);
  store.uninstall(id);
  assert.ok(!existsSync(data));
});

test('changed installed code cannot use the previous fingerprint approval', async (t) => {
  const { start, launches } = fakeProcess();
  const { dataDir, enable, store, sessions } = setup(t, start);
  const { fingerprint } = enable([before()]);
  writeFileSync(join(dataDir, 'plugins', 'packages', id, fingerprint, 'normal.mjs'), '/* changed */');
  assert.deepEqual(await run(store), []);
  assert.equal(launches.length, 0);
  assert.equal(store.list()[0].hooksTrusted, false);
  assert.equal(sessions.recentToolCalls()[0].result, 'packageChanged');
});

test('JSON input limit includes escaping and preserves multibyte characters', () => {
  const source = ('😀\n\0\\𠮷').repeat(5000);
  const encoded = hookInput('beforeMessage', source);
  const { text } = JSON.parse(encoded);
  assert.ok(Buffer.byteLength(encoded) <= 16 * 1024);
  assert.ok(source.startsWith(text) && text.isWellFormed());
  assert.ok(Buffer.byteLength(hookInput('beforeMessage', text + String.fromCodePoint(source.codePointAt(text.length)))) <= 16 * 1024);
  assert.equal(
    JSON.parse(hookInput('beforeMessage', 'x'.repeat(20000))).text.length,
    16 * 1024 - Buffer.byteLength('{"protocol":1,"event":"beforeMessage","text":""}')
  );
});

test('desktop startup selects Node mode and removes its flag before the hook entry', async (t) => {
  const originalFlag = process.env.ELECTRON_RUN_AS_NODE;
  process.env.ELECTRON_RUN_AS_NODE = '1';
  t.after(() => {
    if (originalFlag === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
    else process.env.ELECTRON_RUN_AS_NODE = originalFlag;
  });
  const { start, launches } = fakeProcess();
  const { dataDir, enable, store } = setup(t, start);
  const { fingerprint } = enable([before()]);
  await run(store);
  const [launch] = launches;
  const packageDir = join(dataDir, 'plugins', 'packages', id, fingerprint);
  assert.equal(launch.file, process.execPath);
  assert.equal(launch.options.cwd, packageDir);
  assert.equal(launch.options.shell, false);
  assert.equal(launch.options.windowsHide, true);
  assert.equal(launch.args[0], '--require');
  assert.equal(launch.args[2], join(packageDir, 'normal.mjs'));
  const env = { ...launch.options.env };
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
  runInNewContext(readFileSync(launch.args[1], 'utf8'), { process: { env } });
  assert.deepEqual(env, {
    ...Object.fromEntries(['SystemRoot', 'TEMP', 'TMP'].filter((name) => process.env[name] !== undefined)
      .map((name) => [name, process.env[name]])),
    WORKBENCH_PLUGIN_ID: id,
    WORKBENCH_PLUGIN_DATA: join(dataDir, 'plugins', 'data', id)
  });
});

test('real read-only turn runs neither message hook', async (t) => {
  const { store, enable, sessions } = setup(t);
  enable([before(), after]);
  const { ask } = await conversation(t, store);
  const ordinary = await (await ask()).text();
  assert.match(ordinary, /workbench_plugin_context/);
  assert.match(ordinary, /workbench_plugin_annotations/);
  const hookCalls = sessions.recentToolCalls().length;
  const readOnly = await (await ask(undefined, undefined, true)).text();
  assert.doesNotMatch(readOnly, /workbench_plugin_context|workbench_plugin_annotations/);
  assert.match(readOnly, /message_stop/);
  assert.equal(sessions.recentToolCalls().length, hookCalls);
});

test('real child sees only the allowed environment', async (t) => {
  const { enable, store, sessions } = setup(t);
  enable([before()]);
  const [result] = await run(store, 'inspect-env');
  assert.ok(result, 'expected a child result, got ' + sessions.recentToolCalls()[0]?.result);
  const allowed = ['SystemRoot', 'TEMP', 'TMP'].filter((name) => process.env[name] !== undefined)
    .map((name) => name.toUpperCase()).concat('WORKBENCH_PLUGIN_ID', 'WORKBENCH_PLUGIN_DATA').sort();
  // macOS 会给每个子进程自动加上 __CF_USER_TEXT_ENCODING（文字编码，不含隐私）
  assert.deepEqual(JSON.parse(result.text).filter((name) => name !== '__CF_USER_TEXT_ENCODING'), allowed);
});

// Each real request has a shared two-second hook budget. In particular, Windows
// process-tree cleanup for two killed children can consume the remaining time.
for (const [label, hooks, failures] of [
  ['invalid JSON, nonzero exit and oversized output', [
    before('invalid.mjs', 'invalid'), before('exit-error.mjs', 'exit'), before('oversized.mjs', 'oversized')
  ], ['invalidOutput', 'exitError', 'outputTooLarge']],
  ['an infinite loop', [before('hangs.mjs', 'hangs')], ['timeout']]
]) {
  test('real children recover from ' + label + ' and run the next hook', async (t) => {
    const { enable, store, sessions } = setup(t);
    enable([...hooks, before()]);
    const { ask } = await conversation(t, store);
    const events = readEvents(await (await ask()).text());
    assert.equal(events.at(-1).type, 'message_stop');
    assert.deepEqual(sessions.recentToolCalls().reverse().map(({ result }) => result), [...failures, 'ok']);
    assert.equal(events.find(({ type }) => type === 'workbench_plugin_context').items[0].text, 'fixture:question');
    assert.doesNotMatch(JSON.stringify(sessions.recentToolCalls()), /discarded-fixture-stderr|fixture-json|question/);
  });
}

async function until(predicate, timeout = 4000) {
  const end = performance.now() + timeout;
  while (!predicate()) {
    assert.ok(performance.now() < end, 'condition timed out');
    await delay(15);
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

for (const how of ['timeout', 'stop reply', 'disable plugin', 'disable hooks globally', 'revoke trust']) {
  test('real process tree is killed on ' + how, async (t) => {
    let getPids = () => [];
    t.after(() => {
      for (const pid of getPids().reverse()) {
        if (alive(pid)) process.kill(pid, 'SIGKILL');
      }
    });
    const { dataDir, enable, store, sessions } = setup(t);
    enable([before('process-tree.mjs')]);
    const paths = Array.from({ length: 3 }, (_, i) => join(dataDir, 'plugins', 'data', id, 'pid-' + i));
    getPids = () => paths.filter(existsSync).map((path) => Number(readFileSync(path, 'utf8')))
      .filter((pid) => Number.isSafeInteger(pid) && pid > 0);
    const { ask, upstreamRequests } = await conversation(t, store);
    const controller = new AbortController();
    const reply = ask(undefined, controller.signal).then((res) => res.text());
    void reply.catch(() => {});
    await until(() => getPids().length === paths.length || sessions.recentToolCalls()[0]?.result === 'spawnError');
    const pids = getPids();
    assert.equal(pids.length, paths.length, 'expected a process tree, got ' + sessions.recentToolCalls()[0]?.result);
    assert.equal(new Set(pids).size, 3);
    if (how === 'stop reply') {
      controller.abort();
      await assert.rejects(reply, { name: 'AbortError' });
      assert.equal(upstreamRequests.length, 0);
    } else {
      if (how === 'disable plugin') store.setEnabled(id, false);
      if (how === 'disable hooks globally') store.setHooksEnabled(false);
      if (how === 'revoke trust') store.setHookTrust(id, false);
      const text = await reply;
      assert.match(text, /message_stop/);
      assert.doesNotMatch(text, /workbench_plugin_context/);
    }
    await until(() => pids.every((pid) => !alive(pid)));
    assert.equal(sessions.recentToolCalls()[0].result, how === 'timeout' ? 'timeout' : 'cancelled');
  });
}
