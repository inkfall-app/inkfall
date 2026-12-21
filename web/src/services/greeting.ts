import type { Locale } from './settings.js'

/** 新对话页的问候语：按本地时段换着说；{n} = 「，称呼」，{N} = 「称呼，」，没称呼时都为空 */
type Period = 'morning' | 'noon' | 'afternoon' | 'evening' | 'night'

const periodOf = (hour: number): Period =>
  hour >= 5 && hour < 11 ? 'morning'
    : hour >= 11 && hour < 13 ? 'noon'
      : hour >= 13 && hour < 18 ? 'afternoon'
        : hour >= 18 && hour < 23 ? 'evening'
          : 'night'

const ZH: Record<Period | 'any', string[]> = {
  morning: ['早上好{n}', '早安{n}', '{N}新的一天，从哪儿开始？'],
  noon: ['中午好{n}', '午安{n}，吃过饭了吗？'],
  afternoon: ['下午好{n}', '下午好{n}，想做点什么？'],
  evening: ['晚上好{n}', '晚上好{n}，今天过得怎么样？'],
  night: ['夜深了{n}', '这么晚还没睡呀{n}'],
  any: ['今天有什么可以帮到你？', '又见面了{n}', '{N}想聊点什么？'],
}

const EN: Record<Period | 'any', string[]> = {
  morning: ['Good morning{n}', 'Morning{n}. Where shall we start?'],
  noon: ['Good afternoon{n}', 'Lunch break{n}?'],
  afternoon: ['Good afternoon{n}', 'Afternoon{n}. What are we working on?'],
  evening: ['Good evening{n}', 'Evening{n}. How was your day?'],
  night: ['Up late{n}?', 'Burning the midnight oil{n}?'],
  any: ['What can I help with today?', 'Welcome back{n}', '{N}what shall we talk about?'],
}

const HELLO: Record<Locale, Record<Period, string>> = {
  'zh-CN': { morning: '早上好', noon: '中午好', afternoon: '下午好', evening: '晚上好', night: '夜深了' },
  'en-US': { morning: 'Good morning', noon: 'Good afternoon', afternoon: 'Good afternoon', evening: 'Good evening', night: 'Hi there' },
}

const fill = (template: string, name: string, locale: Locale) => {
  const zh = locale === 'zh-CN'
  const text = template
    .replace('{n}', name ? (zh ? `，${name}` : `, ${name}`) : '')
    .replace('{N}', name ? (zh ? `${name}，` : `${name}, `) : '')
  return text.charAt(0).toUpperCase() + text.slice(1)
}

export const pickGreeting = (locale: Locale, name: string, now = new Date(), random = Math.random): string => {
  const table = locale === 'zh-CN' ? ZH : EN
  const pool = random() < 0.65 ? table[periodOf(now.getHours())] : table.any
  return fill(pool[Math.floor(random() * pool.length)] ?? table.any[0], name.trim(), locale)
}

/** 还没设称呼时的问候：问一句怎么称呼 */
export const askNameGreeting = (locale: Locale, now = new Date()): string => {
  const hello = HELLO[locale][periodOf(now.getHours())]
  return locale === 'zh-CN' ? `${hello}！我该怎么称呼你？` : `${hello}! What should I call you?`
}

export const greetingText = {
  'zh-CN': {
    namePlaceholder: '输入称呼',
    nameSave: '就这么叫',
    nameSkip: '不用了',
    settingsName: '称呼',
    settingsNameDescription: '新对话页的问候语里怎么称呼你；留空就不带称呼。',
  },
  'en-US': {
    namePlaceholder: 'Your name',
    nameSave: 'Call me this',
    nameSkip: 'No thanks',
    settingsName: 'Name',
    settingsNameDescription: 'How the greeting on a new chat addresses you. Leave empty for none.',
  },
} satisfies Record<Locale, Record<string, string>>
