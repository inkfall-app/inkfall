import { mkdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, parse, resolve } from 'node:path';
import { validateExecLimits } from './exec-limits.mjs';
import { MAX_DOC_HOSTS, validDocHosts } from './web-origin.mjs';

// 工具设置：界面上可以改，存在会话库的 settings 表里（键 "tools"），重启后保留。
// 优先级：环境变量 > 界面上改过的 > 配置文件。被环境变量指定的项在界面上显示为"已固定"。

export const TOOL_SETTING_ENV = {
  workspace: 'WORKBENCH_TOOLS_WORKSPACE',
  projectNotes: 'WORKBENCH_TOOLS_PROJECT_NOTES',
  execFiles: 'WORKBENCH_TOOLS_EXEC_FILES',
  execCommand: 'WORKBENCH_TOOLS_EXEC_COMMAND',
  execLocal: 'WORKBENCH_TOOLS_EXEC_LOCAL',
  execLocalGrants: 'WORKBENCH_TOOLS_EXEC_LOCAL_GRANTS',
  execAutoOffline: 'WORKBENCH_TOOLS_EXEC_AUTO_OFFLINE',
  execTrustedWorkspace: 'WORKBENCH_TOOLS_EXEC_TRUSTED_WORKSPACE',
  filesOnRemote: 'WORKBENCH_TOOLS_FILES_ON_REMOTE',
  execOnRemote: 'WORKBENCH_TOOLS_EXEC_ON_REMOTE',
  web: 'WORKBENCH_TOOLS_WEB',
  webSearch: 'WORKBENCH_TOOLS_WEB_SEARCH',
  archiveResults: 'WORKBENCH_TOOLS_ARCHIVE',
  memoryOnRemote: 'WORKBENCH_TOOLS_MEMORY_ON_REMOTE',
  mcpOnRemote: 'WORKBENCH_TOOLS_MCP_ON_REMOTE',
  sessionsOnRemote: 'WORKBENCH_TOOLS_SESSIONS_ON_REMOTE'
};
const ENV_KEYS = Object.keys(TOOL_SETTING_ENV);
const KEYS = [...ENV_KEYS, 'userInstructions', 'webDocHosts'];
const BOOLEAN_KEYS = ENV_KEYS.filter((key) => key !== 'workspace' && key !== 'webSearch' && key !== 'execTrustedWorkspace');
const validWebSearch = (value) => value === 'off' || value === 'deepseek';
export const MAX_USER_INSTRUCTIONS = 4000;
export const validUserInstructions = (value) => typeof value === 'string' && value.length <= MAX_USER_INSTRUCTIONS;

export class ToolSettingsError extends Error {}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 哪些项被环境变量固定了。 */
export function lockedToolSettings(env = process.env) {
  return ENV_KEYS.filter((key) => env[TOOL_SETTING_ENV[key]] !== undefined);
}

/**
 * 合成实际生效的设置。base 是 loadConfig 给的（已含配置文件和环境变量），
 * stored 是界面上存过的；被环境变量固定的项不让 stored 覆盖。
 */
export function mergeToolSettings(base, stored, env = process.env) {
  const locked = new Set(lockedToolSettings(env));
  const result = { ...base };
  if (isObject(stored)) {
    if (!locked.has('execLocal') && !Object.hasOwn(stored, 'execLocal') &&
        (stored.execCommand === true || stored.execFiles === true)) result.execLocal = true;
    for (const key of KEYS) {
      if (locked.has(key) || !Object.hasOwn(stored, key)) continue;
      const value = stored[key];
      if (key === 'workspace' || key === 'execTrustedWorkspace' ? typeof value === 'string'
        : key === 'userInstructions' ? validUserInstructions(value)
          : key === 'webDocHosts' ? validDocHosts(value)
          : key === 'webSearch' ? validWebSearch(value) : typeof value === 'boolean') {
        result[key] = value;
      }
    }
  }
  return Object.freeze(result);
}

/**
 * 校验界面提交的修改（只含要改的项），返回规范化后的值。
 * 工作区必须是已存在的文件夹的绝对路径；不接受整个磁盘和用户主目录（范围太大，里面有密钥之类）。
 */
export async function validateToolSettingsPatch(patch, env = process.env, { createWorkspace = false } = {}) {
  if (!isObject(patch)) throw new ToolSettingsError('请求体必须是 JSON 对象');
  const locked = new Set(lockedToolSettings(env));
  const result = {};
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'execLimits') {
      result.execLimits = validateExecLimits(value, env, ToolSettingsError);
      continue;
    }
    if (!KEYS.includes(key)) throw new ToolSettingsError(`不认识的设置项：${key}`);
    if (locked.has(key)) {
      throw new ToolSettingsError(`这一项被环境变量 ${TOOL_SETTING_ENV[key]} 固定了，界面上改不了`);
    }
    if (key === 'webSearch') {
      if (!validWebSearch(value)) throw new ToolSettingsError('webSearch 只能是 off 或 deepseek');
      result.webSearch = value;
      continue;
    }
    if (key === 'webDocHosts') {
      const hosts = Array.isArray(value) ? [...new Set(value.map((host) => typeof host === 'string' ? host.trim().toLowerCase() : host))] : value;
      if (!validDocHosts(hosts)) {
        throw new ToolSettingsError(`每行写一个网站域名，例如 docs.python.org，不带 https:// 和路径，最多 ${MAX_DOC_HOSTS} 个`);
      }
      result.webDocHosts = hosts;
      continue;
    }
    if (BOOLEAN_KEYS.includes(key)) {
      if (typeof value !== 'boolean') throw new ToolSettingsError(`${key} 必须是 true 或 false`);
      result[key] = value;
      continue;
    }
    if (key === 'execTrustedWorkspace') {
      // 存开启信任模式时的工作区路径；空字符串 = 关。是否等于当前工作区由调用方核对。
      if (typeof value !== 'string' || value.includes('\0') || (value !== '' && !isAbsolute(value))) {
        throw new ToolSettingsError('execTrustedWorkspace 必须是空字符串或工作区的完整路径');
      }
      result[key] = value === '' ? '' : resolve(value);
      continue;
    }
    if (key === 'userInstructions') {
      if (!validUserInstructions(value)) {
        throw new ToolSettingsError(`给模型的说明必须是文字，最多 ${MAX_USER_INSTRUCTIONS} 字`);
      }
      result[key] = value;
      continue;
    }
    if (typeof value !== 'string') throw new ToolSettingsError('工作区必须是文字路径');
    const input = value.trim().replace(/^"(.*)"$/, '$1');
    if (input === '') {
      if (createWorkspace) throw new ToolSettingsError('请选择工作文件夹');
      result.workspace = '';
      continue;
    }
    if (input.includes('\0')) throw new ToolSettingsError('路径里有非法字符');
    if (!isAbsolute(input)) {
      throw new ToolSettingsError(`要写完整路径，例如 ${process.platform === 'win32' ? 'D:\\Projects\\demo' : process.platform === 'darwin' ? '/Users/me/projects/demo' : '/home/me/projects/demo'}`);
    }
    const full = resolve(input);
    if (parse(full).root === full) {
      throw new ToolSettingsError('不能把整个磁盘设为工作区，范围太大。请选一个具体的项目文件夹');
    }
    const home = resolve(homedir());
    if (full === home || (process.platform === 'win32' && full.toLowerCase() === home.toLowerCase())) {
      throw new ToolSettingsError('不能把用户主目录设为工作区，里面有密钥等私密文件。请选它下面的某个文件夹');
    }
    let info;
    try {
      if (createWorkspace) await mkdir(full, { recursive: true });
      info = await stat(full);
    } catch {
      throw new ToolSettingsError(`找不到这个文件夹：${full}`);
    }
    if (!info.isDirectory()) throw new ToolSettingsError(`这不是文件夹：${full}`);
    result.workspace = full;
  }
  return result;
}
