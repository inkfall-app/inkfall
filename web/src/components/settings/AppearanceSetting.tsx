import clsx from 'clsx'
import { useId, useRef, useState, type CSSProperties } from 'react'
import { themeColorEntries } from '../../app/pluginThemeVars.js'
import { useTheme } from '../../app/theme.js'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import { enabledPluginThemes, pluginThemeColors, usePlugins } from '../../services/plugins.js'
import {
  APPEARANCE_RANGE,
  setAppearanceValue,
  setCodeFont,
  setCustomWallpaperTone,
  setPluginTheme,
  setPowerSaver,
  setThemePreference,
  setUiFont,
  setWallpaper,
  useSettings,
  type PanelTone,
  type ThemePreference,
} from '../../services/settings.js'
import {
  WALLPAPER_ACCEPT,
  customWallpaperUrl,
  engineWallpaperPreviewUrl,
  importEngineWallpaper,
  listEngineWallpapers,
  removeCustomWallpaper,
  uploadCustomWallpaper,
  type EngineWallpapers,
  type WallpaperUploadError,
} from '../../services/wallpaper.js'
import { Select } from '../base/Select.js'
import { Switch } from '../base/Switch.js'
import { showToast } from '../base/toastState.js'
import styles from './AppearanceSetting.module.css'

/** 壁纸行：前三格是纯色界面（深浅色按主题偏好），最后一格是自选图片或视频 */
type WallpaperOption = ThemePreference | 'custom'

const wallpaperOptions: { value: WallpaperOption; label: TranslationKey }[] = [
  { value: 'system', label: 'avatarMenuSettingsDialogThemeSelectSystemOption' },
  { value: 'light', label: 'avatarMenuSettingsDialogThemeSelectLightOption' },
  { value: 'dark', label: 'avatarMenuSettingsDialogThemeSelectDarkOption' },
  { value: 'custom', label: 'wallpaperCustom' },
]

const solidThumb: Record<ThemePreference, string> = {
  system: 'solidSystem',
  light: 'solidLight',
  dark: 'solidDark',
}

const uploadErrors: Record<WallpaperUploadError, TranslationKey> = {
  type: 'wallpaperUploadType',
  size: 'wallpaperUploadSize',
  decode: 'wallpaperUploadDecode',
  network: 'wallpaperUploadNetwork',
}

const tones: { value: PanelTone; label: TranslationKey }[] = [
  { value: 'dark', label: 'wallpaperToneDark' },
  { value: 'light', label: 'wallpaperToneLight' },
]

const sliders: {
  key: keyof typeof APPEARANCE_RANGE
  label: TranslationKey
  format: (value: number) => string
}[] = [
  { key: 'glassBlur', label: 'appearanceBlur', format: (value) => `${Math.round(value)} px` },
  { key: 'glassAlpha', label: 'appearanceOpacity', format: (value) => `${Math.round(value * 100)}%` },
  { key: 'wallpaperDim', label: 'appearanceDim', format: (value) => `${Math.round(value * 100)}%` },
]

/** 外观：选择壁纸和字体，并调整壁纸与毛玻璃效果。 */
export const AppearanceSetting = () => {
  const t = useTranslate()
  const wallpaper = useSettings((state) => state.wallpaper)
  const themePreference = useSettings((state) => state.themePreference)
  const uiFont = useSettings((state) => state.uiFont)
  const codeFont = useSettings((state) => state.codeFont)
  const powerSaver = useSettings((state) => state.powerSaver)
  const glassBlur = useSettings((state) => state.glassBlur)
  const glassAlpha = useSettings((state) => state.glassAlpha)
  const wallpaperDim = useSettings((state) => state.wallpaperDim)
  const values = { glassBlur, glassAlpha, wallpaperDim }
  const customVersion = useSettings((state) => state.customWallpaperVersion)
  const customTone = useSettings((state) => state.customWallpaperTone)
  const fileInput = useRef<HTMLInputElement>(null)
  const customKind = useSettings((state) => state.customWallpaperKind)
  const locale = useSettings((state) => state.locale)
  const sizeFormat = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 })
  const [busy, setBusy] = useState<'upload' | 'remove' | 'import' | null>(null)
  const [engine, setEngine] = useState<EngineWallpapers | 'loading' | 'error' | null>(null)
  const engineId = useId()
  const label = t('appearanceWallpaper')

  const upload = async (file: File) => {
    setBusy('upload')
    try {
      const error = await uploadCustomWallpaper(file)
      if (error) {
        showToast({ key: uploadErrors[error], type: 'error' })
      }
    } finally {
      setBusy(null)
    }
  }

  const toggleEngine = async () => {
    if (engine !== null) {
      setEngine(null)
      return
    }
    setEngine('loading')
    try {
      setEngine(await listEngineWallpapers())
    } catch {
      setEngine('error')
    }
  }

  const chooseEngine = async (id: string) => {
    setBusy('import')
    try {
      const error = await importEngineWallpaper(id)
      if (error) {
        showToast({ key: uploadErrors[error], type: 'error' })
      } else {
        setEngine(null)
      }
    } finally {
      setBusy(null)
    }
  }

  const isSelected = (option: WallpaperOption) =>
    option === 'custom'
      ? wallpaper === 'custom'
      : wallpaper === 'none' && themePreference === option

  const choose = (option: WallpaperOption) => {
    if (option !== 'custom') {
      setWallpaper('none')
      setThemePreference(option)
    } else if (customVersion === null) {
      // 还没有自选图片时，点这一格就是去选文件
      fileInput.current?.click()
    } else {
      setWallpaper('custom')
    }
  }
  const engineButton = (
    <button
      type="button"
      className={styles.link}
      aria-expanded={engine !== null}
      aria-controls={engine !== null ? engineId : undefined}
      disabled={busy !== null || engine === 'loading'}
      onClick={() => void toggleEngine()}
    >
      {t(busy === 'import' ? 'wallpaperEngineImporting' : 'wallpaperEngineImport')}
    </button>
  )
  const custom = wallpaper === 'custom' && customVersion !== null
  const enginePanel = engine === null ? null : (
      <div id={engineId} className={styles.enginePanel}>
        {engine === 'loading' || engine === 'error' ? (
          <p className={styles.engineHint} role="status">
            {t(engine === 'loading' ? 'wallpaperEngineLoading' : 'wallpaperUploadNetwork')}
          </p>
        ) : !engine.found ? (
          <p className={styles.engineHint} role="status">{t('wallpaperEngineMissing')}</p>
        ) : (
          <>
            {engine.items.length === 0 ? (
              <p className={styles.engineHint} role="status">{t('wallpaperEngineEmpty')}</p>
            ) : (
              <ul className={styles.engineList} aria-label={t('wallpaperEngineImport')}>
                {engine.items.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      className={styles.engineItem}
                      disabled={busy !== null}
                      onClick={() => void chooseEngine(item.id)}
                    >
                      {item.hasPreview ? (
                        <img
                          className={styles.enginePreview}
                          src={engineWallpaperPreviewUrl(item.id)}
                          alt=""
                          loading="lazy"
                        />
                      ) : (
                        <span className={styles.enginePreview} aria-hidden="true" />
                      )}
                      <span className={styles.engineTitle}>{item.title}</span>
                      <span className={styles.engineSize}>{sizeFormat.format(item.size / (1024 * 1024))} MB</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {engine.unsupported.scene + engine.unsupported.web + engine.unsupported.other > 0 ? (
              <p className={styles.engineHint}>{t('wallpaperEngineUnsupported')}</p>
            ) : null}
          </>
        )}
      </div>
  )

  return (
    <div className={styles.appearance}>
      <h3 className={styles.groupTitle}>{t('settingsGroupAppearance')}</h3>
      <div className={styles.group}>
        <div role="radiogroup" aria-label={label} className={styles.wallpapers}>
          {wallpaperOptions.map(({ value: option, label: optionLabel }) => (
            <button
              key={option}
              type="button"
              role="radio"
              aria-checked={isSelected(option)}
              className={clsx(styles.wallpaper, isSelected(option) && styles.selected)}
              disabled={busy !== null}
              onClick={() => choose(option)}
            >
              <span className={styles.thumb}>
                {option !== 'custom' ? (
                  <span className={clsx(styles.plain, styles[solidThumb[option]])} />
                ) : customVersion === null ? (
                  <span className={styles.add}>+</span>
                ) : customKind === 'video' ? (
                  <>
                    {/* 取视频开头的一帧当缩略图，不播放 */}
                    <video
                      className={styles.photo}
                      src={`${customWallpaperUrl(customVersion)}#t=0.1`}
                      muted
                      playsInline
                      preload="metadata"
                      aria-hidden="true"
                    />
                    <span className={styles.play} aria-label={t('wallpaperVideo')} />
                  </>
                ) : (
                  <span
                    className={styles.photo}
                    style={{ backgroundImage: `url("${customWallpaperUrl(customVersion)}")` }}
                  />
                )}
              </span>
              <span className={styles.name}>{t(optionLabel)}</span>
            </button>
          ))}
        </div>
        <input
          ref={fileInput}
          type="file"
          accept={WALLPAPER_ACCEPT}
          hidden
          onChange={(event) => {
            const file = event.target.files?.[0]
            // 清空后同一张图可以再选一次
            event.target.value = ''
            if (file) {
              void upload(file)
            }
          }}
        />
        {custom ? (
          // 自选壁纸的附属面板：色调、毛玻璃滑杆、省电，以及更换 / 导入 / 删除
          <div className={styles.sub}>
            <div className={styles.subRow}>
              <span className={styles.subLabel}>{t('wallpaperTone')}</span>
              <div role="radiogroup" aria-label={t('wallpaperTone')} className={styles.segmented}>
                {tones.map((tone) => (
                  <button
                    key={tone.value}
                    type="button"
                    role="radio"
                    aria-checked={customTone === tone.value}
                    className={clsx(styles.segment, customTone === tone.value && styles.segmentOn)}
                    onClick={() => setCustomWallpaperTone(tone.value)}
                  >
                    {t(tone.label)}
                  </button>
                ))}
              </div>
            </div>
            {sliders.map(({ key, label: sliderLabel, format }) => {
              const range = APPEARANCE_RANGE[key]
              // 省电模式下模糊和不透明度不起作用
              const disabled = powerSaver && key !== 'wallpaperDim'
              const percent = ((values[key] - range.min) / (range.max - range.min)) * 100
              return (
                <label key={key} className={clsx(styles.subRow, disabled && styles.disabled)}>
                  <span className={styles.subLabel}>{t(sliderLabel)}</span>
                  <input
                    type="range"
                    className={styles.range}
                    style={{ '--fill': `${percent}%` } as CSSProperties}
                    min={range.min}
                    max={range.max}
                    step={range.step}
                    value={values[key]}
                    disabled={disabled}
                    onChange={(event) => setAppearanceValue(key, Number(event.target.value))}
                  />
                  <span className={styles.sliderValue}>{format(values[key])}</span>
                </label>
              )
            })}
            <label className={clsx(styles.subRow, styles.saver)}>
              <span className={styles.saverText}>
                <span>{t('appearancePowerSaver')}</span>
                <span className={styles.saverHint}>{t('appearancePowerSaverHint')}</span>
              </span>
              <Switch checked={powerSaver} onChange={setPowerSaver} />
            </label>
            <div className={styles.links}>
              <button
                type="button"
                className={styles.link}
                disabled={busy !== null}
                onClick={() => fileInput.current?.click()}
              >
                {t(busy === 'upload' ? 'wallpaperUploading' : 'wallpaperReplace')}
              </button>
              {engineButton}
              <button
                type="button"
                className={clsx(styles.link, styles.danger)}
                disabled={busy !== null}
                onClick={async () => {
                  setBusy('remove')
                  try {
                    if (!(await removeCustomWallpaper())) {
                      showToast({ key: 'wallpaperUploadNetwork', type: 'error' })
                    }
                  } finally {
                    setBusy(null)
                  }
                }}
              >
                {t('wallpaperRemove')}
              </button>
            </div>
          {enginePanel}
          </div>
        ) : (
          <div className={styles.links}>
            {engineButton}
          {enginePanel}
          </div>
        )}
        <PluginThemes />
      </div>

      <h3 className={styles.groupTitle}>{t('settingsGroupFonts')}</h3>
      <div className={styles.group}>
        <div className={styles.fontSetting}>
          <span className={styles.fontName}>{t('appearanceUiFont')}</span>
          <span className={styles.sample} title={t('appearanceUiFontHint')}>
            {t('appearanceUiFontSample')}
          </span>
          <Select
            ariaLabel={t('appearanceUiFont')}
            value={uiFont}
            options={[
              { value: 'system', label: t('appearanceFontSystem') },
              { value: 'wenkai', label: t('appearanceFontWenKai') },
            ]}
            onChange={setUiFont}
          />
        </div>
        <div className={styles.fontSetting}>
          <span className={styles.fontName}>{t('appearanceCodeFont')}</span>
          <span className={clsx(styles.sample, styles.codeSample)} title={t('appearanceCodeFontHint')}>
            {"const ink = fall('墨雨')"}
          </span>
          <Select
            ariaLabel={t('appearanceCodeFont')}
            value={codeFont}
            options={[
              { value: 'system', label: t('appearanceFontSystem') },
              { value: 'jetbrains-mono', label: t('appearanceFontJetBrainsMono') },
            ]}
            onChange={setCodeFont}
          />
        </div>
      </div>
    </div>
  )
}

export const PluginThemes = () => {
  const t = useTranslate()
  const mode = useTheme()
  const plugins = usePlugins((state) => state.plugins)
  const selected = useSettings((state) => state.pluginThemeId)
  const choices = enabledPluginThemes(plugins)
  if (!choices.length) {
    return null
  }

  return (
    <fieldset className={styles.pluginThemes}>
      <legend>{t('pluginThemeList')}</legend>
      <label className={styles.themeChoice}>
        <input type="radio" name="plugin-theme" checked={!selected} onChange={() => setPluginTheme(null)} />
        <span>{t('pluginThemeDefault')}</span>
      </label>
      {choices.map(({ theme, pluginName, key }) => (
        <label key={key} className={styles.themeChoice}>
          <input type="radio" name="plugin-theme" checked={selected === key} onChange={() => setPluginTheme(key)} />
          <span className={styles.themeName}>{theme.name} <span>{pluginName}</span></span>
          <span className={styles.swatches} aria-hidden="true">
            {themeColorEntries(pluginThemeColors(theme, mode)).map(([variable, color]) => (
              <span key={variable} style={{ backgroundColor: color }} />
            ))}
          </span>
        </label>
      ))}
    </fieldset>
  )
}
