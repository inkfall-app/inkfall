/**
 * 保存接口表单时「充值页」这一栏发不发：没改就不发。后端只在没收到这一栏时，才会在换了服务后作废旧的充值页；
 * 表单要是总带着旧值发回去，换服务后会把旧站的充值页留下（复审 2026-12-21）。
 */
export const topUpField = (value: string, saved: { topUpUrl: string } | undefined): { topUpUrl?: string } => {
  const next = value.trim()
  return next === (saved?.topUpUrl ?? '') ? {} : { topUpUrl: next }
}
