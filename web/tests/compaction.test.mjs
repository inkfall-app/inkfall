import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'
import path from 'node:path'
// 从仓库根运行。只加载压缩相关的纯函数，不启动工作台或模型。
const here = pathToFileURL(path.resolve('web/src') + path.sep)
registerHooks({
  resolve(spec, ctx, next) {
    if (ctx.parentURL?.startsWith(here.href) && spec.startsWith('.') && spec.endsWith('.js')) {
      return { url: new URL(spec, ctx.parentURL).href.replace(/\.js$/, '.ts'), shortCircuit: true }
    }
    return next(spec, ctx)
  },
  load(url, ctx, next) {
    if (url.startsWith(here.href) && url.endsWith('.ts')) {
      const source = stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), { mode: 'transform' })
      return { format: 'module', source, shortCircuit: true }
    }
    return next(url, ctx)
  },
})
const { toRequestMessages, SUMMARY_HEADER, renderSummary } = await import(new URL('services/chat/reply.ts', here))
const { planCompaction, roundsToTranscript, splitTranscript, SUMMARY_PROMPT, CHARS_PER_TOKEN, buildContextSummary, measuredContext, chunkChars } =
  await import(new URL('services/chat/compaction.ts', here))

const user = (id, content, extra = {}) => ({ id, role: 'user', content, files: [], createdAt: 0, ...extra })
const reply = (id, text, blocks) => ({
  id, role: 'assistant', createdAt: 0, model: null, prefix: false, status: 'done', stopReason: 'end_turn',
  blocks: blocks ?? [{ type: 'text', text }],
})
/** n 轮对话，每轮用户和回答各约 chars 字 */
const rounds = (n, chars = 10) => Array.from({ length: n }, (_, i) => [
  user('u' + i, `问${i}`.padEnd(chars, '问')), reply('a' + i, `答${i}`.padEnd(chars, '答')),
]).flat()
const tokens = (chars) => Math.ceil(chars / CHARS_PER_TOKEN)
const question = user('q', '新问题')
const text = (message) => typeof message.content === 'string' ? message.content
  : message.content.map((b) => b.text ?? '').join('')

test('低于 80% 不压缩', () => {
  assert.equal(planCompaction(rounds(10), question, { contextLength: 10000, measuredTokens: 7000, force: false }), null)
})

test('超过 80% 时按 30% 保留最近轮次，至少 2 轮', () => {
  // 每轮约 2×1350 字 ≈ 1800 token；30% 是 3000 token，只放得下 1 轮，但至少保留 2 轮
  const history = rounds(10, 1350)
  const plan = planCompaction(history, question, { contextLength: 10000, measuredTokens: 9000, force: false })
  assert.equal(plan.rounds.length, 8)
  assert.equal(plan.anchorId, 'u8')
  assert.equal(plan.previous, null)
  // 小轮次：30% 内放得下更多轮
  const small = planCompaction(rounds(10, 300), question, { contextLength: 10000, measuredTokens: 9000, force: false })
  assert.ok(small.rounds.length < 8 && small.rounds.length >= 1, String(small.rounds.length))
  const kept = 10 - small.rounds.length
  assert.ok(kept * tokens(600) <= 3000)
})

test('保留部分不超过 30%', () => {
  const history = rounds(6, 750) // 每轮约 1000 token，3 轮正好 3000
  const plan = planCompaction(history, question, { contextLength: 10000, measuredTokens: 9000, force: false })
  assert.equal(plan.rounds.length, 3)
  assert.equal(plan.anchorId, 'u3')
})

test('不足 3 轮不压缩', () => {
  assert.equal(planCompaction(rounds(2), question, { contextLength: 10000, measuredTokens: 9900, force: false }), null)
  assert.equal(planCompaction(rounds(2), question, { contextLength: 10000, measuredTokens: 9900, force: true }), null)
})

test('无实测数据时按字数估算', () => {
  const history = rounds(10, 750) // 共 15000 字 ≈ 10000 token
  assert.notEqual(planCompaction(history, question, { contextLength: 10000, measuredTokens: null, force: false }), null)
  assert.equal(planCompaction(rounds(3), question, { contextLength: 10000, measuredTokens: null, force: false }), null)
})

test('手动压缩跳过阈值，只保留最近 2 轮', () => {
  const plan = planCompaction(rounds(5), question, { contextLength: 10000, measuredTokens: 100, force: true })
  assert.equal(plan.rounds.length, 3)
})

const summary = (text) => ({ text, coveredRounds: 2, createdAt: 1, model: null, auto: true })

test('toRequestMessages 用总结替换早期轮次', () => {
  const history = rounds(4)
  history[4] = { ...history[4], contextSummary: summary('早期总结') }
  const messages = toRequestMessages(history, question)
  assert.equal(messages[0].role, 'user')
  assert.ok(text(messages[0]).startsWith(SUMMARY_HEADER))
  assert.ok(text(messages[0]).includes('早期总结'))
  assert.equal(messages[1].role, 'assistant')
  assert.equal(text(messages[2]), text({ content: history[4].content }))
  const all = messages.map(text).join('\n')
  assert.ok(!all.includes('问0') && !all.includes('问1'))
  assert.equal(messages.length, 2 + 4 + 1)
})

test('分支在压缩点之前分叉时不受影响', () => {
  const history = rounds(4)
  const branch = history.slice(0, 4) // 不含 u2 及之后
  const messages = toRequestMessages(branch, question)
  assert.ok(!messages.map(text).join('').includes(SUMMARY_HEADER))
  assert.equal(messages.length, 5)
})

test('重新生成压缩点那一轮时总结仍然生效', () => {
  const history = rounds(3)
  const anchor = { ...history[4], contextSummary: summary('早期总结') }
  const messages = toRequestMessages(history.slice(0, 4), anchor)
  assert.ok(text(messages[0]).includes('早期总结'))
  assert.equal(messages.length, 3)
})

test('二次压缩只留一段总结', () => {
  const history = rounds(10, 750)
  history[8] = { ...history[8], contextSummary: summary('旧总结') }
  const plan = planCompaction(history, question, { contextLength: 10000, measuredTokens: 9000, force: false })
  assert.equal(plan.previous.text, '旧总结')
  assert.equal(plan.rounds[0][0].id, 'u4')
  const index = history.findIndex((m) => m.id === plan.anchorId)
  history[index] = { ...history[index], contextSummary: summary('新总结') }
  const all = toRequestMessages(history, question).map(text).join('\n')
  assert.equal(all.split(SUMMARY_HEADER).length - 1, 1)
  assert.ok(all.includes('新总结') && !all.includes('旧总结'))
})

test('文字稿里工具结果截到 600 字，思考不出现', () => {
  const long = '结'.repeat(2000)
  const r = reply('a0', '', [
    { type: 'thinking', thinking: '内心独白' },
    { type: 'tool_use', id: 't1', name: 'read_file', input: { path: 'a.md' } },
    { type: 'tool_result', tool_use_id: 't1', content: long, is_error: false },
    { type: 'text', text: '读完了' },
  ])
  const transcript = roundsToTranscript([[user('u0', '读一下'), r]])
  assert.ok(!transcript.includes('内心独白'))
  assert.ok(transcript.includes('read_file'))
  assert.ok(transcript.includes('（后略）'))
  assert.ok(!transcript.includes('结'.repeat(601)))
  assert.ok(transcript.includes('读完了'))
})

test('splitTranscript 按轮次边界切', () => {
  const transcript = roundsToTranscript([[user('u0', '甲'.repeat(380)), reply('a0', 'x')],
    [user('u1', '乙'.repeat(380)), reply('a1', 'x')], [user('u2', '丙'.repeat(380)), reply('a2', 'x')]])
  const parts = splitTranscript(transcript, 900)
  assert.equal(parts.length, 2)
  assert.equal(parts.join(''), transcript)
  assert.ok(parts.every((p) => !p.includes('甲') || !p.includes('丙')))
  assert.deepEqual(splitTranscript('长'.repeat(2000), 900).map((p) => p.length), [900, 900, 200])
})

test('总结提示以接续为主，说明原话和操作清单由工作台附上', () => {
  for (const word of ['当前', '下一步', '拍板', '不要做', '结论', '未核实', '编造', '原样附上']) {
    assert.ok(SUMMARY_PROMPT.includes(word), word)
  }
})

// ---------- 接续信息：原话和操作清单由工作台原样保留（12-18 用户：压缩重在保留接续信息）----------

const toolRound = (i, blocks) => [user('u' + i, `第${i}问`), reply('a' + i, '', blocks)]

test('原话逐字保留，操作清单来自回执，模型只写理解部分', () => {
  const rounds = [
    [user('u0', '先别提交，宣传方式还没想好'), reply('a0', '好的')],
    toolRound(1, [
      { type: 'tool_use', id: 't1', name: 'read_file', input: { path: 'src/a.ts' } },
      { type: 'tool_result', tool_use_id: 't1', content: '文件内容', is_error: false },
      { type: 'tool_use', id: 't2', name: 'run_command', input: { command: 'npm test' } },
      { type: 'tool_result', tool_use_id: 't2', content: '', is_error: true, x_exec_status: '退出码 1：2 个测试失败' },
      { type: 'tool_use', id: 't3', name: 'read_file', input: { path: 'src/a.ts' } },
      { type: 'tool_result', tool_use_id: 't3', content: '文件内容', is_error: false },
      { type: 'text', text: '测试没过' },
    ]),
  ]
  const summary = buildContextSummary({ anchorId: 'u2', rounds, previous: null }, '模型写的理解', 'm', true, 5)
  assert.equal(summary.text, '模型写的理解')
  assert.deepEqual(summary.userQuotes, ['先别提交，宣传方式还没想好', '第1问'])
  assert.deepEqual(summary.operations, ['read_file src/a.ts', 'run_command npm test（失败：退出码 1：2 个测试失败）'])
  assert.equal(summary.coveredRounds, 2)
  const rendered = renderSummary(summary)
  assert.ok(rendered.includes('先别提交，宣传方式还没想好'))
  assert.ok(rendered.includes('run_command npm test（失败'))
  assert.ok(rendered.indexOf('模型写的理解') < rendered.indexOf('先别提交'))
  // 请求里用的就是这段完整文字
  const history = [user('u2', '后来的问题', { contextSummary: summary }), reply('a2', '后来的回答')]
  assert.ok(text(toRequestMessages(history, question)[0]).includes('先别提交，宣传方式还没想好'))
})

test('二次压缩：原话和操作清单累加，轮数累加，模型只拿到上次的理解部分', () => {
  const first = buildContextSummary({ anchorId: 'u1', rounds: [[user('u0', '最初的目标：做压缩'), reply('a0', 'ok')]], previous: null },
    '第一次理解', null, true, 1)
  const second = buildContextSummary({ anchorId: 'u3', rounds: [[user('u1', '第二个要求'), reply('a1', 'ok')],
    [user('u2', '第三个要求'), reply('a2', 'ok')]], previous: first }, '第二次理解', null, false, 2)
  assert.deepEqual(second.userQuotes, ['最初的目标：做压缩', '第二个要求', '第三个要求'])
  assert.equal(second.coveredRounds, 3)
  assert.equal(second.text, '第二次理解')
})

test('原话太多时保留最早几条和最近的，中间注明省略；单条过长截断', () => {
  const rounds = Array.from({ length: 40 }, (_, i) => [user('u' + i, `要求${i}：` + '字'.repeat(400)), reply('a' + i, 'ok')])
  rounds[0][0] = user('u0', '最初目标' + '长'.repeat(2000))
  const summary = buildContextSummary({ anchorId: 'u40', rounds, previous: null }, '理解', null, true, 1)
  assert.ok(summary.userQuotes[0].startsWith('最初目标'))
  assert.ok(summary.userQuotes[0].includes('（后略）'))
  assert.ok(summary.userQuotes.at(-1).startsWith('要求39：'))
  assert.ok(summary.quotesOmitted > 0)
  assert.ok(summary.userQuotes.join('').length <= 6000 + 800)
  assert.match(renderSummary(summary), /中间省略 \d+ 条/)
})

test('保留的轮次包含最后一次调用工具的那一轮（不超过上下文一半）', () => {
  // 6 轮各约 1000 token；第 3 轮（下标 2）调用了工具，之后都是纯文字
  const history = rounds(6, 750)
  history[5] = reply('a2', '', [
    { type: 'tool_use', id: 't', name: 'read_file', input: { path: 'x' } },
    { type: 'tool_result', tool_use_id: 't', content: '内容', is_error: false },
    { type: 'text', text: '答2'.padEnd(750, '答') },
  ])
  const plan = planCompaction(history, question, { contextLength: 10000, measuredTokens: 9000, force: false })
  assert.equal(plan.anchorId, 'u2')
  // 工具轮太早、要保留超过一半时不再扩展
  const far = rounds(10, 750)
  far[1] = reply('a0', '', [
    { type: 'tool_use', id: 't', name: 'read_file', input: { path: 'x' } },
    { type: 'tool_result', tool_use_id: 't', content: '内容', is_error: false },
    { type: 'text', text: '答0'.padEnd(750, '答') },
  ])
  const capped = planCompaction(far, question, { contextLength: 10000, measuredTokens: 9000, force: false })
  assert.equal(capped.anchorId, 'u7')
})

test('压缩保留外部来源标记：总结那条消息带 x_outside_sources，二次压缩累加', () => {
  const rounds = [toolRound(0, [
    { type: 'tool_use', id: 't1', name: 'fetch_url', input: { url: 'https://example.test/a' } },
    { type: 'tool_result', tool_use_id: 't1', content: '网页', is_error: false, x_outside_source: 'fetch_url https://example.test/a' },
    { type: 'tool_use', id: 't2', name: 'read_file', input: { path: 'a.md' } },
    { type: 'tool_result', tool_use_id: 't2', content: '本地', is_error: false, x_outside_source: false },
  ])]
  const first = buildContextSummary({ anchorId: 'u1', rounds, previous: null }, '理解', null, true, 1)
  assert.deepEqual(first.outsideSources, ['fetch_url https://example.test/a'])
  const history = [user('u1', '后来', { contextSummary: first }), reply('a1', '好')]
  assert.deepEqual(toRequestMessages(history, question)[0].x_outside_sources, ['fetch_url https://example.test/a'])
  const second = buildContextSummary({ anchorId: 'u2', rounds: [[user('u1', '后来'), reply('a1', '好')]], previous: first }, '理解2', null, true, 2)
  assert.deepEqual(second.outsideSources, ['fetch_url https://example.test/a'])
  // 没读过外部资料时不带这个字段
  const clean = buildContextSummary({ anchorId: 'u1', rounds: [[user('u0', '问'), reply('a0', '答')]], previous: null }, '理解', null, true, 1)
  assert.equal(clean.outsideSources, undefined)
  assert.equal(toRequestMessages([user('u1', '后来', { contextSummary: clean }), reply('a1', '好')], question)[0].x_outside_sources, undefined)
})

const noteRound = (blocks) => [user('u0', '跑一下'), reply('a0', '', blocks)]
const pairedTools = (message) => {
  const blocks = Array.isArray(message.content) ? message.content : []
  const uses = blocks.filter((b) => b.type === 'tool_use').map((b) => b.id).sort()
  const results = blocks.filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id).sort()
  return JSON.stringify(uses) === JSON.stringify(results)
}

test('回答中插话：请求历史在插话处切开，工具调用和结果仍在同一条里', () => {
  const blocks = [
    { type: 'tool_use', id: 'a', name: 'list_dir', input: { path: 'A' } },
    { type: 'tool_result', tool_use_id: 'a', content: 'A 的内容', is_error: false },
    { type: 'x_user_note', id: 'n1', text: '改查 B', createdAt: 0 },
    { type: 'tool_use', id: 'b', name: 'list_dir', input: { path: 'B' } },
    { type: 'tool_result', tool_use_id: 'b', content: 'B 的内容', is_error: false },
    { type: 'text', text: '完成' },
  ]
  const messages = toRequestMessages(noteRound(blocks), question)
  assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant', 'user'])
  assert.ok(text(messages[2]).startsWith('【用户在你工作时补充】改查 B'))
  assert.ok(JSON.stringify(messages[1]).includes('A 的内容'))
  assert.ok(!JSON.stringify(messages[1]).includes('B 的内容'))
  assert.ok(JSON.stringify(messages[3]).includes('B 的内容'))
  assert.ok(text(messages[3]).includes('完成'))
  assert.ok(messages.filter((m) => m.role === 'assistant').every(pairedTools))
})

test('插话在最前面时不产生空的模型消息', () => {
  const messages = toRequestMessages(noteRound([
    { type: 'x_user_note', id: 'n1', text: '先看 C', createdAt: 0 },
    { type: 'text', text: '好的' },
  ]), question)
  assert.deepEqual(messages.map((m) => m.role), ['user', 'user', 'assistant', 'user'])
  assert.ok(text(messages[1]).startsWith('【用户在你工作时补充】先看 C'))
})

test('压缩带插话的轮次：插话进「用户原话」，文字稿里标成用户补充', () => {
  const rounds = [noteRound([
    { type: 'tool_use', id: 'a', name: 'list_dir', input: { path: 'A' } },
    { type: 'tool_result', tool_use_id: 'a', content: 'A', is_error: false },
    { type: 'x_user_note', id: 'n1', text: '改查 B', createdAt: 0 },
    { type: 'text', text: '好' },
  ])]
  const summary = buildContextSummary({ anchorId: 'u1', rounds, previous: null }, '理解', 'm', true, 1)
  assert.deepEqual(summary.userQuotes, ['跑一下', '改查 B'])
  assert.ok(roundsToTranscript(rounds).includes('改查 B'))
})

test('复审 9：插话后出错，失败说明仍提到前面真实执行过的工具', () => {
  const failed = { ...reply('a0', '', [
    { type: 'tool_use', id: 'a', name: 'write_file', input: { path: 'x.md' } },
    { type: 'tool_result', tool_use_id: 'a', content: '已写入', is_error: false },
    { type: 'x_user_note', id: 'n1', text: '改个名', createdAt: 0 },
    { type: 'text', text: '好的，我来' },
  ]), status: 'error', error: { kind: 'stream', message: '断了' } }
  const messages = toRequestMessages([user('u0', '写文件'), failed], question)
  const last = messages.at(-2)
  assert.equal(last.role, 'assistant')
  assert.ok(text(last).includes('上面的工具调用是真实执行过的'), text(last))
})

const refused = (blocks) => ({ ...reply('a0', '', blocks), stopReason: 'refusal' })

test('拒答的轮次：用户的提问和补充照样进历史，模型内容换成一句工作台记录', () => {
  const messages = toRequestMessages([user('u0', '原问题'), refused([
    { type: 'tool_use', id: 'a', name: 'list_dir', input: { path: 'A' } },
    { type: 'tool_result', tool_use_id: 'a', content: 'A 的内容', is_error: false },
    { type: 'x_user_note', id: 'n1', text: '只看 A', createdAt: 0 },
  ])], question)
  assert.deepEqual(messages.map((m) => m.role), ['user', 'user', 'assistant', 'user'])
  assert.equal(text(messages[0]), '原问题')
  assert.ok(text(messages[1]).startsWith('【用户在你工作时补充】只看 A'))
  assert.match(text(messages[2]), /【工作台记录】这一轮模型拒绝回答/)
  assert.ok(!JSON.stringify(messages).includes('A 的内容'), '拒答轮的模型内容不回传')
  // 没有补充的拒答：提问也保留
  const plain = toRequestMessages([user('u0', '原问题'), refused([])], question)
  assert.deepEqual(plain.map((m) => m.role), ['user', 'assistant', 'user'])
})

test('拒答轮压缩时，提问和补充都进「用户原话」', () => {
  const rounds = [[user('u0', '原问题'), refused([{ type: 'x_user_note', id: 'n1', text: '只看 A', createdAt: 0 }])],
    ...Array.from({ length: 3 }, (_, i) => [user('v' + i, '后来' + i), reply('b' + i, '答' + i)])].flat()
  const plan = planCompaction(rounds, question, { contextLength: 10000, measuredTokens: 9000, force: true })
  const summary = buildContextSummary(plan, '理解', 'm', true, 1)
  assert.ok(summary.userQuotes.includes('原问题'))
  assert.ok(summary.userQuotes.includes('只看 A'))
})

test('本机 Ollama 截断后虚报的用量不当真；云端接口和正常用量照报的算', () => {
  const session = (chars, input_tokens) => {
    const messages = rounds(4, chars)
    messages.at(-1).usage = { input_tokens, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
    return { id: 's', title: '', messages, createdAt: 0, updatedAt: 0 }
  }
  assert.ok(measuredContext(session(4000, 52), true) > 20000, '32000 字只报 52：按字数估算')
  assert.equal(measuredContext(session(4000, 52), false), 52)
  assert.ok(measuredContext(session(2000, 2400), true) > 10000, '16000 个汉字只报 2400：截掉了一部分')
  assert.equal(measuredContext(session(4000, 20000), true), 20000, '正常用量')
})

test('小上下文里两轮长对话也能压：只留最近一轮；切段长度总是正数', () => {
  const plan = planCompaction(rounds(2, 1500), question, { contextLength: 4096, measuredTokens: 3800, force: false })
  assert.equal(plan.rounds.length, 1)
  assert.equal(plan.anchorId, 'u1')
  assert.equal(planCompaction(rounds(2, 1500), question, { contextLength: 4096, measuredTokens: 3800, force: true }).anchorId, 'u1', '手动也一样')
  assert.equal(planCompaction(rounds(1, 3000), question, { contextLength: 4096, measuredTokens: 3800, force: false }), null)
  assert.ok(chunkChars(1) > 0)
})

test('思考和旧工具结果没真的发出去，不能让正常用量看起来像被截断', () => {
  const messages = [user('u', '看看'), { ...reply('a', '', [
    { type: 'thinking', thinking: '想'.repeat(20000), signature: '' },
    { type: 'tool_use', id: 't', name: 'read_file', input: {} },
    { type: 'tool_result', tool_use_id: 't', content: '长'.repeat(20000) },
    { type: 'text', text: '好了' }]),
    usage: { input_tokens: 900, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }]
  assert.equal(measuredContext({ id: 's', title: '', messages, createdAt: 0, updatedAt: 0 }, true), 920)
})
