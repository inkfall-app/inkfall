import test, { mock, after } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { registerHooks, createRequire, stripTypeScriptTypes } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'
import path from 'node:path'
// 从仓库根运行。加载实际 TypeScript、SQLite 和会话路由，不启动工作台或模型。
const here = pathToFileURL(path.resolve('web/src') + path.sep)
globalThis.__API_ORIGIN__ = '/llm'
const webRequire = createRequire(
  pathToFileURL(path.join(process.env.INKFALL_DEPS || path.resolve('web'), 'package.json'))
)
const stubs = {
  'services/approvals.js':
    'export const clearApprovals=()=>{},clearAutoApprovals=()=>{},handleApprovalEvent=()=>false',
  'chat/liveToolProgress.js': 'export const clearToolProgress=()=>{},publishToolProgress=()=>{}',
  'chat/toolProgress.js': 'export const readToolProgress=()=>null,updateToolProgress=x=>x',
  'services/tools.js': 'export const refreshTools=()=>{},canUseLocalTask=()=>false,useToolsInfo={getState:()=>({info:null,failed:false})}',
  'services/workbench.js':
    'export const refreshCurrentProfile=()=>{},prepareProfile=async()=>{globalThis.__prepare?.()},useWorkbench={getState:()=>({profile:{capabilities:{contextLength:globalThis.__contextLength??0}}})}',
  'services/attachments.js':
    'export const cancelUpload=()=>{},describeUploadError=()=>({}),uploadAttachment=()=>{},useUploads={getState:()=>({tasks:{}})},isImage=()=>false,resolveMimeType=()=>"",validateFiles=()=>null',
  'services/settings.js':
    'export const setSessionExecRemote=()=>{}, setSessionReadOnly=()=>{},useSettings={getState:()=>({locale:"zh-CN",autoCompact:globalThis.__autoCompact??true,readOnlySessions:new Set(),execRemoteDisabledSessions:new Set()})}',
  'chat/latestReminder.js': 'export const createLatestReminder=()=>""',
  'utils/id.js': 'export const createId=()=>crypto.randomUUID()',
}
registerHooks({
  resolve(spec, ctx, next) {
    if (ctx.parentURL?.startsWith(here.href)) {
      if (spec === 'zustand' || spec === 'fflate')
        return { url: pathToFileURL(webRequire.resolve(spec)).href, shortCircuit: true }
      if (spec.startsWith('.')) {
        const url = new URL(spec, ctx.parentURL)
        const key = Object.keys(stubs).find((k) => url.pathname.endsWith('/' + k))
        if (key)
          return {
            url: 'data:text/javascript,' + encodeURIComponent(stubs[key]),
            shortCircuit: true,
          }
        if (url.pathname.endsWith('.js'))
          return { url: url.href.replace(/\.js$/, '.ts'), shortCircuit: true }
      }
    }
    return next(spec, ctx)
  },
  load(url, ctx, next) {
    if (url.startsWith(here.href) && url.endsWith('.ts')) {
      const source = stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), {
        mode: 'transform',
      })
      return { format: 'module', source, shortCircuit: true }
    }
    return next(url, ctx)
  },
})
const chat = await import(new URL('services/chat/store.ts', here))
const drafts = await import(new URL('services/chat/drafts.ts', here))
const db = await import(new URL('services/chat/db.ts', here))
const { SessionStore } = await import(pathToFileURL(path.resolve('server/sessions/store.mjs')).href)
const store = new SessionStore(':memory:')
const routes = await import(pathToFileURL(path.resolve('server/sessions/routes.mjs')).href)
const reply = await import(new URL('services/chat/reply.ts', here))
const { describeReply } = await import(new URL('services/chat/describe.ts', here))
const { readServerSentEvents, StreamReadError } = await import(new URL('services/api/sse.ts', here))
const { selectVersion, getVisibleMessages } = await import(
  new URL('services/chat/branches.ts', here)
)
const { findMessages, revealMessage, moveResult } = await import(
  new URL('services/chat/find.ts', here)
)
const { toSessionFile } = await import(new URL('services/chat/history/toArchive.ts', here))
const { readSessionFile } = await import(new URL('services/chat/history/schema.ts', here))
const { toLocalSession } = await import(new URL('services/chat/history/toLocal.ts', here))
globalThis.document = Object.assign(new EventTarget(), { visibilityState: 'visible' })
globalThis.window = new EventTarget()
globalThis.requestAnimationFrame = (fn) =>
  document.visibilityState === 'hidden' ? 0 : setImmediate(fn)
globalThis.cancelAnimationFrame = (id) => {
  if (id) clearImmediate(id)
}
const turn = () => new Promise((resolve) => setImmediate(resolve))
const drain = async () => {
  await turn()
  await turn()
  await db.waitForStorage()
  await turn()
}
const get = chat.useChatStore.getState
const writes = []
const encoder = new TextEncoder()
let stream,
  requests = 0,
  failNext = false,
  failLlmNext = false,
  blockWrite
const sent = []
globalThis.fetch = async (url, init = {}) => {
  init.signal?.throwIfAborted()
  if (url === '/llm/anthropic/v1/messages') {
    requests++
    sent.push(JSON.parse(init.body))
    if (failLlmNext) {
      failLlmNext = false
      return Response.json({ type: 'error', error: { type: 'api_error', message: 'test-only error' } }, { status: 500 })
    }
    const events = new ReadableStream({
      start(controller) {
        stream = controller
      },
    })
    return new Response(events, { headers: { 'content-type': 'text/event-stream' } })
  }
  if (!url.startsWith('/api/')) throw new Error('Unexpected endpoint')
  const method = init.method || 'GET'
  const pathname = new URL(url, 'http://localhost').pathname
  if (!routes.isSessionPath(pathname)) throw new Error('Unexpected route')
  if (method === 'PUT' && blockWrite) await blockWrite
  if (method === 'PUT' && failNext) {
    failNext = false
    return Response.json({ error: 'test-only error' }, { status: 503 })
  }
  const contents = init.body instanceof Blob ? await init.body.arrayBuffer() : init.body
  const req = Readable.from(contents ? [Buffer.from(contents)] : [])
  Object.assign(req, {
    url,
    method,
    headers: Object.fromEntries(new Headers(init.headers)),
    complete: true,
  })
  const res = {
    writeHead(status, headers) {
      this.status = status
      this.headers = headers
      this.headersSent = true
    },
    end(body) {
      this.body = body
    },
  }
  await routes.handleSessionApi(req, res, pathname, store)
  if (method === 'PUT' && res.status === 204 && pathname.startsWith('/api/sessions/'))
    writes.push(JSON.parse(init.body))
  return new Response(res.body ?? null, { status: res.status, headers: res.headers })
}
const event = (data) =>
  stream.enqueue(
    encoder.encode('event: ' + data.type + '\r\ndata: ' + JSON.stringify(data) + '\r\n\r\n')
  )
const start = async (text, model = 'test-local') => {
  drafts.setDraftText(null, '计划 ' + text)
  assert.ok(chat.sendMessage(null))
  await drain()
  event({ type: 'message_start', message: { id: 'response', model } })
  event({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
  event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })
  await drain()
  return get().activeId
}
const more = (text) =>
  event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })
const finish = async (reason = 'end_turn') => {
  event({ type: 'content_block_stop', index: 0 })
  event({ type: 'message_delta', delta: { stop_reason: reason, stop_sequence: null } })
  event({ type: 'message_stop' })
  stream.close()
  await drain()
}
const last = (id) => store.getSession(id).messages.at(-1)
const local = (id) => get().sessionCache[id].messages.at(-1)
const advance = async (time) => {
  mock.timers.tick(time)
  await drain()
}
const unbind = chat.bindChatPersistence()
mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 100000 })
await chat.initChat()
after(() => {
  unbind()
  mock.timers.reset()
  store.close()
})

test('真实 SSE 和 SQLite：5 秒合并，空闲不重复写，结束清除定时器', async () => {
  const id = await start('上半句')
  const n = writes.length
  assert.equal(last(id).blocks.length, 0)
  for (let i = 0; i < 50; i++) more('文')
  await drain()
  await advance(4999)
  assert.equal(writes.length, n)
  await advance(1)
  assert.equal(last(id).blocks[0].text, '上半句' + '文'.repeat(50))
  assert.equal(last(id).model, 'test-local')
  assert.equal(get().lastCheckpoint[id], Date.now())
  await advance(15000)
  assert.equal(writes.length, n + 1)
  more('结尾')
  await finish()
  assert.equal(last(id).status, 'done')
  assert.ok(last(id).blocks[0].text.endsWith('结尾'))
  assert.equal(get().lastCheckpoint[id], undefined)
  await advance(10000)
  assert.equal(writes.length, n + 2)
})

test('重开旧快照不改远端，工具不重放，手动停止后无迟到写入', async () => {
  const id = await start('恢复前')
  await advance(5000)
  const snapshot = store.getSession(id)
  chat.stopReply(id)
  await drain()
  assert.equal(last(id).status, 'stopped')
  const saved = { ...snapshot, id: 'restored' }
  store.saveSession(saved)
  const calls = requests
  const count = writes.length
  chat.useChatStore.setState({ sessions: store.listSummaries() })
  chat.selectSession(saved.id)
  await drain()
  assert.equal(local(saved.id).status, 'stopped')
  assert.ok(local(saved.id).recovered)
  assert.ok(reply.canContinueReply(local(saved.id)))
  assert.equal(last(saved.id).status, 'streaming')
  await advance(30000)
  assert.equal(writes.length, count)
  assert.equal(requests, calls)
})

test('隐藏页无动画帧也能保存，队列阻塞时不会不断排入过时内容', async () => {
  const id = await start('排队')
  const n = writes.length
  document.visibilityState = 'hidden'
  let unblock
  blockWrite = new Promise((resolve) => {
    unblock = resolve
  })
  mock.timers.tick(5000)
  await drainFrames()
  for (let i = 0; i < 4; i++) {
    more(String(i))
    await drainFrames()
    mock.timers.tick(5000)
  }
  blockWrite = undefined
  unblock()
  await drain()
  await advance(5000)
  assert.equal(writes.length, n + 2)
  assert.equal(last(id).blocks[0].text, '排队0123')
  document.visibilityState = 'visible'
  await finish()
  async function drainFrames() {
    await turn()
    await turn()
  }
})

test('网络断流有原因，能手动续写纯文本，不重放工具或拒绝内容', async () => {
  const id = await start('已有内容')
  const n = requests
  stream.error(new TypeError('closed'))
  await drain()
  const item = last(id)
  assert.equal(item.error?.kind, 'interrupted')
  assert.equal(item.status, 'error')
  assert.ok(describeReply(item).text.includes('断了'))
  assert.ok(reply.canContinueReply(item))
  assert.equal(requests, n)
  for (const blocks of [
    [],
    [{ type: 'text', text: ' ' }],
    [...item.blocks, { type: 'tool_use', id: 'x' }],
    [...item.blocks, { type: 'tool_result', tool_use_id: 'x' }],
    [{ type: 'text', text: '模板', isTemplate: true }],
  ]) {
    assert.equal(reply.canContinueReply({ ...item, blocks }), false)
  }
  assert.equal(reply.canContinueReply({ ...item, stopReason: 'refusal' }), false)
  chat.continueReply(id, item.id)
  await drain()
  event({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '续写' } })
  await finish()
  assert.equal(reply.getReplyText(last(id)), '已有内容续写')
  assert.equal(requests, n + 1)
})

test('未打开的列表项改名与删除也受版本保护，重读详情后才能操作', async () => {
  const source = { id: 'unopened', title: '原题', createdAt: 1, updatedAt: 2, messages: [] }
  store.saveSession(source)
  const item = (await db.loadSessionSummaries()).find((s) => s.id === source.id)
  assert.equal(Object.hasOwn(item, 'etag'), false)
  store.saveSession({ ...source, title: '新题' })
  await db.loadSessionSummaries()
  await assert.rejects(db.renameSession(source.id, '旧窗口'), { status: 412 })
  await assert.rejects(db.deleteSession(source.id), { status: 412 })
  assert.equal((await db.loadSession(source.id)).title, '新题')
  await db.renameSession(source.id, '确认改名')
  assert.equal(store.getSession(source.id).title, '确认改名')
  await db.deleteSession(source.id)
  assert.equal(store.getSession(source.id), undefined)
})

test('认证与额度错误进入工作台的外部接口设置', () => {
  for (const status of [401, 402]) {
    const notice = describeReply({ status: 'error', blocks: [], error: { kind: 'http', status } })
    assert.equal(notice.action, 'remote')
  }
})

test('余额不足带充值入口：402 和各家写在正文里的额度用完都算', () => {
  const balance = (status, message) =>
    describeReply({ status: 'error', blocks: [], error: { kind: 'http', status, message } })
  assert.equal(balance(402, 'Insufficient Balance').topUp, true)
  // OpenAI 额度用完回 429 insufficient_quota；Kimi 是 exceeded_current_quota_error
  assert.equal(balance(429, '外部接口返回 429：You exceeded your current quota (insufficient_quota)').topUp, true)
  assert.equal(balance(429, '外部接口返回 429：exceeded_current_quota_error').topUp, true)
  assert.equal(balance(429, '外部接口返回 429：rate limit reached').topUp, undefined)
  assert.equal(balance(401, 'bad key').topUp, undefined)
  // 充值页地址（用户填的、内置、自动识别）由后端给，见 server/tests/top-up.test.mjs
})

test('上游提前结束时按断流处理，另一个有效错误保留原文', async () => {
  const id = await start('已到达的正文')
  event({ type: 'error', error: { type: 'stream_interrupted', message: 'from upstream' } })
  await drain()
  assert.equal(last(id).error?.kind, 'interrupted')
  assert.equal(reply.getReplyText(last(id)), '已到达的正文')
  assert.ok(reply.canContinueReply(last(id)))
  const next = await start('另一条')
  event({ type: 'error', error: { type: 'api_error', message: 'test message' } })
  await drain()
  assert.equal(last(next).error?.kind, 'stream')
  assert.equal(last(next).error?.message, 'test message')
  assert.ok(!reply.canContinueReply(last(next)))
})

test('页面隐藏立即保存，拒绝内容最终不留正文', async () => {
  const id = await start('撤回')
  document.visibilityState = 'hidden'
  document.dispatchEvent(new Event('visibilitychange'))
  await drain()
  assert.equal(get().lastCheckpoint[id], Date.now())
  const count = writes.length
  window.dispatchEvent(new Event('pagehide'))
  await advance(10000)
  assert.equal(writes.length, count)
  document.visibilityState = 'visible'
  assert.equal(last(id).blocks[0].text, '撤回')
  await finish('refusal')
  assert.equal(last(id).blocks.length, 0)
  assert.equal(reply.canContinueReply(last(id)), false)
})

test('在较早分支续写时，已保存时间跟随正在生成的回答', async () => {
  const id = await start('旧分支')
  await finish('max_tokens')
  const first = last(id).id
  chat.regenerateReply(id, first)
  await drain()
  event({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '新分支' } })
  await finish()
  chat.selectMessageVersion(id, first)
  await drain()
  chat.continueReply(id, first)
  await drain()
  event({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '续篇' } })
  await drain()
  await advance(5000)
  assert.equal(get().lastCheckpoint[id], Date.now())
  const active = getVisibleMessages(store.getSession(id)).at(-1)
  assert.equal(active.id, first)
  assert.equal(reply.getReplyText(active), '旧分支续篇')
  await finish()
  assert.equal(get().lastCheckpoint[id], undefined)
})

test('两个窗口并发编辑，手动另存保留两份并带走草稿', async () => {
  const id = await start('我的原稿')
  await finish()
  const other = { ...store.getSession(id), title: '其他窗口' }
  store.saveSession(other)
  drafts.setDraftText(id, '未发的草稿')
  await chat.renameSession(id, '新标题')
  await drain()
  assert.equal(store.getSession(id).title, '其他窗口')
  assert.ok(get().sessionConflicts[id])
  assert.equal(await chat.keepConflictCopy(id, '新标题（副本）'), true)
  const copy = get().activeId
  assert.notEqual(copy, id)
  assert.equal(store.getSession(copy).title, '新标题（副本）')
  assert.deepEqual(store.getSession(id), other)
  assert.equal(drafts.getDraft(copy).text, '未发的草稿')
  assert.equal(get().sessionConflicts[id], undefined)
  chat.selectSession(id)
  await drain()
  assert.equal(get().sessionCache[id].title, '其他窗口')
})

test('保存失败保留内容，恢复后重试，不重发推理', async () => {
  const id = await start('可恢复')
  const n = requests
  const report = console.error
  try {
    console.error = () => {}
    failNext = true
    await finish()
  } finally {
    console.error = report
  }
  assert.ok(get().sessionSaveErrors[id])
  assert.equal(local(id).blocks[0].text, '可恢复')
  window.dispatchEvent(new Event('online'))
  await drain()
  assert.equal(last(id).blocks[0].text, '可恢复')
  assert.equal(get().sessionSaveErrors[id], undefined)
  assert.equal(requests, n)
})

test('删除正在生成的会话不会被延迟保存复活', async () => {
  const id = await start('应删除')
  assert.ok(await chat.removeSession(id))
  await advance(15000)
  assert.equal(store.getSession(id), undefined)
  assert.equal(get().sessionCache[id], undefined)
})

test('模型名往返；旧占位值不冒充响应模型；不导出本机路径', async () => {
  const id = await start('模型验证', 'D:\\demo\\sample.gguf')
  await finish()
  const sample = store.getSession(id)
  const out = toSessionFile(sample, () => null)
  assert.equal(out.messages.at(-1).x_inkfall_model, 'sample.gguf')
  const local = toLocalSession(readSessionFile(out)).session
  assert.equal(local.messages.at(-1).model, 'sample.gguf')
  sample.messages.at(-1).modelReported = undefined
  const legacy = toSessionFile(sample, () => null)
  assert.equal(legacy.messages.at(-1).x_inkfall_model, undefined)
  assert.equal(toLocalSession(readSessionFile(legacy)).session.messages.at(-1).model, null)
})

test('复审 7：回答中用户补充的话随备份往返，前后两段回答不粘在一起', async () => {
  const id = await start('插话往返')
  await finish()
  const sample = structuredClone(store.getSession(id))
  sample.messages.at(-1).blocks = [
    { type: 'text', text: '前半' },
    { type: 'x_user_note', id: 'n1', text: '改查 B', createdAt: 0 },
    { type: 'text', text: '后半' },
  ]
  const local = toLocalSession(readSessionFile(toSessionFile(sample, () => null))).session
  const blocks = local.messages.at(-1).blocks
  assert.deepEqual(blocks.map((b) => b.type), ['text', 'x_user_note', 'text'])
  assert.equal(blocks[1].text, '改查 B')
  assert.deepEqual([blocks[0].text, blocks[2].text], ['前半', '后半'])
})

test('搜索跨分支定位，切换不删除其他分支，忽略思考和工具结果', () => {
  const tree = {
    rootMessageId: 'q',
    messages: [
      { id: 'q', role: 'user', parentId: null, content: '计划', selectedChildId: 'a' },
      {
        id: 'a',
        role: 'assistant',
        parentId: 'q',
        blocks: [
          { type: 'thinking', thinking: '目标' },
          { type: 'tool_result', content: '目标' },
        ],
      },
      {
        id: 'b',
        role: 'assistant',
        parentId: 'q',
        blocks: [{ type: 'text', text: '备选步骤' }],
        selectedChildId: 'c',
      },
      { id: 'c', role: 'user', parentId: 'b', content: '目标' },
      {
        id: 'd',
        role: 'assistant',
        parentId: 'c',
        blocks: [{ type: 'text', text: '目标', isTemplate: true }],
      },
    ],
  }
  assert.deepEqual(findMessages(tree, '目标'), [{ id: 'c', visible: false }])
  const noted = { ...tree, messages: [...tree.messages, { id: 'z', role: 'assistant', parentId: null, stopReason: 'refusal',
    blocks: [{ type: 'x_user_note', id: 'n1', text: '补充里的鹈鹕', createdAt: 0 }] }] }
  assert.deepEqual(findMessages(noted, '鹈鹕').map((hit) => hit.id), ['z'])
  const changed = revealMessage(tree, 'c')
  assert.deepEqual(
    getVisibleMessages(changed).map((m) => m.id),
    ['q', 'b', 'c']
  )
  assert.deepEqual(
    getVisibleMessages(tree).map((m) => m.id),
    ['q', 'a']
  )
  assert.deepEqual(
    getVisibleMessages(selectVersion(changed, 'a')).map((m) => m.id),
    ['q', 'a']
  )
  const corrupt = { rootMessageId: 'x', messages: [{ id: 'x', parentId: 'x' }] }
  assert.equal(revealMessage(corrupt, 'x'), corrupt)
  assert.equal(revealMessage(tree, 'absent'), tree)
  assert.deepEqual(
    [moveResult(-1, 3, -1), moveResult(0, 3, -1), moveResult(2, 3, 1), moveResult(0, 0, 1)],
    [2, 2, 0, -1]
  )
})

test('搜索在队列里取消后不再发请求', async () => {
  const c = new AbortController()
  const task = db.searchSessions('目标', c.signal)
  c.abort()
  await assert.rejects(task, { name: 'AbortError' })
  assert.ok((await db.searchSessions('模型验证')).length)
})

test('SSE 跨字节、分行和中断，已取消的流不能挂起', async () => {
  const wire = encoder.encode('event: t\r\ndata: 雨🌧\r\ndata: 继续\r\n\r\n')
  const feed = new ReadableStream({
    start(c) {
      for (const ch of wire) c.enqueue(Uint8Array.of(ch))
      c.close()
    },
  })
  const list = await Array.fromAsync(readServerSentEvents(feed))
  assert.deepEqual(
    list.map((x) => [x.event, x.data]),
    [['t', '雨🌧\n继续']]
  )
  const c = new AbortController()
  c.abort()
  await assert.rejects(readServerSentEvents(new ReadableStream(), c.signal).next(), {
    name: 'AbortError',
  })
  const broken = new ReadableStream({
    start(c) {
      c.error(new Error('test'))
    },
  })
  await assert.rejects(readServerSentEvents(broken).next(), StreamReadError)
})

test('桌面退出先询问，确认后再停止，并等待最终快照', async () => {
  drafts.clearAllDrafts()
  const id = await start('最后一刻')
  const n = requests
  assert.equal(await chat.checkBeforeClose(false), 'stream')
  assert.ok(get().streaming[id])
  drafts.setDraftText(id, '下一轮的草稿')
  assert.equal(await chat.checkBeforeClose(false), 'both')
  more('的内容')
  await turn()
  assert.equal(await chat.checkBeforeClose(true), 'ready')
  assert.equal(requests, n)
  assert.equal(last(id).status, 'stopped')
  assert.equal(last(id).blocks[0].text, '最后一刻的内容')
  assert.equal(await chat.checkBeforeClose(false), 'draft')
  assert.equal(JSON.stringify(store.getSession(id)).includes('下一轮的草稿'), false)
  drafts.clearAllDrafts()
  assert.equal(await chat.checkBeforeClose(false), 'ready')
})

test('未加载会话改名失败不留下假标题；导入期间关闭保留窗口', async () => {
  const stale = { id: 'gone', title: '原题', updatedAt: 1, createdAt: 1 }
  chat.useChatStore.setState({ sessions: [...get().sessions, stale] })
  const log = console.error
  try {
    console.error = () => {}
    assert.equal(await chat.renameSession(stale.id, '改名失败'), false)
  } finally {
    console.error = log
  }
  assert.equal(get().sessions.find((s) => s.id === stale.id).title, '原题')
  chat.useChatStore.setState({ importingHistory: true })
  assert.equal(await chat.checkBeforeClose(false), 'busy')
  chat.useChatStore.setState({ importingHistory: false })
})

test('真实 ZIP 备份和恢复，校验损坏回滚，保留模型来源和导入后的版本', async () => {
  const { exportArchive } = await import(new URL('services/chat/history/exportArchive.ts', here))
  const { importHistory } = await import(new URL('services/chat/backup.ts', here))
  const id = await start('墨雨测试样本 🌧', 'sample-cloud')
  await finish()
  const data = store.getSession(id)
  const exported = await exportArchive([data])
  const bytes = Buffer.from(await exported.arrayBuffer())
  assert.equal(bytes.readUInt32LE(0), 0x04034b50)
  const at = bytes.indexOf('墨雨测试样本')
  assert.ok(at > 0)
  bytes[at] ^= 1
  const n = store.listSummaries().length
  await assert.rejects(importHistory(new File([bytes], 'damaged.zip')))
  assert.equal(store.listSummaries().length, n)
  assert.deepEqual(store.getSession(id), data)
  const count = await importHistory(new File([exported], 'sample.zip'))
  assert.equal(count, 1)
  assert.equal(last(id).model, 'sample-cloud')
  assert.equal(last(id).modelReported, true)
  assert.equal(reply.getReplyText(last(id)), '墨雨测试样本 🌧')
  assert.equal(store.searchSessions('测试样本').length, 1)
  store.saveSession({ ...store.getSession(id), title: 'another window' })
  await assert.rejects(db.deleteSession(id), { status: 412 })
})

test('重复工具编号从真实循环到卡片、SQLite 和下一次提问始终一一对应', async () => {
  const { EventEmitter } = await import('node:events')
  const { runToolLoop } = await import('../../server/tools/loop.mjs')
  const { buildToolset } = await import('../../server/tools/registry.mjs')
  const { filterToolHistory } = await import('../../server/tools/history.mjs')
  const { toChatCompletions } = await import('../../server/remote.mjs')
  const { buildReplyView } = await import(new URL('services/chat/view.ts', here))
  const profile = {
    id: 'fixture',
    thinking: { toggle: 'none', output: 'native' },
    capabilities: { tools: true, contextLength: 16384 },
  }
  drafts.setDraftText(null, '工具证据回放')
  assert.ok(chat.sendMessage(null))
  await drain()
  const id = get().activeId
  const queries = []
  const sent = []
  const snippet = '可以复查的合成原始片段'.repeat(64)
  const toolset = buildToolset({
    config: { tools: { workspace: '', web: false } },
    store: {
      searchSessions(q) {
        queries.push(q)
        return [{ id: 'fixture-other', title: q, updatedAt: 1, snippet }]
      },
    },
    profile,
    sessionId: id,
    route: 'direct',
  })
  const res = Object.assign(new EventEmitter(), {
    writeHead() { this.headersSent = true },
    flushHeaders() {},
    write(frame) { stream.enqueue(encoder.encode(frame)); return true },
    end() { this.writableEnded = true; stream.close() },
  })
  const calls = ['青山', '流水', '青山 '].map((query, index) => ({
    index, id: 'duplicate', type: 'function',
    function: { name: 'search_sessions', arguments: JSON.stringify({ query }) },
  }))
  const rounds = [
    { delta: { tool_calls: calls }, finish_reason: 'tool_calls' },
    { delta: {}, finish_reason: 'stop' }, // 模型只查了工具，没有生成正文。
  ]
  await runToolLoop({ messages: [{ role: 'user', content: '工具证据回放' }] }, new EventEmitter(), res, {
    remote: { model: 'fixture' },
    profile,
    toolset,
    openStream: async (_, payload) => {
      sent.push(structuredClone(payload.messages))
      return { ok: true, chunks: [{ id: 'fixture', choices: [rounds.shift()] }] }
    },
  })
  await drain()
  const saved = store.getSession(id)
  const result = saved.messages.at(-1)
  assert.equal(result.status, 'done')
  assert.match(reply.getReplyText(result), /工具已返回结果，模型没有给出最终回答/)
  assert.deepEqual(queries, ['青山', '流水'])
  const wire = sent[1].filter((m) => m.role === 'tool')
  assert.equal(wire.length, 3)
  assert.ok(wire[0].content.includes(snippet) && wire[1].content.includes(snippet))
  assert.match(wire[2].content, /同本批第 1 项/)
  assert.ok(!wire[2].content.includes(snippet))
  assert.ok(!JSON.stringify(saved).includes('同本批第'))
  const cards = buildReplyView(result, false).steps.filter((s) => s.type === 'tool')
  const ids = cards.map((card) => card.key)
  assert.equal(cards.length, 3)
  assert.equal(new Set(ids).size, 3)
  assert.deepEqual(cards.map((c) => c.status), ['done', 'done', 'done'])
  assert.match(cards[0].result.content, /青山/)
  assert.match(cards[1].result.content, /流水/)
  assert.match(cards[2].result.content, /青山[\s\S]*已合并/)
  const messages = reply.toRequestMessages(saved.messages, { role: 'user', content: '继续', files: [] })
  const history = filterToolHistory({ messages }, toolset)
  const archived = new Map()
  const next = toChatCompletions(history.body, { model: 'fixture', archived }).messages
  assert.ok(cards.every((c) => c.result.content.includes(snippet)))
  assert.equal(archived.size, cards.length)
  assert.ok(ids.every((key) => archived.get(key).includes(snippet)))
  assert.equal(archived.get(ids[0]), archived.get(ids[2]))
  assert.deepEqual(wire.map((m) => m.tool_call_id), ids)
  assert.deepEqual(next.flatMap((m) => m.tool_calls?.map((c) => c.id) ?? []), ids)
  assert.deepEqual(next.filter((m) => m.role === 'tool').map((m) => m.tool_call_id), ids)
  assert.equal(queries.length, 2, '恢复历史不重新执行搜索')
})

// ---------- 上下文压缩（设计 2026-12-18-上下文压缩）----------
const { SUMMARY_HEADER } = reply
const answer = async (text) => {
  event({ type: 'message_start', message: { id: 'response', model: 'test-local' } })
  event({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
  event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })
  await finish()
}
const ask = async (id, text) => {
  drafts.setDraftText(id, text)
  assert.ok(chat.sendMessage(id))
  await drain()
}
/** 三轮长回答（每轮约 940 token），上下文 2000 时第四问会触发压缩；单轮放得进一段文字稿（1500 字） */
const longSession = async () => {
  const limit = globalThis.__contextLength
  globalThis.__contextLength = 0 // 准备历史时先不压
  const id = await start('甲'.repeat(700)) // start 把同一段文字同时用作提问和回答
  await finish()
  for (const word of ['乙', '丙']) {
    await ask(id, '再来')
    await answer(word.repeat(1400))
  }
  globalThis.__contextLength = limit
  return id
}
const contentText = (message) => typeof message.content === 'string' ? message.content
  : message.content.map((block) => block.text ?? '').join('')

test('压缩：超过阈值时先发压缩请求，再发带总结的正式请求', async () => {
  globalThis.__contextLength = 2000
  try {
    const id = await longSession()
    const before = sent.length
    await ask(id, '第四问')
    assert.equal(sent.length, before + 1)
    const compact = sent.at(-1)
    assert.equal(compact.x_workbench.compact, true)
    assert.equal(compact.x_workbench.localTask, undefined)
    assert.equal(compact.messages.length, 1)
    assert.match(contentText(compact.messages[0]), /甲{100}/)
    await answer('早期总结内容')
    await drain()
    // 要总结的两轮一段装不下，分两段
    assert.equal(sent.at(-1).x_workbench.compact, true)
    await answer('早期总结内容')
    await drain()
    assert.equal(sent.length, before + 3)
    const real = sent.at(-1)
    assert.notEqual(real.x_workbench.compact, true)
    assert.ok(contentText(real.messages[0]).startsWith(SUMMARY_HEADER))
    assert.ok(contentText(real.messages[0]).includes('早期总结内容'))
    // 被压缩那轮的提问作为原话保留在总结里，其余消息里不再有那轮的内容
    assert.ok(contentText(real.messages[0]).includes('「计划 ' + '甲'.repeat(100)))
    assert.ok(!real.messages.slice(1).map(contentText).join('').includes('甲'.repeat(100)))
    await answer('第四答')
    const anchor = store.getSession(id).messages.find((m) => m.contextSummary)
    assert.equal(anchor.contextSummary.text, '早期总结内容')
    assert.equal(anchor.contextSummary.auto, true)
    assert.equal(anchor.contextSummary.coveredRounds, 2) // 最近两轮就占 93%，只留一轮
    // 撤销后恢复完整历史
    chat.undoCompaction(id, anchor.id)
    await drain()
    assert.equal(store.getSession(id).messages.find((m) => m.contextSummary), undefined)
    globalThis.__autoCompact = false
    await ask(id, '第五问')
    assert.ok(sent.at(-1).messages.map(contentText).join('').includes('甲'.repeat(100)))
    await answer('第五答')
  } finally {
    globalThis.__contextLength = 0
    globalThis.__autoCompact = undefined
  }
})

test('压缩：长对话发送前核对到实际上下文更小，按实际的压缩；短对话不核对', async () => {
  let asked = 0
  globalThis.__contextLength = 1_000_000 // 档案里的估计
  globalThis.__prepare = () => { asked++; globalThis.__contextLength = 2000 }
  try {
    const id = await longSession()
    const short = asked
    globalThis.__contextLength = 1_000_000
    await ask(id, '丁'.repeat(6000))
    assert.equal(asked, short + 1)
    assert.equal(sent.at(-1).x_workbench.compact, true)
    chat.stopReply(id)
    await drain()
    await drain()
  } finally {
    globalThis.__contextLength = 0
    globalThis.__prepare = undefined
  }
})

test('压缩：失败时照常发送完整历史，回复下方说明', async () => {
  globalThis.__contextLength = 2000
  try {
    const id = await longSession()
    const before = sent.length
    failLlmNext = true
    await ask(id, '第四问')
    await drain()
    assert.equal(sent.length, before + 2)
    assert.equal(sent.at(-2).x_workbench.compact, true)
    assert.ok(sent.at(-1).messages.map(contentText).join('').includes('甲'.repeat(100)))
    await answer('照常回答')
    const notes = last(id).pluginAnnotations ?? []
    assert.ok(notes.some((note) => note.pluginId === 'inkfall.compact.failed'))
  } finally {
    globalThis.__contextLength = 0
  }
})

test('压缩：压缩中停止，正式请求不发出', async () => {
  globalThis.__contextLength = 2000
  try {
    const id = await longSession()
    const before = sent.length
    await ask(id, '第四问')
    assert.equal(sent.at(-1).x_workbench.compact, true)
    chat.stopReply(id)
    await drain()
    await drain()
    assert.equal(sent.length, before + 1)
    assert.equal(local(id).status, 'stopped')
    assert.equal(store.getSession(id).messages.find((m) => m.contextSummary), undefined)
  } finally {
    globalThis.__contextLength = 0
  }
})

test('压缩：关闭自动压缩时不压缩；手动压缩只保留最近 2 轮', async () => {
  globalThis.__contextLength = 2000
  globalThis.__autoCompact = false
  try {
    const id = await longSession()
    const before = sent.length
    await ask(id, '第四问')
    assert.equal(sent.length, before + 1)
    assert.notEqual(sent.at(-1).x_workbench.compact, true)
    await answer('第四答')
    // 手动压缩盖住 2 轮（约 2900 字），超过一段文字稿的上限，分两段滚动总结
    const done = chat.compactSession(id)
    await drain()
    assert.equal(sent.at(-1).x_workbench.compact, true)
    await answer('第一段总结')
    await drain()
    assert.equal(sent.at(-1).x_workbench.compact, true)
    assert.ok(contentText(sent.at(-1).messages[0]).includes('第一段总结'))
    await answer('手动总结')
    assert.equal(await done, true)
    const anchor = store.getSession(id).messages.find((m) => m.contextSummary)
    assert.equal(anchor.contextSummary.auto, false)
    assert.equal(anchor.contextSummary.coveredRounds, 2)
  } finally {
    globalThis.__contextLength = 0
    globalThis.__autoCompact = undefined
  }
})

test('回答出错先给一句人话和能点的操作，原话收进详情', () => {
  const fail = (error) => describeReply({ status: 'error', blocks: [], error })
  const local = fail({ kind: 'http', status: 502, message: '模型服务未就绪' })
  assert.match(local.text, /本地模型还没准备好/)
  assert.equal(local.action, 'local')
  assert.equal(local.detail, '模型服务未就绪')
  const unreachable = fail({ kind: 'http', status: 502, message: '连不上外部接口：ECONNREFUSED' })
  assert.match(unreachable.text, /连不上外部接口/)
  assert.equal(unreachable.action, 'remote')
  assert.equal(unreachable.detail, '连不上外部接口：ECONNREFUSED')
  const upstream = fail({ kind: 'http', status: 502, message: 'DeepSeek返回 503：{"error":"overloaded"}' })
  assert.equal(upstream.text, '外部接口出了问题（503），稍后再试。')
  assert.equal(upstream.action, 'retry')
  assert.match(upstream.detail, /overloaded/)
  const broken = fail({ kind: 'stream', message: '外部接口返回了无效的流式数据' })
  assert.equal(broken.text, '回答传到一半格式乱了，重试一下。')
  assert.equal(broken.action, 'retry')
  const other = fail({ kind: 'stream', message: 'test message' })
  assert.equal(other.text, '这次没有回答成功。')
  assert.equal(other.action, 'retry')
  assert.equal(other.detail, 'test message')
  const bare = fail({ kind: 'http', status: 503, message: 'Service Unavailable' })
  assert.equal(bare.text, '服务器繁忙，请稍后再试')
  assert.equal(bare.action, 'retry')
  const stopped = fail({ kind: 'interrupted' })
  assert.equal(stopped.text, '回答中途断了。它可能已经做了一些操作，先看看再重试。')
  assert.equal(stopped.detail, undefined)
  const key = fail({ kind: 'http', status: 401, message: 'invalid api key' })
  assert.equal(key.action, 'remote')
  assert.equal(key.detail, 'invalid api key')
})

test('拒答如实说是内容过滤拦下的，用灰字，旧模板也换成新说法', () => {
  const fresh = describeReply({ status: 'done', stopReason: 'refusal', blocks: [] })
  assert.equal(fresh.text, '这次回答被模型那边的内容过滤拦下了。')
  assert.equal(fresh.presentation, 'muted')
  const legacy = describeReply({ status: 'done', stopReason: 'refusal', blocks: [
    { type: 'text', isTemplate: true, text: '你好，这个问题我暂时无法回答，让我们换个话题再聊聊吧。' },
  ] })
  assert.equal(legacy.text, '这次回答被模型那边的内容过滤拦下了。')
})

test('编辑接口时充值页没改就不发，换服务后旧的充值页才会被后端作废', async () => {
  const { topUpField } = await import(new URL('services/topUpField.ts', here))
  const saved = { topUpUrl: 'https://a.example/pay' }
  assert.deepEqual(topUpField('https://a.example/pay', saved), {}, '没改不发')
  assert.deepEqual(topUpField('https://b.example/pay', saved), { topUpUrl: 'https://b.example/pay' })
  assert.deepEqual(topUpField('', saved), { topUpUrl: '' }, '清空要发')
  assert.deepEqual(topUpField('', undefined), {}, '新增没填不发')
  assert.deepEqual(topUpField(' https://c.example ', undefined), { topUpUrl: 'https://c.example' })
})
