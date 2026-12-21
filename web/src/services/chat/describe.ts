import { isTranslationKey, translate } from '../../i18n/index.js'
import { classifyStatus } from '../api/errors.js'
import type { AssistantMessage } from './types.js'

export type Notice = {
  text: string
  /** response：模板答复用正文样式；muted：灰字说明（拒答）；其余是红色错误提示。 */
  presentation?: 'response' | 'muted'
  /** 提示旁边能直接点的操作 */
  action?: 'remote' | 'local' | 'retry'
  /** 原始报错：默认收起，展开可复制 */
  detail?: string
  /** 余额或额度用完：界面按当前服务商给「去充值」链接 */
  topUp?: true
}

/** 有的服务商额度用完不回 402，而是把原因写在正文里（OpenAI 429 insufficient_quota、Kimi exceeded_current_quota_error） */
const QUOTA_USED_UP = /insufficient[ _](?:quota|balance)|exceeded_current_quota|余额不足/i

/** 只有 HTTP 状态说明、没有具体原因时的报错文案（响应体为空时客户端用 statusText 兜底） */
const BARE_STATUS_TEXTS = new Set([
  'internal server error',
  'not implemented',
  'bad gateway',
  'service unavailable',
  'gateway timeout',
])

/** 拒答以前用的固定说法（像模型在说话）；导入的旧归档里还存着，显示时换成现在的说法 */
const LEGACY_REFUSALS = new Set([
  '你好，这个问题我暂时无法回答，让我们换个话题再聊聊吧。',
  "Sorry, that's beyond my current scope. Let's talk about something else.",
])

/** 服务端给的原因（如「模型服务未就绪」）。空的、只是状态说明、或者是一整页 HTML 时返回 null。 */
const getServerReason = (message: string | undefined): string | null => {
  const text = message?.trim()
  if (!text || text.length > 2000 || text.includes('<')) {
    return null
  }
  return BARE_STATUS_TEXTS.has(text.toLowerCase()) ? null : text
}

/**
 * 把后端原话归成几类常见情况，换成一句人话。原话由调用方放进 detail。
 * 后端措辞见 server/pipeline.mjs（模型服务未就绪）和 server/remote.mjs（连不上…／…返回 502）。
 */
const classifyReason = (reason: string): Omit<Notice, 'detail'> => {
  // 本地路由给上游起的名字是「模型服务」；连不上和没加载完后端分不出来，合成一句
  if (/^模型服务未就绪|^连不上模型服务/.test(reason)) {
    return { text: translate('replyLocalNotReady'), action: 'local' }
  }
  if (/^连不上.+：/.test(reason)) {
    return { text: translate('replyRemoteUnreachable'), action: 'remote' }
  }
  if (/无效的(流式数据|SSE)/.test(reason)) {
    return { text: translate('replyBrokenStream'), action: 'retry' }
  }
  const status = /返回 (\d{3})/.exec(reason)?.[1]
  if (status) {
    return { text: translate('replyUpstreamStatus', { status }), action: 'retry' }
  }
  return { text: translate('replyFailedGeneric'), action: 'retry' }
}

const withDetail = (notice: Omit<Notice, 'detail'>, raw: string | undefined): Notice => {
  const detail = raw?.trim()
  return detail && detail !== notice.text ? { ...notice, detail } : notice
}

const getTemplateText = (reply: AssistantMessage) =>
  reply.blocks
    .map((block) => (block.type === 'text' && block.isTemplate ? block.text : ''))
    .join('')

/** 回复出错或未正常结束时展示的提示 */
export const describeReply = (reply: AssistantMessage): Notice | null => {
  if (reply.status === 'error' && reply.error) {
    const { kind, status, localMessage } = reply.error
    // 导入的历史可能来自不同版本；不识别的文案沿用保存时的原文。
    const message =
      localMessage && isTranslationKey(localMessage.key)
        ? translate(localMessage.key, localMessage.params)
        : reply.error.message
    // 历史补传错误刷新后仍需说明原因，恢复沿用附件卡片或重新生成。
    if (kind === 'upload') {
      return { text: message || translate('uploadFileStatusFailed') }
    }
    if (kind === 'interrupted') {
      return { text: translate('replyInterrupted') }
    }
    if (kind === 'network') {
      return withDetail({ text: translate('commonNetworkErrorToast'), action: 'retry' }, message)
    }
    if (classifyStatus(status) === 'insufficientBalance' || (status !== 401 && QUOTA_USED_UP.test(message ?? ''))) {
      return withDetail({ text: translate('replyInsufficientBalance'), action: 'remote', topUp: true }, message)
    }
    switch (classifyStatus(status)) {
      case 'unauthorized':
        return withDetail({ text: translate('replyInvalidApiKey'), action: 'remote' }, message)
      case 'rateLimited':
        return withDetail({ text: translate('replyRateLimited'), action: 'retry' }, message)
      default: {
        const reason = getServerReason(message)
        if (!reason) {
          return classifyStatus(status) === 'serverBusy'
            ? { text: translate('completionServerBusyToast'), action: 'retry' }
            : message ? withDetail({ text: translate('replyFailedGeneric'), action: 'retry' }, message) : null
        }
        return withDetail(classifyReason(reason), message)
      }
    }
  }
  const template = getTemplateText(reply)
  // 归档不带结构化错误，错误文案保存在模板中，仍按错误提示展示。
  if (reply.status === 'error' && template) {
    return { text: template }
  }
  if (reply.stopReason === 'refusal') {
    // 拒答不是模型自己说的话，用灰字如实说明；导入的旧模板换成现在的说法。
    const text = template && !LEGACY_REFUSALS.has(template.trim()) ? template : translate('replyRefused')
    return { text, presentation: 'muted' }
  }
  if (template) {
    return { text: template, presentation: 'response' }
  }
  return null
}
