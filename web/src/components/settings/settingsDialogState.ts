import { create } from 'zustand'

export type SettingsSection = 'general' | 'remote' | 'local' | 'tools' | 'mcp' | 'plugins' | 'memory' | 'skills' | 'data' | 'diagnostics'

/** 设置弹窗：侧边栏底部与 401 提示都可以打开；section 为打开时选中的分组 */
export const useSettingsDialog = create(() => ({
  open: false,
  section: 'general' as SettingsSection,
}))

export const openSettings = (section: SettingsSection) =>
  useSettingsDialog.setState({ open: true, section })

export const closeSettings = () => useSettingsDialog.setState({ open: false })

/**
 * 原版要求先在设置里填 API Key 才能发消息。工作台的密钥由后端管理（本地模型不需要，
 * 外部接口的密钥在后端配置里），这里恒为 true；保留函数是为了不改动各调用处。
 */
export const ensureApiKey = () => true
