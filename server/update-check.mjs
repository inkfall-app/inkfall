// 新版本提醒：问 GitHub 公开仓库的最新正式版，只提醒，不下载、不安装。
// 请求里只有程序名，没有当前版本、聊天内容或设备信息；关掉开关就一次都不问。
export const APP_VERSION = '0.4.3-beta.1'; // 发版时和 web/、desktop/ 的 package.json 一起改，测试会核对

const REPO = 'inkfall-app/inkfall';
const LATEST = `https://api.github.com/repos/${REPO}/releases/latest`;
const SETTING = 'updateCheck';
const DAY = 24 * 60 * 60 * 1000;
const RETRY = 60 * 60 * 1000; // 没连上时隔一小时再试，免得开机时没网就漏掉一整天
const MAX_BYTES = 256 * 1024;
const MAX_NOTES = 8000;

const parse = (version) => /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(version ?? '')?.slice(1).map(Number) ?? null;

/** a 比 b 新；认不出的版本号一律算不新。 */
export function newer(a, b) {
  // 测试版（0.4.3-beta.1）比同号的正式版旧
  const beta = /-(?:alpha|beta|rc)\.\d+$/;
  const left = parse(a), right = parse(b?.replace(beta, ''));
  if (!left || !right) return false;
  const index = left.findIndex((part, i) => part !== right[i]);
  return index < 0 ? beta.test(b) : left[index] > right[index];
}

export class UpdateChecker {
  #running = null;
  #failedAt = -Infinity; // 上次没连上的时间，只在内存里

  constructor({ store, fetchImpl = fetch, now = Date.now, version = APP_VERSION }) {
    Object.assign(this, { store, fetchImpl, now, version });
  }

  #saved() {
    const saved = this.store.getSetting(SETTING);
    return saved && typeof saved === 'object' ? saved : {};
  }

  state() {
    const { enabled, latest, notes, checkedAt } = this.#saved();
    const available = enabled !== false && newer(latest, this.version);
    return {
      current: this.version, enabled: enabled !== false, checkedAt: checkedAt ?? null, available,
      // 链接自己拼，不用接口返回的
      ...(available ? { latest, notes: notes ?? '', url: `https://github.com/${REPO}/releases/tag/v${latest}` } : {})
    };
  }

  setEnabled(enabled) {
    this.store.setSetting(SETTING, { ...this.#saved(), enabled });
    return this.state();
  }

  /** 页面打开时调：到点才真的去问。没连上不报错。 */
  async refresh() {
    const { enabled, checkedAt } = this.#saved();
    const age = this.now() - (checkedAt ?? -Infinity);
    // age < 0：系统时间往回调过，照样重新问
    if (enabled !== false && (age >= DAY || age < 0) && this.now() - this.#failedAt >= RETRY) {
      await this.check().catch(() => {});
    }
    return this.state();
  }

  /** 马上问一次；失败抛错，给「现在检查」按钮显示。 */
  check() {
    this.#running ??= this.#ask().finally(() => { this.#running = null; });
    return this.#running;
  }

  async #ask() {
    try {
      const response = await this.fetchImpl(LATEST, {
        headers: { accept: 'application/vnd.github+json', 'user-agent': 'Inkfall' },
        redirect: 'error', signal: AbortSignal.timeout(8000)
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`HTTP ${response.status}`);
      }
      const text = await response.text();
      if (text.length > MAX_BYTES) throw new Error('response too large');
      const release = JSON.parse(text);
      const parts = parse(release?.tag_name);
      if (!parts) throw new Error('unknown version');
      const notes = typeof release.body === 'string' ? release.body.slice(0, MAX_NOTES).toWellFormed() : '';
      this.store.setSetting(SETTING, { ...this.#saved(), latest: parts.join('.'), notes, checkedAt: this.now() });
      this.#failedAt = -Infinity;
    } catch (error) {
      this.#failedAt = this.now();
      throw error;
    }
    return this.state();
  }
}

export async function handleUpdateApi(method, pathname, body, checker) {
  if (pathname === '/api/update/check') {
    if (method !== 'POST') return { status: 405, json: { error: '此接口仅支持 POST' }, headers: { allow: 'POST' } };
    if (!checker.state().enabled) return { status: 409, json: { error: '新版本提醒已关闭' } };
    try {
      return { status: 200, json: await checker.check() };
    } catch (error) {
      return { status: 502, json: { error: `没连上 GitHub：${error.message}` } };
    }
  }
  if (pathname !== '/api/update') return null;
  if (method === 'GET') return { status: 200, json: await checker.refresh() };
  if (method === 'PUT') {
    if (!body || typeof body.enabled !== 'boolean' || Object.keys(body).length !== 1) {
      return { status: 400, json: { error: 'enabled 必须是 true 或 false' } };
    }
    return { status: 200, json: checker.setEnabled(body.enabled) };
  }
  return { status: 405, json: { error: '此接口仅支持 GET 或 PUT' }, headers: { allow: 'GET, PUT' } };
}
