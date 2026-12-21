type Choice = { const: string; title: string }
type Choices = { enum?: string[]; oneOf?: Choice[]; anyOf?: Choice[] }
type Format = 'email' | 'uri' | 'date' | 'date-time' | 'password'

export type FormValue = string | number | boolean | string[]

type Field = { title?: string; description?: string } & (
  | ({ type: 'string'; format?: Format; minLength?: number; maxLength?: number; default?: string } & Choices)
  | { type: 'number' | 'integer'; minimum?: number; maximum?: number; default?: number }
  | { type: 'boolean'; default?: boolean }
  | { type: 'array'; items: Choices; minItems?: number; maxItems?: number; default?: string[] }
)

export type FormSchema = { type: 'object'; properties: Record<string, Field>; required: string[] }

const choices = ({ oneOf, anyOf, enum: values }: Choices): Choice[] =>
  oneOf ?? anyOf ?? values?.map((value) => ({ const: value, title: value })) ?? []

const inputTypes = {
  email: 'email',
  uri: 'url',
  date: 'date',
  'date-time': 'datetime-local',
  password: 'password',
} as const

const dateTimeZone = /(?:[Zz]|[+-]\d{2}:\d{2})$/

export const buildFormFields = (schema: FormSchema) =>
  Object.entries(schema.properties).map(([name, field]) => {
    const required = schema.required.includes(name)
    const options = field.type === 'array' ? choices(field.items) : field.type === 'string' ? choices(field) : []
    const inputType = field.type === 'string'
      ? field.format ? inputTypes[field.format] : 'text'
      : field.type === 'integer' || field.type === 'number' ? 'number' : 'checkbox'
    const zone = inputType === 'datetime-local' && !options.length
      ? String(field.default ?? '').match(dateTimeZone)?.[0].toUpperCase() ?? 'Z'
      : undefined
    return {
      name,
      label: field.title || name,
      required,
      field,
      inputType,
      zone,
      options,
    }
  })

export type FormField = ReturnType<typeof buildFormFields>[number]
export type DraftValue = string | boolean | string[]

export const getInitialValues = (fields: FormField[]) => {
  const values = new Map<string, DraftValue>()
  for (const { name, required, field, zone } of fields) {
    if (field.default !== undefined) {
      const value = field.default
      values.set(name, zone ? dateTimeInput(String(value)) : typeof value === 'number' ? String(value) : value)
    } else if (required && field.type === 'boolean') {
      values.set(name, false)
    } else if (required && field.type === 'array') {
      values.set(name, [])
    }
  }
  return values
}

const dateTimeInput = (value: string) => value.replace(dateTimeZone, '').replace('t', 'T')

const inRange = (value: number, min?: number, max?: number) =>
  (min === undefined || value >= min) && (max === undefined || value <= max)

type FieldError = { key: 'approvalFieldRequired' | 'approvalFieldInvalid'; field: FormField }

export const prepareFormContent = (fields: FormField[], values: ReadonlyMap<string, DraftValue>):
  { content: Record<string, FormValue>; error?: never } | { error: FieldError; content?: never } => {
  const entries: [string, FormValue][] = []
  for (const model of fields) {
    const { field, name, options, required, zone } = model
    const raw = values.get(name)
    const empty = raw === '' && !options.length && field.default !== ''
    const optionalEmptyArray = !required && field.type === 'array' && Array.isArray(raw) &&
      raw.length === 0 && (field.minItems ?? 0) > 0
    if (raw === undefined || empty || optionalEmptyArray) {
      if (required) {
        return { error: { key: 'approvalFieldRequired', field: model } }
      }
      continue
    }

    let value: FormValue = raw
    let valid = true
    if (field.type === 'integer' || field.type === 'number') {
      value = Number(raw)
      valid = Number.isFinite(value) && (field.type !== 'integer' || Number.isInteger(value)) &&
        inRange(value, field.minimum, field.maximum)
    } else if (field.type === 'array' && Array.isArray(raw)) {
      valid = inRange(raw.length, field.minItems, field.maxItems)
    } else if (field.type === 'string' && typeof raw === 'string') {
      if (zone) {
        value = field.default !== undefined && raw === dateTimeInput(field.default)
          ? field.default
          : `${raw.length === 16 ? `${raw}:00` : raw}${zone}`
      }
      valid = inRange([...String(value)].length, field.minLength, field.maxLength)
    }
    if (!valid) {
      return { error: { key: 'approvalFieldInvalid', field: model } }
    }
    entries.push([name, value])
  }
  return { content: Object.fromEntries(entries) }
}
