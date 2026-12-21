import { create } from 'zustand'
import { hasPluginPanels, usePlugins } from '../../services/plugins.js'

export const usePluginPanelDrawer = create<{ selected: string | null }>(() => ({ selected: null }))

export const selectPluginPanel = (selected: string | null) => usePluginPanelDrawer.setState({ selected })

export const availablePluginPanels = ({ plugins, changingPanels }: ReturnType<typeof usePlugins.getState>) =>
  plugins.flatMap((plugin) => hasPluginPanels(plugin, changingPanels)
    ? plugin.panels.map((panel) => ({
      plugin, panel, key: `${plugin.id}:${panel.id}:${plugin.fingerprint}`,
    }))
    : [])

export const openPluginPanelDrawer = () => {
  const panels = availablePluginPanels(usePlugins.getState())
  const selected = usePluginPanelDrawer.getState().selected
  selectPluginPanel(panels.find(({ key }) => key === selected)?.key ?? panels[0]?.key ?? null)
}
