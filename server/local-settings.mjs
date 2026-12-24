import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { extname, isAbsolute, join, parse } from 'node:path';
import { countGgufFiles } from './models.mjs';
import { mergeToolSettings, ToolSettingsError, validateToolSettingsPatch } from './tools/settings.mjs';

const LOCAL_KEY = 'localEngine';
const SETUP_KEY = 'setup';

function hasSavedPath(value) {
  return typeof value === 'string' && value !== '';
}

export function localEngineSources(config, store) {
  const saved = store.getSetting(LOCAL_KEY);
  return {
    llamaExe: hasSavedPath(saved?.llamaExe) ? 'settings' : config.localEngineSources.llamaExe,
    modelsDir: hasSavedPath(saved?.modelsDir) ? 'settings' : config.localEngineSources.modelsDir
  };
}

function fileInfo(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) return null;
  if (process.platform === 'win32' && parse(path).root.length < 2) return null;
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

function engineReady(path) {
  if (fileInfo(path)?.isFile() !== true) return false;
  if (process.platform === 'win32') return extname(path).toLowerCase() === '.exe';
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function applySettings(config, { llamaExe, modelsDir }) {
  if (hasSavedPath(llamaExe)) {
    config.llama = Object.freeze({ ...config.llama, exe: llamaExe });
    config.embed = Object.freeze({ ...config.embed, exe: llamaExe });
    config.vision = Object.freeze({ ...config.vision, exe: llamaExe });
  }
  if (hasSavedPath(modelsDir)) config.modelsDir = modelsDir;
}

export function applySavedLocalSettings(config, store) {
  const saved = store.getSetting(LOCAL_KEY);
  if (saved) applySettings(config, saved);
}

async function getLocalSettings(config) {
  const { modelsDir, llama: { exe: llamaExe } } = config;
  const localEngineReady = engineReady(llamaExe);
  let modelsDirReady = fileInfo(modelsDir)?.isDirectory() === true;
  let modelCount = 0;
  if (modelsDirReady) {
    try {
      modelCount = await countGgufFiles(modelsDir);
    } catch {
      modelsDirReady = false;
    }
  }
  return { llamaExe, modelsDir, localEngineReady, modelsDirReady, modelCount };
}

async function saveLocalSettings(config, store, body) {
  const llamaExe = typeof body?.llamaExe === 'string' ? body.llamaExe.trim() : '';
  const modelsDir = typeof body?.modelsDir === 'string' ? body.modelsDir.trim() : '';
  const badRequest = (error) => ({ status: 400, json: { error } });
  if (!engineReady(llamaExe)) return badRequest(process.platform === 'win32' ? '请填写存在的 .exe 文件的完整路径' : '请填写存在、并且有执行权限的 llama-server 文件的完整路径');
  if (fileInfo(modelsDir)?.isDirectory() !== true) return badRequest('请选择存在的模型目录');

  let modelCount;
  try {
    modelCount = await countGgufFiles(modelsDir);
  } catch {
    return badRequest('无法扫描所选的模型目录，请检查访问权限');
  }
  const saved = { llamaExe, modelsDir };
  store.setSetting(LOCAL_KEY, saved);
  applySettings(config, saved);
  return {
    status: 200,
    json: { ...saved, localEngineReady: true, modelsDirReady: true, modelCount }
  };
}

export async function handleSetupApi(method, pathname, body, config, store, env = process.env) {
  let allow;
  switch (pathname) {
    case '/api/local-settings':
      if (method === 'GET') return { status: 200, json: await getLocalSettings(config) };
      if (method === 'PUT') return saveLocalSettings(config, store, body);
      allow = 'GET, PUT';
      break;
    case '/api/setup/status':
      if (method === 'GET') {
        const { localEngineReady, modelsDirReady, modelCount } = await getLocalSettings(config);
        return {
          status: 200,
          json: {
            remoteConfigured: config.remote.configured,
            localEngineReady, modelsDirReady, modelCount,
            workspace: config.tools.workspace || join(homedir(), 'Documents', 'Inkfall'),
            done: store.getSetting(SETUP_KEY)?.done === true
          }
        };
      }
      allow = 'GET';
      break;
    case '/api/setup/workspace':
      if (method === 'PUT') {
        try {
          await validateToolSettingsPatch({ execTrustedWorkspace: '' }, env);
          const { workspace } = await validateToolSettingsPatch({ workspace: body?.workspace }, env, { createWorkspace: true });
          const stored = { ...store.getSetting('tools'), workspace, execTrustedWorkspace: workspace };
          store.setSetting('tools', stored);
          config.tools = mergeToolSettings(config.tools, stored, env);
          return { status: 200, json: { workspace, execTrustedWorkspace: workspace } };
        } catch (error) {
          if (!(error instanceof ToolSettingsError)) throw error;
          return { status: 400, json: { error: error.message } };
        }
      }
      allow = 'PUT';
      break;
    case '/api/setup/done':
      if (method === 'POST') {
        const skipped = body?.skipped ?? false;
        if (typeof skipped !== 'boolean') {
          return { status: 400, json: { error: 'skipped 必须是布尔值' } };
        }
        store.setSetting(SETUP_KEY, { done: true, skipped });
        return { status: 200, json: { done: true } };
      }
      allow = 'POST';
      break;
    default:
      return null;
  }
  return { status: 405, headers: { allow }, json: { error: `此接口仅支持 ${allow}` } };
}
