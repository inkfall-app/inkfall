import { newChat, useChatStore } from '../../services/chat/store.js'
import { updateSessionReadOnly, useSettings } from '../../services/settings.js'
import { showToast } from '../base/toastState.js'

/** 开新对话；隐私模式在还没发出第一句时就记下只读，发出后随会话保存 */
export const startNewChat = (incognito: boolean) => {
  newChat()
  if (useChatStore.getState().activeId === null && useSettings.getState().readOnlySessions.has(null) !== incognito) {
    void updateSessionReadOnly(null, incognito).catch(() => showToast({ key: 'readOnlyUpdateFailed' }))
  }
}
