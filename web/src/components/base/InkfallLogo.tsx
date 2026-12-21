import { useId } from 'react'

/**
 * 墨雨 Logo「一笔圆」：一笔画的圆，缺口处甩出一滴墨。
 * 单色，跟着 currentColor 走，深浅主题都能用；favicon.svg 和桌面图标是同一个形状。
 */
export const InkfallLogo = ({ size = 16, className }: { size?: number; className?: string }) => {
  const mask = `inkfall-logo-${useId().replace(/:/g, '')}`
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 100 100" aria-hidden="true" focusable="false">
      <defs>
        <mask id={mask} maskUnits="userSpaceOnUse" x="0" y="0" width="100" height="100">
          <rect width="100" height="100" fill="#fff" />
          <circle cx="55" cy="46" r="29" fill="#000" />
          <path d="M50 50 L96 4 L100 30 Z" fill="#000" />
        </mask>
      </defs>
      <circle cx="50" cy="50" r="40" fill="currentColor" mask={`url(#${mask})`} />
      <path fill="currentColor" d="M80 10 C80 10 73 20 73 24.5 A7 7 0 0 0 87 24.5 C87 20 80 10 80 10 Z" />
    </svg>
  )
}
