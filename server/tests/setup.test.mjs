import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, parse } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.mjs';
import { LlamaManager } from '../llama.mjs';
import { handleSetupApi } from '../local-settings.mjs';
import { listModels } from '../models.mjs';
import { createRuntimeConfig } from '../route-settings.mjs';
import { SessionStore } from '../sessions/store.mjs';
import { VisionService } from '../vision.mjs';
import { mergeToolSettings } from '../tools/settings.mjs';
import { execTrustedActive } from '../tools/exec-grants.mjs';

const settingsPath = '/api/local-settings';
const statusPath = '/api/setup/status';
const donePath = '/api/setup/done';
const workspacePath = '/api/setup/workspace';
const defaultWorkspace = join(homedir(), 'Documents', 'Inkfall');

function fixture(t) {
  const dir = mkdtempSync(fileURLToPath(new URL('./.setup-test-', import.meta.url)));
  const localPath = join(dir, 'config.local.json');
  let store;
  let config;
  const restart = () => {
    store?.close();
    store = new SessionStore(join(dir, 'workbench.db'));
    config = createRuntimeConfig(loadConfig({}, { localPath }), store);
    return config;
  };
  t.after(() => {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  restart();
  return {
    dir, localPath, restart,
    config: () => config,
    saved: (key) => store.getSetting(key),
    save: (key, value) => store.setSetting(key, value),
    call: (method, path, body = {}, env = {}) => handleSetupApi(method, path, body, config, store, env)
  };
}

test('没有 config.local.json 时可以加载默认配置，模型列表为空且未配置的模型无法启动', async (t) => {
  const f = fixture(t);
  const config = loadConfig({}, { localPath: f.localPath });
  assert.equal(config.llama.exe, '');
  assert.equal(config.llama.model, '');
  assert.equal(config.modelsDir, '');
  assert.deepEqual(Object.keys(config.llama.modelCommand), []);
  assert.equal(config.embed.model, '');
  assert.equal(config.vision.model, '');
  assert.equal(config.vision.mmproj, '');
  assert.equal(config.vision.remote.configured, false);
  assert.deepEqual(await listModels(config.modelsDir), []);

  const chat = new LlamaManager(config);
  const embed = new LlamaManager(config, { kind: 'embed' });
  const vision = new LlamaManager(config, { kind: 'vision' });
  await assert.rejects(chat.start(), /还没有配置本地引擎/);
  await assert.rejects(chat.start({ model: join(f.dir, 'model.gguf') }), /还没有配置本地引擎/);
  await assert.rejects(embed.start(), /还没有配置嵌入模型/);
  await assert.rejects(vision.start(), /还没有配置本地看图模型/);
  assert.equal(chat.status().state, 'stopped');
  assert.equal(await embed.adoptExternal(), false);
  assert.equal(new VisionService({ manager: vision, section: config.vision }).available, false);
});

test('本地路径优先级为界面、config.local.json、默认配置，保存后运行时立即读取新值', async (t) => {
  const f = fixture(t);
  assert.deepEqual((await f.call('GET', settingsPath)).json, {
    llamaExe: '', modelsDir: '', localEngineReady: false, modelsDirReady: false, modelCount: 0
  });
  const localExe = join(f.dir, 'file-engine.exe');
  const localDir = join(f.dir, 'file-models');
  const uiExe = join(f.dir, 'ui-engine.EXE');
  const uiDir = join(f.dir, 'ui-models');
  const command = { exe: localExe, args: ['--port', '{port}'], cwd: f.dir };
  writeFileSync(localExe, '', { mode: 0o755 });
  writeFileSync(uiExe, '', { mode: 0o755 });
  mkdirSync(localDir);
  mkdirSync(uiDir);
  mkdirSync(join(uiDir, 'nested'));
  const model = join(uiDir, 'nested', 'custom.GGUF');
  writeFileSync(model, '');
  writeFileSync(join(uiDir, 'mmproj.gguf'), '');
  const local = { llama: { exe: localExe, modelCommand: { 'Special.gguf': command } }, modelsDir: localDir };
  const localSource = JSON.stringify(local);
  writeFileSync(f.localPath, localSource);

  const config = f.restart();
  const manager = new LlamaManager(config);
  assert.deepEqual((await f.call('GET', settingsPath)).json, {
    llamaExe: localExe, modelsDir: localDir, localEngineReady: true, modelsDirReady: true, modelCount: 0
  });
  const invalidDir = join(f.dir, 'directory.exe');
  mkdirSync(invalidDir);
  for (const patch of [
    { llamaExe: invalidDir },
    { llamaExe: basename(uiExe) },
    ...(process.platform === 'win32' ? [{ llamaExe: uiExe.slice(parse(uiExe).root.length - 1) }] : []),
    { llamaExe: join(f.dir, 'missing.exe') },
    { llamaExe: model },
    { modelsDir: uiExe },
    { modelsDir: join(f.dir, 'missing') }
  ]) {
    assert.equal((await f.call('PUT', settingsPath, { llamaExe: uiExe, modelsDir: uiDir, ...patch })).status, 400);
    assert.equal(config.llama.exe, localExe);
    assert.equal(config.modelsDir, localDir);
  }

  const saved = await f.call('PUT', settingsPath, { llamaExe: uiExe, modelsDir: uiDir });
  assert.deepEqual(saved, {
    status: 200,
    json: { llamaExe: uiExe, modelsDir: uiDir, localEngineReady: true, modelsDirReady: true, modelCount: 2 }
  });
  assert.equal(manager.section.exe, uiExe);
  assert.match(manager.startConfigError(), /还没有选择本地模型/);
  assert.equal(manager.startConfigError({ model }), null);
  assert.equal(config.embed.exe, uiExe);
  assert.equal(config.vision.exe, uiExe);
  assert.deepEqual(config.llama.modelCommand['special.gguf'], command);
  assert.deepEqual((await listModels(config.modelsDir)).map((file) => file.path), [model]);
  assert.deepEqual(await f.call('GET', settingsPath), saved);
  assert.deepEqual(f.saved('localEngine'), { llamaExe: uiExe, modelsDir: uiDir });

  const reloaded = f.restart();
  assert.deepEqual(await f.call('GET', settingsPath), saved);
  assert.equal(reloaded.llama.exe, uiExe);
  assert.equal(loadConfig({}, { localPath: f.localPath }).llama.exe, localExe);
  assert.equal(readFileSync(f.localPath, 'utf8'), localSource);
});

test('初始设置状态反映配置，已跳过和已完成都会写入会话库', async (t) => {
  const f = fixture(t);
  const initial = { remoteConfigured: false, localEngineReady: false, modelsDirReady: false, modelCount: 0, workspace: defaultWorkspace, done: false };
  assert.deepEqual(await f.call('GET', statusPath), { status: 200, json: initial });
  assert.equal((await f.call('POST', statusPath)).status, 405);
  assert.equal((await f.call('POST', donePath, { skipped: 'false' })).status, 400);
  assert.equal((await f.call('POST', donePath, { skipped: true })).json.done, true);
  f.restart();
  assert.deepEqual((await f.call('GET', statusPath)).json, { ...initial, done: true });
  assert.deepEqual(f.saved('setup'), { done: true, skipped: true });

  const exe = join(f.dir, 'llama-server.exe');
  writeFileSync(exe, '', { mode: 0o755 });
  writeFileSync(join(f.dir, 'model.gguf'), '');
  writeFileSync(f.localPath, JSON.stringify({ remote: { baseUrl: 'http://127.0.0.1:1234/v1', model: 'test' } }));
  f.restart();
  assert.equal((await f.call('PUT', settingsPath, { llamaExe: exe, modelsDir: f.dir })).status, 200);
  assert.equal((await f.call('POST', donePath)).json.done, true);
  f.restart();
  assert.deepEqual(f.saved('setup'), { done: true, skipped: false });
  assert.deepEqual((await f.call('GET', statusPath)).json, {
    remoteConfigured: true, localEngineReady: true, modelsDirReady: true, modelCount: 1, workspace: defaultWorkspace, done: true
  });
});

test('工具默认允许云端执行，保留每个已保存的键，只迁移显式启用过执行的用户', (t) => {
  const { tools } = fixture(t).config();
  const keys = ['execFiles', 'execCommand', 'filesOnRemote', 'execOnRemote'];
  assert.ok(keys.every((key) => tools[key] === true));
  assert.equal(tools.execLocal, false);
  assert.equal(tools.workspace, '');
  assert.equal(tools.execTrustedWorkspace, '');
  for (const key of keys) {
    const effective = mergeToolSettings(tools, { [key]: false }, {});
    assert.equal(effective[key], false);
    assert.ok(keys.filter((other) => other !== key).every((other) => effective[other] === true));
    assert.equal(effective.execLocal, false);
  }
  for (const key of ['execCommand', 'execFiles']) {
    assert.equal(mergeToolSettings(tools, { [key]: true }, {}).execLocal, true);
    assert.equal(mergeToolSettings(tools, { [key]: true, execLocal: false }, {}).execLocal, false);
    assert.equal(mergeToolSettings(tools, { [key]: true }, { WORKBENCH_TOOLS_EXEC_LOCAL: '0' }).execLocal, false);
  }
});

test('工作文件夹接口预填文档目录，创建所选目录并只保存两项工作区设置', async (t) => {
  const f = fixture(t);
  const workspace = join(f.dir, 'work', 'inkfall');
  const saved = { execFiles: false, execOnRemote: false, execLocal: false };
  f.save('tools', saved);
  assert.equal((await f.call('GET', statusPath)).json.workspace, defaultWorkspace);
  assert.equal((await f.call('PUT', workspacePath, { workspace: '' })).status, 400);
  assert.equal((await f.call('PUT', workspacePath, { workspace }, { WORKBENCH_TOOLS_EXEC_TRUSTED_WORKSPACE: '' })).status, 400);
  assert.throws(() => statSync(workspace), { code: 'ENOENT' });
  const result = await f.call('PUT', workspacePath, { workspace });
  const paths = { workspace, execTrustedWorkspace: workspace };
  assert.deepEqual(result, { status: 200, json: paths });
  assert.ok(statSync(workspace).isDirectory());
  assert.deepEqual(f.saved('tools'), { ...saved, ...paths });
  assert.equal((await f.call('GET', statusPath)).json.workspace, workspace);
  const tools = mergeToolSettings(f.restart().tools, f.saved('tools'), {});
  assert.equal(execTrustedActive(tools), true);
  assert.equal(tools.execOnRemote, false);
});

test('旧的 config.local.json 里还写着已删除的 harness 路线：退回本机直连，照常启动', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-legacy-route-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const localPath = join(dir, 'config.local.json');
  writeFileSync(localPath, JSON.stringify({ route: 'harness', harness: { url: 'http://127.0.0.1:8090', mode: 'factual' } }));
  const config = loadConfig({ WORKBENCH_DATA_DIR: dir }, { localPath });
  assert.equal(config.route, 'direct');
  assert.equal(config.harness, undefined);
  writeFileSync(localPath, JSON.stringify({ route: 'nonsense' }));
  assert.throws(() => loadConfig({ WORKBENCH_DATA_DIR: dir }, { localPath }), /route 必须是 direct 或 remote/);
});
