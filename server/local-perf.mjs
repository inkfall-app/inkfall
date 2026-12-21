import { execFile } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { totalmem } from 'node:os';
import { basename, dirname, join } from 'node:path';

/*
 * 本地模型「能不能跑、跑得怎么样」：
 * 1. 能不能跑：llama.cpp 自带的 llama-fit-params（和 llama-server --fit 同一套计算），按启动时的上下文和 KV 类型算放法。
 * 2. 跑得怎么样：llama-server 的 /metrics（启动时加了 --metrics），记下实际用出来的速度。
 * 3. 现测：llama-bench 跑一次短测试。
 * 三样都按「路径 + 大小 + 修改时间」缓存在会话库设置里；同一时间只跑一个外部程序（本机重活串行）。
 */

const FIT_KEY = 'localFit';
const PERF_KEY = 'localPerf';
const FIT_TIMEOUT_MS = 120_000;
const BENCH_TIMEOUT_MS = 300_000;

let queue = Promise.resolve();
/** 本机重活一次一个 */
function serial(work) {
  const next = queue.then(work, work);
  queue = next.catch(() => {});
  return next;
}

function toolPath(config, name) {
  const exe = config.llama?.exe;
  if (!exe) return null;
  const file = join(dirname(exe), process.platform === 'win32' ? `${name}.exe` : name);
  return existsSync(file) ? file : null;
}

function fileKey(path) {
  try {
    const info = statSync(path);
    return `${path}|${info.size}|${Math.round(info.mtimeMs)}`;
  } catch {
    return null;
  }
}

function run(file, args, timeout) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) => resolve({ error, stdout: stdout ?? '', stderr: stderr ?? '' }));
  });
}

/** 解析 llama-fit-params 的输出。导出给测试用。 */
export function parseFit(stdout, stderr, requestedCtx) {
  const log = `${stderr}\n${stdout}`;
  const layers = Number(/n_layer\s*=\s*(\d+)/.exec(log)?.[1] ?? NaN);
  const experts = Number(/n_expert\s*=\s*(\d+)/.exec(log)?.[1] ?? 0);
  const freeMiB = Number(/-\s*(\d+)\s*MiB free/.exec(log)?.[1] ?? NaN);
  const totalMiB = Number(/VRAM:\s*(\d+)\s*MiB/.exec(log)?.[1] ?? NaN);
  const line = stdout.split(/\r?\n/).map((item) => item.trim()).filter((item) => /^-c \d+/.test(item)).pop();
  if (!line) return null;
  const ctx = Number(/-c (\d+)/.exec(line)?.[1]);
  const ngl = Number(/-ngl (\d+)/.exec(line)?.[1] ?? NaN);
  const ot = /-ot "([^"]*)"/.exec(line)?.[1] ?? '';
  // -ot 里被挪到内存的是哪些块：专家（exps）在内存算 MoE，其余算部分卸载
  const blocks = new Set([...ot.matchAll(/blk\\\.(\d+)\\\./g)].map((match) => Number(match[1])));
  const expertsOnly = ot !== '' && /exps/.test(ot);
  const allLayers = Number.isFinite(layers) && Number.isFinite(ngl) ? ngl >= layers : ot === '';
  let verdict;
  if (ot === '' && allLayers) verdict = 'full';
  else if (expertsOnly && allLayers) verdict = 'moe';
  else verdict = 'partial';
  return {
    verdict,
    ctx,
    ctxShrunk: Number.isFinite(requestedCtx) && ctx < requestedCtx,
    gpuLayers: Number.isFinite(ngl) ? ngl : null,
    layers: Number.isFinite(layers) ? layers : null,
    cpuBlocks: blocks.size,
    experts: Number.isFinite(experts) ? experts : 0,
    freeMiB: Number.isFinite(freeMiB) ? freeMiB : null,
    totalMiB: Number.isFinite(totalMiB) ? totalMiB : null
  };
}

function readMap(store, key) {
  const saved = store.getSetting(key);
  return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
}

function writeEntry(store, key, path, value) {
  const map = readMap(store, key);
  // 同一文件只留最新一条（文件变了 key 就变）
  for (const old of Object.keys(map)) {
    if (old.startsWith(`${path}|`)) delete map[old];
  }
  const id = fileKey(path);
  if (id) map[id] = value;
  store.setSetting(key, map);
}

/** 估算能不能跑。busy：当时是不是已有模型占着显卡（结果会偏保守） */
export function fitModel(config, store, path, { busy = false } = {}) {
  return serial(async () => {
    const tool = toolPath(config, 'llama-fit-params');
    if (!tool) return { ok: false, error: 'missingTool' };
    const ctx = config.llama.ctx ?? 65536;
    // 这个模型配了别的引擎命令（例如 PolyStrata），llama.cpp 的估算不适用
    if (config.llama.modelCommand?.[basename(path).toLowerCase()]) {
      const result = { verdict: 'external', at: Date.now(), busy, ctx };
      writeEntry(store, FIT_KEY, path, { ...result, engine: config.llama.exe });
      return { ok: true, result };
    }
    const size = statSync(path).size;
    // 文件比显存加内存还大，不用算
    if (size > totalmem() + 8 * 1024 ** 3) {
      const result = { verdict: 'no', at: Date.now(), busy, ctx };
      writeEntry(store, FIT_KEY, path, { ...result, engine: config.llama.exe });
      return { ok: true, result };
    }
    const out = await run(tool, [
      '-m', path, '-c', String(ctx),
      '-ctk', config.llama.cacheTypeK ?? 'f16', '-ctv', config.llama.cacheTypeV ?? 'f16', '-v'
    ], FIT_TIMEOUT_MS);
    const parsed = parseFit(out.stdout, out.stderr, ctx);
    let result;
    if (parsed) {
      result = { ...parsed, at: Date.now(), busy };
    } else if (/unknown (?:pre-tokenizer|model architecture)|error loading model|failed to load model/i.test(out.stderr)) {
      // 引擎读不了这个模型（架构不认识、张量对不上等）；「failed to fit」任何失败都会打，不能拿来判断
      result = { verdict: 'unsupported', at: Date.now(), busy, ctx };
    } else if (/out of memory|not enough (?:memory|VRAM)|failed to allocate/i.test(out.stderr)) {
      result = { verdict: 'no', at: Date.now(), busy, ctx };
    } else {
      return { ok: false, error: 'fitFailed' };
    }
    writeEntry(store, FIT_KEY, path, { ...result, engine: config.llama.exe });
    return { ok: true, result };
  });
}

/** 解析 llama-bench -o json。导出给测试用。 */
export function parseBench(stdout) {
  let rows;
  try {
    rows = JSON.parse(stdout.slice(stdout.indexOf('[')));
  } catch {
    return null;
  }
  if (!Array.isArray(rows)) return null;
  const prompt = rows.find((row) => row.n_prompt > 0 && !row.n_gen);
  const gen = rows.find((row) => row.n_gen > 0 && !row.n_prompt);
  if (!prompt && !gen) return null;
  return {
    promptTps: prompt ? Math.round(prompt.avg_ts) : null,
    genTps: gen ? Math.round(gen.avg_ts * 10) / 10 : null
  };
}

/** 现测一次。调用方保证当时没有本地模型在跑（会抢显存）。 */
export function benchModel(config, store, path, { cpuMoe = 0, ngl = 99 } = {}) {
  return serial(async () => {
    const tool = toolPath(config, 'llama-bench');
    if (!tool) return { ok: false, error: 'missingTool' };
    const out = await run(tool, [
      '-m', path, '-p', '512', '-n', '128', '-r', '1', '-o', 'json',
      '-ngl', String(ngl), '-ncmoe', String(cpuMoe),
      '-ctk', config.llama.cacheTypeK ?? 'f16', '-ctv', config.llama.cacheTypeV ?? 'f16'
    ], BENCH_TIMEOUT_MS);
    const parsed = parseBench(out.stdout);
    if (!parsed) return { ok: false, error: 'benchFailed' };
    const perf = readMap(store, PERF_KEY)[fileKey(path)] ?? {};
    const next = { ...perf, bench: { ...parsed, at: Date.now(), cpuMoe, ngl } };
    writeEntry(store, PERF_KEY, path, next);
    return { ok: true, result: next };
  });
}

/** 从 /metrics 文本里取平均速度。导出给测试用。 */
export function parseMetrics(text) {
  const value = (name) => {
    const match = new RegExp(`^llamacpp:${name}\\s+([0-9.eE+-]+)`, 'm').exec(text);
    return match ? Number(match[1]) : null;
  };
  const genTps = value('predicted_tokens_seconds');
  const promptTps = value('prompt_tokens_seconds');
  const tokens = value('tokens_predicted_total');
  if (!tokens) return null;
  return {
    genTps: genTps === null ? null : Math.round(genTps * 10) / 10,
    promptTps: promptTps === null ? null : Math.round(promptTps),
    tokens
  };
}

/** 正在跑的本地模型：读一次 /metrics，把实测速度记到这个模型名下 */
export async function recordLiveSpeed(config, store, status, headers = {}) {
  const model = status?.state === 'running' ? status.params?.model : null;
  if (!model) return;
  let text;
  try {
    const response = await fetch(`http://${config.llama.host}:${config.llama.port}/metrics`, {
      headers, signal: AbortSignal.timeout(2000)
    });
    if (!response.ok) return;
    text = await response.text();
  } catch {
    return;
  }
  const live = parseMetrics(text);
  if (!live) return;
  const perf = readMap(store, PERF_KEY)[fileKey(model)] ?? {};
  writeEntry(store, PERF_KEY, model, { ...perf, live: { ...live, at: Date.now() } });
}

/** 给设置页：每个模型的估算和速度。换了引擎，旧引擎算的估算作废 */
export function perfFor(store, path, engine) {
  const id = fileKey(path);
  if (!id) return { fit: null, perf: null };
  const fit = readMap(store, FIT_KEY)[id] ?? null;
  return {
    fit: fit && (engine === undefined || fit.engine === engine) ? fit : null,
    perf: readMap(store, PERF_KEY)[id] ?? null
  };
}

/**
 * 按估算推荐的「放进内存的专家层数」（--n-cpu-moe）。只对 MoE 模型给；
 * 估算时显卡被占着的结果偏保守，不拿来推荐。
 */
export function recommendCpuMoe(fit) {
  if (!fit || fit.busy || !fit.experts) return null;
  if (fit.verdict === 'full') return 0;
  if (fit.verdict === 'moe') return fit.cpuBlocks;
  return null;
}

const PARAMS_KEY = 'localModelParams';

/** 用户在界面上采纳过的单个模型启动参数（目前只有 cpuMoe），按文件名存 */
export function savedModelParams(store) {
  return readMap(store, PARAMS_KEY);
}

export function saveModelParams(store, path, params) {
  const map = readMap(store, PARAMS_KEY);
  map[basename(path).toLowerCase()] = { ...map[basename(path).toLowerCase()], ...params };
  store.setSetting(PARAMS_KEY, map);
}

/* —— 引擎版本：同一个上级目录里找更新的 llama.cpp —— */

const versions = new Map();

function buildOf(exe) {
  let mtime;
  try {
    mtime = statSync(exe).mtimeMs;
  } catch {
    return Promise.resolve(null);
  }
  const cached = versions.get(exe);
  if (cached?.mtime === mtime) return cached.build;
  const build = run(exe, ['--version'], 15_000).then(({ stdout, stderr }) => {
    const match = /build (\d+)/.exec(`${stdout}\n${stderr}`);
    return match ? Number(match[1]) : null;
  });
  versions.set(exe, { mtime, build });
  return build;
}

/** 当前引擎的版本，以及旁边目录里有没有更新的（例如同一上级目录里的 llama-cpp-b12977） */
export async function engineVersions(config) {
  const exe = config.llama?.exe;
  if (!exe || !existsSync(exe)) return { build: null, newer: null };
  const name = basename(exe);
  const root = dirname(dirname(exe));
  const build = await buildOf(exe);
  let newer = null;
  let entries = [];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch { /* 读不到就不找 */ }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/llama/i.test(entry.name)) continue;
    const candidate = join(root, entry.name, name);
    if (candidate === exe || !existsSync(candidate)) continue;
    const other = await buildOf(candidate);
    if (other !== null && (build === null || other > build) && (!newer || other > newer.build)) {
      newer = { path: candidate, build: other };
    }
  }
  return { build, newer };
}

export const toolsAvailable = (config) => ({
  fit: toolPath(config, 'llama-fit-params') !== null,
  bench: toolPath(config, 'llama-bench') !== null
});

export const modelLabel = (path) => basename(path).replace(/\.gguf$/i, '');
