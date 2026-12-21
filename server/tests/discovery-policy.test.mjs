import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as candidate from '../tools/registry.mjs';

const sha = b => createHash('sha256').update(b).digest('hex');
const profile = { capabilities: { tools: true } };
// Synthetic directory and grants. No manager initialization, real endpoints or workspace access.
const idOf = (id, name) => JSON.stringify([id, name]);
function row(id, name = 'lookup', alias = 'Synthetic') {
  const server = { id, alias, enabled: true, updatedAt: 1 };
  const tool = {
    name, title: 'UNTRUSTED_TITLE', description: '预约 UNTRUSTED_TEXT',
    inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
    approval: 'ask', state: 'enabled', annotations: { readOnlyHint: true }
  };
  tool.hash = sha(JSON.stringify([tool.title, tool.description, tool.inputSchema])).slice(0, 16);
  return { server, tool };
}
const allow = ({ server, tool }, label = '论文检索') => ({ serverId: server.id, tool: tool.name, hash: tool.hash, label });
const on = (...entries) => ({ enabled: true, entries });
const a = row('alpha'), b = row('beta'), c = row('gamma', 'change');
const policy = on(allow(a), allow(b), allow(c, '代码补丁'));
let calls = 0;
function fixture({ rows = [a, b, c], excluded = [], route = 'direct', options = {}, settings = {} } = {}) {
  const live = new Map(rows.map(({ server, tool }) => [idOf(server.id, tool.name), { ...tool }]));
  const servers = new Map(rows.map(({ server }) => [server.id, { ...server }]));
  const mode = new AbortController();
  const state = { route };
  const mcp = {
    toolsFor: () => ({ usable: rows, excluded }),
    resourceServersFor: () => [],
    toolRouteProblem(id) {
      const s = servers.get(id);
      return !s?.enabled || s.pluginLocked ? 'disabled' : null;
    },
    store: {
      getTool: (id, name) => live.get(idOf(id, name)),
      getServer: id => servers.get(id)
    },
    callTool() { ++calls; throw new Error('MCP execution forbidden'); }
  };
  const args = {
    config: { tools: {
      workspace: '', web: false, archiveResults: true, execLocal: false, execFiles: false,
      execCommand: false, execTrustedWorkspace: '', mcpOnRemote: true, ...settings
    } },
    route, getRoute: () => state.route, mcp, store: {}, skills: {}, modeSignal: mode.signal,
    profile, ...options
  };
  return {
    state, mode, mcp, servers, live,
    built: (discoveryPolicy = policy) => candidate.buildToolset({ ...args, discoveryPolicy }),
    defaults: () => candidate.buildToolset(args), before: () => candidate.buildToolset({ ...args, discoveryPolicy: null })
  };
}
const search = list => list.find(t => t.name === 'tool_search');
function view(set, api = candidate) {
  const list = [...set.tools, ...(set.archive ? [api.recallTool(new Map())] : [])];
  return api.toOpenAITools(set.currentTools(list));
}
function same(set, old, suffix = '') {
  const expected = view(old);
  if (suffix) expected.find(t => t.function.name === 'tool_search').function.description += suffix;
  assert.deepEqual(view(set), expected);
}
const all = '当前可查的有论文检索、代码补丁。';
const paper = '当前可查的有论文检索。';
const code = '当前可查的有代码补丁。';

test('default, disabled, omitted and empty mappings preserve the original schemas', () => {
  const f = fixture(), old = f.before();
  same(f.defaults(), old);
  for (const rule of [null, {}, { ...policy, enabled: false }, on()]) same(f.built(rule), old);
});

test('only the projected search description changes, in directory order with unique labels', () => {
  const f = fixture(), old = f.before(), set = f.built(on(...policy.entries.toReversed()));
  const raw = search(set.tools);
  const first = search(set.currentTools());
  same(set, old, all);
  same(set, old, all);
  assert.equal(first.run, raw.run);
  assert.equal(first.parameters, raw.parameters);
  assert.equal(raw.description, search(old.tools).description);
  assert.doesNotMatch(first.description, /UNTRUSTED|lookup|Synthetic|预约/);
  assert.deepEqual(candidate.describeToolset(set), candidate.describeToolset(old));
  assert.deepEqual(set.unavailable, old.unavailable);
  assert.deepEqual(set.deferred.map(t => t.name), old.deferred.map(t => t.name));
  assert.equal(search(set.currentTools(set.tools.filter(t => t !== raw))), undefined);
});

test('same name, alias and hash across servers still require the original server id', () => {
  const f = fixture({ rows: [a, b] }), old = f.before();
  same(f.built(on(allow(c))), old);
  same(f.built(on({ ...allow(a), serverId: a.server.alias })), old);
  same(f.built(on({ ...allow(a), tool: old.deferred[0].name })), old);
  const set = f.built(on(allow(a)));
  same(set, old, paper);
  f.servers.get(a.server.id).enabled = false;
  same(set, old);
  assert.ok(search(set.currentTools()), 'the second server remains available');
});

test('server rename, full digest and separately authorized label still work', () => {
  const r = row('alpha', 'lookup', 'Other');
  r.tool.hash = sha('fixture');
  const f = fixture({ rows: [r] });
  same(f.built(on(allow(r))), f.before(), paper);
  same(f.built(on(allow(a))), f.before());
});

test('disabled, excluded, absent and unrelated tools cannot inject a category', () => {
  const disabled = row('alpha');
  disabled.tool.state = 'disabled';
  const imitator = {
    name: 'other', group: 'mcp', capability: 'mcp', core: false,
    description: 'UNTRUSTED', parameters: { type: 'object' },
    mcp: { serverId: a.server.id, alias: a.server.alias, tool: a.tool.name }
  };
  for (const spec of [
    { rows: [] }, { options: { mcp: null } }, { rows: [disabled] },
    { rows: [b], excluded: [{ ...a, reason: 'disabled' }] },
    { rows: [b], options: { extraTools: [imitator] } }
  ]) {
    const f = fixture(spec);
    same(f.built(on(allow(a))), f.before());
  }
});

test('external routes, blocked profiles, read-only and restricted execution preserve baseline', () => {
  for (const spec of [
    { route: 'remote' }, { options: { readOnly: true } },
    { options: { profile: { capabilities: { tools: false } } } },
    { settings: { execLocal: true, execCommand: true, workspace: 'D:\\SYNTHETIC-NO-ACCESS' } }
  ]) {
    const f = fixture(spec);
    same(f.built(), f.before());
  }
});

test('route and mode changes are observed on the next projection', () => {
  const f = fixture(), set = f.built(), old = f.before();
  same(set, old, all);
  f.state.route = 'remote';
  same(set, old);
  f.state.route = 'direct';
  same(set, old, all);
  f.mode.abort();
  same(set, old);
});

test('revocation, removal and version drift are isolated to their own categories', () => {
  const f = fixture(), set = f.built(), old = f.before();
  f.live.get(idOf('alpha', 'lookup')).state = 'disabled';
  same(set, old, all);
  f.live.delete(idOf('beta', 'lookup'));
  same(set, old, code);
  f.live.get(idOf('gamma', 'change')).hash = sha('new').slice(0, 16);
  same(set, old);
  f.live.set(idOf('alpha', 'lookup'), { ...a.tool });
  same(set, old, paper);
  f.servers.get('alpha').pluginLocked = true;
  same(set, old);
});

test('plugin synchronization and current revision are rechecked', () => {
  const plugin = row('alpha');
  Object.assign(plugin.server, { ownerPlugin: 'fixture', pluginToolsSynced: true });
  const f = fixture({ rows: [plugin, c] }), old = f.before(), set = f.built();
  same(set, old, all);
  const s = f.servers.get('alpha');
  s.pluginToolsSynced = false;
  same(set, old, code);
  s.pluginToolsSynced = true;
  ++s.updatedAt;
  same(set, old, code);
});

test('a missing route check or an unreadable grant never exposes extra hints', () => {
  const f = fixture(), old = f.before();
  const set = f.built();
  f.mcp.store.getTool = () => { throw new Error('offline'); };
  same(set, old);
  const g = fixture();
  delete g.mcp.toolRouteProblem;
  same(g.built(), g.before());
  const bad = { enabled: true, get entries() { throw new Error('invalid policy'); } };
  const h = fixture();
  same(h.built(bad), h.before());
});

test('live approval and definition must both match the original snapshot', () => {
  const f = fixture({ rows: [a] }), old = f.before();
  const approved = on(allow(a)), set = f.built(approved);
  same(set, old, paper);
  approved.enabled = false;
  same(set, old);
  approved.enabled = true;
  approved.entries[0].label = '代码补丁';
  same(set, old, code);
  approved.entries[0].hash = f.live.get(idOf('alpha', 'lookup')).hash = sha('changed').slice(0, 16);
  same(set, old);
});

test('invalid, duplicate and oversized policies leave the original description intact', () => {
  const f = fixture(), old = f.before();
  for (const entry of [
    null, {}, allow(a), { ...allow(c), hash: 'xyz' }, { ...allow(c), hash: undefined },
    { ...allow(c), serverId: '' }, { ...allow(c), tool: null },
    ...['过', '超过八个汉字的标签呀', '代码，补丁', '代码\n补丁', 'ASCII', '代码。'].map(label => allow(c, label))
  ]) same(f.built(on(allow(a), entry)), old);
  const extra = Array.from({ length: 128 }, (_, i) => allow(row('test' + i)));
  same(f.built(on(allow(a), ...extra)), old);
  same(f.built(on(allow(a), ...extra.slice(1))), old, paper);
});

test('more than six eligible categories suppresses the whole suffix', () => {
  const labels = ['甲甲', '乙乙', '丙丙', '丁丁', '戊戊', '己己', '庚庚'];
  const rows = labels.map((_, i) => row('s' + i));
  const f = fixture({ rows }), old = f.before();
  const set = f.built(on(...rows.map((r, i) => allow(r, labels[i]))));
  same(set, old);
  f.servers.get('s6').enabled = false;
  same(set, old, '当前可查的有' + labels.slice(0, 6).join('、') + '。');
});

test('the read-only search result and untrusted flag are unchanged', async () => {
  const f = fixture(), old = f.before(), set = f.built();
  for (const query of ['预约', '论文检索', '没有对应标签']) {
    const result = await search(set.currentTools()).run({ query });
    assert.deepEqual(result, await search(old.currentTools()).run({ query }));
    if (query === '预约') {
      assert.equal(result.untrusted, true);
      assert.equal(JSON.parse(result.content).length, 3);
    }
  }
});

test('a refusal reaches the normal approval path without a backend call', async () => {
  const f = fixture({ rows: [a] });
  async function deny(set) {
    const target = set.deferred.find(t => t.mcp?.serverId === a.server.id);
    const prompts = [];
    const ctx = { approve: async data => { prompts.push(data); return 'deny'; } };
    const result = await target.run({ key: 'synthetic' }, ctx);
    assert.equal(result.denied, 'deny');
    assert.equal(prompts.length, 1);
    return { result, prompts };
  }
  assert.deepEqual(await deny(f.built()), await deny(f.before()));
  assert.equal(calls, 0);
});
