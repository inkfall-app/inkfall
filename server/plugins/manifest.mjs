import { extname, resolve } from 'node:path';
import { compileBundledMcp } from './mcp.mjs';
import { compileProfileFragment } from './profile.mjs';
import { isThemeColor, THEME_VARS } from './theme-vars.mjs';

export const PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{1,63}$/;
export const ARGUMENT_NAME = /^[a-zA-Z_][a-zA-Z0-9_]{0,31}$/;
export const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;
export const COMMAND_PERMISSION = 'commands:contribute';
const PROFILE_PERMISSION = 'profiles:contribute';
const THEME_PERMISSION = 'themes:contribute';
export const MAX_TEMPLATE_BYTES = 32 * 1024;
export const MAX_ARGUMENT_BYTES = 4 * 1024;
const MAX_RENDER_BYTES = 1024 * 1024;
const MAX_ISSUES = 100;
const MCP_PERMISSION = 'mcp:configure';
const hookPermissions = new Map([
  ['beforeMessage', 'hooks:read-user-text'],
  ['afterMessage', 'hooks:read-assistant-text']
]);

const messages = {
  pluginInvalid: '插件包校验失败',
  pluginShape: '{field} 格式不正确',
  pluginUnknownField: '{field} 含未知字段：{value}',
  pluginHookEntry: '{field} 必须指向包内的 .mjs 或 .js 文件',
  pluginPanelEntry: '{field} 必须指向包内的 .html 文件',
  pluginPanelUnavailable: '找不到已启用的插件面板资源',
  pluginHookTrust: '只能信任当前已启用的插件指纹，请刷新后重试',
  pluginHookCleanup: '插件正在退出并清理数据，请稍后再安装',
  pluginTextLength: '{field} 必须是非空文本，最多 {limit} 字符',
  pluginDuplicate: '{field} 重复：{value}',
  pluginPermissionsMismatch: 'permissions 必须与插件组件所需的权限完全一致',
  pluginMissingManifest: '包根目录缺少 plugin.json',
  pluginInvalidManifest: 'plugin.json 必须是 UTF-8 编码的 JSON 对象',
  pluginTemplateMissing: '{field} 指向不存在的文件：{value}',
  pluginTemplateText: '{field} 必须指向不超过 32 KiB 的 UTF-8 文本',
  pluginVariable: '{field} 使用了未声明的变量：{value}',
  pluginPathInvalid: '{field} 含不安全的路径：{value}',
  pluginPathDepth: '{field} 的路径最多 {limit} 层',
  pluginFileConflict: '文件路径冲突：{value}',
  pluginFileCount: '目录必须包含 1 至 200 个文件',
  pluginFileSize: '{field} 超过 1 MiB',
  pluginTotalSize: '包内文件总大小超过 5 MiB',
  pluginBase64: '{field} 的 base64 编码不正确',
  pluginStageMissing: '安装预览已过期或不存在，请重新选择安装包',
  pluginStageChanged: '插件包或已安装版本已变化，请重新预览',
  pluginUnavailable: '找不到已启用的插件命令',
  pluginMissing: '找不到该插件',
  pluginPackageChanged: '已安装的包文件已变化或缺失，请重新安装',
  pluginArgumentMissing: '缺少必填参数：{value}',
  pluginArgumentValue: '参数 {value} 必须是最多 4 KiB 的文本',
  pluginRenderSize: '展开后的文本超过 1 MiB',
  pluginMethod: '此接口仅支持 {value}',
  pluginZipSize: 'ZIP 文件超过 5 MiB',
  pluginZipInvalid: 'ZIP 文件结构不正确或包含不支持的记录',
  pluginZip64: '本版本尚不支持 ZIP64',
  pluginZipEncrypted: '本版本尚不支持加密 ZIP',
  pluginZipMultiDisk: '本版本尚不支持分卷或多盘 ZIP',
  pluginZipMethod: '本版本尚不支持 ZIP 压缩方法 {method}',
  pluginZipEncoding: 'ZIP 文件名必须是 ASCII 或带 UTF-8 标记的有效 UTF-8',
  pluginZipFileType: 'ZIP 条目不是普通文件或目录：{path}',
  pluginZipCount: 'ZIP 必须包含 1 至 200 个条目（含目录）',
  pluginZipRatio: 'ZIP 条目的解压比超过 100：{path}',
  pluginZipInflate: 'ZIP 条目解压失败或超出声明大小：{path}',
  pluginZipIntegrity: 'ZIP 条目的解压大小或 CRC 不符：{path}',
  pluginProfileInvalid: '{field} 的档案片段无效：{reason}',
  pluginProfileConflict: '模型 {model} 的档案 {profile} 与 {other} 冲突',
  pluginThemeVariable: '{field} 含未开放的主题变量：{value}',
  pluginThemeColor: '{field} 必须是支持的颜色值',
  pluginMcpInvalid: '{field} 的 MCP 配置无效：{reason}',
  pluginMcpConflict: '{reason}'
};

export function issue(key, params = {}) {
  return { key, params, message: messages[key].replace(/\{(\w+)\}/g, (_, name) => params[name]) };
}

export class PluginError extends Error {
  constructor(key, statusCode = 400, params, details) {
    const diagnostic = issue(key, params);
    super(diagnostic.message);
    this.statusCode = statusCode;
    this.diagnostic = diagnostic;
    this.details = details;
  }
}

export const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
export const utf8 = (buffer) => new TextDecoder('utf-8', { fatal: true }).decode(buffer);

function unknownFields(value, field, allowed, errors) {
  for (const key of Object.keys(value)) {
    if (errors.length >= MAX_ISSUES) break;
    if (!allowed.includes(key)) errors.push(issue('pluginUnknownField', { field, value: key }));
  }
}

function checkText(value, field, limit, errors) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || value.includes('\0')) {
    errors.push(issue('pluginTextLength', { field, limit }));
  }
}

function checkName(value, field, pattern, names, errors) {
  if (typeof value !== 'string' || !pattern.test(value)) {
    errors.push(issue('pluginShape', { field }));
  } else if (names.has(value)) {
    errors.push(issue('pluginDuplicate', { field, value }));
  } else {
    names.add(value);
  }
}

export function checkManifest(files, normalizePath, generic) {
  const raw = files.get('plugin.json');
  if (!raw) throw new PluginError('pluginInvalid', 400, {}, [issue('pluginMissingManifest')]);

  let manifest;
  try {
    manifest = JSON.parse(utf8(raw));
  } catch {
    // 下面统一报告清单格式错误。
  }
  if (!isObject(manifest)) throw new PluginError('pluginInvalid', 400, {}, [issue('pluginInvalidManifest')]);

  const errors = [];
  unknownFields(manifest, 'plugin.json', [
    'schemaVersion', 'id', 'name', 'version', 'description', 'permissions', 'commands', 'profiles', 'themes', 'mcpServers', 'hooks', 'panels'
  ], errors);
  const { schemaVersion, id, name, version, description, permissions, commands = [], profiles = [], themes = [], mcpServers = [], hooks = [], panels = [] } = manifest;
  if (schemaVersion !== 1) errors.push(issue('pluginShape', { field: 'schemaVersion (1)' }));
  if (typeof id !== 'string' || !PLUGIN_ID.test(id)) errors.push(issue('pluginShape', { field: 'id' }));
  else {
    try {
      normalizePath(id, 'id'); // 插件 ID 同时作为 packages 下的目录名。
    } catch (error) {
      errors.push(error.diagnostic);
    }
  }
  checkText(name, 'name', 100, errors);
  checkText(version, 'version', 64, errors);
  checkText(description, 'description', 2000, errors);
  const expected = [
    [commands, COMMAND_PERMISSION], [profiles, PROFILE_PERMISSION], [themes, THEME_PERMISSION], [mcpServers, MCP_PERMISSION],
    [hooks, 'hooks:execute'], [panels, 'panels:contribute']
  ].flatMap(([components, permission]) => Array.isArray(components) && components.length ? [permission] : []);
  const checkedHooks = checkHooks(hooks, files, normalizePath, errors);
  for (const event of new Set(checkedHooks.map((hook) => hook.event))) expected.push(hookPermissions.get(event));
  if (!Array.isArray(permissions) || permissions.length !== expected.length
      || !expected.every((permission) => permissions.includes(permission))) {
    errors.push(issue('pluginPermissionsMismatch'));
  }

  const templates = new Map();
  const ids = new Set();
  const fileTexts = new Map();
  if (!Array.isArray(commands)) {
    errors.push(issue('pluginShape', { field: 'commands' }));
  } else {
    for (const [index, command] of commands.entries()) {
      if (errors.length >= MAX_ISSUES) break;
      const field = `commands[${index}]`;
      if (!isObject(command)) {
        errors.push(issue('pluginShape', { field }));
        continue;
      }
      unknownFields(command, field, ['id', 'title', 'template', 'arguments'], errors);
      checkName(command.id, `${field}.id`, PLUGIN_ID, ids, errors);
      checkText(command.title, `${field}.title`, 100, errors);
      const args = checkArguments(command.arguments, `${field}.arguments`, errors);
      const template = checkTemplate(command.template, `${field}.template`, files, fileTexts, normalizePath, errors);
      if (template === undefined) continue;
      for (const value of template.variables) {
        if (errors.length >= MAX_ISSUES) break;
        if (!args.has(value)) errors.push(issue('pluginVariable', { field: `${field}.template`, value }));
      }
      templates.set(command.id, template.text);
    }
  }
  const compiledProfiles = checkProfiles(profiles, id, files, normalizePath, generic, errors);
  checkThemes(themes, errors);
  const mcp = checkMcpServers(mcpServers, id, files, normalizePath, errors);
  const checkedPanels = checkPanels(panels, files, normalizePath, errors);
  if (errors.length) throw new PluginError('pluginInvalid', 400, {}, errors.slice(0, MAX_ISSUES));
  return {
    manifest: {
      schemaVersion, id, name, version, description, permissions, commands: commands.map(
        ({ id: commandId, title, arguments: args }) => ({ id: commandId, title, arguments: args })
      ),
      profiles: compiledProfiles.map(({ summary }) => summary),
      themes,
      hooks: checkedHooks,
      panels: checkedPanels
    },
    templates,
    mcp,
    profiles: compiledProfiles.map(({ profile }) => profile)
  };
}

function checkPanels(panels, files, normalizePath, errors) {
  if (!Array.isArray(panels) || panels.length > 5) {
    errors.push(issue('pluginShape', { field: 'panels (0–5)' }));
    return [];
  }
  const checked = [];
  const ids = new Set();
  for (const [index, panel] of panels.entries()) {
    const field = `panels[${index}]`;
    if (!isObject(panel)) {
      errors.push(issue('pluginShape', { field }));
      continue;
    }
    unknownFields(panel, field, ['id', 'title', 'entry'], errors);
    checkName(panel.id, field + '.id', PLUGIN_ID, ids, errors);
    checkText(panel.title, field + '.title', 100, errors);
    try {
      const entry = normalizePath(panel.entry, field + '.entry');
      if (extname(entry).toLowerCase() !== '.html' || !files.has(entry)) {
        errors.push(issue('pluginPanelEntry', { field: field + '.entry' }));
      } else {
        checked.push({ id: panel.id, title: panel.title, entry });
      }
    } catch (error) {
      errors.push(error.diagnostic);
    }
  }
  return checked;
}

function checkHooks(hooks, files, normalizePath, errors) {
  const checked = [];
  const ids = new Set();
  if (!Array.isArray(hooks)) {
    errors.push(issue('pluginShape', { field: 'hooks' }));
    return checked;
  }
  for (const [index, hook] of hooks.entries()) {
    if (errors.length >= MAX_ISSUES) break;
    const field = `hooks[${index}]`;
    if (!isObject(hook)) {
      errors.push(issue('pluginShape', { field }));
      continue;
    }
    unknownFields(hook, field, ['id', 'event', 'entry'], errors);
    checkName(hook.id, field + '.id', PLUGIN_ID, ids, errors);
    if (!hookPermissions.has(hook.event)) {
      errors.push(issue('pluginShape', { field: field + '.event' }));
      continue;
    }
    try {
      const entry = normalizePath(hook.entry, field + '.entry');
      if (!/\.m?js$/.test(entry) || !files.has(entry)) {
        errors.push(issue('pluginHookEntry', { field: field + '.entry' }));
      } else {
        checked.push({ id: hook.id, event: hook.event, entry });
      }
    } catch (error) {
      errors.push(error.diagnostic);
    }
  }
  return checked;
}

function checkProfiles(profiles, pluginId, files, normalizePath, generic, errors) {
  const compiled = [];
  const names = new Set();
  const cache = new Map();
  if (!Array.isArray(profiles)) {
    errors.push(issue('pluginShape', { field: 'profiles' }));
    return compiled;
  }
  if (typeof pluginId !== 'string' || !PLUGIN_ID.test(pluginId)) return compiled;
  for (const [index, ref] of profiles.entries()) {
    if (errors.length >= MAX_ISSUES) break;
    const field = `profiles[${index}]`;
    if (!isObject(ref)) {
      errors.push(issue('pluginShape', { field }));
      continue;
    }
    const previousErrors = errors.length;
    unknownFields(ref, field, ['id', 'file'], errors);
    checkName(ref.id, field + '.id', PLUGIN_ID, names, errors);
    if (errors.length !== previousErrors) continue;
    const source = checkFileReference(ref.file, field + '.file', files, normalizePath, errors);
    if (!source) continue;

    const id = `plugin:${pluginId}:${ref.id}`;
    if (!cache.has(source)) {
      let entry;
      try {
        const fragment = JSON.parse(utf8(source));
        try {
          entry = compileProfileFragment(fragment, generic, id);
        } catch (error) {
          entry = { reason: error.message };
        }
      } catch {
        entry = { reason: '必须是 UTF-8 编码的 JSON' };
      }
      cache.set(source, entry);
    }
    const { profile, summary, reason } = cache.get(source);
    if (reason) errors.push(issue('pluginProfileInvalid', { field, reason }));
    else compiled.push({ profile: { ...profile, id }, summary: { ...summary, id } });
  }
  return compiled;
}

function checkMcpServers(servers, pluginId, files, normalizePath, errors) {
  const specs = [];
  const ids = new Set();
  if (!Array.isArray(servers)) {
    errors.push(issue('pluginShape', { field: 'mcpServers' }));
    return specs;
  }
  if (typeof pluginId !== 'string' || !PLUGIN_ID.test(pluginId)) return specs;
  for (const [index, ref] of servers.entries()) {
    if (errors.length >= MAX_ISSUES) break;
    const field = `mcpServers[${index}]`;
    if (!isObject(ref)) {
      errors.push(issue('pluginShape', { field }));
      continue;
    }
    const previousErrors = errors.length;
    unknownFields(ref, field, ['id', 'name', 'file'], errors);
    checkName(ref.id, field + '.id', PLUGIN_ID, ids, errors);
    checkText(ref.name, field + '.name', 100, errors);
    if (errors.length !== previousErrors) continue;
    const file = checkFileReference(ref.file, field + '.file', files, normalizePath, errors);
    if (!file) continue;
    try {
      let input;
      try {
        input = JSON.parse(utf8(file));
      } catch {
        throw new Error('必须是 UTF-8 编码的 JSON');
      }
      const spec = { id: ref.id, name: ref.name, input };
      compileBundledMcp(pluginId, spec, resolve('plugin-package'));
      specs.push(spec);
    } catch (error) {
      errors.push(issue('pluginMcpInvalid', { field, reason: error.message }));
    }
  }
  return specs;
}

function checkThemes(themes, errors) {
  const names = new Set();
  if (!Array.isArray(themes)) {
    errors.push(issue('pluginShape', { field: 'themes' }));
    return;
  }
  for (const [index, theme] of themes.entries()) {
    if (errors.length >= MAX_ISSUES) break;
    const field = `themes[${index}]`;
    if (!isObject(theme)) {
      errors.push(issue('pluginShape', { field }));
      continue;
    }
    unknownFields(theme, field, ['id', 'name', 'variables', 'dark'], errors);
    checkName(theme.id, field + '.id', PLUGIN_ID, names, errors);
    checkText(theme.name, field + '.name', 100, errors);
    checkThemeColors(theme.variables, field + '.variables', errors);
    if (theme.dark !== undefined) checkThemeColors(theme.dark, field + '.dark', errors);
  }
}

function checkThemeColors(colors, field, errors) {
  if (!isObject(colors)) {
    errors.push(issue('pluginShape', { field }));
    return;
  }
  for (const [key, value] of Object.entries(colors)) {
    if (errors.length >= MAX_ISSUES) break;
    if (!THEME_VARS.has(key)) errors.push(issue('pluginThemeVariable', { field, value: key }));
    else if (!isThemeColor(value)) errors.push(issue('pluginThemeColor', { field: field + '.' + key }));
  }
}

function checkArguments(args, field, errors) {
  const names = new Set();
  if (!Array.isArray(args) || args.length > 10) {
    errors.push(issue('pluginShape', { field: `${field} (0–10)` }));
    return names;
  }
  for (const [index, arg] of args.entries()) {
    const path = `${field}[${index}]`;
    if (!isObject(arg)) {
      errors.push(issue('pluginShape', { field: path }));
      continue;
    }
    unknownFields(arg, path, ['name', 'label', 'required'], errors);
    checkName(arg.name, `${path}.name`, ARGUMENT_NAME, names, errors);
    checkText(arg.label, `${path}.label`, 100, errors);
    if (typeof arg.required !== 'boolean') errors.push(issue('pluginShape', { field: `${path}.required` }));
  }
  return names;
}

function checkFileReference(value, field, files, normalizePath, errors) {
  let path;
  try {
    path = normalizePath(value, field);
  } catch (error) {
    errors.push(error.diagnostic);
    return;
  }
  const file = files.get(path);
  if (!file) {
    errors.push(issue('pluginTemplateMissing', { field, value: path }));
    return;
  }
  return file;
}

function checkTemplate(value, field, files, fileTexts, normalizePath, errors) {
  const file = checkFileReference(value, field, files, normalizePath, errors);
  if (!file) return;
  if (!fileTexts.has(file)) {
    let template;
    try {
      if (file.length <= MAX_TEMPLATE_BYTES) {
        const text = utf8(file);
        if (!text.includes('\0')) {
          template = { text, variables: new Set(Array.from(text.matchAll(PLACEHOLDER), ([, name]) => name)) };
        }
      }
    } catch {
      // 非法 UTF-8。
    }
    fileTexts.set(file, template);
  }
  const template = fileTexts.get(file);
  if (!template) errors.push(issue('pluginTemplateText', { field }));
  return template;
}

export function renderTemplate(template, specs, args) {
  if (!isObject(args)) throw new PluginError('pluginShape', 400, { field: 'arguments' });
  const sizes = new Map();
  for (const [value, input] of Object.entries(args)) {
    if (!specs.some(({ name }) => name === value)) {
      throw new PluginError('pluginUnknownField', 400, { field: 'arguments', value });
    }
    if (typeof input !== 'string' || Buffer.byteLength(input) > MAX_ARGUMENT_BYTES) {
      throw new PluginError('pluginArgumentValue', 400, { value });
    }
    sizes.set(value, Buffer.byteLength(input));
  }
  for (const { name, required } of specs) {
    if (required && (!Object.hasOwn(args, name) || !args[name].trim())) {
      throw new PluginError('pluginArgumentMissing', 400, { value: name });
    }
  }
  let expandedBytes = 0;
  const text = template.replace(PLACEHOLDER, (_, name) => {
    expandedBytes += sizes.get(name) ?? 0;
    if (expandedBytes > MAX_RENDER_BYTES) throw new PluginError('pluginRenderSize');
    return Object.hasOwn(args, name) ? args[name] : '';
  });
  if (Buffer.byteLength(text) > MAX_RENDER_BYTES) throw new PluginError('pluginRenderSize');
  return text;
}
