import type { TranslationMessage } from '../../i18n/index.js'
import type { ApiErrorKind } from '../api/client.js'
import type {
  ChatModel,
  MessageUsage,
  PluginHookText,
  ServerToolBlock,
  ToolResultBlock,
  ToolUseBlock,
  StopDetails,
  StopReason,
  TextCitation,
} from '../api/types.js'

/**
 * 消息附件。id 是本地标识（IndexedDB files 表的主键，原件按它存储，所有引用同一 id 的消息共用一份），
 * 导入的附件沿用导出产物里的文件 ID；本地没有原件的附件只展示文件名，不进入请求。
 * serverId 是 Files API 返回的 file_id，导入的数据或尚未上传成功的文件为 null，发送前补传。
 */
export type FileAttachment = {
  id: string
  serverId: string | null
  name: string
  size: number
  /** 附件类别；导入时沿用归档的 is_image，不由 MIME 识别结果决定。 */
  isImage: boolean
  /** 具体 MIME；导入时没有原件或无法识别的为空字符串，不影响图片身份。 */
  mimeType: string
}

/** 本地消息的分支关系；字段缺省时按线性消息列表处理。 */
type MessageBranch = {
  parentId?: string | null
  /** 当前选中的下一条消息；切换版本时保留每条分支原有的选择。 */
  selectedChildId?: string
}

/** 上下文压缩：挂在压缩后保留的第一条提问上，发请求时它之前的轮次换成这段总结 */
export type ContextSummary = {
  /** 模型写的理解部分（当前进度、下一步、待定、禁忌、结论） */
  text: string
  /** 被盖住轮次里用户的原话，工作台原样保留，不经模型 */
  userQuotes?: string[]
  /** 原话太多时中间省略了几条 */
  quotesOmitted?: number
  /** 工作台从工具回执整理的操作清单，不经模型 */
  operations?: string[]
  /** 操作太多时省略了最早的几条 */
  operationsOmitted?: number
  /** 被盖住的轮次读过的外部资料来源：请求里随总结带上，后端据此照样算「对话里有外部资料」 */
  outsideSources?: string[]
  /** 盖住了此前多少轮 */
  coveredRounds: number
  createdAt: number
  /** 生成总结的模型 */
  model: string | null
  /** 自动还是手动 */
  auto: boolean
}

export type UserMessage = MessageBranch & {
  id: string
  role: 'user'
  content: string
  files: FileAttachment[]
  createdAt: number
  contextSummary?: ContextSummary
}

/** 思考块：thinking_delta 累积，签名随 signature_delta 到达；历史轮次的思考服务端会丢弃，不回传 */
export type ThinkingPart = {
  type: 'thinking'
  thinking: string
  signature?: string
  /** content_block_start 的时间；没有事件时间的历史块缺省 */
  startedAt?: number
  /** content_block_stop（或回复结束）的时间 */
  endedAt?: number
  /** 仅有耗时、没有事件时间时保存秒数。 */
  elapsedSeconds?: number
}

/** 文本块：text_delta 累积，citations_delta 追加引用 */
export type TextPart = {
  type: 'text'
  text: string
  citations?: TextCitation[]
  /** 服务端提示文案，仅用于展示，不作为模型回答参与上下文或续写。 */
  isTemplate?: boolean
}

/**
 * 服务端工具调用与结果块按协议原样保存；历史请求只回传 read_link 调用与结果。
 * tool_use / tool_result 是工作台后端执行的工具调用，历史请求原样回传，让模型记得查到过什么。
 */
/** 回答进行中用户补充的话，后端在这个位置交给了模型（设计 2026-12-20-回答中发消息）。请求历史在这里切开 */
export type UserNoteBlock = { type: 'x_user_note'; id: string; text: string; createdAt: number }

export type ReplyBlock = ThinkingPart | TextPart | ServerToolBlock | ToolUseBlock | ToolResultBlock | UserNoteBlock

/**
 * pending：已发出请求，还没收到事件；streaming：正在接收；
 * done：收到 message_stop；stopped：用户停止或页面关闭；error：请求或流出错
 */
export type ReplyStatus = 'pending' | 'streaming' | 'done' | 'stopped' | 'error'

export type AssistantMessage = MessageBranch & {
  id: string
  role: 'assistant'
  createdAt: number
  /** 最近一次响应声明的模型。旧记录或尚未收到响应时可能为空。 */
  model: ChatModel | null
  /** 避免把旧版本写死的默认模型当作实测值。 */
  modelReported?: boolean
  /** 请求时是否开启深度思考 */
  thinking?: boolean
  /** 请求时是否声明 deepseek_web_search；关闭时仍声明 deepseek_read_url */
  search?: boolean
  /** 本轮请求的系统信息快照；各回答版本独立保存，续写沿用。历史消息中缺省的快照保持为空。 */
  latestReminder?: string
  /** 是否允许作为续写前缀；仍需满足回复状态与内容限制。 */
  prefix: boolean
  status: ReplyStatus
  /** 增量快照的本地时间。恢复后不自动重发请求。 */
  checkpointAt?: number
  recovered?: boolean
  /** 可识别的内容块按接收顺序排列；续写产生的块追加在已有块之后 */
  blocks: ReplyBlock[]
  /** 单独保存的纯文本小注，请求历史只使用 blocks。 */
  pluginAnnotations?: PluginHookText[]
  stopReason?: StopReason
  stopDetails?: StopDetails
  /** 最近一次请求的用量，续写后更新 */
  usage?: MessageUsage
  error?: {
    /** upload：发送前补传附件失败，请求没有发出 */
    kind: ApiErrorKind | 'upload'
    message: string
    status?: number
    localMessage?: TranslationMessage
    /** 仅 upload：重新上传是否可能成功（网络、限流、服务端繁忙）；过大、格式不支持为 false */
    retryable?: boolean
  }
}

export type Message = UserMessage | AssistantMessage

export type Session = {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  /** 包含所有分支的消息，按创建顺序存储。 */
  messages: Message[]
  /** undefined 表示线性消息列表；null 表示空会话。 */
  rootMessageId?: string | null
}

/** 会话列表元数据；消息只在打开会话时加载。 */
export type SessionSummary = Pick<Session, 'id' | 'title' | 'createdAt' | 'updatedAt'>

/** 显式提取字段，避免将完整会话的消息带进列表。 */
export const toSessionSummary = (session: SessionSummary): SessionSummary => ({
  id: session.id,
  title: session.title,
  createdAt: session.createdAt,
  updatedAt: session.updatedAt,
})
