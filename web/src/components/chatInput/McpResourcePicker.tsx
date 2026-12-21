import { useEffect, useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { formatSize } from '../../services/attachments.js'
import {
  fetchMcpResources,
  mcpCatalogVersion,
  mcpErrorMessage,
  readMcpResource,
  type McpResourceCatalog,
  type McpResourceTemplate,
  type McpServer,
} from '../../services/mcp.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { expandUriTemplate, matchMcpFilter, uriTemplateFields } from './mcpInput.js'
import styles from './McpInput.module.css'

export const McpResourcePicker = ({
  servers,
  onClose,
  onInsert,
}: {
  servers: McpServer[]
  onClose: () => void
  onInsert: (text: string, truncated: boolean) => void
}) => {
  const t = useTranslate()
  // 只有一个服务时直接选上
  const [serverId, setServerId] = useState(servers.length === 1 ? servers[0].id : '')
  const server = servers.find(({ id }) => id === serverId)

  return (
    <Modal
      title={t('mcpResources')}
      className={styles.resourceDialog}
      mainClassName={styles.stack}
      onClose={onClose}
      closable
      trapFocus
    >
      <label className={styles.field}>
        {t('mcpResourceServer')}
        <select
          className={styles.control}
          data-modal-initial-focus
          value={server?.id ?? ''}
          onChange={(event) => setServerId(event.target.value)}
        >
          <option value="">{t('mcpChooseServer')}</option>
          {servers.map(({ id, alias, status }) => {
            const title = status.serverInfo?.title || status.serverInfo?.name
            return (
              <option key={id} value={id}>
                {title && title !== alias ? t('mcpServerOption', { alias, title }) : alias}
              </option>
            )
          })}
        </select>
      </label>
      {server ? (
        <ResourceList key={`${server.id}:${mcpCatalogVersion(server)}`} server={server} onInsert={onInsert} />
      ) : null}
    </Modal>
  )
}

const ResourceList = ({
  server,
  onInsert,
}: {
  server: McpServer
  onInsert: (text: string, truncated: boolean) => void
}) => {
  const t = useTranslate()
  const [catalog, setCatalog] = useState<McpResourceCatalog | null>(null)
  const [error, setError] = useState('')
  const [filter, setFilter] = useState('')
  const [template, setTemplate] = useState<McpResourceTemplate | null>(null)
  const [reading, setReading] = useState(false)
  const request = useRef<AbortController | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    void fetchMcpResources(server.id, controller.signal).then(
      (result) => {
        if (!controller.signal.aborted) {
          setCatalog(result)
        }
      },
      (cause: unknown) => {
        if (!controller.signal.aborted) {
          setError(mcpErrorMessage(cause))
        }
      }
    )
    return () => {
      controller.abort()
      request.current?.abort()
    }
  }, [server.id])

  const read = async (uri: string) => {
    if (request.current) {
      return
    }
    const controller = new AbortController()
    request.current = controller
    setReading(true)
    setError('')
    try {
      const result = await readMcpResource(server.id, uri, controller.signal)
      if (!controller.signal.aborted) {
        onInsert(
          `${t('mcpResourceHeader', { alias: server.alias, uri: result.uri })}\n${result.text}`,
          result.truncated
        )
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(mcpErrorMessage(cause))
      }
    } finally {
      request.current = null
      if (!controller.signal.aborted) {
        setReading(false)
      }
    }
  }
  const resources = catalog?.resources.filter((item) =>
    matchMcpFilter(filter, item.title, item.name, item.uri, item.description, item.mimeType)
  ) ?? []
  const templates = catalog?.templates.filter((item) =>
    matchMcpFilter(filter, item.title, item.name, item.uriTemplate, item.description, item.mimeType)
  ) ?? []

  return (
    <>
      {(!catalog && !error) || reading ? (
        <p className={styles.hint} role="status">{t('mcpLoading')}</p>
      ) : null}
      {error ? <p className={styles.error} role="alert">{error}</p> : null}
      {catalog && !template ? (
        <>
          <input
            className={styles.control}
            type="search"
            aria-label={t('mcpResourceFilter')}
            placeholder={t('mcpResourceFilter')}
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
          {!resources.length && !templates.length ? (
            <p className={styles.hint} role="status">{t('mcpNoResources')}</p>
          ) : null}
          {resources.length ? (
            <ul className={styles.list} aria-label={t('mcpResources')}>
              {resources.map((item) => (
                <li key={item.uri}>
                  <button
                    type="button"
                    className={styles.entry}
                    disabled={reading}
                    onClick={() => void read(item.uri)}
                  >
                    <span>{item.title || item.name}</span>
                    <code>{item.uri}</code>
                    <span className={styles.hint}>
                      {[item.mimeType, item.size === undefined ? undefined : formatSize(item.size)]
                        .filter(Boolean).join(' · ')}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          {templates.length ? (
            <section className={styles.stack} aria-label={t('mcpResourceTemplates')}>
              <h3 className={styles.heading}>{t('mcpResourceTemplates')}</h3>
              <ul className={styles.list}>
                {templates.map((item) => (
                  <li key={item.uriTemplate}>
                    <button
                      type="button"
                      className={styles.entry}
                      disabled={reading}
                      onClick={() => {
                        setError('')
                        setTemplate(item)
                      }}
                    >
                      <span>{item.title || item.name}</span>
                      <code>{item.uriTemplate}</code>
                      {item.mimeType ? <span className={styles.hint}>{item.mimeType}</span> : null}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </>
      ) : null}
      {template ? (
        <ResourceTemplate
          template={template}
          reading={reading}
          onRead={(uri) => void read(uri)}
          onBack={() => {
            setError('')
            setTemplate(null)
          }}
        />
      ) : null}
    </>
  )
}

const ResourceTemplate = ({
  template,
  reading,
  onRead,
  onBack,
}: {
  template: McpResourceTemplate
  reading: boolean
  onRead: (uri: string) => void
  onBack: () => void
}) => {
  const t = useTranslate()
  const [values, setValues] = useState<Record<string, string>>({})
  const fields = uriTemplateFields(template.uriTemplate)
  const uri = expandUriTemplate(template.uriTemplate, values)
  const firstField = useRef<HTMLInputElement>(null)
  const form = useRef<HTMLFormElement>(null)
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
        if (!reading) {
          onRead(uri)
        }
      }}
    >
      <h3 className={styles.heading}>{template.title || template.name}</h3>
      {fields.map((field, index) => (
        <label className={styles.field} key={field}>
          {field}
          <input
            ref={index === 0 ? firstField : undefined}
            className={styles.control}
            readOnly={reading}
            value={Object.hasOwn(values, field) ? values[field] : ''}
            onChange={(event) => setValues({ ...values, [field]: event.target.value })}
          />
        </label>
      ))}
      <div className={styles.field}>
        {t('mcpResourceUriPreview')}
        <code>{uri}</code>
      </div>
      <div className={styles.actions}>
        <Button variant="outlined" size="s" disabled={reading} onClick={onBack}>
          {t('mcpResourceBack')}
        </Button>
        <Button type="submit" size="s" disabled={reading}>{t('mcpResourceInsert')}</Button>
      </div>
    </form>
  )
}
