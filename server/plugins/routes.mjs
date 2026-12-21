import { isObject, PLUGIN_ID, PluginError } from './manifest.mjs';
import { MAX_RENDER_JSON_BYTES, MAX_STAGE_JSON_BYTES } from './package.mjs';
import { matchPanelPath, PANEL_CSP, panelContentType } from './panels.mjs';

const root = '/api/plugins';
const pluginPath = /^\/api\/plugins\/([^/]+)$/;
const stagePath = /^\/api\/plugins\/stage\/([a-f0-9]{32})$/;
const renderPath = /^\/api\/plugins\/([^/]+)\/commands\/([^/]+)\/render$/;
const trustPath = /^\/api\/plugins\/([^/]+)\/hooks$/;
export const PLUGIN_PANEL_EVENTS = root + '/panels/events';

export function streamPluginPanels(req, res, store) {
  req.resume();
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store'
  });
  const unsubscribe = store.watchPanels((fingerprints) => {
    res.write(`data: ${JSON.stringify(fingerprints)}\n\n`);
  });
  res.on('close', unsubscribe);
}

export function isPluginPath(pathname) {
  return pathname === root || pathname.startsWith(root + '/');
}

export function pluginBodyLimit(method, pathname) {
  if (method === 'POST' && (pathname === root + '/stage' || pathname === root + '/stage-zip')) {
    return MAX_STAGE_JSON_BYTES;
  }
  if (method === 'POST' && renderPath.test(pathname)) return MAX_RENDER_JSON_BYTES;
  return undefined;
}

function method(actual, ...allowed) {
  if (!allowed.includes(actual)) {
    const error = new PluginError('pluginMethod', 405, { value: allowed.join(' / ') });
    error.allow = allowed.join(', ');
    throw error;
  }
}

function readField(body, field) {
  if (!isObject(body) || Object.keys(body).some((key) => key !== field)) {
    throw new PluginError('pluginShape', 400, { field });
  }
  return Object.hasOwn(body, field) ? body[field] : undefined;
}

export function handlePluginApi(requestMethod, pathname, body, store, requestHeaders = {}, panelFingerprint) {
  try {
    const panel = matchPanelPath(pathname);
    const result = panel
      ? servePanel(requestMethod, panel, store, requestHeaders, panelFingerprint)
      : dispatch(requestMethod, pathname, body, store);
    if (result) return { ...result, headers: { ...result.headers, 'cache-control': 'no-store' } };
    return null;
  } catch (error) {
    if (!(error instanceof PluginError)) throw error;
    const issues = error.details ?? [error.diagnostic];
    return {
      status: error.statusCode,
      json: { error: error.message, reasons: issues.map(({ message }) => message), issues },
      headers: { 'cache-control': 'no-store', ...(error.allow && { allow: error.allow }) }
    };
  }
}

function servePanel(requestMethod, [, id, encodedPath], store, requestHeaders, fingerprint) {
  method(requestMethod, 'GET');
  if (!PLUGIN_ID.test(id)) throw new PluginError('pluginPanelUnavailable', 404);
  let path;
  try {
    path = decodeURIComponent(encodedPath);
  } catch {
    throw new PluginError('pluginPathInvalid', 400, { field: 'panel', value: '' });
  }
  const data = store.panelFile(id, path, fingerprint);
  const contentType = panelContentType(path);
  const svg = contentType === 'image/svg+xml';
  const destination = requestHeaders['sec-fetch-dest'];
  if (svg && destination !== undefined && destination !== 'image') {
    throw new PluginError('pluginPanelUnavailable', 404);
  }
  return {
    status: 200,
    data,
    headers: {
      'content-type': contentType,
      'content-security-policy': svg ? PANEL_CSP + ", script-src 'none'" : PANEL_CSP,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      // Fonts and module scripts use CORS even against the panel URL's host.
      ...((contentType === 'font/woff2' || contentType.startsWith('text/javascript;')) && {
        'access-control-allow-origin': 'null'
      })
    }
  };
}

function dispatch(requestMethod, pathname, body, store) {
  if (pathname === root) {
    method(requestMethod, 'GET');
    return { status: 200, json: { plugins: store.list(), hooksEnabled: store.hooksEnabled() } };
  }
  if (pathname === root + '/hooks/settings') {
    method(requestMethod, 'PATCH');
    const enabled = readField(body, 'enabled');
    if (typeof enabled !== 'boolean') throw new PluginError('pluginShape', 400, { field: 'enabled' });
    store.setHooksEnabled(enabled);
    return { status: 200, json: { hooksEnabled: enabled } };
  }
  const trust = trustPath.exec(pathname);
  if (trust && PLUGIN_ID.test(trust[1])) {
    method(requestMethod, 'PATCH');
    if (!isObject(body) || Object.keys(body).some((key) => key !== 'trusted' && key !== 'fingerprint') ||
        typeof body.trusted !== 'boolean' ||
        (body.trusted && (typeof body.fingerprint !== 'string' || !/^[a-f0-9]{16}$/.test(body.fingerprint)))) {
      throw new PluginError('pluginShape', 400, { field: '{ trusted, fingerprint }' });
    }
    const plugin = store.setHookTrust(trust[1], body.trusted, body.fingerprint);
    return { status: 200, json: { plugin }, pending: store.waitForShutdown(plugin.id) };
  }
  // stage、stage-zip、install 和 commands 也可以是合法的插件 ID。
  const plugin = pluginPath.exec(pathname);
  if (plugin && ['PATCH', 'DELETE'].includes(requestMethod)) {
    const [, id] = plugin;
    if (!PLUGIN_ID.test(id)) return null;
    if (requestMethod === 'DELETE') {
      store.uninstall(id);
      return { status: 200, json: { deleted: id }, pending: store.waitForShutdown(id) };
    }
    const enabled = readField(body, 'enabled');
    if (typeof enabled !== 'boolean') throw new PluginError('pluginShape', 400, { field: 'enabled' });
    const updated = store.setEnabled(id, enabled);
    return { status: 200, json: { plugin: updated }, pending: store.waitForShutdown(id) };
  }
  if (pathname === root + '/stage') {
    method(requestMethod, 'POST', 'PATCH', 'DELETE');
    return { status: 200, json: store.stage(body) };
  }
  if (pathname === root + '/stage-zip') {
    method(requestMethod, 'POST', 'PATCH', 'DELETE');
    return { status: 200, json: store.stageZip(body) };
  }
  if (pathname === root + '/install') {
    method(requestMethod, 'POST', 'PATCH', 'DELETE');
    const stageId = readField(body, 'stageId');
    if (typeof stageId !== 'string' || !/^[a-f0-9]{32}$/.test(stageId)) {
      throw new PluginError('pluginShape', 400, { field: 'stageId' });
    }
    const installed = store.install(stageId);
    return { status: 201, json: { plugin: installed }, pending: store.waitForShutdown(installed.id) };
  }
  if (pathname === root + '/commands') {
    method(requestMethod, 'GET', 'PATCH', 'DELETE');
    return { status: 200, json: { commands: store.commands() } };
  }
  const stage = stagePath.exec(pathname);
  if (stage) {
    method(requestMethod, 'DELETE');
    store.cancel(stage[1]);
    return { status: 200, json: { deleted: stage[1] } };
  }
  const render = renderPath.exec(pathname);
  if (render) {
    const [, id, commandId] = render;
    if (!PLUGIN_ID.test(id) || !PLUGIN_ID.test(commandId)) return null;
    method(requestMethod, 'POST');
    const args = readField(body, 'arguments');
    return { status: 200, json: { text: store.render(id, commandId, args === undefined ? {} : args) } };
  }
  if (plugin && PLUGIN_ID.test(plugin[1])) method(requestMethod, 'PATCH', 'DELETE');
  return null;
}
