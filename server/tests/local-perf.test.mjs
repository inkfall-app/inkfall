import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBench, parseFit, parseMetrics } from '../local-perf.mjs';

const log = (layers, free = 7106) => `0.00.291 I ggml_cuda_init: found 1 CUDA devices (Total VRAM: 8187 MiB):
0.00.330 I   Device 0: NVIDIA GeForce RTX 4060 Laptop GPU, compute capability 8.9, VMM: yes, VRAM: 8187 MiB
0.00.677 I llama_prepare_model_devices: using device CUDA0 (NVIDIA GeForce RTX 4060 Laptop GPU) (0000:01:00.0) - ${free} MiB free
0.00.974 I print_info: n_layer               = ${layers}
0.03.024 I llama_fit_params: printing fitted CLI arguments to stdout...`;

test('适配估算：全部层都上显卡算流畅', () => {
  const out = parseFit('-c 65536 -ngl 37\n', log(36), 65536);
  assert.equal(out.verdict, 'full');
  assert.equal(out.freeMiB, 7106);
  assert.equal(out.totalMiB, 8187);
  assert.equal(out.ctxShrunk, false);
});

test('适配估算：只有一部分层上显卡算偏慢', () => {
  const out = parseFit('-c 65536 -ngl 28\n', log(36), 65536);
  assert.equal(out.verdict, 'partial');
  assert.equal(out.gpuLayers, 28);
});

test('适配估算：层都在显卡、只有专家放内存算 MoE', () => {
  const ot = 'blk\\.9\\.ffn_(up|down|gate_up|gate)_(ch|)exps=CPU,blk\\.10\\.ffn_(up|down|gate_up|gate)_(ch|)exps=CPU';
  const out = parseFit(`-c 32768 -ngl 42 -ot "${ot}"\n`, log(40), 32768);
  assert.equal(out.verdict, 'moe');
  assert.equal(out.cpuBlocks, 2);
});

test('适配估算：上下文被缩小要标出来；没有参数行时返回 null', () => {
  assert.equal(parseFit('-c 4096 -ngl 37\n', log(36), 65536).ctxShrunk, true);
  assert.equal(parseFit('', 'error loading model', 65536), null);
});

test('现测：读 llama-bench 的 JSON', () => {
  const stdout = `noise\n[{"n_prompt":512,"n_gen":0,"avg_ts":1834.6},{"n_prompt":0,"n_gen":128,"avg_ts":41.27}]`;
  assert.deepEqual(parseBench(stdout), { promptTps: 1835, genTps: 41.3 });
  assert.equal(parseBench('not json'), null);
});

test('实测：读 /metrics 的平均速度；还没生成过就不记', () => {
  const text = `# HELP llamacpp:prompt_tokens_seconds Average prompt throughput in tokens/s.
llamacpp:prompt_tokens_seconds 912.4
llamacpp:predicted_tokens_seconds 38.66
llamacpp:tokens_predicted_total 2048`;
  assert.deepEqual(parseMetrics(text), { genTps: 38.7, promptTps: 912, tokens: 2048 });
  assert.equal(parseMetrics('llamacpp:tokens_predicted_total 0'), null);
});

test('推荐参数：只给 MoE 模型；全上显卡推荐 0，专家放内存推荐实际块数；显卡被占时不推荐', async () => {
  const { recommendCpuMoe } = await import('../local-perf.mjs');
  const moeLog = `${log(40)}\n0.00.975 I print_info: n_expert              = 128`;
  const ot = 'blk\\.30\\.ffn_(up|down)_exps=CPU,blk\\.31\\.ffn_(up|down)_exps=CPU,blk\\.32\\.ffn_(up|down)_exps=CPU';
  const moe = parseFit(`-c 65536 -ngl 41 -ot "${ot}"\n`, moeLog, 65536);
  assert.equal(moe.experts, 128);
  assert.equal(recommendCpuMoe({ ...moe, busy: false }), 3);
  assert.equal(recommendCpuMoe({ ...moe, busy: true }), null);
  const full = parseFit('-c 65536 -ngl 41\n', moeLog, 65536);
  assert.equal(recommendCpuMoe({ ...full, busy: false }), 0);
  const dense = parseFit('-c 65536 -ngl 37\n', log(36), 65536);
  assert.equal(recommendCpuMoe({ ...dense, busy: false }), null);
});
