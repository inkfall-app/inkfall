/*
 * 余额不足时「去充值」的地址，三层：用户在设置里填的 > 官方服务商内置表 > 中转站自动识别。
 *
 * 内置表只收官方文档或帮助中心核对过地址的几家（2026-12-21）。
 * 自动识别针对 one-api / new-api 搭的中转站（核对的是两个项目 main 分支源码，2026-12-21）：
 * - 两者都有公开接口 GET /api/status，返回 { success, message, data }；
 * - one-api 的 data.top_up_link 是站长设的充值链接，网页里的充值页是 /topup；
 * - new-api 的 data 没有 top_up_link（有 quota_display_type、self_use_mode_enabled 等），网页里钱包（充值）页是 /wallet。
 * 老版本 new-api 的路径可能不同，所以识别结果只当猜测，设置里能改。
 */

const KNOWN = [
  { host: 'api.deepseek.com', name: 'DeepSeek', url: 'https://platform.deepseek.com/top_up' },
  { host: 'openrouter.ai', name: 'OpenRouter', url: 'https://openrouter.ai/settings/credits' },
  { host: 'api.openai.com', name: 'OpenAI', url: 'https://platform.openai.com/settings/organization/billing/overview' },
];

const parse = (value) => {
  try {
    return new URL(value);
  } catch {
    return null;
  }
};

/** 官方服务商的充值页；只认完全相同的主机名。 */
export function knownTopUp(baseUrl) {
  const host = parse(baseUrl)?.hostname.toLowerCase();
  const hit = host ? KNOWN.find((item) => item.host === host) : null;
  return hit ? { name: hit.name, url: hit.url } : null;
}

/** 校验用户填的充值页；空串表示清除。不合格抛错（错误文案给界面直接显示）。 */
export function checkTopUpUrl(value) {
  if (typeof value !== 'string') throw new Error('充值页地址必须是字符串');
  const text = value.trim();
  if (text === '') return '';
  if (text.length > 500) throw new Error('充值页地址太长了');
  const url = parse(text);
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) throw new Error('充值页地址要以 http:// 或 https:// 开头');
  if (url.username || url.password) throw new Error('充值页地址里不能带账号密码');
  return url.href;
}

const safeLink = (value) => {
  try {
    return typeof value === 'string' && value.trim() ? checkTopUpUrl(value) : '';
  } catch {
    return '';
  }
};

const isLocal = (host) => host === 'localhost' || host === '[::1]' || /^127\./.test(host) || host.endsWith('.localhost');

/**
 * 问中转站的公开状态接口，猜它的充值页；认不出返回 null。
 * 不带密钥、不跟随跳转、5 秒超时、最多读 256KB。
 */
export async function detectTopUp(baseUrl, fetchImpl = fetch, signal = AbortSignal.timeout(5000)) {
  const base = parse(baseUrl);
  if (!base || (base.protocol !== 'https:' && base.protocol !== 'http:') || isLocal(base.hostname)) return null;
  let body;
  try {
    const response = await fetchImpl(`${base.origin}/api/status`, {
      method: 'GET', headers: { accept: 'application/json' }, redirect: 'error', signal
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const text = await response.text();
    if (text.length > 256 * 1024) return null;
    body = JSON.parse(text);
  } catch {
    return null;
  }
  const data = body?.success === true && body.data && typeof body.data === 'object' ? body.data : null;
  if (!data) return null;
  const link = safeLink(data.top_up_link);
  if (link) return link;
  if ('quota_display_type' in data || 'self_use_mode_enabled' in data) return `${base.origin}/wallet`;
  if ('top_up_link' in data) return `${base.origin}/topup`;
  return null;
}
