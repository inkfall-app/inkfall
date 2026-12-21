const templateExpression = /\{([^{}]+)\}/g
const simpleVariable = /^(?:[\w.]|%[\da-f]{2})+$/i

export const uriTemplateFields = (template: string) =>
  [...new Set(Array.from(template.matchAll(templateExpression), ([, field]) => field))]

export const expandUriTemplate = (template: string, values: Record<string, string>) =>
  template.replace(templateExpression, (_, field: string) => {
    const value = Object.hasOwn(values, field) ? values[field] : ''
    return simpleVariable.test(field) ? encodeURIComponent(value.toWellFormed()) : value
  })

export const firstSlashToken = (text: string) => /^\/\S*/.exec(text)?.[0] ?? null

export const slashTokenAtCaret = (text: string, start: number, end: number) => {
  const token = firstSlashToken(text)
  return token && start === end && start > 0 && start <= token.length ? token : null
}

export const matchMcpFilter = (query: string, ...fields: (string | undefined)[]) => {
  const needle = query.trim().toLowerCase()
  return fields.some((field) => field?.toLowerCase().includes(needle))
}
