import { create } from 'zustand'

/** 右侧主区域显示什么：聊天（默认）或云端主管页。不存盘，刷新后回到聊天。 */
export type MainView = 'chat' | 'supervisor'

export const useMainView = create<{ view: MainView }>(() => ({ view: 'chat' }))

export const showSupervisor = () => useMainView.setState({ view: 'supervisor' })

export const showChat = () => useMainView.setState({ view: 'chat' })
