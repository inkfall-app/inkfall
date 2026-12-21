import { useEffect, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { fetchProviders, fetchTopUp, type TopUpPage } from '../../services/remote.js'

/**
 * 余额不足时给当前在用那家的充值页：设置里填的 > 官方内置 > 中转站自动识别（后端负责）。
 * 一家都认不出就不显示，提示旁边还有「外部接口」可以进设置填。
 */
export const TopUpLink = ({ className }: { className?: string }) => {
  const t = useTranslate()
  const [page, setPage] = useState<TopUpPage | null>(null)
  useEffect(() => {
    let alive = true
    fetchProviders()
      .then((result) => {
        const active = result.providers.find((item) => item.active)
        return active ? fetchTopUp(active.id) : null
      })
      .then((result) => {
        if (alive) {
          setPage(result)
        }
      }, () => {})
    return () => {
      alive = false
    }
  }, [])
  if (!page?.url) {
    return null
  }
  return (
    <>
      {' '}
      <a
        className={className}
        href={page.url}
        target="_blank"
        rel="noreferrer"
        title={page.source === 'detected' ? t('replyTopUpGuessed', { url: page.url }) : page.url}
      >
        {t('replyTopUp', { name: page.name })}
      </a>
    </>
  )
}
