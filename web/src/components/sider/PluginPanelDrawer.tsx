import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { getPluginPanelColors, useTheme } from '../../app/theme.js'
import { useTranslate } from '../../i18n/index.js'
import { insertPanelDraft } from '../../services/chat/drafts.js'
import { isCurrentPanelMessage, nextPanelMessageTimes, PANEL_PROTOCOL, readPanelDraft } from '../../services/pluginPanelMessages.js'
import { fetchPlugins, hasPluginPanels, type InstalledPlugin, type PluginPanel, usePlugins } from '../../services/plugins.js'
import { useSettings } from '../../services/settings.js'
import { IconButton } from '../base/IconButton.js'
import { IconCloseOutline16 } from '../base/icons.js'
import { availablePluginPanels, selectPluginPanel, usePluginPanelDrawer } from './pluginPanelDrawerState.js'
import styles from './PluginPanelDrawer.module.css'

export const PluginPanelDrawer = () => {
  const state = usePlugins()
  const selected = usePluginPanelDrawer((drawer) => drawer.selected)
  const panels = selected === null ? [] : availablePluginPanels(state)
  const current = panels.find(({ key }) => key === selected)

  useLayoutEffect(() => {
    if (!current && selected !== null) {
      selectPluginPanel(null)
    }
  }, [current, selected])

  if (!current) {
    return null
  }
  return <OpenPluginPanelDrawer current={current} panels={panels} />
}

type PanelChoice = ReturnType<typeof availablePluginPanels>[number]

function OpenPluginPanelDrawer({ current, panels }: { current: PanelChoice; panels: PanelChoice[] }) {
  const t = useTranslate()
  const [fingerprints, setFingerprints] = useState<Record<string, string> | null>(null)

  useEffect(() => {
    const events = new EventSource('/api/plugins/panels/events')
    events.onmessage = (event: MessageEvent<string>) => {
      const enabled = JSON.parse(event.data) as Record<string, string>
      const selected = usePluginPanelDrawer.getState().selected
      const [id, , fingerprint] = selected?.split(':') ?? []
      void fetchPlugins().catch(() => {})
      if (id && (!Object.hasOwn(enabled, id) || enabled[id] !== fingerprint)) {
        selectPluginPanel(null)
        return
      }
      setFingerprints(enabled)
    }
    events.onerror = () => selectPluginPanel(null)
    return () => events.close()
  }, [])

  const label = t('pluginPanelIsolation', { name: current.plugin.name })
  const authorizedPanels = fingerprints === null ? panels : panels.filter(({ plugin }) =>
    Object.hasOwn(fingerprints, plugin.id) && fingerprints[plugin.id] === plugin.fingerprint
  )
  return (
    <aside className={styles.drawer} id="plugin-panel-drawer" aria-labelledby="plugin-panel-label">
      <div className={styles.header}>
        <strong id="plugin-panel-label" className={styles.label} dir="auto">{label}</strong>
        <IconButton
          icon={<IconCloseOutline16 />}
          tooltip={t('close')}
          onClick={() => selectPluginPanel(null)}
        />
        <select
          className={styles.selection}
          aria-label={t('pluginPanelSelect')}
          value={current.key}
          onChange={(event) => selectPluginPanel(event.currentTarget.value)}
        >
          {authorizedPanels.map(({ key, panel, plugin }) => (
            <option key={key} value={key}>{plugin.name} · {panel.title}</option>
          ))}
        </select>
      </div>
      {fingerprints && Object.hasOwn(fingerprints, current.plugin.id) &&
        fingerprints[current.plugin.id] === current.plugin.fingerprint ? (
          <PanelFrame key={current.key} plugin={current.plugin} panel={current.panel} title={label} />
        ) : null}
    </aside>
  )
}

function PanelFrame({ plugin, panel, title }: { plugin: InstalledPlugin; panel: PluginPanel; title: string }) {
  const { id, fingerprint } = plugin
  const frame = useRef<HTMLIFrameElement>(null)
  const currentInstance = useRef<symbol | null>(null)
  const loaded = useRef(false)
  const theme = useTheme()
  const palette = useSettings((state) => state.pluginThemeId)
  const palettePlugin = usePlugins((state) => palette &&
    state.plugins.find((item) => item.enabled && item.themes?.some(({ id }) => palette === item.id + ':' + id))
  )
  const entry = panel.entry.split('/').map(encodeURIComponent).join('/')
  const src = `/api/plugins/${encodeURIComponent(id)}/panel/${entry}?fingerprint=${fingerprint}`

  useLayoutEffect(() => {
    const instance = Symbol()
    currentInstance.current = instance
    let times: number[] = []
    const receive = (event: MessageEvent<unknown>) => {
      if (!loaded.current || !isCurrentPanelMessage(event, frame.current?.contentWindow ?? null, instance, currentInstance.current)) {
        return
      }
      if (usePluginPanelDrawer.getState().selected !== `${id}:${panel.id}:${fingerprint}`) {
        return
      }
      const { plugins, changingPanels } = usePlugins.getState()
      const current = plugins.find((item) => item.id === id && item.fingerprint === fingerprint)
      if (!current || !hasPluginPanels(current, changingPanels)) {
        return
      }

      const next = nextPanelMessageTimes(times, performance.now())
      if (!next) {
        return
      }
      times = next
      const text = readPanelDraft(event.data)
      if (text !== null) {
        insertPanelDraft(text, current.name)
      }
    }
    window.addEventListener('message', receive)
    return () => {
      currentInstance.current = null
      window.removeEventListener('message', receive)
    }
  }, [id, fingerprint, panel.id])

  useLayoutEffect(() => {
    if (loaded.current) {
      frame.current?.contentWindow?.postMessage({
        type: 'workbench:theme', protocol: PANEL_PROTOCOL, theme, colors: getPluginPanelColors(),
      }, '*')
    }
  }, [theme, palette, palettePlugin])

  return (
    <iframe
      ref={frame}
      className={styles.frame}
      src={src}
      title={title}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      allow=""
      onLoad={(event) => {
        if (loaded.current) {
          selectPluginPanel(null)
          return
        }
        loaded.current = true
        event.currentTarget.contentWindow?.postMessage({
          type: 'workbench:hello', protocol: PANEL_PROTOCOL, theme, colors: getPluginPanelColors(),
        }, '*')
      }}
    />
  )
}
