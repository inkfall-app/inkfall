import { createHash } from 'node:crypto';
import { extname, isAbsolute, relative, sep } from 'node:path';
import { isObject } from '../mcp/jsonrpc.mjs';
import { resolveLaunch } from '../mcp/launch.mjs';
import { checkCredentialNames, checkServerInput, McpInputError } from '../mcp/store.mjs';

const FIELDS = ['transport', 'command', 'args', 'cwd', 'url', 'oauth', 'env', 'headers'];
const PLUGIN_DIR = '${pluginDir}';

function expand(value, directory, field) {
  if (typeof value !== 'string') return value;
  if (value.replaceAll(PLUGIN_DIR, '').includes('${') || value.includes('\0')) {
    throw new McpInputError(`${field} 只支持 ${PLUGIN_DIR} 占位符，且不能含空字符`);
  }
  return value.replaceAll(PLUGIN_DIR, () => directory);
}

export function compileBundledMcp(pluginId, { id, name, input }, directory) {
  if (!isObject(input)) throw new McpInputError('服务配置必须是 JSON 对象');
  for (const field of Object.keys(input)) {
    if (!FIELDS.includes(field)) throw new McpInputError(`插件不能设置 ${field}`);
  }
  const { env, headers, ...config } = input;
  const envKeys = checkCredentialNames(env, '环境变量');
  const headerKeys = checkCredentialNames(headers, '请求头');
  if ((config.transport === 'stdio' && Object.hasOwn(input, 'headers'))
    || (config.transport === 'http' && Object.hasOwn(input, 'env'))) {
    throw new McpInputError('本机服务只能声明环境变量，远程服务只能声明请求头');
  }
  if (Object.hasOwn(config, 'oauth') && (!isObject(config.oauth)
    || Object.keys(config.oauth).some((key) => key !== 'clientId' && key !== 'scopes'))) {
    throw new McpInputError('插件的 OAuth 设置只接受 clientId 和 scopes，不接受凭据值');
  }
  if ([config.url, config.oauth?.clientId, ...(Array.isArray(config.oauth?.scopes) ? config.oauth.scopes : [])]
    .some((value) => typeof value === 'string' && value.includes('${'))) {
    throw new McpInputError('占位符只能用于 command、args 和 cwd');
  }
  for (const key of ['command', 'cwd']) {
    if (Object.hasOwn(config, key)) config[key] = expand(config[key], directory, key);
  }
  if (Array.isArray(config.args)) config.args = config.args.map((arg) => expand(arg, directory, 'args'));
  const slug = (value, length) => value.replace(/[^a-z0-9]/g, '').slice(0, length);
  const hash = createHash('sha256').update(pluginId + '/' + id).digest('hex').slice(0, 5);
  const alias = slug(pluginId, 4) + slug(id, 3) + hash;
  // 装包和启用只校验格式。真实的工作目录和 PATH 在 MCP 设置的单项预览检查。
  const clean = checkServerInput({ ...config, alias }, { checkCwd: false });
  if (clean.url?.includes('?')) throw new McpInputError('插件的远程地址不能带查询串，凭据应使用请求头或 OAuth');
  return { id, name: name.trim(), config: clean, envKeys, headerKeys };
}

export function bundledMcpPreview({ id, name, config, envKeys, headerKeys }, directory, files) {
  const { alias, transport, command, args, cwd, url } = config;
  if (transport === 'http') return { id, name, alias, transport, url, headerKeys };
  const preview = { id, name, alias, transport, command, cwd, args, envKeys };
  try {
    const launch = resolveLaunch(command, args, {
      // 预览尚未落盘的最终路径。这里不访问命令指定的位置，也不探测 PATH。
      exists: (path) => {
        if (!isAbsolute(path)) return false;
        const inside = relative(directory, path);
        if (inside === '') return false;
        if (!isAbsolute(inside) && inside !== '..' && !inside.startsWith('..' + sep)) {
          return files.has(inside.split(sep).join('/'));
        }
        return path === command && (process.platform !== 'win32' || Boolean(extname(command)));
      }
    });
    return { ...preview, file: launch.file, launchArgs: launch.args, warnings: launch.warnings };
  } catch {
    return preview;
  }
}
