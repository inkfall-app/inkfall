import clsx from 'clsx'
import { useEffect, useRef, useState } from 'react'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import {
  benchLocalModel,
  fetchLocalOverview,
  fetchLocalSettings,
  fitLocalModel,
  saveLocalParams,
  updateLocalSettings,
  type FitVerdict,
  type LocalModelInfo,
  type LocalOverview,
} from '../../services/setup.js'
import { shortModelName } from '../chatInput/ModelPicker.js'
import { isTipHidden, SuggestDialog } from '../base/SuggestDialog.js'
import modalStyles from '../base/Modal.module.css'
import { LocalSetting } from './LocalSetting.js'
import styles from './SettingsPage.module.css'

const PAGE = 6
const ENGINE_TIP = 'engine-newer'

const verdicts = {
  full: { label: 'localFitFull', tone: 'ok' },
  moe: { label: 'localFitMoe', tone: 'ok' },
  partial: { label: 'localFitPartial', tone: 'warn' },
  no: { label: 'localFitNo', tone: 'bad' },
  unsupported: { label: 'localFitUnsupported', tone: 'bad', hint: 'localFitUnsupportedHint' },
  external: { label: 'localFitExternal', tone: undefined, hint: 'localFitExternalHint' },
} satisfies Record<FitVerdict, { label: TranslationKey; tone: string | undefined; hint?: TranslationKey }>

const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`

/** 设置 → 本地模型：引擎和显卡状态、每个模型能不能跑、跑得怎么样 */
export const LocalModelsSetting = ({ onRerunSetup }: { onRerunSetup: () => void }) => {
  const t = useTranslate()
  const [data, setData] = useState<LocalOverview | null>(null)
  const [loadError, setLoadError] = useState('')
  const [fitting, setFitting] = useState<string | null>(null)
  // 估算没出结果的模型（工具报错、文件不是完整模型等）
  const [fitFailed, setFitFailed] = useState<ReadonlySet<string>>(new Set())
  const [benching, setBenching] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [showAll, setShowAll] = useState(false)
  const [editPaths, setEditPaths] = useState(false)
  const alive = useRef(true)
  const [engineTip, setEngineTip] = useState(false)
  const [status, setStatus] = useState('')
  const [round, setRound] = useState(0)
  // 手动「重新估算」：这一轮不跳过已有结果
  const forceAll = useRef(false)

  const load = () =>
    fetchLocalOverview().then(
      (next) => {
        if (alive.current) {
          setData(next)
        }
        return next
      },
      (failure: unknown) => {
        if (alive.current) {
          setLoadError(failure instanceof Error ? failure.message : String(failure))
        }
        return null
      },
    )

  useEffect(() => {
    alive.current = true
    // 换引擎会开新一轮；旧的一轮看到 cancelled 就停
    let cancelled = false
    void (async () => {
      const first = await load()
      if (cancelled) {
        return
      }
      if (round === 0 && first?.engineVersion.newer && !isTipHidden(ENGINE_TIP)) {
        setEngineTip(true)
      }
      if (!first?.tools.fit) {
        return
      }
      // 还没估算过的模型一个一个估（本机重活串行，后端也会排队）
      let fitted = false
      for (const model of first.models) {
        if (cancelled) {
          return
        }
        if (model.fit && !forceAll.current) {
          continue
        }
        setFitting(model.path)
        const out = await fitLocalModel(model.path).catch(() => null)
        if (cancelled) {
          return
        }
        if (out?.ok) {
          fitted = true
          setData((current) => current && {
            ...current,
            models: current.models.map((item) => (item.path === model.path ? { ...item, fit: out.result } : item)),
          })
        } else {
          setFitFailed((current) => new Set(current).add(model.path))
        }
      }
      setFitting(null)
      forceAll.current = false
      // 估完再取一次：推荐参数是后端按估算算的
      if (fitted) {
        void load()
      }
    })()
    return () => {
      cancelled = true
      alive.current = false
    }
    // 打开页面、换引擎后各跑一轮
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [round])

  if (!data) {
    return loadError
      ? <p className={styles.error} role="alert">{loadError}</p>
      : <p className={styles.status} role="status">{t('toolsLoading')}</p>
  }

  const bench = async (model: LocalModelInfo) => {
    setBenching(model.path)
    setError('')
    try {
      const out = await benchLocalModel(model.path)
      if (!out.ok) {
        setError(t('localBenchFailed'))
        return
      }
      setData((current) => current && {
        ...current,
        models: current.models.map((item) => (item.path === model.path ? { ...item, perf: out.result } : item)),
      })
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBenching(null)
    }
  }

  const switchEngine = async () => {
    const newer = data.engineVersion.newer
    setEngineTip(false)
    if (!newer) {
      return
    }
    try {
      const paths = await fetchLocalSettings()
      await updateLocalSettings({ llamaExe: newer.path, modelsDir: paths.modelsDir })
      setStatus(t('localEngineSwitched'))
      setFitFailed(new Set())
      setRound((value) => value + 1)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    }
  }

  const applyRecommended = async (model: LocalModelInfo) => {
    if (model.cpuMoeRecommended === null) {
      return
    }
    try {
      await saveLocalParams(model.path, model.cpuMoeRecommended)
      setData((current) => current && {
        ...current,
        models: current.models.map((item) => (item.path === model.path ? { ...item, cpuMoe: model.cpuMoeRecommended ?? item.cpuMoe } : item)),
      })
      setStatus(t('localParamsSaved'))
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    }
  }

  const speed = (model: LocalModelInfo) => {
    const live = model.perf?.live
    const measured = model.perf?.bench
    if (live?.genTps) {
      return t('localSpeedLive', { gen: live.genTps })
    }
    if (measured?.genTps) {
      return t('localSpeedBench', { gen: measured.genTps, prompt: measured.promptTps ?? '—' })
    }
    return ''
  }

  const models = showAll ? data.models : data.models.slice(0, PAGE)
  const anyRunning = data.running !== null

  return (
    <div className={styles.page}>
      <h3 className={styles.groupTitle}>{t('localStatusTitle')}</h3>
      <div className={styles.group}>
        <div className={styles.row}>
          <span className={styles.dot} data-tone={data.tools.fit ? 'ok' : data.engine ? 'warn' : 'bad'} aria-hidden="true" />
          <span className={styles.main}>
            <span className={styles.title}>
              {data.engine ? (data.tools.fit ? t('localEngineReady') : t('localEngineOld')) : t('localEngineMissing')}
            </span>
            <span className={clsx(styles.sub, styles.mono)} title={data.engine}>{data.engine || '—'}</span>
          </span>
          <button type="button" className={styles.link} aria-expanded={editPaths} onClick={() => setEditPaths(!editPaths)}>
            {t('localChangePaths')}
          </button>
        </div>
        {editPaths ? (
          <div className={styles.detail}>
            <LocalSetting onSaved={() => void load()} />
          </div>
        ) : null}
        <div className={styles.row}>
          <span className={styles.dot} data-tone={data.gpu ? 'ok' : 'warn'} aria-hidden="true" />
          <span className={styles.main}>
            <span className={styles.title}>
              {data.gpu
                ? t('localGpu', { name: data.gpu.name, vram: (data.gpu.totalMiB / 1024).toFixed(0) })
                : t('localGpuUnknown')}
            </span>
            <span className={styles.sub}>
              {t('localGpuHint', { ram: Math.round(data.ramMiB / 1024), ctx: Math.round(data.ctx / 1024) })}
            </span>
          </span>
        </div>
      </div>

      <h3 className={styles.groupTitle}>
        {t('localModelsTitle', { count: data.models.length })}
        <span className={styles.groupMeta}>
          {fitting ? t('localFitting') : data.tools.fit && data.models.length ? (
            <button
              type="button"
              className={styles.link}
              title={t('localRefitHint')}
              onClick={() => {
                forceAll.current = true
                setFitFailed(new Set())
                setRound((value) => value + 1)
              }}
            >
              {t('localRefit')}
            </button>
          ) : ''}
        </span>
      </h3>
      <div className={styles.group}>
        {data.models.length === 0 ? <p className={styles.empty}>{t('modelPickerNoLocal')}</p> : null}
        {models.map((model) => {
          const fit = model.fit
          const verdict = fit ? verdicts[fit.verdict] : null
          const running = model.path === data.running
          const notes = [
            gb(model.sizeBytes),
            fit?.ctxShrunk ? t('localFitCtxShrunk', { ctx: Math.round(fit.ctx / 1024) }) : '',
            speed(model),
          ].filter(Boolean)
          const recommend = model.cpuMoeRecommended !== null && model.cpuMoeRecommended !== model.cpuMoe
            ? model.cpuMoeRecommended
            : null
          return (
            <div key={model.path} className={styles.row}>
              <span className={styles.main}>
                <span className={styles.title}>
                  <span title={model.name}>{shortModelName(model.name)}</span>
                  {running ? <span className={styles.tag} data-tone="on">{t('localRunning')}</span> : null}
                </span>
                <span className={styles.sub}>{notes.join(' · ')}</span>
                {recommend !== null ? (
                  <span className={styles.sub}>
                    {t('localRecommended', { n: recommend, current: model.cpuMoe })}
                    {' · '}
                    <button type="button" className={styles.link} onClick={() => void applyRecommended(model)}>
                      {t('localUseRecommended')}
                    </button>
                  </span>
                ) : null}
              </span>
              {verdict ? (
                <span
                  className={styles.tag}
                  data-tone={verdict.tone}
                  title={fit?.busy ? t('localFitBusyHint') : 'hint' in verdict ? t(verdict.hint) : undefined}
                >
                  {t(verdict.label)}{fit?.busy ? ' *' : ''}
                </span>
              ) : (
                <span className={styles.tag} title={fitFailed.has(model.path) ? t('localFitFailedHint') : undefined}>
                  {fitting === model.path
                    ? t('localFittingOne')
                    : fitFailed.has(model.path) ? t('localFitFailed') : t('localFitPending')}
                </span>
              )}
              {data.tools.bench && fit && (fit.verdict === 'full' || fit.verdict === 'moe' || fit.verdict === 'partial') ? (
                <button
                  type="button"
                  className={styles.link}
                  disabled={benching !== null || anyRunning}
                  title={anyRunning ? t('localBenchBusy') : t('localBenchHint')}
                  onClick={() => void bench(model)}
                >
                  {benching === model.path ? t('localBenching') : t('localBench')}
                </button>
              ) : null}
            </div>
          )
        })}
        {data.models.length > PAGE ? (
          <button type="button" className={styles.more} onClick={() => setShowAll(!showAll)}>
            {showAll ? t('localShowLess') : t('localShowMore', { count: data.models.length - PAGE })}
          </button>
        ) : null}
      </div>
      <p className={clsx(styles.subWrap, styles.footNote)}>{t('localFitNote')}</p>
      {status ? <p className={styles.status} role="status">{status}</p> : null}
      {error ? <p className={styles.error} role="alert">{error}</p> : null}
      {engineTip && data.engineVersion.newer ? (
        <SuggestDialog
          id={ENGINE_TIP}
          title={t('engineTipTitle')}
          confirmLabel={t('engineTipUse')}
          cancelLabel={t('engineTipKeep')}
          onConfirm={() => void switchEngine()}
          onCancel={() => setEngineTip(false)}
        >
          <div className={modalStyles.tipBody}>
            <p>
              {t('engineTipBody', {
                newer: data.engineVersion.newer.build,
                current: data.engineVersion.build ?? '?',
                path: data.engineVersion.newer.path,
              })}
            </p>
            <p>{t('engineTipNote')}</p>
          </div>
        </SuggestDialog>
      ) : null}

      <p className={clsx(styles.intro, styles.footNote)}>
        {t('localFirstTime')}
        <button type="button" className={styles.link} onClick={onRerunSetup}>{t('localRerunSetup')}</button>
      </p>
    </div>
  )
}
