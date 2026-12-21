import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const VERSION = 'io.modelcontextprotocol/protocolVersion';
const CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
const SUBSCRIPTION = 'io.modelcontextprotocol/subscriptionId';
const tools = ['form', 'delayed_form', 'url', 'url_complete', 'sampling', 'roots', 'change', 'progress', 'cancel', 'rounds', 'forever', 'hard_limit', 'drop_subscription', 'state'];
const form = {
  method: 'elicitation/create',
  params: {
    message: '请填写表单',
    requestedSchema: {
      type: 'object',
      required: ['nickname', 'count'],
      properties: {
        nickname: { type: 'string', minLength: 2, maxLength: 8 },
        count: { type: 'integer', minimum: 0, maximum: 8, default: 2 },
        ratio: { type: 'number', minimum: 0, maximum: 1 },
        ok: { type: 'boolean', default: false },
        address: { type: 'string', format: 'email' },
        color: { type: 'string', enum: ['red', 'green'], enumNames: ['红', '绿'], default: 'green' },
        tags: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'string', enum: ['a', 'b'] } },
        titled: { type: 'array', items: { anyOf: [{ const: 'x', title: '选项一' }] }, default: ['x'] },
        credential: { type: 'string', description: 'API key 示例', format: 'password' }
      }
    }
  }
};
const sampling = {
  method: 'sampling/createMessage',
  params: {
    systemPrompt: '测试用系统提示',
    messages: [
      { role: 'user', content: { type: 'text', text: ' 测试正文\n第二行 ' } },
      { role: 'assistant', content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }, { type: 'audio', data: 'AAAA', mimeType: 'audio/wav' }] }
    ],
    maxTokens: 9000
  }
};

export function fakeStep6(modern) {
  const state = { listCalls: 0, subscriptions: 0, rootsChanges: 0, cancelledReplies: 0, revision: 0, toolCalls: [] };
  const pending = new Map();
  let nextId = 1;
  let subscription;
  let standalone;
  const notification = (send, method, params = {}) => send({ jsonrpc: '2.0', method, params });

  function handle(message, send) {
    const { id, method, params = {} } = message;
    const result = (value) => send({ jsonrpc: '2.0', id, result: modern ? { resultType: 'complete', ...value } : value });
    const fail = (code, text) => send({ jsonrpc: '2.0', id, error: { code, message: text } });
    const notify = (method, params) => notification(send, method, params);
    const callResult = (value) => result({ content: [], structuredContent: value });
    const capabilities = { tools: { listChanged: true }, resources: { listChanged: true }, prompts: { listChanged: true } };
    if (!method) {
      const entry = pending.get(id);
      pending.delete(id);
      if (entry === 'cancelled') state.cancelledReplies++;
      else entry?.(message);
      return;
    }
    if (method === 'server/discover') {
      if (!modern) return fail(-32601, '没有这个方法');
      assert.equal(params._meta[VERSION], '2026-07-28');
      assert.deepEqual(params._meta[CAPABILITIES], { elicitation: { form: {}, url: {} }, sampling: {}, roots: {} });
      return result({ supportedVersions: ['2026-07-28'], capabilities });
    }
    if (method === 'initialize') {
      assert.deepEqual(params.capabilities, { elicitation: { form: {}, url: {} }, sampling: {}, roots: { listChanged: true } });
      return result({ protocolVersion: '2025-11-25', capabilities });
    }
    if (method === 'notifications/roots/list_changed') {
      state.rootsChanges++;
      return;
    }
    if (method === 'subscriptions/listen') {
      assert.deepEqual(params.notifications, { toolsListChanged: true, resourcesListChanged: true, promptsListChanged: true });
      state.subscriptions++;
      const meta = { [SUBSCRIPTION]: id };
      subscription = {
        notify: (method, params) => notify(method, { ...params, _meta: meta }),
        close: () => result({ _meta: meta })
      };
      subscription.notify('notifications/subscriptions/acknowledged', { notifications: params.notifications });
      return;
    }
    if (method === 'tools/list') {
      state.listCalls++;
      return result({ tools: tools.map((name) => ({
        name, description: name === 'form' ? `测试表单 ${state.revision}` : name, inputSchema: { type: 'object' }
      })) });
    }
    function push(input, done) {
      const requestId = `srv-${nextId++}`;
      pending.set(requestId, done);
      send({ jsonrpc: '2.0', id: requestId, ...input });
      return requestId;
    }
    function ask(input) {
      if (modern) {
        if (params.inputResponses) return callResult(params.inputResponses.answer);
        return result({ resultType: 'input_required', inputRequests: { answer: input } });
      }
      return push(input, (answer) => callResult(answer.error ? { error: answer.error } : answer.result));
    }
    if (method === 'prompts/list') return result({ prompts: [{ name: 'ask' }] });
    if (method === 'resources/read' || method === 'prompts/get') {
      if (modern) return result({ resultType: 'input_required', inputRequests: { answer: form } });
      return push(form, (answer) => fail(answer.error?.code ?? -32603, '需要回答'));
    }
    if (method !== 'tools/call') return;
    const { name, arguments: args, inputResponses, requestState } = params;
    state.toolCalls.push(name);
    const progressToken = params._meta?.progressToken;
    assert.equal(typeof progressToken, 'string');
    switch (name) {
      case 'form': return ask(form);
      case 'delayed_form': return setTimeout(() => ask(form), 150);
      case 'url':
      case 'url_complete': {
        const input = {
          method: 'elicitation/create',
          params: {
            mode: 'url', message: '请确认网址', url: args.url ?? 'https://example.test:8443/check?q=1',
            ...(modern ? {} : { elicitationId: 'url-1' })
          }
        };
        if (name === 'url_complete') {
          notify('notifications/elicitation/complete', { elicitationId: 'other' });
          setTimeout(() => notify('notifications/elicitation/complete', { elicitationId: 'url-1' }), 100);
        }
        return ask(input);
      }
      case 'sampling':
        return ask(args.withTools ? { ...sampling, params: { ...sampling.params, toolChoice: {} } } : sampling);
      case 'roots': return ask({ method: 'roots/list' });
      case 'cancel': {
        if (modern) return ask(form);
        const requestId = push(args.sampling ? sampling : form, 'cancelled');
        setTimeout(() => notify('notifications/cancelled', { requestId }), 100);
        return setTimeout(() => callResult({ cancelled: true }), 200);
      }
      case 'rounds':
        if (!inputResponses) return result({ resultType: 'input_required', inputRequests: { form }, requestState: '一 / first==' });
        if (requestState === '一 / first==') {
          assert.equal(inputResponses.form.action, 'accept');
          return result({ resultType: 'input_required', inputRequests: { roots: { method: 'roots/list' } }, requestState: '二 / second==' });
        }
        assert.equal(requestState, '二 / second==');
        assert.deepEqual(Object.keys(inputResponses), ['roots']);
        return callResult({ rounds: 2, roots: inputResponses.roots.roots });
      case 'forever':
        return result({ resultType: 'input_required', inputRequests: { roots: { method: 'roots/list' } }, requestState: '继续' });
      case 'change': {
        state.revision++;
        const changed = modern ? subscription.notify : standalone ?? notify;
        for (let i = 0; i < 3; i++) changed('notifications/tools/list_changed');
        changed('notifications/resources/list_changed');
        changed('notifications/prompts/list_changed');
        notify('notifications/resources/updated', { uri: 'test://resource' });
        notify('notifications/message', { level: 'warning', data: '测试日志' });
        return callResult({ changed: true });
      }
      case 'drop_subscription':
        subscription.close();
        return callResult({});
      case 'progress':
      case 'hard_limit': {
        const steps = name === 'hard_limit' ? [50, 100, 150, 200, 250, 300] : [50, 100, 330];
        steps.forEach((time, index) => setTimeout(() => notify('notifications/progress', {
          progressToken, progress: index + 1, total: steps.length, message: `步骤 ${index + 1}`
        }), time));
        return setTimeout(() => callResult({ done: true }), steps.at(-1) + 50);
      }
      case 'state': return callResult(state);
      default: return fail(-32602, '没有这个工具');
    }
  }

  return {
    handle, state,
    attachLegacy(send) { standalone = (method, params) => notification(send, method, params); }
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const fake = fakeStep6(process.argv[2] === 'modern');
  const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  createInterface({ input: process.stdin }).on('line', (line) => fake.handle(JSON.parse(line), send));
}
