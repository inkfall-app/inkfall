import { refreshTools } from '../../services/tools.js'
import clsx from 'clsx'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import {
  fetchLogs,
  fetchModels,
  fetchRoute,
  setRoute,
  startLlama,
  stopLlama,
  useWorkbench,
  useWorkbenchPolling,
  type LlamaParams,
  type LlamaState,
  type LogLine,
  type ModelFile,
  type RouteInfo,
} from '../../services/workbench.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { Select } from '../base/Select.js'
import { EmbedSection } from './EmbedSection.js'
import { VisionSection } from './VisionSection.js'
import { closeModelDialog, useModelDialog } from './modelDialogState.js'
import styles from './ModelDialog.module.css'

const stateLabels: Record<LlamaState, TranslationKey> = {
  stopped: 'modelStateStopped',
  starting: 'modelStateStarting',
  running: 'modelStateRunning',
  external: 'modelStateExternal',
  stopping: 'modelStateStopping',
  error: 'modelStateError',
}

const defaultParams: LlamaParams = {
  model: '',
  ctx: 65536,
  cpuMoe: 40,
  threads: 4,
}

const contextValues = [8, 16, 32, 64, 128].map((value) => value * 1024)
const cpuMoeValues = [24, 28, 32, 36, 40, 48]
const threadValues = [2, 4, 6, 8]

const numberOptions = (
  values: readonly number[],
  selected: number,
  format: (value: number) => string = String
) => {
  const options = values.includes(selected) ? [...values] : [...values, selected]
  return options
    .sort((a, b) => a - b)
    .map((value) => ({ value: String(value), label: format(value) }))
}

const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause)

const localTime = (value: string | null): string | null => {
  if (!value) {
    return null
  }
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? null
    : date.toLocaleTimeString(undefined, {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      })
}

export const ModelDialog = () => {
  const open = useModelDialog((state) => state.open)
  return open ? <ModelContent /> : null
}

const ModelContent = () => {
  const t = useTranslate()
  useWorkbenchPolling(3000)

  const status = useWorkbench((state) => state.status)
  const vram = useWorkbench((state) => state.vram)
  const error = useWorkbench((state) => state.error)
  const busy = useWorkbench((state) => state.busy)

  const [params, setParams] = useState<LlamaParams>(() => ({ ...defaultParams }))
  const [initialized, setInitialized] = useState(false)
  const [models, setModels] = useState<ModelFile[] | null>(null)
  const [modelsLoading, setModelsLoading] = useState(true)
  const [modelsError, setModelsError] = useState<string | null>(null)
  const [modelsAttempt, setModelsAttempt] = useState(0)

  const [routeInfo, setRouteInfo] = useState<RouteInfo | null>(null)
  const [routeBusy, setRouteBusy] = useState(true)
  const [routeError, setRouteError] = useState<string | null>(null)
  const routeLoadRequest = useRef<Promise<RouteInfo> | null>(null)
  const routeInFlight = useRef(true)
  const routeMounted = useRef(false)

  const [logsOpen, setLogsOpen] = useState(false)
  const [logs, setLogs] = useState<LogLine[]>([])
  const [logsLoaded, setLogsLoaded] = useState(false)
  const [logsError, setLogsError] = useState<string | null>(null)
  const lastSeq = useRef(0)
  const logsInFlight = useRef(false)
  const logsViewport = useRef<HTMLDivElement>(null)
  const followLogs = useRef(true)

  // 只用首次取得的状态初始化，之后的轮询不会覆盖用户选择。
  useEffect(() => {
    if (initialized || !status) {
      return
    }
    const initial = status.params
    setParams((current) => ({
      model: initial?.model || current.model || models?.[0]?.path || '',
      ctx: initial?.ctx ?? defaultParams.ctx,
      cpuMoe: initial?.cpuMoe ?? current.cpuMoe,
      threads: initial?.threads ?? defaultParams.threads,
    }))
    setInitialized(true)
  }, [initialized, status, models])

  useEffect(() => {
    let active = true

    const load = async () => {
      setModelsLoading(true)
      setModelsError(null)
      try {
        const files = await fetchModels()
        if (!active) {
          return
        }
        setModels(files)
        // 模型列表可能晚于状态返回，只在还没有模型时填第一项及其默认值。
        const first = files[0]
        if (first) {
          setParams((current) => current.model ? current : {
            ...current, model: first.path, cpuMoe: first.cpuMoeDefault ?? current.cpuMoe,
          })
        }
      } catch (cause: unknown) {
        if (active) {
          setModelsError(errorMessage(cause))
        }
      } finally {
        if (active) {
          setModelsLoading(false)
        }
      }
    }

    void load()
    return () => {
      active = false
    }
  }, [modelsAttempt])

  useEffect(() => {
    let active = true
    routeMounted.current = true

    const load = async () => {
      try {
        // 每次打开只读取一次；StrictMode 重放 effect 时复用同一个请求。
        const response = await (routeLoadRequest.current ??= fetchRoute())
        if (active) {
          setRouteInfo(response)
        }
      } catch (cause: unknown) {
        if (active) {
          setRouteError(errorMessage(cause))
        }
      } finally {
        if (active) {
          routeInFlight.current = false
          setRouteBusy(false)
        }
      }
    }

    void load()
    return () => {
      active = false
      routeMounted.current = false
    }
  }, [])

  useEffect(() => {
    if (!logsOpen) {
      return
    }
    let active = true

    const poll = async () => {
      if (!active || logsInFlight.current || document.visibilityState === 'hidden') {
        return
      }

      logsInFlight.current = true
      try {
        const response = await fetchLogs(lastSeq.current)
        if (!active) {
          return
        }

        const fresh = response.lines.filter((line) => line.seq > lastSeq.current)
        const last = fresh[fresh.length - 1]

        if (last) {
          const viewport = logsViewport.current
          if (viewport) {
            followLogs.current =
              viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= 24
          }
          lastSeq.current = last.seq
          setLogs((current) => [...current, ...fresh].slice(-300))
        }

        setLogsLoaded(true)
        setLogsError(null)
      } catch (cause: unknown) {
        if (active) {
          setLogsError(errorMessage(cause))
        }
      } finally {
        logsInFlight.current = false
      }
    }

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void poll()
      }
    }

    void poll()
    const timer = setInterval(() => {
      void poll()
    }, 3000)
    document.addEventListener('visibilitychange', onVisibilityChange)

    return () => {
      active = false
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [logsOpen])

  useLayoutEffect(() => {
    const viewport = logsViewport.current
    if (logsOpen && followLogs.current && viewport) {
      viewport.scrollTop = viewport.scrollHeight
    }
  }, [logs, logsOpen])

  const handleRouteChange = async (body: {
    route?: RouteInfo['route']
  }) => {
    if (routeInFlight.current || !routeMounted.current) {
      return
    }

    routeInFlight.current = true
    setRouteBusy(true)
    setRouteError(null)

    try {
      const response = await setRoute(body)
      // 换了路由，可用的工具也会变
      void refreshTools()
      if (routeMounted.current) {
        setRouteInfo(response)
      }
    } catch (cause: unknown) {
      if (routeMounted.current) {
        setRouteError(errorMessage(cause))
      }
    } finally {
      routeInFlight.current = false
      if (routeMounted.current) {
        setRouteBusy(false)
      }
    }
  }

  const state = status?.state
  const stateLabel = t(state ? stateLabels[state] : 'modelStateUnknown')
  const parametersLocked =
    busy ||
    !initialized ||
    !state ||
    state === 'running' ||
    state === 'starting' ||
    state === 'stopping' ||
    state === 'external'

  const modelOptions = (models ?? []).map((model) => ({
    value: model.path,
    label: `${model.name} (${(model.sizeBytes / 1024 ** 3).toFixed(1)} ${t('modelSizeUnitGB')})`,
  }))

  // 当前配置可能在扫描目录之外，仍显示并保留后端提供的路径。
  if (params.model && !modelOptions.some((option) => option.value === params.model)) {
    modelOptions.unshift({ value: params.model, label: params.model })
  }

  const vramAvailable =
    vram !== null &&
    Number.isFinite(vram.totalMiB) &&
    Number.isFinite(vram.usedMiB) &&
    vram.totalMiB > 0 &&
    vram.usedMiB >= 0

  const vramPercent = vramAvailable
    ? Math.min(100, Math.max(0, (vram.usedMiB / vram.totalMiB) * 100))
    : 0

  const vramText = vramAvailable
    ? `${(vram.usedMiB / 1024).toFixed(1)} / ${(vram.totalMiB / 1024).toFixed(1)} ${t('modelSizeUnitGB')}`
    : t('modelVramUnavailable')

  const startedTime = localTime(status?.startedAt ?? null)
  const canStart =
    (state === 'stopped' || state === 'error') &&
    initialized &&
    !modelsLoading &&
    models !== null &&
    params.model !== '' &&
    !busy

  const handleStart = async () => {
    if (!canStart) {
      return
    }
    try {
      await startLlama({ ...params })
    } catch {
      // 服务层已将操作错误写入共享 store。
    }
  }

  // 停止需二次确认：用和侧边栏「删除对话」同样的确认弹窗（项目 lint 禁用 window.confirm）
  const [confirmingStop, setConfirmingStop] = useState(false)

  const handleStop = () => {
    if (busy || state !== 'running' || !status?.ownedByUs) {
      return
    }
    setConfirmingStop(true)
  }

  const confirmStop = async () => {
    setConfirmingStop(false)
    try {
      await stopLlama()
    } catch {
      // 服务层已将操作错误写入共享 store。
    }
  }

  return (
    <>
      {confirmingStop && (
        <Modal
          title={t('modelStop')}
          onClose={() => setConfirmingStop(false)}
          footer={
            <>
              <Button variant="outlined" onClick={() => setConfirmingStop(false)}>
                {t('cancel')}
              </Button>
              <Button variant="danger" onClick={() => void confirmStop()}>
                {t('modelStop')}
              </Button>
            </>
          }
        >
          {t('modelStopConfirm')}
        </Modal>
      )}
      <Modal
        title={t('modelDialogTitle')}
        closable
        className={styles.dialog}
        mainClassName={styles.main}
        onClose={closeModelDialog}
      >
        <section className={styles.statusSection} aria-label={t('modelStatus')}>
          <div className={styles.state} role="status">
            <span className={styles.statusDot} data-state={state} aria-hidden="true" />
            <span>{stateLabel}</span>
          </div>

          {state === 'error' && status?.lastError ? (
            <p className={styles.error}>{status.lastError}</p>
          ) : null}

          <div className={styles.vram}>
            <div className={styles.vramHeading}>
              <span>{t('modelVram')}</span>
              <span>{vramText}</span>
            </div>
            {vramAvailable ? (
              <div
                className={styles.progress}
                role="progressbar"
                aria-label={t('modelVram')}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={vramPercent}
                aria-valuetext={vramText}
              >
                <div className={styles.progressFill} style={{ width: `${vramPercent}%` }} />
              </div>
            ) : null}
          </div>

          {state === 'running' && status?.ownedByUs ? (
            <dl className={styles.processInfo}>
              <div>
                <dt>{t('modelPid')}</dt>
                <dd>{status.pid ?? t('modelValueUnavailable')}</dd>
              </div>
              <div>
                <dt>{t('modelStartedAt')}</dt>
                <dd>{startedTime ?? t('modelValueUnavailable')}</dd>
              </div>
            </dl>
          ) : null}

          {state === 'external' ? (
            <p className={styles.hint}>{t('modelExternalDescription')}</p>
          ) : null}
        </section>

        <fieldset className={styles.parameters} disabled={parametersLocked}>
          <legend className={styles.legend}>{t('modelParameters')}</legend>

          <div className={styles.field}>
            <div className={styles.fieldLabel}>{t('modelFile')}</div>
            <Select
              className={styles.select}
              value={params.model}
              options={modelOptions}
              ariaLabel={t('modelFile')}
              placeholder={t(modelsLoading ? 'modelModelsLoading' : 'modelChooseFile')}
              disabled={parametersLocked || modelsLoading || modelOptions.length === 0}
              onChange={(model) => {
                const cpuMoe = models?.find((file) => file.path === model)?.cpuMoeDefault
                setParams((current) => ({ ...current, model, cpuMoe: cpuMoe ?? current.cpuMoe }))
              }}
            />
          </div>

          <div className={styles.field}>
            <div className={styles.fieldLabel}>{t('modelContext')}</div>
            <Select
              className={styles.select}
              value={String(params.ctx)}
              options={numberOptions(contextValues, params.ctx, (value) => `${value / 1024}K`)}
              ariaLabel={t('modelContext')}
              disabled={parametersLocked}
              onChange={(value) => setParams((current) => ({ ...current, ctx: Number(value) }))}
            />
          </div>

          <div className={styles.field}>
            <div className={styles.fieldLabel}>{t('modelCpuMoe')}</div>
            <Select
              className={styles.select}
              value={String(params.cpuMoe)}
              options={numberOptions(cpuMoeValues, params.cpuMoe)}
              ariaLabel={t('modelCpuMoe')}
              disabled={parametersLocked}
              onChange={(value) => setParams((current) => ({ ...current, cpuMoe: Number(value) }))}
            />
            <p className={styles.hint}>{t('modelCpuMoeHint')}</p>
          </div>

          <div className={styles.field}>
            <div className={styles.fieldLabel}>{t('modelThreads')}</div>
            <Select
              className={styles.select}
              value={String(params.threads)}
              options={numberOptions(threadValues, params.threads)}
              ariaLabel={t('modelThreads')}
              disabled={parametersLocked}
              onChange={(value) => setParams((current) => ({ ...current, threads: Number(value) }))}
            />
            <p className={styles.hint}>{t('modelThreadsHint')}</p>
          </div>
        </fieldset>

        {modelsError !== null ? (
          <div className={styles.loadError}>
            <p className={styles.error} role="alert">
              {t('modelModelsLoadFailed')}: {modelsError}
            </p>
            <Button
              variant="outlined"
              size="s"
              disabled={modelsLoading}
              onClick={() => setModelsAttempt((value) => value + 1)}
            >
              {t('modelRetry')}
            </Button>
          </div>
        ) : models !== null && models.length === 0 ? (
          <p className={styles.hint}>{t('modelModelsEmpty')}</p>
        ) : null}

        <fieldset className={styles.routeSection} disabled={routeBusy} aria-busy={routeBusy}>
          <legend className={styles.legend}>{t('modelRouteTitle')}</legend>

          <div className={styles.routeChoices} role="group" aria-label={t('modelRouteTitle')}>
            <Button
              className={styles.routeButton}
              size="s"
              variant={routeInfo?.route === 'direct' ? 'primary' : 'outlined'}
              aria-pressed={routeInfo?.route === 'direct'}
              onClick={() => void handleRouteChange({ route: 'direct' })}
            >
              {t('modelRouteDirect')}
            </Button>
            {routeInfo?.remote?.configured ? (
              <Button
                className={styles.routeButton}
                size="s"
                variant={routeInfo.route === 'remote' ? 'primary' : 'outlined'}
                aria-pressed={routeInfo.route === 'remote'}
                onClick={() => void handleRouteChange({ route: 'remote' })}
              >
                {t('modelRouteRemote')}
              </Button>
            ) : null}
          </div>


          {routeInfo !== null ? (
            <p className={styles.hint}>
              {routeInfo.route === 'remote'
                ? t('modelRouteRemoteHint', {
                    host: routeInfo.remote?.host ?? '',
                    model: routeInfo.remote?.model ?? '',
                  })
                : t('modelRouteDirectHint')}
            </p>
          ) : routeBusy ? (
            <p className={styles.hint}>{t('modelRouteLoading')}</p>
          ) : null}


          {routeError !== null ? (
            <p className={styles.error} role="alert">
              {t('modelRouteRequestFailed')}: {routeError}
            </p>
          ) : null}
        </fieldset>

        <div className={styles.operations} aria-busy={busy}>
          <div className={styles.actions}>
            {state === 'stopped' || state === 'error' ? (
              <Button disabled={!canStart} onClick={() => void handleStart()}>
                {t(busy ? 'modelStarting' : 'modelStart')}
              </Button>
            ) : state === 'running' && status?.ownedByUs ? (
              <Button variant="dangerOutlined" disabled={busy} onClick={() => void handleStop()}>
                {t(busy ? 'modelStopping' : 'modelStop')}
              </Button>
            ) : state === 'starting' || state === 'stopping' ? (
              <Button disabled>
                {t(state === 'starting' ? 'modelStarting' : 'modelStopping')}
              </Button>
            ) : null}
          </div>

          {error !== null ? (
            <p className={styles.error} role="alert">
              {error}
            </p>
          ) : null}
        </div>

        <EmbedSection />

        <VisionSection />

        <details
          className={styles.logs}
          open={logsOpen}
          onToggle={(event) => setLogsOpen(event.currentTarget.open)}
        >
          <summary className={styles.logsSummary}>{t('modelLogs')}</summary>
          <div
            ref={logsViewport}
            className={styles.logsViewport}
            role="region"
            aria-label={t('modelLogs')}
            tabIndex={0}
            onScroll={(event) => {
              if (logsOpen) {
                const viewport = event.currentTarget
                followLogs.current =
                  viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= 24
              }
            }}
          >
            {logs.length > 0 ? (
              logs.map((line) => (
                <div
                  key={line.seq}
                  className={clsx(styles.logLine, line.stream === 'err' && styles.logStderr)}
                >
                  {line.text}
                </div>
              ))
            ) : logsError === null ? (
              <div className={styles.logPlaceholder}>
                {t(logsLoaded ? 'modelLogsEmpty' : 'modelLogsLoading')}
              </div>
            ) : null}
          </div>
          {logsError !== null ? (
            <p className={styles.error} role="alert">
              {t('modelLogsLoadFailed')}: {logsError}
            </p>
          ) : null}
        </details>
      </Modal>
    </>
  )
}
