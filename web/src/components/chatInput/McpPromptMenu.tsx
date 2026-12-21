import clsx from 'clsx'
import { useEffect, useId, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { create } from 'zustand'
import { useTranslate } from '../../i18n/index.js'
import {
  fetchMcpPrompts,
  getMcpPrompt,
  mcpCatalogVersion,
  mcpErrorMessage,
  useMcpServers,
  type McpPrompt,
  type McpServer,
} from '../../services/mcp.js'
import {
  fetchPlugins,
  pluginErrorMessages,
  renderPluginCommand,
  usePlugins,
  type InstalledPlugin,
} from '../../services/plugins.js'
import { Button } from '../base/Button.js'
import { firstSlashToken, matchMcpFilter, slashTokenAtCaret } from './mcpInput.js'
import styles from './McpInput.module.css'

type CatalogEntry = { version: string } & (
  | { status: 'loading' }
  | { status: 'ready'; prompts: McpPrompt[] }
  | { status: 'error'; error: string }
)

const usePromptCatalog = create<{ entries: Record<string, CatalogEntry> }>(() => ({ entries: {} }))

useMcpServers.subscribe(({ servers }) => {
  const versions = new Map(servers.filter(({ enabled }) => enabled)
    .map((server) => [server.id, mcpCatalogVersion(server)]))
  usePromptCatalog.setState((state) => {
    const current = Object.entries(state.entries)
    const valid = current.filter(([id, entry]) => entry.version === versions.get(id))
    return valid.length === current.length ? state : { entries: Object.fromEntries(valid) }
  })
})

const loadPrompts = (servers: McpServer[], refresh = false) => {
  for (const server of servers) {
    const { id } = server
    const version = mcpCatalogVersion(server)
    if (!refresh && usePromptCatalog.getState().entries[id]?.version === version) {
      continue
    }
    const pending: CatalogEntry = { status: 'loading', version }
    usePromptCatalog.setState(({ entries }) => ({ entries: { ...entries, [id]: pending } }))
    const finish = (result: CatalogEntry) => {
      usePromptCatalog.setState((state) =>
        state.entries[id] === pending ? { entries: { ...state.entries, [id]: result } } : state
      )
    }
    void fetchMcpPrompts(id).then(
      ({ prompts }) => finish({ status: 'ready', version, prompts }),
      (cause: unknown) => finish({ status: 'error', version, error: mcpErrorMessage(cause) })
    )
  }
}

type Item = {
  key: string
  command: string
  prompt: Omit<McpPrompt, 'arguments'> & {
    arguments: (McpPrompt['arguments'][number] & { label?: string })[]
  }
} & ({ source: 'mcp'; server: McpServer } | { source: 'plugin'; plugin: InstalledPlugin })
type Choice = { item: Item; token: string }

const pluginIsCurrent = (plugin: InstalledPlugin, plugins: InstalledPlugin[]) =>
  plugins.some(({ id, enabled, fingerprint }) => id === plugin.id && enabled && fingerprint === plugin.fingerprint)

export const useMcpPromptMenu = ({
  servers,
  text,
  disabled,
  textareaRef,
  onExpand,
}: {
  servers: McpServer[]
  text: string
  disabled: boolean
  textareaRef: RefObject<HTMLTextAreaElement>
  onExpand: (token: string, text: string, truncated: boolean) => void
}) => {
  const t = useTranslate()
  const catalog = usePromptCatalog((state) => state.entries)
  const plugins = usePlugins((state) => state.plugins)
  const listId = useId()
  const panelRef = useRef<HTMLDivElement>(null)
  const request = useRef<AbortController | null>(null)
  const [focused, setFocused] = useState(false)
  const [caretToken, setCaretToken] = useState<string | null>(null)
  const [dismissed, setDismissed] = useState<string | null>(null)
  const [activeCommand, setActiveCommand] = useState('')
  const [choice, setChoice] = useState<Choice | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const firstToken = firstSlashToken(text)
  const item = choice?.item
  const current = item?.source === 'plugin' ? pluginIsCurrent(item.plugin, plugins) :
    item?.source === 'mcp' && servers.some((server) => server.id === item.server.id &&
      mcpCatalogVersion(server) === mcpCatalogVersion(item.server))
  const selected = !disabled && current && choice?.token === firstToken ? choice : null
  const hasPluginCommands = plugins.some(({ enabled, commands }) => enabled && commands.length > 0)
  const slashActive = !disabled && focused && caretToken !== null && caretToken === firstToken
  const open = slashActive && !selected && caretToken !== dismissed && (servers.length > 0 || hasPluginCommands)
  const menuTitle = t(hasPluginCommands ? 'pluginSlashMenu' : 'mcpPromptTemplates')

  useEffect(() => {
    if (open) {
      loadPrompts(servers)
    }
  }, [open, servers])

  useEffect(() => {
    if (slashActive) {
      void fetchPlugins().catch(() => {})
    }
  }, [slashActive])

  useEffect(() => {
    if (choice && !selected) {
      request.current?.abort()
      request.current = null
      setChoice(null)
      setBusy(false)
    }
  }, [choice, selected])
  useEffect(() => () => request.current?.abort(), [])

  const items: Item[] = []
  const failures: { id: string; alias: string; error: string }[] = []
  let loading = false
  if (open) {
    const query = caretToken.slice(1)
    for (const server of servers) {
      const entry = catalog[server.id]
      if (!entry || entry.version !== mcpCatalogVersion(server) || entry.status === 'loading') {
        loading = true
      } else if (entry.status === 'error') {
        failures.push({ id: server.id, alias: server.alias, error: entry.error })
      } else {
        for (const prompt of entry.prompts) {
          const command = `/${server.alias}:${prompt.name}`
          if (matchMcpFilter(query, command.slice(1), prompt.title, prompt.description)) {
            items.push({ key: `mcp:${server.id}:${prompt.name}`, source: 'mcp', server, prompt, command })
          }
        }
      }
    }
    for (const plugin of plugins) {
      if (!plugin.enabled) {
        continue
      }
      for (const { id, title, arguments: args } of plugin.commands) {
        const command = `/${plugin.id}:${id}`
        if (matchMcpFilter(query, command.slice(1), title, plugin.name)) {
          items.push({ key: `plugin:${command}`, source: 'plugin', plugin, command, prompt: { name: id, title, arguments: args } })
        }
      }
    }
  }

  const activeIndex = Math.max(0, items.findIndex(({ key }) => key === activeCommand))
  const activeId = open && items.length ? `${listId}-${activeIndex}` : undefined
  useEffect(() => {
    const option = activeId ? document.getElementById(activeId) : null
    const list = option?.parentElement
    if (option && list) {
      const { top, bottom } = option.getBoundingClientRect()
      const bounds = list.getBoundingClientRect()
      if (top < bounds.top) {
        list.scrollTop += top - bounds.top
      } else if (bottom > bounds.bottom) {
        list.scrollTop += bottom - bounds.bottom
      }
    }
  }, [activeId])

  const track = (target: HTMLTextAreaElement) => {
    const token = slashTokenAtCaret(target.value, target.selectionStart, target.selectionEnd)
    setCaretToken(token)
    if (token !== caretToken) {
      setActiveCommand('')
    }
    if (token !== dismissed) {
      setDismissed(null)
    }
  }

  const dismiss = (token: string | null) => {
    setDismissed(token)
    setActiveCommand('')
  }

  const cancel = () => {
    request.current?.abort()
    request.current = null
    setBusy(false)
    setChoice(null)
    textareaRef.current?.focus({ preventScroll: true })
    dismiss(firstToken)
  }

  const expand = async ({ item, token }: Choice, values: Record<string, string>) => {
    if (request.current) {
      return
    }
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setError('')
    try {
      const result = item.source === 'mcp'
        ? await getMcpPrompt(item.server.id, item.prompt.name, values, controller.signal)
        : { ...await renderPluginCommand(item.plugin.id, item.prompt.name, values, controller.signal), truncated: false }
      if (!controller.signal.aborted &&
        (item.source !== 'plugin' || pluginIsCurrent(item.plugin, usePlugins.getState().plugins))) {
        setChoice(null)
        onExpand(token, result.text, result.truncated)
        const current = textareaRef.current
        if (current) {
          track(current)
          dismiss(firstSlashToken(current.value))
        }
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(item.source === 'plugin' ? pluginErrorMessages(cause).join('\n') : mcpErrorMessage(cause))
      }
    } finally {
      if (request.current === controller) {
        request.current = null
        setBusy(false)
      }
    }
  }

  const choose = (item: Item) => {
    if (!open) {
      return
    }
    const next = { item, token: caretToken }
    setChoice(next)
    setError('')
    if (item.prompt.arguments.length === 0) {
      void expand(next, {})
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || (!open && !selected)) {
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      cancel()
    } else if (event.key === 'Enter' || (event.key === 'Tab' && !event.shiftKey && items.length)) {
      event.preventDefault()
      if (items[activeIndex]) {
        choose(items[activeIndex])
      }
    } else if (open && items.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      const step = event.key === 'ArrowDown' ? 1 : -1
      setActiveCommand(items[(activeIndex + step + items.length) % items.length].key)
    }
  }

  const panel = open || selected ? (
    <div
      ref={panelRef}
      className={styles.promptPanel}
      data-glass-surface="strong"
      onBlur={(event) => {
        if (event.relatedTarget !== textareaRef.current &&
          !event.currentTarget.contains(event.relatedTarget)) {
          setFocused(false)
        }
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.preventDefault()
          event.stopPropagation()
          cancel()
        }
      }}
    >
      {selected ? (
        <PromptForm
          item={selected.item}
          busy={busy}
          error={error}
          onExpand={(values) => void expand(selected, values)}
          onCancel={cancel}
        />
      ) : (
        <>
          <div className={styles.menuHeader}>
            <h3 className={styles.heading}>{menuTitle}</h3>
            <Button
              variant="outlined"
              size="s"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                loadPrompts(servers, true)
                void fetchPlugins().catch(() => {})
              }}
            >
              {t('mcpPromptRefresh')}
            </Button>
          </div>
          <ul id={listId} role="listbox" className={styles.list} aria-label={menuTitle}>
            {items.map((item, index) => (
              <li
                key={item.key}
                id={`${listId}-${index}`}
                role="option"
                aria-selected={index === activeIndex}
                className={clsx(styles.entry, index === activeIndex && styles.active)}
                onMouseDown={(event) => event.preventDefault()}
                onMouseMove={() => setActiveCommand(item.key)}
                onClick={() => choose(item)}
              >
                <code>{item.command}</code>
                {item.prompt.title ? <span>{item.prompt.title}</span> : null}
                {item.source === 'plugin' ? (
                  <span className={styles.hint}>{t('pluginSlashSource', { name: item.plugin.name })}</span>
                ) : null}
                {item.prompt.description ? (
                  <span className={styles.hint}>{item.prompt.description}</span>
                ) : null}
              </li>
            ))}
          </ul>
          {loading || !items.length || failures.length ? (
            <div className={clsx(styles.stack, styles.promptStatus)} role="status">
              {loading || !items.length ? (
                <p className={styles.hint}>{t(loading ? 'mcpLoading' : hasPluginCommands ? 'pluginSlashEmpty' : 'mcpNoPrompts')}</p>
              ) : null}
              {failures.map(({ id, alias, error }) => (
                <p key={id} className={styles.failure} title={error}>
                  {t('mcpPromptServerError', { alias, error })}
                </p>
              ))}
            </div>
          ) : null}
        </>
      )}
    </div>
  ) : null

  return {
    panel,
    track,
    onFocus: (target: HTMLTextAreaElement) => {
      setFocused(true)
      track(target)
    },
    onBlur: (target: EventTarget | null) => {
      if (!(target instanceof Node && panelRef.current?.contains(target))) {
        setFocused(false)
      }
    },
    onKeyDown,
    listId: open ? listId : undefined,
    activeId,
  }
}

const PromptForm = ({
  item,
  busy,
  error,
  onExpand,
  onCancel,
}: {
  item: Item
  busy: boolean
  error: string
  onExpand: (values: Record<string, string>) => void
  onCancel: () => void
}) => {
  const t = useTranslate()
  const [values, setValues] = useState<Record<string, string>>({})
  const firstField = useRef<HTMLInputElement>(null)
  const form = useRef<HTMLFormElement>(null)
  const hintId = useId()
  const maxLength = item.source === 'plugin' ? 4096 : 2000
  useEffect(() => {
    (firstField.current ?? form.current)?.focus({ preventScroll: true })
  }, [])
  return (
    <form
      ref={form}
      tabIndex={-1}
      className={styles.stack}
      onSubmit={(event) => {
        event.preventDefault()
        if (!busy) {
          onExpand(values)
        }
      }}
    >
      <h3 className={styles.heading}><code>{item.command}</code></h3>
      {item.source === 'plugin' ? (
        <span className={styles.hint}>{t('pluginSlashSource', { name: item.plugin.name })}</span>
      ) : null}
      {item.prompt.arguments.map(({ name, label = name, description, required }, index) => (
        <label key={name} className={styles.field}>
          {required ? t('mcpPromptRequired', { name: label }) : label}
          <input
            ref={index === 0 ? firstField : undefined}
            className={styles.control}
            required={required}
            readOnly={busy}
            maxLength={maxLength}
            aria-describedby={description ? `${hintId}-${index}` : undefined}
            value={Object.hasOwn(values, name) ? values[name] : ''}
            onChange={(event) => setValues({ ...values, [name]: event.target.value.slice(0, maxLength) })}
          />
          {description ? (
            <span id={`${hintId}-${index}`} className={styles.hint}>{description}</span>
          ) : null}
        </label>
      ))}
      {busy ? <p className={styles.hint} role="status">{t('mcpLoading')}</p> : null}
      {error ? <p className={styles.error} role="alert">{error}</p> : null}
      <div className={styles.actions}>
        <Button variant="outlined" size="s" onClick={onCancel}>{t('cancel')}</Button>
        <Button type="submit" size="s" aria-disabled={busy}>{t('mcpExpand')}</Button>
      </div>
    </form>
  )
}
