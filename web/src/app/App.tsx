import { useEffect, useState } from 'react'
import { useTranslate } from '../i18n/index.js'
import { setSiderCollapsed, useSettings } from '../services/settings.js'
import { watchUpdate } from '../services/update.js'
import { useIsMobile, useMobileViewport, usePreventPageScroll } from './viewport.js'
import {
  bindChatPersistence,
  initChat,
  keepConflictCopy,
  retrySaveSessions,
  selectSession,
  useChatStore,
} from '../services/chat/store.js'
import { SearchPanel } from '../components/search/SearchPanel.js'
import { closeSearchPanel } from '../components/search/searchPanelState.js'
import { SessionView } from '../components/session/SessionView.js'
import { MobileHeader } from '../components/session/MobileHeader.js'
import { SupervisorPage } from '../components/supervisor/SupervisorPage.js'
import { useMainView } from '../services/mainView.js'
import { Welcome } from '../components/session/Welcome.js'
import { SettingsDialog } from '../components/settings/SettingsDialog.js'
import { SetupDialog } from '../components/settings/SetupDialog.js'
import { ModelDialog } from '../components/model/ModelDialog.js'
import { Toast } from '../components/base/Toast.js'
import { Wallpaper } from '../components/wallpaper/Wallpaper.js'
import { TitleBar } from '../components/desktop/TitleBar.js'
import { showToast } from '../components/base/toastState.js'
import { onUploadNotice } from '../services/attachments.js'
import { Button } from '../components/base/Button.js'
import { CollapsedSider } from '../components/sider/CollapsedSider.js'
import { PluginPanelDrawer } from '../components/sider/PluginPanelDrawer.js'
import { closeMobileSider, openMobileSider } from '../components/sider/mobileSiderState.js'
import { MobileSider, Sider } from '../components/sider/Sider.js'
import styles from './App.module.css'

export const App = () => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const locale = useSettings((state) => state.locale)
  // 移动端侧边栏以独立抽屉管理开合状态
  const siderCollapsed = useSettings((state) => state.siderCollapsed) && !isMobile
  const ready = useChatStore((state) => state.ready)
  const initError = useChatStore((state) => state.initError)
  const saveError = useChatStore((state) => Object.values(state.sessionSaveErrors).some(Boolean))
  const conflictId = useChatStore((state) => Object.keys(state.sessionConflicts)[0])
  const conflict = useChatStore((state) => conflictId ? state.sessions.find((s) => s.id === conflictId) : undefined)
  const busy = useChatStore((state) => !!conflictId && Object.hasOwn(state.streaming, conflictId))
  const [copying, setCopying] = useState(false)
  const importingHistory = useChatStore((state) => state.importingHistory)
  const session = useChatStore((state) =>
    state.activeId !== null && Object.hasOwn(state.sessionCache, state.activeId)
      ? state.sessionCache[state.activeId]
      : undefined
  )
  const sessionLoadError = useChatStore((state) =>
    state.activeId === null ? false : state.sessionLoadErrors[state.activeId] === true
  )
  const frameRef = useMobileViewport(isMobile)
  const streaming = useChatStore((state) =>
    state.activeId === null ? false : Object.hasOwn(state.streaming, state.activeId)
  )
  const activeId = useChatStore((state) => state.activeId)
  const mainView = useMainView((state) => state.view)
  const [rerunSetup, setRerunSetup] = useState(false)

  usePreventPageScroll(isMobile)

  useEffect(() => {
    document.documentElement.lang = locale
  }, [locale])

  useEffect(() => {
    let frame = 0
    const find = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey ||
          !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k' ||
          document.querySelector('[aria-modal="true"], dialog[open]')) {
        return
      }
      event.preventDefault()
      if (isMobile) {
        openMobileSider()
      } else if (useSettings.getState().siderCollapsed) {
        setSiderCollapsed(false)
      }
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const field = document.querySelector<HTMLInputElement>('[data-session-search]')
        field?.focus()
        field?.select()
      })
    }
    window.addEventListener('keydown', find)
    return () => {
      window.removeEventListener('keydown', find)
      cancelAnimationFrame(frame)
    }
  }, [isMobile])

  // 文件数、存储空间达到上限时，附件上只显示「上传失败」，原因用 toast 说明
  useEffect(() => onUploadNotice(showToast), [])
  useEffect(bindChatPersistence, [])
  useEffect(watchUpdate, [])

  // 搜索结果面板只属于当前会话
  useEffect(closeSearchPanel, [activeId])
  // 移动端选中会话、切换布局后收起抽屉
  useEffect(closeMobileSider, [activeId, isMobile])

  useEffect(() => {
    void initChat()
  }, [])

  return (
    <>
      <div ref={frameRef} className={styles.frame}>
        <Wallpaper />
        {isMobile ? <MobileSider /> : siderCollapsed ? null : <Sider />}
        <main className={styles.main}>
          {conflict ? (
            <div className={styles.saveError} role="alert">
              <span>{t('conflictMessage', { title: conflict.title || t('untitledChat') })}</span>
              {conflict.id !== activeId && (
                <Button variant="outlined" size="s" disabled={importingHistory || copying}
                  onClick={() => selectSession(conflict.id)}>
                  {t('conflictView')}
                </Button>
              )}
              <Button
                variant="outlined"
                size="s"
                disabled={importingHistory || copying || busy}
                onClick={async () => {
                  setCopying(true)
                  try {
                    const title = t('conflictCopyTitle', { title: conflict.title || t('untitledChat') })
                    if (await keepConflictCopy(conflict.id, title)) {
                      showToast({ key: 'conflictSaved' })
                    } else {
                      showToast({ type: 'error', key: 'conflictFailed' })
                    }
                  } finally {
                    setCopying(false)
                  }
                }}
              >
                {t(busy ? 'conflictWait' : 'conflictKeepCopy')}
              </Button>
            </div>
          ) : saveError ? (
            <div className={styles.saveError} role="alert">
              <span>{t('sessionSaveFailed')}</span>
              <Button
                variant="outlined"
                size="s"
                disabled={importingHistory}
                onClick={retrySaveSessions}
              >
                {t('retry')}
              </Button>
            </div>
          ) : null}
          <div className={styles.content}>
            {siderCollapsed ? <CollapsedSider /> : null}
            {mainView === 'supervisor' ? (
              <div className={styles.loadingView}>
                {isMobile ? <MobileHeader /> : null}
                <SupervisorPage />
              </div>
            ) : !ready || (activeId !== null && !session) ? (
              <div className={styles.loadingView}>
                {isMobile ? <MobileHeader /> : null}
                <div className={styles.loadingState} role="status" aria-live="polite">
                  <span>
                    {(!ready ? initError : sessionLoadError)
                      ? t(!ready ? 'sessionListLoadFailed' : 'sessionLoadFailed')
                      : t('sessionLoading')}
                  </span>
                  {(!ready ? initError : sessionLoadError) ? (
                    <Button
                      variant="outlined"
                      size="m"
                      onClick={() => {
                        if (!ready) {
                          void initChat()
                        } else if (activeId !== null) {
                          selectSession(activeId)
                        }
                      }}
                    >
                      {t('retry')}
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : session ? (
              <SessionView
                session={session}
                streaming={streaming}
                siderCollapsed={siderCollapsed}
              />
            ) : (
              <Welcome />
            )}
          </div>
          <PluginPanelDrawer />
        </main>
        <SearchPanel />
      </div>
      <TitleBar />
      <SettingsDialog onRerunSetup={() => setRerunSetup(true)} />
      <ModelDialog />
      <SetupDialog
        key={String(rerunSetup)}
        rerun={rerunSetup}
        onClose={() => setRerunSetup(false)}
      />
      <Toast />
    </>
  )
}
