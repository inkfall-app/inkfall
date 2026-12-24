import type { AssistantBlockParam, MessageParam } from '../api/types.js'
import { getVisibleMessages } from './branches.js'
import { getContextRounds, QUOTES_HEAD, toRequestMessages, toRoundParams } from './reply.js'
import type { AssistantMessage, ContextSummary, Message, Session, UserMessage } from './types.js'

export type { ContextSummary } from './types.js'

/**
 * 上下文压缩（设计：out/inkfall-frontend/2026-12-18-上下文压缩-design.md）。
 * 这里只有纯函数：判断要不要压、压哪几轮、拼文字稿、切段。发请求和写会话在 store.ts。
 */

/** 和后端 server/tools/loop.mjs 的 CHARS_PER_TOKEN 一致 */
export const CHARS_PER_TOKEN = 1.5
/** 估算占用超过上下文的这个比例时自动压缩 */
export const COMPACT_THRESHOLD = 0.8
/** 原样保留的最近轮次最多占上下文的这个比例（至少保留 2 轮） */
const KEEP_RATIO = 0.3
const MIN_KEEP = 2
/** 为了留住最后一次调用工具的那一轮，保留部分最多扩到上下文的这个比例 */
const KEEP_TOOL_RATIO = 0.5
/** 原话：单条最多字数、合计上限（超出时保留最早几条和最近的） */
const QUOTE_CHARS = 800
const QUOTES_TOTAL = 6000
/** 操作清单最多保留的条数（超出时省略最早的） */
const OPERATIONS_MAX = 60
const OPERATION_ARG_CHARS = 120
/** 单段送去总结的文字稿最多占上下文的这个比例 */
const CHUNK_RATIO = 0.5
/** 文字稿里每条工具结果最多保留的字数 */
const TOOL_RESULT_CHARS = 600
const TOOL_INPUT_CHARS = 200
/** 占用低于这个比例时不提供手动压缩 */
export const MANUAL_MIN_RATIO = 0.2

type Round = [UserMessage, AssistantMessage]

export type CompactionPlan = {
  /** 保留下来的第一条提问，总结写在它上面 */
  anchorId: string
  /** 要总结的轮次：上一个压缩点（如果有）到 anchor 之前 */
  rounds: Round[]
  /** 上一个压缩点的总结 */
  previous: ContextSummary | null
}

const blockChars = (block: AssistantBlockParam | { type: string; text?: string }): number => {
  if ('text' in block && typeof block.text === 'string') {
    return block.text.length
  }
  return JSON.stringify(block).length
}

const paramChars = (message: MessageParam): number =>
  typeof message.content === 'string'
    ? message.content.length
    : message.content.reduce((sum, block) => sum + blockChars(block), 0)

const toTokens = (chars: number) => Math.ceil(chars / CHARS_PER_TOKEN)

/** 按字数估算请求占用的 token */
export const estimateTokens = (messages: MessageParam[]): number =>
  toTokens(messages.reduce((sum, message) => sum + paramChars(message), 0))

const roundTokens = ([user, reply]: Round) => estimateTokens(toRoundParams(user, reply))

/**
 * 决定要不要压缩、压哪几轮。返回 null 表示不用压或没东西可压。
 * force：手动压缩，跳过阈值，只保留最近 2 轮（这 2 轮就装不下时留 1 轮）。
 */
export const planCompaction = (
  history: Message[],
  question: UserMessage,
  { contextLength, measuredTokens, force }: { contextLength: number; measuredTokens: number | null; force: boolean }
): CompactionPlan | null => {
  if (!(contextLength > 0) || question.contextSummary) {
    return null
  }
  const all = getContextRounds(history)
  const last = all.findLastIndex(([user]) => user.contextSummary)
  const candidates = last >= 0 ? all.slice(last) : all
  // 光最近 2 轮就超过压缩线时（小上下文）只留最近 1 轮，不然压了也装不下
  const minKeep = candidates.slice(-MIN_KEEP).reduce((sum, round) => sum + roundTokens(round), 0) >
    contextLength * COMPACT_THRESHOLD ? 1 : MIN_KEEP
  if (candidates.length <= minKeep) {
    return null
  }
  if (!force) {
    const used = measuredTokens !== null
      ? measuredTokens + estimateTokens(toRequestMessages([], question))
      : estimateTokens(toRequestMessages(history, question))
    if (used <= contextLength * COMPACT_THRESHOLD) {
      return null
    }
  }
  let keep = minKeep
  if (!force) {
    let kept = candidates.slice(-minKeep).reduce((sum, round) => sum + roundTokens(round), 0)
    while (keep < candidates.length - 1) {
      const next = roundTokens(candidates[candidates.length - keep - 1])
      if (kept + next > contextLength * KEEP_RATIO) {
        break
      }
      kept += next
      keep++
    }
    // 最后一次调用工具的那一轮也原样保留，免得刚读到的东西马上被压掉；扩到一半上下文为止，至少留一轮去总结
    const lastTool = candidates.findLastIndex(([, reply]) => reply.blocks.some((block) => block.type === 'tool_use'))
    if (lastTool >= 1 && candidates.length - lastTool > keep) {
      const extra = candidates.slice(lastTool, candidates.length - keep)
      const total = kept + extra.reduce((sum, round) => sum + roundTokens(round), 0)
      if (total <= contextLength * KEEP_TOOL_RATIO) {
        keep = candidates.length - lastTool
      }
    }
  }
  const rounds = candidates.slice(0, candidates.length - keep)
  return {
    anchorId: candidates[candidates.length - keep][0].id,
    rounds,
    previous: last >= 0 ? (all[last][0].contextSummary ?? null) : null,
  }
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}（后略）` : text)

const resultText = (content: unknown): string => {
  if (typeof content === 'string') {
    return content
  }
  if (Array.isArray(content)) {
    return content.map((item) => (typeof item?.text === 'string' ? item.text : '')).join('')
  }
  return ''
}

const ROUND_MARK = /(?=【第 \d+ 轮】)/

/** 把要总结的轮次拼成纯文字稿：工具调用写一行，工具结果截短，思考不进 */
export const roundsToTranscript = (rounds: Round[]): string =>
  rounds.map(([user, reply], index) => {
    const lines = [`【第 ${index + 1} 轮】`]
    // 第一条用户消息是提问，之后的是回答进行中的补充，按原话写
    const notes = userNotes(reply)
    let asked = false
    for (const param of toRoundParams(user, reply)) {
      if (param.role === 'user' && asked) {
        lines.push(`用户补充：${notes.shift() ?? ''}`)
        continue
      }
      if (param.role === 'user') {
        asked = true
        const files = user.files.map((file) => file.name)
        const content = typeof param.content === 'string'
          ? param.content
          : param.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n')
        lines.push(`用户：${content}${files.length ? `（附件：${files.join('、')}）` : ''}`)
        continue
      }
      const parts: string[] = []
      for (const block of param.content) {
        if (block.type === 'text') {
          parts.push(block.text)
        } else if (block.type === 'tool_use') {
          parts.push(`〔调用 ${block.name} ${clip(JSON.stringify(block.input ?? {}), TOOL_INPUT_CHARS)}〕`)
        } else if (block.type === 'tool_result') {
          const status = 'x_exec_status' in block && typeof block.x_exec_status === 'string' ? block.x_exec_status : ''
          const body = clip(status || resultText(block.content), TOOL_RESULT_CHARS)
          parts.push(`〔${block.is_error ? '失败' : '结果'}〕${body}`)
        }
      }
      lines.push(`助手：${parts.join('\n')}`)
    }
    return lines.join('\n') + '\n\n'
  }).join('')

/** 按轮次边界把文字稿切成不超过 maxChars 的段；单轮本身超长时硬切 */
export const splitTranscript = (text: string, maxChars: number): string[] => {
  const pieces = text.split(ROUND_MARK).flatMap((piece) => {
    const cut: string[] = []
    for (let i = 0; i < piece.length; i += maxChars) {
      cut.push(piece.slice(i, i + maxChars))
    }
    return cut
  })
  const parts: string[] = []
  for (const piece of pieces) {
    if (parts.length && parts[parts.length - 1].length + piece.length <= maxChars) {
      parts[parts.length - 1] += piece
    } else {
      parts.push(piece)
    }
  }
  return parts
}

/** 单段文字稿的字数上限 */
export const chunkChars = (contextLength: number) => Math.max(200, Math.floor(contextLength * CHUNK_RATIO * CHARS_PER_TOKEN))

export const SUMMARY_PROMPT = [
  '【工作台：压缩对话】下面是这段对话较早的部分，压缩后你要靠这份总结接着工作。',
  '用户原话和操作清单（读过改过的文件、执行过的命令）工作台会原样附上，你不用复述它们。',
  '请只写接着工作需要理解的内容，按下面几项写，没有的写「无」：',
  '1. 当前在做什么、做到哪一步（尽量引用最后几轮的原话）',
  '2. 下一步打算',
  '3. 还没定、等用户拍板的事',
  '4. 用户明确不要做的事、否决过的方案',
  '5. 关键结论，以及为什么这么定',
  '6. 后面会用到、但操作清单里没有的事实（数字、名字、版本）',
  '要求：没核实的标明未核实；不得编造对话里没有的内容；只输出总结本身，不要调用工具。',
].join('\n')

/** 拼出一段总结请求的提问：有上一段的理解部分时一起给，让新总结把它吸收进去 */
export const summaryRequest = (previous: string | null, transcript: string): string =>
  [SUMMARY_PROMPT, previous ? `\n【此前已有的总结】\n${previous}` : '', `\n【对话记录】\n${transcript}`].join('\n')

const firstString = (value: unknown): string => {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) {
      if (typeof item === 'string' && item.trim()) {
        return item
      }
    }
  }
  return ''
}

/** 一轮回复里的工具调用，按回执写成一行：工具名、主要参数、失败原因或执行状态 */
const roundOperations = (reply: AssistantMessage): string[] => {
  const results = new Map(reply.blocks.flatMap((block) => (block.type === 'tool_result' ? [[block.tool_use_id, block]] : [])))
  return reply.blocks.flatMap((block) => {
    if (block.type !== 'tool_use') {
      return []
    }
    const input = block.input as Record<string, unknown> | null
    const wrapped = block.name === 'call_tool' && typeof input?.name === 'string'
    const name = wrapped ? String(input.name) : block.name
    const arg = clip(firstString(wrapped ? input?.arguments : input).replace(/\s+/g, ' '), OPERATION_ARG_CHARS)
    const result = results.get(block.id)
    const status = result && 'x_exec_status' in result && typeof result.x_exec_status === 'string' ? result.x_exec_status : ''
    const detail = result?.is_error
      ? `（失败：${clip(status || resultText(result.content), 80)}）`
      : status ? `（${clip(status, 80)}）` : result ? '' : '（没有回执）'
    return [`${name}${arg ? ' ' + arg : ''}${detail}`]
  })
}

/** 回答进行中用户补充的话（原文） */
const userNotes = (reply: AssistantMessage) =>
  reply.blocks.flatMap((block) => (block.type === 'x_user_note' ? [block.text.trim()] : []))

const userQuote = (user: UserMessage) => {
  const files = user.files.map((file) => file.name)
  return clip(user.content.trim(), QUOTE_CHARS) + (files.length ? `（附件：${files.join('、')}）` : '')
}

/** 原话超出合计上限时，保留最早几条（通常是最初的目标）和最近的，省略中间 */
const capQuotes = (quotes: string[], omitted: number) => {
  const list = [...quotes]
  let dropped = omitted
  while (list.length > QUOTES_HEAD + 1 && list.join('').length > QUOTES_TOTAL) {
    list.splice(QUOTES_HEAD, 1)
    dropped++
  }
  return { list, dropped }
}

/** 把模型写的理解部分和工作台原样保留的部分合成一份总结；二次压缩时原话和操作清单累加 */
export const buildContextSummary = (
  plan: CompactionPlan,
  text: string,
  model: string | null,
  auto: boolean,
  createdAt: number
): ContextSummary => {
  const previous = plan.previous
  const quotes = capQuotes(
    [...(previous?.userQuotes ?? []),
      ...plan.rounds.flatMap(([user, reply]) => [userQuote(user), ...userNotes(reply).map((note) => clip(note, QUOTE_CHARS))])
        .filter(Boolean)],
    previous?.quotesOmitted ?? 0
  )
  const seen = new Set<string>()
  const allOperations = [...(previous?.operations ?? []), ...plan.rounds.flatMap(([, reply]) => roundOperations(reply))]
    .filter((line) => !seen.has(line) && seen.add(line))
  const dropped = Math.max(0, allOperations.length - OPERATIONS_MAX)
  const outsideSources = [...new Set([
    ...(previous?.outsideSources ?? []),
    ...plan.rounds.flatMap(([, reply]) => reply.blocks.flatMap((block) =>
      block.type === 'tool_result' && typeof block.x_outside_source === 'string' && block.x_outside_source
        ? [block.x_outside_source] : [])),
  ])]
  return {
    text,
    userQuotes: quotes.list,
    ...(quotes.dropped ? { quotesOmitted: quotes.dropped } : {}),
    operations: allOperations.slice(dropped),
    ...((previous?.operationsOmitted ?? 0) + dropped ? { operationsOmitted: (previous?.operationsOmitted ?? 0) + dropped } : {}),
    ...(outsideSources.length ? { outsideSources } : {}),
    coveredRounds: (previous?.coveredRounds ?? 0) + plan.rounds.length,
    createdAt,
    model,
    auto,
  }
}

/** 当前分支上最后一条已结束、带用量的回复（状态栏和压缩阈值共用） */
export const lastFinishedReply = (session: Session): AssistantMessage | null => {
  const messages = getVisibleMessages(session)
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role === 'assistant' && message.usage && message.status !== 'pending' && message.status !== 'streaming') {
      return message
    }
  }
  return null
}

/**
 * 这些消息至少要占多少 token：汉字和数字再省也很少超过每 token 3 个，其它按 8 个字符。报的用量比这还少，说明内容被截掉了。
 * 只数提问和回答的正文：思考不进历史，旧的工具结果会归档，都可能没真的发出去。
 */
const leastTokens = (messages: MessageParam[]) => messages.reduce((sum, { content }) => {
  const text = typeof content === 'string' ? content : content.map((block) => block.type === 'text' ? block.text : '').join('')
  const wide = text.match(/[\d\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g)?.length ?? 0
  return sum + wide / 3 + (text.length - wide) / 8
}, 0)

/**
 * 最近一次请求占了多少上下文。
 * serviceContext：接的是本机 Ollama、LM Studio。Ollama 装不下时会悄悄丢掉旧内容，报的是丢完之后的用量
 * （实测 8000 多 token 只报 52），这时改按对话字数估算。
 */
export const measuredContext = (session: Session, serviceContext = false): number | null => {
  const usage = lastFinishedReply(session)?.usage
  if (!usage) {
    return null
  }
  const measured = usage.context_tokens ??
    usage.input_tokens + usage.cache_creation_input_tokens + usage.cache_read_input_tokens + usage.output_tokens
  if (serviceContext) {
    const history = getVisibleMessages(session)
    const sent = toRequestMessages(history, { id: '', role: 'user', content: '', files: [], createdAt: 0 })
    if (measured < leastTokens(sent)) {
      return estimateTokens(sent)
    }
  }
  return measured
}
