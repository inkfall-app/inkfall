import { IconPanelLeftOutline16, NewChatIcon } from '../base/icons.js'
import { useTranslate } from '../../i18n/index.js'
import { setSiderCollapsed } from '../../services/settings.js'
import { IconButton } from '../base/IconButton.js'
import { NavIconIncognito, NavIconSupervisor } from '../base/navIcons.js'
import { startNewChat } from './newChat.js'
import { showSupervisor } from '../../services/mainView.js'
import styles from './Sider.module.css'

/** 收起后左上角的按钮组 */
export const CollapsedSider = () => {
  const t = useTranslate()
  return (
    <div className={styles.collapsed}>
      <div className={styles.collapsedGroup}>
        <IconButton
          size="m"
          tone="primary"
          icon={<IconPanelLeftOutline16 />}
          tooltip={t('expandSiderbarButton')}
          onClick={() => setSiderCollapsed(false)}
        />
        <IconButton
          size="m"
          tone="primary"
          icon={<NewChatIcon />}
          tooltip={t('newChat')}
          onClick={() => startNewChat(false)}
        />
        <IconButton
          size="m"
          tone="primary"
          icon={<NavIconIncognito />}
          tooltip={t('newIncognitoChat')}
          onClick={() => startNewChat(true)}
        />
        <IconButton
          size="m"
          tone="primary"
          icon={<NavIconSupervisor />}
          tooltip={t('supervisorEntry')}
          onClick={showSupervisor}
        />
      </div>
    </div>
  )
}
