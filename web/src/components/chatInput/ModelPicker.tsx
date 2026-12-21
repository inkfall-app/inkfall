import clsx from 'clsx'
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { useTranslate } from '../../i18n/index.js'
import { VIEWPORT_PADDING, useAnchoredPosition, useDismiss } from '../base/anchored.js'
import { showToast } from '../base/toastState.js'
import { openModelDialog, useModelDialog } from '../model/modelDialogState.js'
import { openSettings } from '../settings/settingsDialogState.js'
import { useChatStore } from '../../services/chat/store.js'
import { isTipHidden, SuggestDialog } from '../base/SuggestDialog.js'
import modalStyles from '../base/Modal.module.css'
import { saveLocalParams } from '../../services/setup.js'
import { activateProvider, fetchProviders, fetchRemoteModels, updateRemoteSettings, type RemoteProvider } from '../../services/remote.js'
import {
  fetchModels,
  fetchRoute,
  setRoute,
  startLlama,
  stopLlama,
  useWorkbench,
  type LlamaStatus,
  type ModelFile,
  type RouteInfo,
} from '../../services/workbench.js'
import chipStyles from './ChatInput.module.css'
import styles from './ModelPicker.module.css'

/** 文件名里去掉 .gguf 和量化后缀，只留给人看的名字 */
const CPU_MOE_TIP = 'cpu-moe-recommend'

export const shortModelName = (name: string): string =>
  (name.split(/[\\/]/).at(-1) ?? name)
    .replace(/\.gguf$/i, '')
    .replace(/[-_.](UD[-_])?(I?Q\d[\w]*|F16|BF16|F32)$/i, '')

const sizeText = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`

const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

type LocalContextMenu = {
  trigger: HTMLButtonElement
  file: ModelFile | null
  x: number
  y: number
}

/** 模型按钮左边的状态点；从别的状态变成就绪时闪一次光晕 */
const StatusDot = ({ state }: { state: 'idle' | 'loading' | 'ready' }) => {
  const previous = useRef(state)
  const [flash, setFlash] = useState(false)
  useEffect(() => {
    const was = previous.current
    previous.current = state
    if (state !== 'ready' || was === 'ready') {
      return
    }
    setFlash(true)
    const timer = window.setTimeout(() => setFlash(false), 1400)
    return () => window.clearTimeout(timer)
  }, [state])
  return <span className={clsx(styles.statusDot, flash && styles.statusFlash)} data-state={state} aria-hidden="true" />
}

const hasActiveModel = (status: LlamaStatus | null) =>
  status?.state === 'running' || status?.state === 'starting' || status?.state === 'external'

const hasStreamingReply = (state: ReturnType<typeof useChatStore.getState>) =>
  Object.keys(state.streaming).length > 0

/**
 * 输入框最左边的模型按钮：云端和本地模型放在一个列表里，点一下就切换。
 * 云端：切路由（必要时改模型名）；本地：已加载的直接用，没加载的先确认再加载（会卸载当前模型）。
 * 上下文长度、日志这些高级选项留在「模型设置」弹窗里。
 */
export const ModelPicker = () => {
  const t = useTranslate()
  const llama = useWorkbench((state) => state.status)
  const workbenchBusy = useWorkbench((state) => state.busy)
  const routeVersion = useWorkbench((state) => state.routeVersion)
  const streaming = useChatStore(hasStreamingReply)
  const dialogOpen = useModelDialog((state) => state.open)
  const [route, setRouteInfo] = useState<RouteInfo | null>(null)
  const [open, setOpen] = useState(false)
  const [local, setLocal] = useState<ModelFile[] | null>(null)
  const [cloud, setCloud] = useState<{ models: string[]; error?: string } | null>(null)
  const [providers, setProviders] = useState<RemoteProvider[]>([])
  const [confirming, setConfirming] = useState<string | null>(null)
  const [suggest, setSuggest] = useState<{ file: ModelFile; recommended: number; current: number } | null>(null)
  const [busy, setBusy] = useState(false)
  const [contextMenu, setContextMenu] = useState<LocalContextMenu | null>(null)
  const contextRef = useRef<HTMLDivElement>(null)
  const contextActionRef = useRef<HTMLButtonElement>(null)
  const contextHintId = useId()

  const { anchorRef, floatingRef, position } = useAnchoredPosition<HTMLSpanElement, HTMLDivElement>(
    open,
    { side: 'top', align: 'start', alignOffset: -4, offset: 6, maxHeight: 440 }
  )
  const close = useCallback(() => {
    if (contextRef.current?.contains(document.activeElement)) {
      anchorRef.current?.querySelector('button')?.focus({ preventScroll: true })
    }
    setOpen(false)
    setConfirming(null)
    setContextMenu(null)
  }, [anchorRef])
  const closeContextMenu = useCallback(() => {
    if (contextRef.current?.contains(document.activeElement)) {
      contextMenu?.trigger.focus({ preventScroll: true })
    }
    setContextMenu(null)
  }, [contextMenu])
  useDismiss(open, [anchorRef, floatingRef, contextRef], close)
  useDismiss(contextMenu !== null, [contextRef], closeContextMenu, { captureEscape: true })

  useEffect(() => {
    if (!contextMenu) {
      return
    }
    window.addEventListener('scroll', closeContextMenu, { capture: true, passive: true })
    window.addEventListener('resize', closeContextMenu)
    return () => {
      window.removeEventListener('scroll', closeContextMenu, true)
      window.removeEventListener('resize', closeContextMenu)
    }
  }, [contextMenu, closeContextMenu])

  const refreshRoute = useCallback(async () => {
    try {
      setRouteInfo(await fetchRoute())
    } catch {
      setRouteInfo(null)
    }
  }, [])

  // 启动时、切回窗口时、「模型设置」弹窗关上后都重新取一次路由（可能在别处换过）
  useEffect(() => {
    const onFocus = () => void refreshRoute()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refreshRoute])
  useEffect(() => {
    if (!dialogOpen) {
      void refreshRoute()
    }
  }, [dialogOpen, refreshRoute, routeVersion])

  // 打开时取一次：最新路由、本地模型、（配了云端时）云端模型
  useEffect(() => {
    if (!open) {
      return
    }
    let alive = true
    void (async () => {
      const info = await fetchRoute().catch(() => null)
      if (!alive) {
        return
      }
      setRouteInfo(info)
      fetchModels().then(
        (list) => alive && setLocal(list),
        () => alive && setLocal([])
      )
      fetchProviders().then(
        (list) => alive && setProviders(list.providers),
        () => alive && setProviders([])
      )
      if (info?.remote?.configured) {
        fetchRemoteModels().then(
          (list) => alive && setCloud(list),
          (cause: unknown) => alive && setCloud({ models: [], error: errorText(cause) })
        )
      }
    })()
    return () => {
      alive = false
    }
  }, [open])

  const runningPath = llama?.state === 'running' ? llama.params?.model ?? null : null
  const loadingPath = llama?.state === 'starting' ? llama.params?.model ?? null : null
  const remote = route?.remote
  const onRemote = route?.route === 'remote'
  const activeModel = hasActiveModel(llama)
  const contextFile = contextMenu?.file
  const unload = !contextFile || contextFile.path === runningPath || contextFile.path === loadingPath
  const contextLabel = unload
    ? t(contextFile ? 'modelPickerUnload' : 'modelPickerUnloadCurrent')
    : t(activeModel ? 'modelPickerSwitchTo' : 'modelPickerLoadThis')
  const contextHint = streaming
    ? t('modelPickerStreaming')
    : activeModel && !llama?.ownedByUs
      ? t('modelPickerExternalCannotUnload')
      : undefined
  const contextBusy = busy || workbenchBusy || llama?.state === 'stopping'
  const contextDisabled = contextBusy || Boolean(contextHint) || (unload && !activeModel)

  useLayoutEffect(() => {
    const menu = contextRef.current
    if (!contextMenu || !menu) {
      return
    }
    const padding = VIEWPORT_PADDING
    menu.style.left = Math.max(padding, Math.min(contextMenu.x, window.innerWidth - menu.offsetWidth - padding)) + 'px'
    menu.style.top = Math.max(padding, Math.min(contextMenu.y, window.innerHeight - menu.offsetHeight - padding)) + 'px'
  }, [contextMenu, contextLabel, contextHint])

  useLayoutEffect(() => {
    if (contextMenu) {
      contextActionRef.current?.focus({ preventScroll: true })
    }
  }, [contextMenu])

  let label: string
  let muted = false
  if (onRemote && remote) {
    label = remote.model
  } else if (loadingPath) {
    label = t('modelPickerLoading', { name: shortModelName(loadingPath) })
  } else if (runningPath) {
    label = shortModelName(runningPath)
  } else if (llama?.state === 'external') {
    label = t('modelPickerExternal')
  } else {
    label = t('modelPickerNone')
    muted = true
  }
  // 状态点：没加载是空心灰点，加载中琥珀色呼吸，就绪是绿点（刚就绪时闪一下光晕）
  const modelState: 'idle' | 'loading' | 'ready' = onRemote && remote
    ? 'ready'
    : loadingPath ? 'loading'
      : runningPath || llama?.state === 'external' ? 'ready' : 'idle'

  const run = async (work: () => Promise<unknown>) => {
    if (busy) {
      return
    }
    setBusy(true)
    try {
      await work()
      await refreshRoute()
      close()
    } catch (cause) {
      showToast(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  const chooseCloud = (model: string) =>
    void run(async () => {
      if (remote && model !== remote.model) {
        await updateRemoteSettings({ model })
      }
      await setRoute({ route: 'remote' })
    })

  const chooseLocal = (file: ModelFile) => {
    if (file.path === runningPath) {
      void run(() => setRoute({ route: 'direct' }))
      return
    }
    setConfirming(file.path)
  }

  // 加载前：估算建议的专家层数和现在的不同，先弹窗问（用户可勾「以后不再提示」）
  const requestLoad = (file: ModelFile) => {
    const recommended = file.cpuMoeRecommended
    const current = file.cpuMoeDefault ?? 40
    if (recommended !== null && recommended !== undefined && recommended !== current && !isTipHidden(CPU_MOE_TIP)) {
      setSuggest({ file, recommended, current })
      return
    }
    loadLocal(file)
  }

  const loadLocal = (file: ModelFile, cpuMoeOverride?: number) =>
    void run(async () => {
      const current = useWorkbench.getState().status
      const last = current?.params
      if (current && hasActiveModel(current)) {
        if (!current.ownedByUs) {
          throw new Error(t('modelPickerExternalCannotUnload'))
        }
        if (last?.model === file.path) {
          await setRoute({ route: 'direct' })
          return
        }
        await stopLlama()
      }
      await startLlama({
        model: file.path,
        ctx: last?.ctx ?? 65536,
        cpuMoe: cpuMoeOverride ?? file.cpuMoeDefault ?? last?.cpuMoe ?? 40,
        threads: 4,
      })
      await setRoute({ route: 'direct' })
    })

  const openContextMenu = (
    event: MouseEvent<HTMLButtonElement> | KeyboardEvent<HTMLButtonElement>,
    file: ModelFile | null,
  ) => {
    if ('key' in event && event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) {
      return
    }
    event.preventDefault()
    if (!file && !activeModel) {
      return
    }
    const trigger = event.currentTarget
    if ('key' in event) {
      const rect = trigger.getBoundingClientRect()
      setContextMenu({ trigger, file, x: rect.left, y: rect.bottom })
    } else {
      setContextMenu({ trigger, file, x: event.clientX, y: event.clientY })
    }
  }

  const selectContextAction = () => {
    if (contextDisabled || hasStreamingReply(useChatStore.getState())) {
      return
    }
    if (contextFile && !unload) {
      requestLoad(contextFile)
      return
    }
    const current = useWorkbench.getState().status
    if (current?.ownedByUs && hasActiveModel(current) && (!contextFile || current.params?.model === contextFile.path)) {
      void run(stopLlama)
    }
  }

  const cloudModels = cloud?.models ?? (remote?.model ? [remote.model] : [])
  const currentProvider = providers.find((item) => item.active)
  const otherProviders = providers.filter((item) => !item.active && item.configured)

  // 换到另一家外部接口：设为当前，再切到外部接口路由
  const chooseProvider = (id: string) =>
    void run(async () => {
      await activateProvider(id)
      await setRoute({ route: 'remote' })
    })

  return (
    <>
      <span ref={anchorRef} className={styles.anchor}>
        <button
          type="button"
          className={clsx(chipStyles.toggle, styles.chip, muted && chipStyles.toggleMuted, open && styles.chipOpen)}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={t('modelPickerLabel', { name: label })}
          onClick={() => setOpen((value) => !value)}
          onContextMenu={(event) => openContextMenu(event, null)}
          onKeyDown={(event) => openContextMenu(event, null)}
        >
          <StatusDot state={modelState} />
          <span className={clsx(chipStyles.toggleLabel, styles.chipLabel)}>{label}</span>
          <svg className={styles.caret} width={8} height={8} viewBox="0 0 8 8" aria-hidden>
            <path d="M1.5 5.2 4 2.8l2.5 2.4" fill="none" stroke="currentColor" strokeWidth={1.2} strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      </span>
      {open
        ? createPortal(
            <div
              ref={floatingRef}
              className={clsx(styles.panel, busy && styles.busy)}
              style={position ?? undefined}
              role="menu"
              aria-busy={busy}
              data-glass-surface="strong"
            >
              <div className={styles.groupHeader}>
                <span>{t('modelPickerCloud')}</span>
                {remote?.configured ? <span className={styles.groupMeta}>{currentProvider?.name ?? remote.host}</span> : null}
              </div>
              {remote?.configured ? (
                <>
                  {cloudModels.map((model) => {
                    const selected = onRemote && model === remote.model
                    return (
                      <button
                        key={model}
                        type="button"
                        role="menuitemradio"
                        aria-checked={selected}
                        className={clsx(styles.item, selected && styles.selected)}
                        onClick={() => chooseCloud(model)}
                      >
                        <span className={styles.dot} data-on={selected || undefined} />
                        <span className={styles.name}>{model}</span>
                      </button>
                    )
                  })}
                  {cloud?.error ? <div className={styles.note}>{cloud.error}</div> : null}
                </>
              ) : null}
              {otherProviders.length > 0 ? (
                <>
                  <div className={styles.subHeader}>{t('modelPickerOtherProviders')}</div>
                  {otherProviders.map((provider) => (
                    <button
                      key={provider.id}
                      type="button"
                      role="menuitem"
                      className={styles.item}
                      onClick={() => chooseProvider(provider.id)}
                    >
                      <span className={styles.dot} />
                      <span className={styles.name}>{provider.name}</span>
                      <span className={styles.meta}>{provider.model}</span>
                    </button>
                  ))}
                </>
              ) : null}
              {remote?.configured || otherProviders.length > 0 ? null : (
                <button
                  type="button"
                  role="menuitem"
                  className={clsx(styles.item, styles.link)}
                  onClick={() => {
                    close()
                    openSettings('remote')
                  }}
                >
                  {t('modelPickerSetupCloud')}
                </button>
              )}

              <div className={styles.groupHeader}>
                <span>{t('modelPickerLocal')}</span>
              </div>
              {local === null ? <div className={styles.note}>{t('modelPickerLoadingList')}</div> : null}
              {local?.length === 0 ? <div className={styles.note}>{t('modelPickerNoLocal')}</div> : null}
              {local?.map((file) => {
                const running = file.path === runningPath
                const loading = file.path === loadingPath
                const selected = running && !onRemote
                return (
                  <div key={file.path}>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      className={clsx(styles.item, styles.localItem, selected && styles.selected)}
                      onClick={() => {
                        if (!loading && !busy) {
                          chooseLocal(file)
                        }
                      }}
                      aria-disabled={loading || busy || undefined}
                      onContextMenu={(event) => openContextMenu(event, file)}
                      onKeyDown={(event) => openContextMenu(event, file)}
                    >
                      <span className={styles.dot} data-on={selected || undefined} />
                      <span className={styles.name} title={file.name}>
                        {shortModelName(file.name)}
                      </span>
                      <span className={styles.meta}>
                        {running
                          ? t('modelPickerRunning')
                          : loading
                            ? t('modelPickerStarting')
                            : sizeText(file.sizeBytes)}
                      </span>
                    </button>
                    {confirming === file.path ? (
                      <div className={styles.confirm}>
                        <span>{runningPath ? t('modelPickerConfirmSwap') : t('modelPickerConfirmLoad')}</span>
                        <span className={styles.confirmActions}>
                          <button type="button" className={styles.ghost} onClick={() => setConfirming(null)}>
                            {t('cancel')}
                          </button>
                          <button type="button" className={styles.primary} onClick={() => requestLoad(file)}>
                            {t('modelPickerLoad')}
                          </button>
                        </span>
                      </div>
                    ) : null}
                  </div>
                )
              })}

              <div className={styles.divider} />
              <button
                type="button"
                role="menuitem"
                className={clsx(styles.item, styles.link)}
                onClick={() => {
                  close()
                  openModelDialog()
                }}
              >
                {t('modelPickerMore')}
              </button>
            </div>,
            document.body
          )
        : null}
      {contextMenu
        ? createPortal(
            <div
              ref={contextRef}
              className={clsx(styles.panel, styles.contextMenu, contextBusy && styles.busy)}
              role="menu"
              aria-busy={contextBusy}
              data-glass-surface="strong"
            >
              <button
                ref={contextActionRef}
                type="button"
                className={styles.item}
                role="menuitem"
                aria-disabled={contextDisabled || undefined}
                aria-describedby={contextHint ? contextHintId : undefined}
                onClick={selectContextAction}
              >
                {contextLabel}
              </button>
              {contextHint ? <div id={contextHintId} className={styles.note} role="presentation">{contextHint}</div> : null}
            </div>,
            document.body
          )
        : null}
      {suggest ? (
        <SuggestDialog
          id={CPU_MOE_TIP}
          title={t('cpuMoeTipTitle')}
          confirmLabel={t('cpuMoeTipUse')}
          cancelLabel={t('cpuMoeTipKeep')}
          onConfirm={() => {
            const { file, recommended } = suggest
            setSuggest(null)
            // 记下来，下次加载这个模型直接用
            void saveLocalParams(file.path, recommended).catch(() => {})
            loadLocal(file, recommended)
          }}
          onCancel={() => {
            const { file } = suggest
            setSuggest(null)
            loadLocal(file)
          }}
          onDismiss={() => setSuggest(null)}
        >
          <div className={modalStyles.tipBody}>
            <p>{t('cpuMoeTipBody', { name: shortModelName(suggest.file.name), recommended: suggest.recommended, current: suggest.current })}</p>
            <p>{t(suggest.recommended < suggest.current ? 'cpuMoeTipFaster' : 'cpuMoeTipSafer')}</p>
          </div>
        </SuggestDialog>
      ) : null}
    </>
  )
}
