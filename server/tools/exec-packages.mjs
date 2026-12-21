import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import defaults from '../config.default.json' with { type: 'json' };

const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export function loadExecPackages(settings) {
  const { packageHosts, packageFakeIp, packageIndex, npmRegistry, envMaxMb } = { ...defaults.exec, ...settings };
  if (!Array.isArray(packageHosts) || packageHosts.length > 32 || packageHosts.some((host) =>
    typeof host !== 'string' || !HOSTNAME.test(host) || /\s/u.test(host))) {
    throw new Error('exec.packageHosts 必须是最多 32 项的主机名数组，不接受通配符、IP、端口或 URL');
  }
  if (typeof packageFakeIp !== 'boolean') throw new Error('exec.packageFakeIp 必须是布尔值');
  if (packageIndex !== 'official' && packageIndex !== 'tuna') throw new Error('exec.packageIndex 只能是 official 或 tuna');
  if (npmRegistry !== 'official' && npmRegistry !== 'npmmirror') throw new Error('exec.npmRegistry 只能是 official 或 npmmirror');
  if (!Number.isSafeInteger(envMaxMb) || envMaxMb < 1 || envMaxMb > 65536) {
    throw new Error('exec.envMaxMb 必须是 1 到 65536 之间的整数（MiB）');
  }
  return { packageHosts: Object.freeze([...new Set(packageHosts.map((host) => host.toLowerCase()))]),
    packageFakeIp, packageIndex, npmRegistry, envMaxMb };
}

export function workspaceEnvKey(workspace) {
  const path = resolve(workspace);
  return createHash('sha256').update(process.platform === 'win32' ? path.toLowerCase() : path).digest('hex');
}

export async function handleExecEnvApi(method, workspace, expectedWorkspace, backend) {
  const headers = { 'cache-control': 'no-store' };
  const error = (status, message) => ({ status, headers, json: { error: message } });
  if (method !== 'GET' && method !== 'DELETE') {
    return { ...error(405, '此接口仅支持 GET 或 DELETE'), headers: { ...headers, allow: 'GET, DELETE' } };
  }
  if (!workspace) return error(400, '请先选择工作区');
  if (method === 'DELETE' && expectedWorkspace !== null && expectedWorkspace !== workspace) return error(409, '当前工作区已变化');
  if (backend.status().state !== 'available') return error(503, '请先检测 WSL2 隔离后端');
  const release = backend.reserve();
  if (!release) return error(409, '已有命令任务或后端检测在进行');
  try {
    return { status: 200, headers, json: { workspace, ...await backend.environment(workspace, method === 'DELETE') } };
  } catch (failure) {
    return error(503, failure.message);
  } finally {
    release();
  }
}
