import clsx from 'clsx'
import { useEffect, useMemo } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { compactSession, useChatStore } from '../../services/chat/store.js'
import { setAutoCompact, useSettings } from '../../services/settings.js'
import { Menu } from '../base/Menu.js'
import { lastFinishedReply, MANUAL_MIN_RATIO, measuredContext } from '../../services/chat/compaction.js'
import type { Session } from '../../services/chat/types.js'
import { refreshCurrentProfile, useWorkbench } from '../../services/workbench.js'
import styles from './StatusBar.module.css'

/** 本机服务给的上下文不到这么多时提醒：带上工具说明后，几轮就满了 */
const SMALL_CONTEXT = 16384

/** 128K 这类上限按 1024 进位，和启动参数里的写法一致 */
const formatTokens = (tokens: number) => {
  if (tokens < 1024) {
    return String(tokens)
  }
  const k = tokens / 1024
  // 先按要显示的精度取整再决定写法：9.97K 写成 10K，不写成 10.0K
  const tenths = Math.round(k * 10) / 10
  return tenths < 10 ? `${tenths.toFixed(1)}K` : `${Math.round(k)}K`
}


/**
 * 输入框下方的状态栏：上下文占用（最后一轮请求的提示 + 输出）和上一条回复的输出速度。
 * 后端工具循环在 usage 里附带 context_tokens、output_tokens_per_second；没有时上下文按用量合计估算，速度不显示。
 */
export const StatusBar = ({ session, streaming, fallback }: {
  session: Session
  streaming: boolean
  fallback: string
}) => {
  const t = useTranslate()
  const saved = useChatStore((state) => state.lastCheckpoint[session.id])
  const savedAt = useMemo(() => saved ? new Date(saved).toLocaleTimeString([], { hour12: false }) : '', [saved])
  const limit = useWorkbench((state) => state.profile?.capabilities.contextLength ?? null)
  const small = useWorkbench((state) => state.profile?.serviceContext === true && state.profile.capabilities.contextLength < SMALL_CONTEXT)
  // 本机服务收到第一条消息才加载模型，回复结束后再核对一次实际长度
  useEffect(() => {
    if (!streaming) { void refreshCurrentProfile() }
  }, [streaming])
  const reply = useMemo(() => lastFinishedReply(session), [session])
  const serviceContext = useWorkbench((state) => state.profile?.serviceContext)
  const context = useMemo(() => measuredContext(session, serviceContext), [session, serviceContext])
  const speed = reply?.usage?.output_tokens_per_second
  const percent = context !== null && limit ? Math.min(100, Math.round((context / limit) * 100)) : null
  const compacting = useChatStore((state) => state.compacting[session.id] === true)
  const autoCompact = useSettings((state) => state.autoCompact)
  // 占用太少时没东西可压；生成中不压
  const canCompact = !streaming && percent !== null && percent >= MANUAL_MIN_RATIO * 100
  const menu = [
    ...(canCompact
      ? [{ key: 'compact', label: t('compactNow'), icon: null, onSelect: () => void compactSession(session.id) }]
      : []),
    {
      key: 'auto',
      label: t(autoCompact ? 'autoCompactOn' : 'autoCompactOff'),
      icon: null,
      onSelect: () => setAutoCompact(!autoCompact),
    },
  ]

  if (context === null && !streaming && !small) {
    return <div className={styles.fallback}>{fallback}</div>
  }

  return (
    <div className={styles.bar} role="status" aria-live="off">
      {compacting ? (
        <span className={styles.item}>{t('compacting')}</span>
      ) : context !== null ? (
        <Menu options={menu}>
          {({ toggle }) => (
        <button type="button" className={clsx(styles.item, styles.contextButton)} title={t('statusContextTitle')} onClick={toggle}>
          <span className={styles.label}>{t('statusContext')}</span>
          <span className={styles.value}>
            {formatTokens(context)}
            {limit ? ` / ${formatTokens(limit)}` : ''}
          </span>
          {percent !== null ? (
            <>
              <span className={styles.meter} aria-hidden>
                <span
                  className={clsx(styles.fill, percent >= 80 && styles.warn)}
                  style={{ width: `${Math.max(2, percent)}%` }}
                />
              </span>
              <span className={clsx(styles.value, percent >= 80 && styles.warnText)}>{percent}%</span>
            </>
          ) : null}
        </button>
          )}
        </Menu>
      ) : null}
      {small && limit !== null ? (
        <span className={clsx(styles.item, styles.warnText)} title={t('statusSmallContextTitle', { size: formatTokens(limit) })}>
          {t('statusSmallContext')}
        </span>
      ) : null}
      {streaming ? (
        <span className={styles.item}>
          {t('statusGenerating')}
          {savedAt && <span className={styles.value}>{t('statusSaved', { time: savedAt })}</span>}
        </span>
      ) : speed !== undefined ? (
        <span className={styles.item} title={t('statusSpeedTitle')}>
          <span className={styles.label}>{t('statusSpeedLabel')}</span>
          <span className={styles.value}>{t('statusSpeed', { speed: speed.toFixed(1) })}</span>
        </span>
      ) : null}
    </div>
  )
}
