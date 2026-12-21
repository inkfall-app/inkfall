import test from 'node:test';
import assert from 'node:assert/strict';
import {
  initialRun, updateRun, readMaterials, startSupervisor, getSupervisor, usageText
} from '../src/services/supervisor.ts';

const job = {
  goal: '公开任务', worker: 'auto', launch: true, target: 'target', calls: 2, cap: 1024,
  confirmed: true, full: false, rule: 'auto', expected: '', share: false, materials: []
};

test('面板只接受指定文本格式，拒绝超限、空、无效编码及二进制资料', async () => {
  const files = [new File(['你好'], 'private-name.md'), new File(['one,two'], 'two.csv')];
  assert.deepEqual(await readMaterials(files), ['你好', 'one,two']);
  for (const invalid of [
    new File(['bad'], 'demo.exe'), new File([' '], 'x.txt'), new File(['a\0b'], 'z.json'),
    new File([Uint8Array.of(0xff, 0xfd)], 'file.md'), new File(['星'.repeat(6000)], 'long.md')
  ]) await assert.rejects(() => readMaterials([invalid]));
  await assert.rejects(() => readMaterials([...files, ...files]));
});

test('无授权或引入本地资料时阻止额外分享，启动前零请求', async t => {
  const fn = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected request'); });
  const signal = new AbortController().signal;
  await assert.rejects(() => startSupervisor({ ...job, confirmed: false }, signal, () => {}), /确认/);
  await assert.rejects(() => startSupervisor({ ...job, share: true, materials: ['机密'] }, signal, () => {}), /确认/);
  await assert.rejects(() => startSupervisor({ ...job, full: true }, signal, () => {}), /确认/);
  assert.equal(fn.mock.callCount(), 0);
});

test('请求白名单、跨字节流式解析、选人理由和验收记录', async t => {
  const signal = new AbortController().signal;
  let state = initialRun();
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/api/supervisor');
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    if (!options.method) return Response.json({ ready: true, members: [] });
    assert.equal(options.headers['x-inkfall-supervisor'], '1');
    assert.deepEqual(JSON.parse(options.body), job);
    const stream = [
      { type: 'plan', worker: '本地模型', why: '能够读材料', steps: [{ task: '写标题', check: '不超过八字' }] },
      { type: 'result', step: 1, ok: true, text: '雪花❄️', reads: [] },
      { type: 'verification', verdict: 'pass', quote: '雪花', step: 1, reason: '长度符合要求' },
      { type: 'review', decision: 'accept', message: '仅状态已确认' },
      { type: 'done', text: '执行完毕' }
    ].map(event => JSON.stringify(event) + '\n').join('');
    return new Response(new ReadableStream({
      start(controller) {
        for (const b of new TextEncoder().encode(stream)) controller.enqueue(Uint8Array.of(b));
        controller.close();
      }
    }));
  });
  assert.equal((await getSupervisor(signal)).ready, true);
  await startSupervisor({ ...job, sessionId: 'private', draft: 'never send', memory: 'secret' }, signal,
    event => { state = updateRun(state, event); });
  assert.equal(state.worker, '本地模型');
  assert.equal(state.why, '能够读材料');
  assert.equal(state.notes.length, 2);
  assert.equal(state.results[0].text, '雪花❄️');
  assert.equal(state.state, 'done');
});

test('返工清除失效步骤，断流不能算成功，终态不可被后到的结果改写', async t => {
  let state = initialRun();
  for (const step of [1, 2, 3]) {
    state = updateRun(state, { type: 'result', step, text: 'step-' + step, ok: true, reads: [] });
  }
  state = updateRun(state, { type: 'revise', step: 2, instruction: '更正假设' });
  assert.deepEqual(state.results.map(r => r.text), ['step-1']);
  const error = updateRun(state, { type: 'error', text: 'error' });
  assert.equal(updateRun(error, { type: 'done', text: 'success' }), error);
  t.mock.method(globalThis, 'fetch', async () => new Response('{"type":"phase","text":"执行中"}\n'));
  await assert.rejects(() => startSupervisor(job, new AbortController().signal, () => {}), /中断/);
});

test('不完整的推理用量不会展示成零成本', () => {
  assert.match(usageText({ calls: 2, reported: 0, input: 0, output: 0 }), /未返回/);
  assert.match(usageText({ calls: 2, reported: 1, input: 40, output: 20 }), /部分/);
});
