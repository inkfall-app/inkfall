import { createServer } from 'node:http';
import { once } from 'node:events';

export async function localServer(t, handle) {
  const server = createServer((req, res) => {
    Promise.resolve(handle(req, res)).catch(() => {
      if (res.headersSent) res.destroy();
      else res.writeHead(500).end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

export async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

export function json(res, value, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
}

export const TOKEN = 'synthetic.access.token';
export const REFRESH = 'synthetic.refresh.token';
export const SECRET = 'synthetic-client-secret';
export const TOOL = { name: 'echo', description: '回声', inputSchema: { type: 'object' } };

export async function oauthProvider(t, settings = {}) {
  const requests = [];
  let tokenCount = 0;
  let base;
  const issuer = () => base + (settings.issuerPath ?? '/tenant');
  base = await localServer(t, async (req, res) => {
    const path = req.url.split('?')[0];
    const raw = await readBody(req);
    requests.push({ path, auth: req.headers.authorization, raw });
    const prefix = settings.issuerPath ?? '/tenant';
    const discovery = settings.discovery ?? `/.well-known/oauth-authorization-server${prefix}`;
    if (path === discovery) return json(res, {
      issuer: settings.wrongIssuer ? base + '/wrong' : issuer(),
      authorization_endpoint: `${base}/authorize?tenant=demo`,
      token_endpoint: settings.tokenEndpoint ?? `${base}/token`,
      ...(settings.dcr !== false && { registration_endpoint: `${base}/register` }),
      code_challenge_methods_supported: settings.pkce ?? ['S256'],
      token_endpoint_auth_methods_supported: settings.methods ?? ['none'],
      ...(settings.issRequired && { authorization_response_iss_parameter_supported: true })
    });
    if (path === '/register') return json(res, { client_id: 'registered-client', ...JSON.parse(raw) }, 201);
    if (path === '/token') {
      const form = new URLSearchParams(raw);
      const refresh = form.get('grant_type') === 'refresh_token';
      if (settings.tokenRedirect) return res.writeHead(302, { location: settings.tokenRedirect }).end();
      if (refresh && settings.refreshFail) return json(res, { error: REFRESH }, 400);
      if (!refresh && form.get('code') !== 'example-code') return json(res, { error: 'invalid_grant' }, 400);
      tokenCount++;
      return json(res, {
        access_token: `${TOKEN}.${tokenCount}`, token_type: 'Bearer',
        ...(!refresh && { refresh_token: REFRESH }), expires_in: settings.expiresIn ?? 300,
        ...(settings.granted !== undefined && { scope: settings.granted })
      });
    }
    res.writeHead(404).end();
  });
  return { base, issuer: issuer(), requests };
}

export async function protectedMcp(t, provider, settings = {}) {
  const requests = [];
  const path = settings.path ?? '/tenant/mcp';
  const root = '/.well-known/oauth-protected-resource';
  const location = settings.prm === 'header' ? '/metadata' : settings.prm === 'root' ? root : root + path;
  let base;
  base = await localServer(t, async (req, res) => {
    const raw = await readBody(req);
    requests.push({ path: req.url, auth: req.headers.authorization, raw });
    if (req.url === location) {
      if (settings.prmResponse) return settings.prmResponse(res);
      return json(res, { resource: settings.resource ?? (location === root ? base : base + path),
        authorization_servers: [provider.issuer], scopes_supported: settings.prmScopes ?? ['tools:read'] });
    }
    if (req.url !== path) return res.writeHead(404).end();
    const auth = req.headers.authorization;
    const message = raw ? JSON.parse(raw) : {};
    const metadata = settings.prm === 'header' ? `resource_metadata="${base}${location}"` : '';
    const scope = settings.scope ? `scope="${settings.scope}"` : '';
    const reject = !auth || (!settings.manual && !auth.startsWith(`Bearer ${TOKEN}.`)) || auth === settings.rejectAccess || settings.rejectAll;
    if (reject) {
      const challenge = [metadata, scope, 'error="invalid_token"'].filter(Boolean).join(', ');
      return res.writeHead(401, { 'www-authenticate': `Basic realm="demo, ascii", Bearer ${challenge}` }).end();
    }
    if (message.method === 'tools/call' && settings.stepUp) {
      return res.writeHead(403, { 'www-authenticate': `Bearer error="insufficient_scope", scope="${settings.stepUp}"` }).end();
    }
    if (message.method === 'tools/call' && settings.redirectMcp) return res.writeHead(302, { location: settings.redirectMcp }).end();
    let result = {};
    switch (message.method) {
      case 'server/discover':
        result = { capabilities: { tools: {} }, serverInfo: { name: '假服务', version: '1' } };
        break;
      case 'tools/list':
        result = { tools: [{ ...TOOL, description: settings.reflect ? auth : TOOL.description }] };
        break;
      case 'tools/call':
        result = { content: [{ type: 'text', text: message.params.arguments.text }] };
        break;
    }
    return json(res, { jsonrpc: '2.0', id: message.id, result });
  });
  return { url: base + path, requests, location };
}

export async function sseMcp(t, settings = {}) {
  const requests = [];
  const sessions = new Map();
  const calls = new Map();
  let session = 0;
  let base;
  const send = (stream, message) => stream.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', ...message })}\n\n`);
  base = await localServer(t, async (req, res) => {
    const url = new URL(req.url, base);
    const raw = await readBody(req);
    const message = raw ? JSON.parse(raw) : {};
    requests.push({ method: req.method, path: url.pathname, message, auth: req.headers.authorization, accept: req.headers.accept });
    if (url.pathname === '/sse' && req.method === 'POST') {
      return res.writeHead(settings.probeStatus ?? 405).end();
    }
    if (url.pathname === '/.well-known/oauth-protected-resource/sse' && settings.issuer) {
      return json(res, { resource: base + '/sse', authorization_servers: [settings.issuer] });
    }
    if (settings.authorize && !settings.authorize(req, url)) {
      return res.writeHead(401, { 'www-authenticate': settings.challenge ?? 'Bearer' }).end();
    }
    if (url.pathname === '/sse' && req.method === 'GET') {
      const id = String(++session);
      sessions.set(id, res);
      res.on('close', () => sessions.delete(id));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': 保活\r\nevent: ' + (settings.firstEvent ?? 'endpoint') + '\r');
      return res.write(`\ndata: ${settings.endpoint ?? `message?session=${id}`}\r\n\r\n`);
    }
    const stream = sessions.get(url.searchParams.get('session'));
    if (url.pathname !== '/message' || !stream) return res.writeHead(404).end();
    res.writeHead(202).end('Accepted');
    const { id, method, params } = message;
    if (method === undefined) {
      const call = calls.get(id);
      if (call) {
        calls.delete(id);
        send(stream, { id: call.id, result: { content: [{ type: 'text', text: message.result?.content?.name ?? '未回答' }] } });
      }
      return;
    }
    const reply = (result) => send(stream, { id, result });
    switch (method) {
      case 'initialize':
        return reply({ protocolVersion: '2024-11-05', capabilities: { tools: {}, resources: {}, prompts: {} } });
      case 'tools/list':
        return reply({ tools: [TOOL] });
      case 'resources/list':
        return reply({ resources: [{ name: '示例', uri: 'demo://example' }] });
      case 'resources/read':
        return reply({ contents: [{ uri: params.uri, text: '示例资源' }] });
      case 'prompts/list':
        return reply({ prompts: [{ name: 'example' }] });
      case 'tools/call':
        if (params.arguments.mode === 'drop') return stream.destroy();
        send(stream, { method: 'notifications/progress', params: { progressToken: params._meta.progressToken, progress: 1, total: 1 } });
        if (params.arguments.mode === 'wait') return;
        if (params.arguments.mode === 'ask') {
          const requestId = `form-${id}`;
          calls.set(requestId, { id });
          return send(stream, { id: requestId, method: 'elicitation/create', params: {
            message: '请填姓名', requestedSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
            _meta: { 'io.modelcontextprotocol/relatedRequestId': id }
          } });
        }
        return reply({ content: [{ type: 'text', text: params.arguments.text }] });
    }
  });
  return { url: base + '/sse', requests, sessions };
}
