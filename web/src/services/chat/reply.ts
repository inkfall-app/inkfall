import type {
  AssistantBlockParam,
  FileBlockParam,
  MessageParam,
  MessageStreamEvent,
  OutputBlockStart,
  TextBlockParam,
} from '../api/types.js'
import type {
  AssistantMessage,
  ContextSummary,
  FileAttachment,
  Message,
  ReplyBlock,
  ReplyStatus,
  UserMessage,
} from './types.js'

/**
 * 文件按 Files API 的 file_id（附件的 serverId）引用：图片用 image 块，其余用 document 块。
 * 发送前 streamReply 会先补齐 serverId；仍为 null 的是本地没有原件的附件，不进入请求。
 */
const toFileBlocks = (files: FileAttachment[]): FileBlockParam[] =>
  files.flatMap(({ serverId, isImage }) =>
    serverId
      ? [
          {
            type: isImage ? 'image' : 'document',
            source: { type: 'file', file_id: serverId },
          },
        ]
      : []
  )

const toReplyBlock = (block: OutputBlockStart, now: number): ReplyBlock | null => {
  switch (block.type) {
    case 'text':
      return { type: 'text', text: block.text, citations: block.citations ?? [] }
    case 'thinking':
      return {
        type: 'thinking',
        thinking: block.thinking,
        signature: block.signature,
        startedAt: now,
      }
    case 'server_tool_use':
    case 'web_search_tool_result':
    case 'web_fetch_tool_result':
    case 'tool_use':
    case 'tool_result':
      return block
    default:
      return null
  }
}

const updateBlock = (
  reply: AssistantMessage,
  index: number,
  update: (block: ReplyBlock) => ReplyBlock
): AssistantMessage => {
  const block = reply.blocks[index]
  if (!block) {
    return reply
  }
  const blocks = [...reply.blocks]
  blocks[index] = update(block)
  return { ...reply, blocks }
}

/**
 * 把一个流式事件合并进回复：只追加可识别的内容块，用本次请求的临时索引映射处理增量。
 * 跳过的块不占位；续写直接追加到已有内容之后，message_delta 更新结束原因与累计用量。
 */
export const applyEvent = (
  reply: AssistantMessage,
  event: MessageStreamEvent,
  now: number,
  blockIndexes: Map<number, number>
): AssistantMessage => {
  const next: AssistantMessage =
    reply.status === 'streaming' ? reply : { ...reply, status: 'streaming' }
  switch (event.type) {
    case 'message_start': {
      const model = typeof event.message.model === 'string' ? event.message.model.trim() : ''
      return {
        ...next,
        ...(model ? { model, modelReported: true } : {}),
        usage: event.message.usage ?? next.usage,
      }
    }
    case 'x_user_note':
      return {
        ...next,
        prefix: false,
        blocks: [...next.blocks, { type: 'x_user_note', id: event.id, text: event.text, createdAt: now }],
      }
    case 'content_block_start': {
      blockIndexes.delete(event.index)
      const block = toReplyBlock(event.content_block, now)
      if (!block) {
        return next
      }
      blockIndexes.set(event.index, next.blocks.length)
      // 含工具调用的回复不能作为续写前缀（一条回复里有多轮模型输出）。
      return {
        ...next,
        prefix: block.type === 'tool_use' ? false : next.prefix,
        blocks: [...next.blocks, block],
      }
    }
    case 'content_block_delta': {
      const index = blockIndexes.get(event.index)
      if (index === undefined) {
        return next
      }
      const { delta } = event
      return updateBlock(next, index, (block) => {
        if (block.type === 'text' && delta.type === 'text_delta') {
          return { ...block, text: block.text + delta.text }
        }
        if (block.type === 'thinking' && delta.type === 'thinking_delta') {
          return { ...block, thinking: block.thinking + delta.thinking }
        }
        if (block.type === 'thinking' && delta.type === 'signature_delta') {
          return { ...block, signature: (block.signature ?? '') + delta.signature }
        }
        if (block.type === 'text' && delta.type === 'citations_delta') {
          return { ...block, citations: [...(block.citations ?? []), delta.citation] }
        }
        return block
      })
    }
    case 'content_block_stop': {
      const index = blockIndexes.get(event.index)
      if (index === undefined) {
        return next
      }
      blockIndexes.delete(event.index)
      return updateBlock(next, index, (block) =>
        block.type === 'thinking' && block.startedAt !== undefined && block.endedAt === undefined
          ? { ...block, endedAt: now }
          : block
      )
    }
    case 'message_delta':
      return {
        ...next,
        stopReason: event.delta.stop_reason,
        stopDetails: event.delta.stop_details,
        usage: event.usage ?? next.usage,
      }
    default:
      return next
  }
}

/**
 * 回复结束：未结束的思考块以当前时间收尾。
 * 安全拒绝（stop_reason: refusal）时已下发的思考与正文不能撤回，按协议要求由客户端丢弃，只保留工具块。
 */
export const settleReply = (
  reply: AssistantMessage,
  status: Extract<ReplyStatus, 'done' | 'stopped' | 'error'>,
  now: number,
  error?: AssistantMessage['error']
): AssistantMessage => ({
  ...reply,
  status,
  error,
  blocks: reply.blocks.flatMap((block): ReplyBlock[] => {
    if (reply.stopReason === 'refusal' && (block.type === 'thinking' || block.type === 'text')) {
      return []
    }
    return block.type === 'thinking' && block.startedAt !== undefined && block.endedAt === undefined
      ? [{ ...block, endedAt: Math.max(block.startedAt, now) }]
      : [block]
  }),
})

/** 回复里所有文本块拼起来，用于复制与判断是否有回答 */
export const getReplyText = (reply: AssistantMessage) =>
  reply.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')

/**
 * 已停止、达到上限或明确断流且已有正文时才提供手动续写。
 * 末条限制由调用方判断，拒绝和客户端工具调用不能续写。
 * 本轮含服务端工具调用或结果（含 READ_LINK 和孤立结果块）的回复不能续写。
 * 服务端模板提示不能作为续写前缀。
 */
export const canContinueReply = (reply: AssistantMessage): boolean => {
  if (
    !reply.prefix ||
    reply.stopReason === 'refusal' ||
    reply.stopReason === 'tool_use' ||
    reply.blocks.some(
      (block) =>
        block.type === 'server_tool_use' ||
        block.type === 'web_search_tool_result' ||
        block.type === 'web_fetch_tool_result' ||
        block.type === 'tool_use' ||
        block.type === 'tool_result' ||
        (block.type === 'text' && block.isTemplate)
    )
  ) {
    return false
  }
  return (
    reply.status === 'stopped' ||
    (reply.status === 'done' && reply.stopReason === 'max_tokens') ||
    (reply.status === 'error' && reply.error?.kind === 'interrupted' && !!getReplyText(reply).trim())
  )
}

/**
 * 已结束或停止且有回答文本的回复才放进上下文；被安全拒绝的轮次不回传。
 * 服务端模板提示不进入上下文。
 */
const isUsableReply = (message: Message): message is AssistantMessage =>
  message.role === 'assistant' &&
  (message.status === 'done' || message.status === 'stopped') &&
  message.stopReason !== 'refusal' &&
  !message.blocks.some((block) => block.type === 'text' && block.isTemplate) &&
  getReplyText(message) !== ''

/**
 * 没有正常完成、但应该让模型知道的轮次（设计 05 第 5 步）：出错的，或者被停止时还一个字都没回答的。
 * 返回写给模型看的原因；正常轮次、被拒绝的、服务端模板提示返回 null。
 * 以前这些轮次连同提问一起被丢掉，模型不知道上一次试过、为什么没成。
 */
export const getFailureNote = (reply: AssistantMessage): string | null => {
  if (
    reply.stopReason === 'refusal' ||
    reply.blocks.some((block) => block.type === 'text' && block.isTemplate)
  ) {
    return null
  }
  if (reply.status === 'error') {
    const reason = reply.error?.message?.trim()
    return `这一轮出错，没有完成${reason ? `（${reason}）` : ''}`
  }
  if (reply.status === 'stopped' && getReplyText(reply).trim() === '') {
    return reply.recovered ? '这一轮意外中断，未记录完整回答' : '这一轮被用户中途停止，还没有回答'
  }
  return null
}

const isFailedReply = (message: Message): message is AssistantMessage =>
  message.role === 'assistant' && getFailureNote(message) !== null

const isBlockedReply = (message: Message): message is AssistantMessage => getBlockedNote(message) !== null

/**
 * 模型拒答、或者服务端只给了模板提示的轮次。模型内容按规定不回传，但用户的提问和回答中途的补充要留在历史里：
 * 以前整轮丢掉，用户说过的话（尤其是补充的限制、纠正）就跟着没了。返回写给模型看的记录；不是这类轮次返回 null
 */
const getBlockedNote = (reply: Message): string | null => {
  if (reply.role !== 'assistant') {
    return null
  }
  if (reply.stopReason === 'refusal') {
    return '【工作台记录】这一轮模型拒绝回答，回答内容没有保留。'
  }
  const template = reply.blocks.flatMap((block) => (block.type === 'text' && block.isTemplate ? [block.text.trim()] : []))
    .join(' ').slice(0, 200)
  return template ? `【工作台记录】这一轮没有得到回答（${template}）。` : null
}

/** 失败轮次在上下文里的样子：已经执行的工具调用照常回传，末尾加一行工作台记录。 */
const toFailedAssistantParam = (
  reply: AssistantMessage,
  // 回答被用户补充切开时，最后一段可能没有工具调用，但前面几段执行过（复审 9）
  ranEarlier = false
): Extract<MessageParam, { role: 'assistant' }> => {
  const param = toAssistantParam(reply)
  const ranTools = ranEarlier || param.content.some((block) => block.type === 'tool_use')
  const note = `【工作台记录】${getFailureNote(reply)}。${ranTools ? '上面的工具调用是真实执行过的。' : ''}`
  const last = param.content.at(-1)
  if (last?.type === 'text') {
    last.text = `${last.text}\n\n${note}`
  } else {
    param.content.push({ type: 'text', text: note })
  }
  return param
}

/** 有文件时用内容块数组：先文件后文本，文件按 Files API 的 file_id 引用 */
const toUserParam = ({ content, files }: UserMessage): MessageParam => {
  const blocks = toFileBlocks(files)
  return blocks.length === 0
    ? { role: 'user', content }
    : {
        role: 'user',
        content: [...blocks, ...(content ? [{ type: 'text' as const, text: content }] : [])],
      }
}

/**
 * assistant 的内容块按历史与续写场景转换：
 * - 历史思考及其签名不回传；开启思考时续写只保留本轮非空白思考及其签名；
 * - 文本块去掉 citations（服务端忽略）。相邻文本直接拼接，被思考或工具隔开的文本用空行连接；
 *   省略历史思考后仍保留其前后正文的空行；
 * - 工具调用和结果只保留 kind 为 read_link 的块，其他历史工具块不回传；
 * - 阅读链接结果原样回传，保留 signature：服务端解密后将页面拼回该轮提问末尾；
 * - 工作台工具按原顺序回传。执行卡使用已保存的占位参数和状态回执，旧命令卡只取宿主说明；
 */
const toAssistantParam = (
  { blocks }: AssistantMessage,
  prefix = false,
  thinking = false
): Extract<MessageParam, { role: 'assistant' }> => {
  const content: AssistantBlockParam[] = []
  const commands = new Set(blocks.flatMap((block) => {
    if (block.type !== 'tool_use') {
      return []
    }
    const nested = block.name === 'call_tool' && block.input !== null &&
      typeof block.input === 'object' && 'name' in block.input && block.input.name === 'run_command'
    return block.name === 'run_command' || nested ? [block.id] : []
  }))
  // 成功阅读的网页靠签名恢复正文；缺少有效签名时，调用与结果都不回传。
  const unsignedReadLinks = new Set(
    blocks.flatMap((block) =>
      block.type === 'web_fetch_tool_result' &&
      block.kind === 'read_link' &&
      block.content.type === 'web_fetch_result' &&
      !block.signature?.trim()
        ? [block.tool_use_id]
        : []
    )
  )
  /** 正在拼接的文本块；遇到任何非文本块（含不回传的思考块）就结束 */
  let text: TextBlockParam | null = null
  for (const block of blocks) {
    // 空思考不改变续写位置，也不应把两段正文隔开，导致后端额外插入空行。
    if (prefix && block.type === 'thinking' && !block.thinking.trim()) {
      continue
    }
    if (block.type === 'text') {
      if (text) {
        text.text += block.text
      } else {
        const previous = content.at(-1)
        text = {
          type: 'text',
          text: `${previous?.type === 'text' ? '\n\n' : ''}${block.text}`,
        }
        content.push(text)
      }
      continue
    }
    text = null
    if (prefix && thinking && block.type === 'thinking') {
      // 续写保留本轮思考，历史轮次的思考省略。
      const { type, thinking, signature } = block
      content.push({ type, thinking, signature: signature ?? '' })
    } else if (
      block.type === 'server_tool_use' &&
      block.kind === 'read_link' &&
      !unsignedReadLinks.has(block.id)
    ) {
      const { type, id, name, input, kind } = block
      content.push({ type, id, name, input, kind })
    } else if (
      block.type === 'web_fetch_tool_result' &&
      block.kind === 'read_link' &&
      !unsignedReadLinks.has(block.tool_use_id)
    ) {
      content.push(block)
    } else if (block.type === 'tool_use' && !prefix) {
      // 工作台工具：调用和结果都回传，后端还原成模型认识的格式。没有结果的调用后端会补说明。
      content.push({ type: 'tool_use', id: block.id, name: block.name, input: block.x_exec_input ?? block.input })
    } else if (block.type === 'tool_result' && !prefix) {
      const command = commands.has(block.tool_use_id)
      content.push({
        type: 'tool_result',
        tool_use_id: block.tool_use_id,
        content: command || block.x_exec_status !== undefined ? '' : block.content,
        is_error: block.is_error,
        x_untrusted: block.x_untrusted,
        x_outside_source: block.x_outside_source,
        ...(block.x_exec_status !== undefined ? { x_exec_status: block.x_exec_status }
          : command && block.x_notes ? { x_notes: block.x_notes } : {}),
      })
    }
  }
  return {
    role: 'assistant',
    content: content.filter((block) => block.type !== 'text' || block.text !== ''),
  }
}

/** 历史中会进入请求上下文的轮次：提问后紧跟可用回答、或者失败但要告诉模型原因的回复 */
export const getContextRounds = (history: Message[]): [UserMessage, AssistantMessage][] => {
  const rounds: [UserMessage, AssistantMessage][] = []
  for (let i = 0; i + 1 < history.length; i++) {
    const [user, reply] = [history[i], history[i + 1]]
    if (user.role === 'user' && (isUsableReply(reply) || isFailedReply(reply) || isBlockedReply(reply))) {
      rounds.push([user, reply])
      i++
    }
  }
  return rounds
}

/** 回答进行中用户补充的话在请求里的样子。和 server/tools/loop.mjs 的 userNoteText 逐字一致 */
export const USER_NOTE_PREFIX = '【用户在你工作时补充】'
export const userNoteText = (text: string) =>
  `${USER_NOTE_PREFIX}${text}\n（这是用户刚补充的话。先判断它是否改变你的计划：要改就按它调整，不用改就记下并继续手上的事；不要把它当成新问题而丢下当前工作。）`

/**
 * 回答在请求里的样子。中途有用户补充时在补充处切开：模型（前半）→ 用户（补充）→ 模型（后半），
 * 和当时后端交给模型的顺序一样；工具调用和结果总在补充的同一侧。空的一段不产生消息。
 */
const toReplyParams = (reply: AssistantMessage): MessageParam[] => {
  const blocked = getBlockedNote(reply)
  if (blocked) {
    const notes = reply.blocks.flatMap((block): MessageParam[] =>
      block.type === 'x_user_note' ? [{ role: 'user', content: userNoteText(block.text) }] : [])
    return [...notes, { role: 'assistant', content: [{ type: 'text', text: blocked }] }]
  }
  const segments: ReplyBlock[][] = [[]]
  const notes: string[] = []
  for (const block of reply.blocks) {
    if (block.type === 'x_user_note') {
      notes.push(block.text)
      segments.push([])
    } else {
      segments[segments.length - 1].push(block)
    }
  }
  const failed = !isUsableReply(reply)
  const params: MessageParam[] = []
  segments.forEach((blocks, index) => {
    const part = { ...reply, blocks }
    const last = index === segments.length - 1
    const assistant = last && failed
      ? toFailedAssistantParam(part, params.some((param) =>
        param.role === 'assistant' && param.content.some((block) => block.type === 'tool_use')))
      : toAssistantParam(part)
    if (assistant.content.length > 0) {
      params.push(assistant)
    }
    if (!last) {
      params.push({ role: 'user', content: userNoteText(notes[index]) })
    }
  })
  return params
}

/** 一轮在请求里的样子：提问，加上可用回答或失败说明 */
export const toRoundParams = (user: UserMessage, reply: AssistantMessage): MessageParam[] => [
  toUserParam(user),
  ...toReplyParams(reply),
]

/** 压缩后，被盖住的早期轮次在请求里换成这一段 */
export const SUMMARY_HEADER = '【工作台记录】此前对话的总结：'
const SUMMARY_ACK = '好的，我会基于这段总结继续。'

/** 原话保留最早的几条（通常是最初的目标），中间省略处插在它们之后 */
export const QUOTES_HEAD = 3

/** 压缩总结的完整文字：模型的理解部分，加上工作台原样保留的原话和操作清单 */
export const renderSummary = (summary: ContextSummary): string => {
  const parts = [summary.text]
  const quotes = summary.userQuotes ?? []
  if (quotes.length) {
    const lines = quotes.map((quote) => `- 「${quote}」`)
    if (summary.quotesOmitted) {
      lines.splice(Math.min(QUOTES_HEAD, lines.length), 0, `- （中间省略 ${summary.quotesOmitted} 条）`)
    }
    parts.push(`【用户原话（工作台原样保留）】\n${lines.join('\n')}`)
  }
  const operations = summary.operations ?? []
  if (operations.length) {
    const lines = operations.map((line) => `- ${line}`)
    if (summary.operationsOmitted) {
      lines.unshift(`- （更早的 ${summary.operationsOmitted} 条操作略）`)
    }
    parts.push(`【操作清单（工作台根据回执整理，需要细节可按路径重新读取）】\n${lines.join('\n')}`)
  }
  return parts.join('\n\n')
}

const summaryParams = (summary: ContextSummary): MessageParam[] => [
  {
    role: 'user',
    content: `${SUMMARY_HEADER}\n\n${renderSummary(summary)}`,
    ...(summary.outsideSources?.length ? { x_outside_sources: summary.outsideSources } : {}),
  },
  { role: 'assistant', content: [{ type: 'text', text: SUMMARY_ACK }] },
]

/**
 * 把会话转成请求的 messages：「提问 + 回复」成对的轮次，最后接上本轮提问。
 * 失败的轮次也进上下文，末尾带一行【工作台记录】说明原因。续写时末尾再带上本轮 assistant。
 */
export const toRequestMessages = (
  history: Message[],
  question: UserMessage,
  prefix?: AssistantMessage,
  thinking = prefix?.thinking ?? false,
  latestReminder?: string
): MessageParam[] => {
  const messages: MessageParam[] = []
  // 上下文压缩：沿路径找最后一个压缩点，它之前的轮次换成总结；压缩点本身就是本轮提问时，历史全部换掉
  let rounds = getContextRounds(history)
  if (question.contextSummary) {
    messages.push(...summaryParams(question.contextSummary))
    rounds = []
  } else {
    const anchor = rounds.findLastIndex(([user]) => user.contextSummary)
    const summary = anchor >= 0 ? rounds[anchor][0].contextSummary : undefined
    if (summary) {
      messages.push(...summaryParams(summary))
      rounds = rounds.slice(anchor)
    }
  }
  // 动态信息（日期等）挂在对应 user 消息的 x_reminder 上，由后端模型档案决定怎么用（见 docs/design/01-接入层重构.md）；
  // 核心不再产生 DeepSeek 私有的 latest_reminder 角色。
  const withReminder = (param: MessageParam, reminder: string | undefined): MessageParam =>
    reminder && param.role === 'user' ? { ...param, x_reminder: reminder } : param
  for (const [user, reply] of rounds) {
    // 历史提问没有文字、附件也都没有 serverId 时，提问为空，连同回答一起省略。
    if (!user.content && toFileBlocks(user.files).length === 0) {
      continue
    }
    messages.push(withReminder(toUserParam(user), reply.latestReminder), ...toReplyParams(reply))
  }
  messages.push(withReminder(toUserParam(question), latestReminder))
  if (prefix?.prefix) {
    const assistant = toAssistantParam(prefix, true, thinking)
    // 没有非空白正文或有效思考时直接重发原问题，避免服务端拒绝空 Prefill。
    if (
      assistant.content.some(
        (block) =>
          (block.type === 'text' && block.text.trim()) ||
          (block.type === 'thinking' && block.thinking.trim())
      )
    ) {
      messages.push(assistant)
    }
  }
  return messages
}

/** 思考用时（秒），至少 1 秒 */
export const getThinkingSeconds = (startedAt: number, endedAt: number) =>
  Math.max(1, Math.round((endedAt - startedAt) / 1000))
