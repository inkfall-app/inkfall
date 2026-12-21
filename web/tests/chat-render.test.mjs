import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { compileFunction } from 'node:vm'
import path from 'node:path'

const req = createRequire(path.join(process.env.INKFALL_DEPS || path.resolve('web'), 'package.json'))
const { swc } = req('@rspack/core').experiments
const React = req('react')
const { renderToStaticMarkup } = req('react-dom/server')
const h = React.createElement
const empty = () => null
const chat = { activeId: 'demo', sessions: [], lastCheckpoint: {}, pluginContexts: {}, searchTarget: null, compacting: {} }
let locale = 'zh-CN'
let releaseState
let noticeState
let pendingState
const withdrawn = []
const paused = []
let toolsInfo = null
let approvalItems = []
let mobile = false
const useSettings = (select) => select({ locale, readOnlySessions: new Set() })
useSettings.getState = () => ({ locale })

// 只在 Node 里渲染标记。浏览器滚动、Markdown 排版和桌面 IPC 由各自测试或人工验证。
const mocks = {
  'settings.js': { useSettings, setAutoCompact() {}, setSearch() {}, updateSessionExecRemote: async () => {} },
  'viewport.js': { useIsMobile: () => mobile },
  'store.js': { useChatStore: (select) => select(chat), compactSession() {}, undoCompaction() {} },
  'release.js': {
    RELEASE_OFF: { active: false, until: null, trustOutside: false, paused: null },
    useRelease: (select) => select({ bySession: { demo: releaseState } }),
    refreshRelease: async () => {}, stopRelease: async () => {}, trustRelease: async () => {},
  },
  'toolNotice.js': {
    useToolNotice: (select) => select({ bySession: { demo: noticeState } }),
    pauseTools: async (session) => { paused.push(session) },
  },
  'pendingNote.js': {
    usePendingNote: (select) => select({ bySession: { demo: pendingState }, turns: {} }),
  },
  'Menu.js': { Menu: ({ children }) => children({ open: false, toggle() {} }) },
  'Modal.js': { Modal: ({ children }) => h('div', null, children) },
  'workbench.js': { useWorkbench: (select) => select({ profile: { capabilities: { contextLength: 4096 } } }) },
  'searchPanelState.js': { useSearchPanel: (select) => select({ entry: null }) },
  'scrollContext.js': { ScrollToBottomContext: React.createContext(null) },
  'useReplyView.js': { useReplyView: (...args) => load('services/chat/view.ts').buildReplyView(...args) },
  'icons.js': new Proxy({}, { get: () => empty }),
  'Button.js': { Button: ({ children }) => h('button', null, children) },
  'Markdown.js': { Markdown: ({ content, className }) => h('div', { className }, content) },
  'db.js': {}, 'client.js': {}, 'mobileSiderState.js': {}, 'settingsDialogState.js': {},
  'drafts.js': { getDraft: () => ({ text: '', attachments: [] }), setDraftText() {}, useDrafts: (select) => select({ drafts: new Map() }) },
  'InkfallLogo.js': { InkfallLogo: empty },
  'tools.js': { useToolsInfo: (select) => select({ info: toolsInfo }), fetchExecGrants: async () => [], revokeExecGrant: async () => {} },
  'approvals.js': {
    useApprovals: (select) => select({ items: approvalItems, busy: [], errors: {}, grantRevision: 0 }),
    clearApprovals() {}, decideApproval() {}, restoreApprovals() {},
  },
  'attachments.js': { formatSize: (bytes) => `${bytes} B` },
  'ElicitationForm.js': { ElicitationForm: empty },
  'anchored.js': { useAnchoredPosition: () => ({ anchorRef: null, floatingRef: null, position: null }), useDismiss() {} },
  'ToolsChip.js': { useApplyToolSettings: () => ({ busy: false, error: null, apply() {} }) },
  'Switch.js': { Switch: empty }, 'toastState.js': { showToast() {} }, 'ReleaseDialog.js': { ReleaseDialog: empty },
}
for (const name of ['BranchSwitcher', 'CopyButton', 'IconButton', 'MessageFile', 'ReplyArea', 'SiteLogo', 'TaskProposalCard', 'TopUpLink', 'UndoFileChanges']) {
  mocks[name + '.js'] = { [name]: empty }
}
const cache = new Map()
const components = ['TitleBar', 'MessageList', 'AssistantMessage', 'UserMessage', 'SessionSearch', 'StatusBar', 'CompactionDivider', 'ReleaseBar', 'SessionChip', 'ToolNoticeBar', 'PendingNoteBar', 'UserNoteBubble', 'ErrorDetail']
function load(name) {
  if (cache.has(name)) return cache.get(name)
  const filename = path.resolve('web/src', name)
  const source = readFileSync(filename, 'utf8')
  const { code } = swc.transformSync(source, {
    filename, module: { type: 'commonjs' },
    jsc: { target: 'es2022', parser: { syntax: 'typescript', tsx: name.endsWith('.tsx') },
      transform: { react: { runtime: 'automatic' } } },
  })
  const exports = {}
  cache.set(name, exports)
  const local = (id) => {
    if (['react', 'react/jsx-runtime', 'react-dom', 'clsx'].includes(id)) return req(id)
    const key = path.posix.basename(id)
    if (Object.hasOwn(mocks, key)) return mocks[key]
    if (id.endsWith('.css')) return { __esModule: true, default: new Proxy({}, { get: (_, prop) => prop }) }
    const ext = components.includes(key.slice(0, -3)) ? '.tsx' : '.ts'
    return load(path.posix.join(path.posix.dirname(name), id.replace(/\.js$/, ext)))
  }
  compileFunction(code, ['exports', 'require'], { filename })(exports, local)
  return exports
}
const { MessageList } = load('components/messages/MessageList.tsx')
const { SessionSearch } = load('components/sider/SessionSearch.tsx')
const { StatusBar } = load('components/session/StatusBar.tsx')
const { TitleBar } = load('components/desktop/TitleBar.tsx')
const { translate } = load('i18n/index.ts')
const question = { role: 'user', id: 'q', content: 'question', files: [], parentId: null, selectedChildId: 'a' }
const partial = {
  id: 'a', parentId: 'q', role: 'assistant', model: 'test-local', modelReported: true,
  blocks: [{ type: 'text', text: 'half reply' }], status: 'error', error: { kind: 'interrupted' }, prefix: true,
}
const other = { ...partial, id: 'a2', status: 'done', blocks: [{ type: 'text', text: 'other branch' }] }
const session = { id: 'demo', rootMessageId: 'q', messages: [question, partial, other] }
const render = (type, props) => renderToStaticMarkup(h(type, props))
const renderChat = (item) => render(MessageList, {
  session: { ...session, messages: [question, item, other] }, streaming: false, footer: null,
})

for (const lang of ['zh-CN', 'en-US']) {
  test(lang + ' 搜索键盘提示、版本定位、断流续写与恢复标记', () => {
    locale = lang
    mobile = lang === 'en-US'
    const search = render(SessionSearch, { children: 'history' })
    for (const token of [translate('searchSessionsPlaceholder'), 'aria-keyshortcuts=', 'role="combobox"', 'history']) {
      assert.ok(search.includes(token), token)
    }
    chat.searchTarget = { sessionId: session.id, query: 'other branch' }
    const html = renderChat(partial)
    for (const word of [translate('findReveal'), translate('replyInterrupted'), 'test-local', 'half reply',
      'data-chat-message="a"', translate('continueGenerating')]) assert.ok(html.includes(word), word)
    assert.ok(!html.includes('data-chat-message="a2"'))
    chat.searchTarget = null
    const recovered = renderChat({ ...partial, modelReported: false, status: 'stopped', recovered: true, checkpointAt: 123 })
    assert.ok(recovered.includes(translate('replyRecovered')))
    assert.ok(!recovered.includes('test-local'))
    const refused = renderChat({ ...partial, status: 'done', stopReason: 'refusal', error: undefined })
    assert.ok(!refused.includes('half reply') && !refused.includes(translate('continueGenerating')))
    const refusedWithNote = renderChat({ ...partial, status: 'done', stopReason: 'refusal', error: undefined,
      blocks: [{ type: 'x_user_note', id: 'n1', text: '只看 A 目录', createdAt: 0 }] })
    assert.ok(refusedWithNote.includes('只看 A 目录'), '拒答时用户补充的话仍然看得到')
    assert.ok(refusedWithNote.includes(translate('userNoteLabel')))
  })
  test(lang + ' 只显示后端确认过的保存时间，旧记录不冒充新回复', () => {
    locale = lang
    const props = { session, streaming: true, fallback: 'fallback' }
    chat.lastCheckpoint = {}
    const caption = translate('statusSaved', { time: '' }).trim()
    assert.ok(!render(StatusBar, props).includes(caption))
    chat.lastCheckpoint = { demo: 12345 }
    const saved = render(StatusBar, props)
    assert.ok(saved.includes(caption) && saved.includes(translate('statusGenerating')))
    assert.ok(render(StatusBar, { ...props, streaming: false }).includes('fallback'))
  })
}
test('日用桌面壳不需要预览 API，显示正式标题', () => {
  locale = 'zh-CN'
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { windowControlsOverlay: { visible: true } } })
  globalThis.window = { workbenchDesktop: { setTitleBarTheme() {} } }
  const title = render(TitleBar)
  assert.ok(title.includes(translate('appTitle')))
  assert.ok(!title.includes('试用副本'))
})

test('压缩分隔线显示轮数，只出现在带总结的提问前', () => {
  locale = 'zh-CN'
  const summarized = { ...question, contextSummary: { text: '总结', coveredRounds: 3, createdAt: 1, model: null, auto: true } }
  const html = render(MessageList, {
    session: { ...session, messages: [summarized, partial, other] }, streaming: false, footer: null,
  })
  assert.match(html, /以上 3 轮已压缩 · 查看总结/)
  assert.doesNotMatch(renderChat(partial), /已压缩/)
})

test('放手状态条：没开不显示，放手中显示剩余时间，暂停时显示来源和本对话信任', () => {
  locale = 'zh-CN'
  const { ReleaseBar } = load('components/chatInput/ReleaseBar.tsx')
  releaseState = undefined
  assert.equal(render(ReleaseBar, { sessionId: 'demo', streaming: false }), '')
  releaseState = { active: true, until: Date.now() + 10 * 60_000 + 1000, trustOutside: false, paused: null }
  const on = render(ReleaseBar, { sessionId: 'demo', streaming: false })
  assert.match(on, /放手中 · 还剩 11 分钟/)
  assert.match(on, /收回/)
  releaseState = { active: true, until: null, trustOutside: false, paused: ['fetch_url https://example.test/a'] }
  const paused = render(ReleaseBar, { sessionId: 'demo', streaming: false })
  assert.match(paused, /放手已暂停：对话里有外部资料（fetch_url https:\/\/example.test\/a）/)
  assert.match(paused, /本对话信任/)
  releaseState = { active: true, until: null, trustOutside: true, paused: null }
  assert.match(render(ReleaseBar, { sessionId: 'demo', streaming: false }), /放手中 · 不限时.*已信任外部资料/)
})

test('propose_task 调用变成提议卡片的数据，工具报错时带上原因', () => {
  const { buildReplyView, taskProposals } = load('services/chat/view.ts')
  const input = { goal: '核对', steps: ['查'] }
  const reply = { id: 'r1', role: 'assistant', status: 'done', blocks: [
    { type: 'tool_use', id: 'p1', name: 'propose_task', input },
    { type: 'tool_result', tool_use_id: 'p1', content: '已把任务提议交给用户' },
    { type: 'tool_use', id: 'p2', name: 'propose_task', input },
    { type: 'tool_result', tool_use_id: 'p2', content: '本轮已经提议过任务', is_error: true },
    { type: 'tool_use', id: 's1', name: 'search_sessions', input: {} },
  ] }
  const found = taskProposals(buildReplyView(reply, false))
  assert.deepEqual(found.map((item) => [item.id, item.error]), [['p1', null], ['p2', '本轮已经提议过任务']])
  assert.deepEqual(found[0].input, input)
})

test('回答中用户补充的话在时间线里成一步，放在前后工具调用之间', () => {
  const { buildReplyView } = load('services/chat/view.ts')
  const reply = { id: 'r9', role: 'assistant', status: 'done', blocks: [
    { type: 'tool_use', id: 'a', name: 'list_dir', input: { path: 'A' } },
    { type: 'tool_result', tool_use_id: 'a', content: 'A' },
    { type: 'x_user_note', id: 'n1', text: '改查 B', createdAt: 0 },
    { type: 'tool_use', id: 'b', name: 'list_dir', input: { path: 'B' } },
    { type: 'text', text: '完成' },
  ] }
  const view = buildReplyView(reply, false)
  assert.deepEqual(view.steps.map((step) => step.type), ['tool', 'user_note', 'tool'])
  assert.equal(view.steps[1].text, '改查 B')
  assert.equal(view.answer.text, '完成')
})

test('写入或命令没收到回执：回复结束后提示结果待确认', () => {
  locale = 'zh-CN'
  const { buildReplyView, unconfirmedOps } = load('services/chat/view.ts')
  const reply = { id: 'r2', role: 'assistant', status: 'error', blocks: [
    { type: 'tool_use', id: 'w1', name: 'write_file', input: { path: 'a.md' } },
    { type: 'tool_use', id: 'w2', name: 'call_tool', input: { name: 'run_command', arguments: {} } },
    { type: 'tool_use', id: 'w3', name: 'write_file', input: { path: 'b.md' } },
    { type: 'tool_result', tool_use_id: 'w3', content: '已新建 b.md（+1 −0）' },
    { type: 'tool_use', id: 's1', name: 'search_sessions', input: {} },
  ] }
  assert.equal(unconfirmedOps(buildReplyView(reply, false)), 2)
  assert.equal(unconfirmedOps(buildReplyView(reply, true)), 0)
})

test('工具次数提示条：没提示不显示，到点显示次数和暂停，暂停中不能再点', () => {
  locale = 'zh-CN'
  const { ToolNoticeBar } = load('components/chatInput/ToolNoticeBar.tsx')
  noticeState = undefined
  assert.equal(render(ToolNoticeBar, { sessionId: 'demo' }), '')
  noticeState = { count: 128, pausing: false }
  const on = render(ToolNoticeBar, { sessionId: 'demo' })
  assert.match(on, /模型已调用 128 次工具，仍在继续/)
  assert.match(on, /<button[^>]*>暂停<\/button>/)
  noticeState = { count: 128, pausing: true }
  assert.match(render(ToolNoticeBar, { sessionId: 'demo' }), /<button[^>]*disabled[^>]*>暂停中…<\/button>/)
})

test('待送达小条：排队可撤回，正在送达不能撤回，没有就不显示', () => {
  locale = 'zh-CN'
  mocks['store.js'].withdrawNote = (session) => { withdrawn.push(session) }
  const { PendingNoteBar } = load('components/chatInput/PendingNoteBar.tsx')
  pendingState = undefined
  assert.equal(render(PendingNoteBar, { sessionId: 'demo' }), '')
  pendingState = { id: 'n1', text: '改查 B 目录', phase: 'queued' }
  const queued = render(PendingNoteBar, { sessionId: 'demo' })
  assert.match(queued, /已排队，回答结束后发出/)
  assert.match(queued, /改查 B 目录/)
  assert.match(queued, /<button[^>]*>撤回<\/button>/)
  pendingState = { id: 'n1', text: '改查 B 目录', phase: 'sending' }
  const sending = render(PendingNoteBar, { sessionId: 'demo' })
  assert.match(sending, /会在下一步前告诉模型/)
  assert.doesNotMatch(sending, /撤回/)
})

test('输入框「对话」按钮：文字随放手状态变，暂停时用提醒色', () => {
  locale = 'zh-CN'
  const { SessionChip } = load('components/chatInput/SessionChip.tsx')
  const props = { sessionId: 'demo', incognito: false, canSearch: false, canExecRemote: false, execRemote: false, disabled: false }
  toolsInfo = null
  assert.equal(render(SessionChip, props), '')
  toolsInfo = { route: 'direct', locked: [], settings: { workspace: 'D:/ws', execFiles: true, execCommand: false, execLocal: true, web: true, webSearch: 'off' } }
  releaseState = undefined
  assert.match(render(SessionChip, props), />对话</)
  releaseState = { active: true, until: null, trustOutside: false, paused: null }
  assert.match(render(SessionChip, props), /对话 · 放手中/)
  releaseState = { active: true, until: null, trustOutside: false, paused: ['fetch_url https://example.test/a'] }
  const paused = render(SessionChip, props)
  assert.match(paused, /对话 · 放手已暂停/)
  assert.match(paused, /toggleWarning/)
  // 信任过外部资料就不算暂停
  releaseState = { active: true, until: null, trustOutside: true, paused: ['fetch_url https://example.test/a'] }
  assert.match(render(SessionChip, props), /对话 · 放手中/)
})
test('回答出错：一句话＋操作，原话只露一个〔详情〕；拒答是灰字', () => {
  locale = 'zh-CN'
  const failed = renderChat({ ...partial, blocks: [], error: { kind: 'stream', message: 'boom: weird upstream' } })
  assert.ok(failed.includes('这次没有回答成功。'))
  assert.ok(failed.includes('>重试<'))
  assert.ok(failed.includes('>详情<'))
  assert.ok(!failed.includes('boom: weird upstream'), '原话默认收起')
  const local = renderChat({ ...partial, blocks: [], error: { kind: 'http', status: 502, message: '模型服务未就绪' } })
  assert.ok(local.includes('>去启动<'))
  const refused = renderChat({ ...partial, status: 'done', stopReason: 'refusal', error: undefined })
  assert.ok(refused.includes('这次回答被模型那边的内容过滤拦下了。'))
  assert.ok(refused.includes('noticeMuted'))
})
test('工具卡片：拒绝、超时、拦下是灰色说明，真出错才是红色', () => {
  locale = 'zh-CN'
  const { buildReplyView } = load('services/chat/view.ts')
  const reply = { id: 'r3', role: 'assistant', status: 'done', blocks: [
    { type: 'tool_use', id: 't1', name: 'remember', input: { text: 'a' } },
    { type: 'tool_result', tool_use_id: 't1', content: '用户拒绝', is_error: true, x_outcome: 'denied' },
    { type: 'tool_use', id: 't2', name: 'remember', input: { text: 'b' } },
    { type: 'tool_result', tool_use_id: 't2', content: '没有写入', is_error: true, x_outcome: 'blocked' },
    { type: 'tool_use', id: 't3', name: 'remember', input: { text: 'c' } },
    { type: 'tool_result', tool_use_id: 't3', content: '审批超时', is_error: true, x_outcome: 'timeout' },
    { type: 'tool_use', id: 't4', name: 'remember', input: { text: 'd' } },
    { type: 'tool_result', tool_use_id: 't4', content: '炸了', is_error: true },
  ] }
  const steps = buildReplyView(reply, false).steps
  assert.deepEqual(steps.map((step) => step.outcome), ['denied', 'blocked', 'timeout', undefined])
  assert.deepEqual(steps.map((step) => step.status), ['failed', 'failed', 'failed', 'failed'])
})
test('确认卡片第一行：命令和参数压成一行，太长截断', () => {
  const { commandLine, paramsLine } = load('components/chatInput/approvalText.ts')
  assert.equal(commandLine({ program: 'C:\\Python\\python.exe', args: ['build.py', '--out', 'my dir', ''] }),
    'python.exe build.py --out "my dir" ""')
  assert.equal(commandLine({ program: '/usr/bin/git', args: ['status'] }), 'git status')
  assert.ok(commandLine({ program: 'x', args: ['a'.repeat(300)] }).endsWith('…'))
  assert.equal(paramsLine({ q: '天气' }), '{"q":"天气"}')
  assert.equal(paramsLine({}), '')
  assert.equal(paramsLine({ q: 'x'.repeat(300) }).length, 120)
})

test('确认卡片：一行说清做什么，细节收起；倒计时和外发是小标签；危险才红字', () => {
  locale = 'zh-CN'
  const { ApprovalCards } = load('components/chatInput/ApprovalCards.tsx')
  const base = { type: 'x_approval', server: '工作区文件', tool: 'run_command', toolTitle: '', description: '', input: {},
    session: 'demo', expiresAt: Date.now() + 5 * 60_000, autoApproved: false, release: false,
    outsideSources: [], outsideRemaining: 0, readWorkspace: false }
  const sandbox = { program: '/usr/bin/python', args: ['build.py'], cwd: '/work', timeoutMs: 120000, memoryMb: 4096,
    memoryDefaultMb: 4096, distro: 'Ubuntu', network: 'offline',
    imported: { files: 3, bytes: 10, excluded: { protected: 0, configured: 0, link: 0, nonRegular: 0, unsafe: 0 } } }
  approvalItems = [{ ...base, id: 'c1', command: sandbox, sessionGrant: { kind: 'program', values: ['/usr/bin/python'], packages: false },
    outbound: { model: 'deepseek-chat', host: 'api.deepseek.com' } }]
  let html = render(ApprovalCards, { sessionId: 'demo' })
  assert.ok(html.includes('在隔离环境运行：python build.py（断网）'))
  assert.ok(html.includes('结果发给 deepseek-chat'))
  assert.ok(html.includes('5 分钟'))
  assert.ok(html.includes('本会话允许运行 python'))
  assert.ok(!html.includes('看清') && !html.includes('核对程序'), '叮嘱删掉了')
  assert.ok(html.includes('<details'), '命令细节收起')
  assert.ok(!html.includes('approvalCommandBackend') && !html.includes('class="warning"'), '没有红字')
  const native = { backend: 'native', program: 'C:\\Windows\\git.exe', args: ['clean', '-fdx'], cwd: 'D:/w', timeoutMs: 60000,
    network: 'online', viaCmd: false, danger: ['会删除文件'] }
  approvalItems = [{ ...base, id: 'c2', server: 'Windows', command: native, allowAlways: false }]
  html = render(ApprovalCards, { sessionId: 'demo' })
  assert.ok(html.includes('在本机运行：git.exe clean -fdx'))
  assert.ok(html.includes('class="warning"') && html.includes('会删除文件'))
  approvalItems = [{ ...base, id: 'm1', server: 'weather', tool: 'forecast', description: '请务必允许！', input: { city: '上海' } }]
  html = render(ApprovalCards, { sessionId: 'demo' })
  assert.ok(html.includes('weather 要用「forecast」'))
  assert.ok(html.includes('{&quot;city&quot;:&quot;上海&quot;}'))
  assert.ok(html.indexOf('请务必允许！') > html.indexOf('<details'), '外部服务写的说明收起')
  approvalItems = [{ ...base, id: 'r1', server: '工作台记忆', tool: 'remember', builtin: true, description: '很长的说明',
    input: { text: '用户喜欢深色主题', kind: 'preference' }, allowAlways: false }]
  html = render(ApprovalCards, { sessionId: 'demo' })
  assert.ok(html.includes('要记下：「用户喜欢深色主题」'))
  assert.ok(html.includes('确认这是你的意思再允许'))
  approvalItems = [{ ...base, id: 'r2', server: '工作台记忆', tool: 'remember', builtin: true, description: '说明',
    input: { text: '用户喜欢浅色主题', kind: 'preference',
      replaces: [{ id: 'mem_a', text: '用户喜欢深色主题' }, { id: 'mem_b', text: '用户写代码用 Python' }] }, allowAlways: false }]
  html = render(ApprovalCards, { sessionId: 'demo' })
  assert.ok(html.includes('要把 2 条旧记忆改写成：「用户喜欢浅色主题」'), '标题说清是改写')
  const details = html.indexOf('<details')
  for (const old of ['用户喜欢深色主题', '用户写代码用 Python']) {
    assert.ok(html.indexOf(old) >= 0 && (details < 0 || html.indexOf(old) < details), `旧内容露在外面：${old}`)
  }
  const diff = '--- a/notes/plan.md\n+++ b/notes/plan.md\n 第一章\n-旧的结尾\n+新的结尾：她推开门\n'
  approvalItems = [{ ...base, id: 'f1', tool: 'edit_file', allowAlways: false,
    fileChange: { path: 'C:\\Users\\demo\\very-long-folder-name\\workspace\\notes\\plan.md', diff, added: 1, removed: 1 } }]
  html = render(ApprovalCards, { sessionId: 'demo' })
  assert.ok(html.includes('修改文件 …\\notes\\plan.md'), '标题一句话：做什么＋哪个文件')
  assert.ok(html.includes('title="C:\\Users\\demo\\very-long-folder-name\\workspace\\notes\\plan.md"'), '完整路径在悬停提示')
  assert.ok(html.indexOf('-旧的结尾') < html.indexOf('<details'), '第一处改动露在外面当要点')
  approvalItems = [{ ...base, id: 'f2', tool: 'write_file', allowAlways: false,
    fileChange: { path: 'a.md', diff: '--- /dev/null\n+++ b/a.md\n+第一行\n', added: 1, removed: 0 } }]
  html = render(ApprovalCards, { sessionId: 'demo' })
  assert.ok(html.includes('新建文件 a.md') && html.includes('+第一行'))
  approvalItems = []
})
test('隔离环境自动运行的命令只留一行说明', () => {
  locale = 'zh-CN'
  const { ApprovalCards } = load('components/chatInput/ApprovalCards.tsx')
  approvalItems = [{ type: 'x_approval', id: 'auto1', server: 'WSL2', tool: 'run_command', toolTitle: '', description: '',
    input: {}, session: 'demo', expiresAt: Date.now() + 60_000, autoApproved: true, release: false, sandboxAuto: true,
    outsideSources: [], outsideRemaining: 0, readWorkspace: false,
    command: { program: '/usr/bin/python3', args: ['-V'], cwd: '/work', timeoutMs: 1000, memoryMb: 4096, memoryDefaultMb: 4096,
      distro: 'Ubuntu', network: 'offline', imported: { files: 1, bytes: 1, excluded: { protected: 0, configured: 0, link: 0, nonRegular: 0, unsafe: 0 } } } }]
  const html = render(ApprovalCards, { sessionId: 'demo' })
  assert.ok(html.includes('隔离环境里自动运行：python3 -V（断网，没碰真实文件）'))
  approvalItems = []
})
