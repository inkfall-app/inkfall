import { openDB } from 'idb'
import type { StoredFile } from './db.js'
import type { Session } from './types.js'

/**
 * 只读访问搬家前的浏览器 IndexedDB（库名 chat-demo），用于把旧会话一次性导入后端。
 * 导入后不删除浏览器里的旧数据，留作保险。
 */
const LEGACY_DB = 'chat-demo'

/** 不存在时不创建空库：先用 databases() 确认；浏览器不支持该接口时视为没有旧数据。 */
const openLegacy = async () => {
  if (typeof indexedDB === 'undefined' || typeof indexedDB.databases !== 'function') {
    return null
  }
  const exists = (await indexedDB.databases()).some((info) => info.name === LEGACY_DB)
  if (!exists) {
    return null
  }
  // 不传版本号：按现有版本打开，不触发升级。
  const db = await openDB(LEGACY_DB)
  if (!db.objectStoreNames.contains('sessions')) {
    db.close()
    return null
  }
  return db
}

export const countLegacySessions = async (): Promise<number> => {
  const db = await openLegacy()
  if (!db) {
    return 0
  }
  try {
    return await db.count('sessions')
  } finally {
    db.close()
  }
}

/** 逐条读出旧会话及其引用的原件；原件缺失的附件照常保留文件名。 */
export async function* readLegacySessions(): AsyncGenerator<{
  session: Session
  files: StoredFile[]
}> {
  const db = await openLegacy()
  if (!db) {
    return
  }
  try {
    const hasFiles = db.objectStoreNames.contains('files')
    for (const key of await db.getAllKeys('sessions')) {
      const session = (await db.get('sessions', key)) as Session | undefined
      if (!session) {
        continue
      }
      const files: StoredFile[] = []
      const ids = new Set(
        session.messages.flatMap((message) =>
          message.role === 'user' ? message.files.map((file) => file.id) : []
        )
      )
      for (const id of hasFiles ? ids : []) {
        const stored = (await db.get('files', id)) as StoredFile | undefined
        if (stored) {
          files.push(stored)
        }
      }
      yield { session, files }
    }
  } finally {
    db.close()
  }
}
