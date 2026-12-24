// 本机 Ollama、LM Studio 实际给模型留了多长的上下文。
// 它们的长度由自己的设置决定（Ollama 在显存不到 24 GB 时默认只有 4K），超出的部分会悄悄丢掉，
// OpenAI 兼容接口里又查不到，所以问它们自己的接口。问不到就返回 null，按档案里的数算。

const TTL_MS = 5000;
const cache = new Map(); // 地址＋模型 → { at, value: Promise }
const seen = new Map(); // 地址＋模型 → 上次查到的长度；模型闲置会被卸载，那时接口里就没有了

/** 小到装不下一条提问的不是真的长度，当没查到 */
const MIN_CONTEXT = 256;
const usable = (value) => (Number.isSafeInteger(value) && value >= MIN_CONTEXT ? value : null);

function localOrigin(baseUrl) {
  try {
    const url = new URL(baseUrl);
    return ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ? url.origin : null;
  } catch {
    return null;
  }
}

async function getJson(url, stop, init) {
  const limit = AbortSignal.timeout(1500);
  const response = await fetch(url, { ...init, redirect: 'error', signal: stop ? AbortSignal.any([limit, stop]) : limit });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  return response.json().catch(() => null);
}

const tagged = (name) => (name.includes(':') ? name : `${name}:latest`);

const LOAD_MS = 120_000;

/** 已加载：/api/ps 给出实际长度。没加载：看模型自己有没有写死 num_ctx；load 时先让它把模型加载好再看。 */
async function ollama(origin, model, load) {
  const loaded = async () => {
    const list = (await getJson(`${origin}/api/ps`, load))?.models;
    if (!Array.isArray(list)) return null;
    return { item: list.find((item) => [item?.model, item?.name].some((name) => typeof name === 'string' && tagged(name) === tagged(model))) };
  };
  let state = await loaded();
  if (!state) return null;
  if (!state.item && load) {
    // 不带提问的 generate 只加载模型；马上就要用它，早几秒加载不多花什么
    const response = await fetch(`${origin}/api/generate`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, stream: false }),
      redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(LOAD_MS), load])
    });
    await response.body?.cancel().catch(() => {});
    state = await loaded();
  }
  if (state?.item) return { value: usable(state.item.context_length), loaded: true };
  const shown = await getJson(`${origin}/api/show`, load, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model })
  });
  if (!shown) return null;
  const fixed = /^num_ctx\s+(\d+)\s*$/m.exec(typeof shown?.parameters === 'string' ? shown.parameters : '');
  return { value: fixed ? usable(Number(fixed[1])) : null, loaded: Boolean(fixed) };
}

async function lmStudio(origin, model, load) {
  const list = (await getJson(`${origin}/api/v1/models`, load))?.models;
  if (!Array.isArray(list)) return null;
  const loaded = list.flatMap((item) => (Array.isArray(item?.loaded_instances) ? item.loaded_instances : [])
    .filter((instance) => item.key === model || instance?.id === model));
  const sizes = loaded.map((instance) => usable(instance?.config?.context_length)).filter(Boolean);
  // 同一个模型加载了几份时，不知道会用哪份，按最短的算
  return { value: sizes.length ? Math.min(...sizes) : null, loaded: loaded.length > 0 };
}

/** 返回实际的上下文长度；不是本机服务、认不出或没连上时返回 null。load：给一个取消信号，表示没加载就先加载。 */
export function serviceContext({ baseUrl, model } = {}, { now = Date.now(), load } = {}) {
  const origin = localOrigin(baseUrl);
  if (!origin || typeof model !== 'string' || !model) return Promise.resolve(null);
  const key = `${origin}\n${model}`;
  const hit = cache.get(key);
  if (!load && hit && now - hit.at >= 0 && now - hit.at < TTL_MS) return hit.value;
  const value = (async () => {
    // 同一个地址只会是其中一家；两边一起问，都只读
    const [first, second] = await Promise.all([ollama, lmStudio].map((ask) => ask(origin, model, load).catch(() => null)));
    const found = first?.value ?? second?.value ?? null;
    if (found) seen.set(key, found);
    if (found || load?.aborted) return found;
    // 服务好好的、只是模型卸载了，才沿用上次的；没连上、答得不对、给的数不能用（loaded）就不猜
    const answer = first ?? second;
    if (!answer || answer.loaded) seen.delete(key);
    return seen.get(key) ?? null;
  })();
  if (cache.size > 50) cache.clear();
  if (!load) cache.set(key, { at: now, value });
  else cache.delete(key);
  return value;
}
