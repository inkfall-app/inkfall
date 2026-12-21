import type { Locale } from '../settings.js'
import { formatDate } from '../../utils/format.js'
import { translate } from '../../i18n/index.js'

/**
 * 每轮附给模型的「当前信息」：日期、星期、本地时间和界面语言，带说明文字，
 * 例如「2026-12-09 星期三 14:05，界面语言：中文」。都用浏览器本地时区，避免 UTC 日期跨日。
 * 不放位置、时区等能推出所在地的信息。旧会话里存的是旧格式快照，原样沿用。
 */
export const createLatestReminder = ({ locale }: { locale: Locale }, now = new Date()): string =>
  translate('latestReminderFormat', {
    date: formatDate(now) ?? '',
    weekday: new Intl.DateTimeFormat(locale, { weekday: 'long' }).format(now),
    time: new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now),
  })
