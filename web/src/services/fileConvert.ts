import { strFromU8, unzipSync } from 'fflate'

/**
 * 附件上传前的转换（2026-12-20 用户选了第一、二档）：
 * - Word / Excel / PPT / EPUB 是压缩包里装着 XML，在页面里取出文字，按纯文本上传；排版和图片不保留，开头写明。
 * - SVG 本来就是文本，按文本上传（不当图片看）。
 * - BMP / AVIF / ICO 后端认不出，在页面里画成 PNG 再上传（见 convertImageToPng，要浏览器）。
 * 不加依赖：解压用项目已有的 fflate，XML 用小的标签扫描，不用 DOMParser（测试在 Node 里跑）。
 */
export type ConvertKind = 'document' | 'image' | 'text' | 'pdf'

const DOCUMENT_EXTS = new Set(['docx', 'xlsx', 'pptx', 'epub'])
const IMAGE_EXTS = new Set(['bmp', 'dib', 'avif', 'ico'])
const TEXT_EXTS = new Set(['svg'])

const extOf = (name: string) => {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

export const convertKind = (name: string): ConvertKind | null => {
  const ext = extOf(name)
  return ext === 'pdf' ? 'pdf'
    : DOCUMENT_EXTS.has(ext) ? 'document' : IMAGE_EXTS.has(ext) ? 'image' : TEXT_EXTS.has(ext) ? 'text' : null
}

/** invalid：不是这种文档或已损坏；empty：取不到文字；tooLarge：解压后太大；encrypted：PDF 加了密码 */
export class DocumentError extends Error {
  constructor(readonly reason: 'invalid' | 'empty' | 'tooLarge' | 'encrypted') {
    super(`document ${reason}`)
    this.name = 'DocumentError'
  }
}

/** 读取组件（pdf.js 及其 worker）没加载上：不是文件的问题，重启工作台通常就好 */
export class ConverterUnavailable extends Error {
  constructor() {
    super('converter unavailable')
  }
}

export const convertErrorKey = (error: unknown): ConvertError['key'] => {
  if (error instanceof ConverterUnavailable) {
    return 'uploadConvertLoaderFailed'
  }
  const reason = error instanceof DocumentError ? error.reason : 'invalid'
  return reason === 'empty' ? 'uploadConvertEmpty' : reason === 'tooLarge' ? 'uploadConvertTooLarge'
    : reason === 'encrypted' ? 'uploadConvertEncrypted' : 'uploadConvertFailed'
}

/** 解压后合计上限，防压缩炸弹 */
const MAX_UNZIPPED_BYTES = 50 * 1024 * 1024

const NAMED_ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", nbsp: ' ' }

const decodeEntities = (text: string) =>
  text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole
  })

type Token = { tag: string; close: boolean; selfClose: boolean; attrs: string } | { text: string }

/** 很小的 XML / XHTML 扫描：只分出标签和文字，够取正文用 */
function* tokens(xml: string): Generator<Token> {
  const pattern = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<[?!][^>]*>|<(\/?)([\w:.-]+)([^>]*?)(\/?)>|([^<]+)/g
  for (const match of xml.matchAll(pattern)) {
    if (match[1] !== undefined) {
      yield { text: match[1] }
    } else if (match[3]) {
      yield { tag: match[3].toLowerCase(), close: match[2] === '/', selfClose: match[5] === '/', attrs: match[4] ?? '' }
    } else if (match[6] !== undefined) {
      yield { text: decodeEntities(match[6]) }
    }
  }
}

const attr = (attrs: string, name: string) =>
  new RegExp(`(?:^|\\s)${name}\\s*=\\s*["']([^"']*)["']`, 'i').exec(attrs)?.[1]

const tidy = (text: string) => text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()

/** 读压缩包里要用的几个文件；不是压缩包、解压后过大都报错 */
const openZip = (bytes: Uint8Array, wanted: (name: string) => boolean): Record<string, string> => {
  let total = 0
  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(bytes, {
      filter: (file) => {
        if (!wanted(file.name)) {
          return false
        }
        total += file.originalSize
        if (total > MAX_UNZIPPED_BYTES) {
          throw new DocumentError('tooLarge')
        }
        return true
      },
    })
  } catch (error) {
    throw error instanceof DocumentError ? error : new DocumentError('invalid')
  }
  return Object.fromEntries(Object.entries(files).map(([name, data]) => [name, strFromU8(data)]))
}

/** 关系文件：编号 → 目标路径（相对 base 目录解析） */
const relations = (xml: string | undefined, base: string) => {
  const map = new Map<string, string>()
  for (const token of tokens(xml ?? '')) {
    if ('tag' in token && token.tag === 'relationship') {
      const id = attr(token.attrs, 'Id')
      const target = attr(token.attrs, 'Target')
      if (id && target) {
        map.set(id, resolvePath(base, target))
      }
    }
  }
  return map
}

const resolvePath = (base: string, target: string) => {
  const parts = target.startsWith('/') ? [] : base.split('/').filter(Boolean)
  for (const part of target.split('/')) {
    if (part === '..') {
      parts.pop()
    } else if (part && part !== '.') {
      parts.push(part)
    }
  }
  return parts.join('/')
}

const wordText = (xml: string) => {
  let out = ''
  let inText = false
  let cell: string[] | null = null
  let row: string[] | null = null
  let paragraph = ''
  for (const token of tokens(xml)) {
    if ('text' in token) {
      if (inText) {
        paragraph += token.text
      }
      continue
    }
    const { tag, close, selfClose } = token
    if (tag === 'w:t') {
      inText = !close && !selfClose
    } else if (tag === 'w:tab' && !close) {
      paragraph += '\t'
    } else if ((tag === 'w:br' || tag === 'w:cr') && !close) {
      paragraph += '\n'
    } else if (tag === 'w:p' && (close || selfClose)) {
      if (cell) {
        cell.push(paragraph)
      } else {
        out += `${paragraph}\n`
      }
      paragraph = ''
    } else if (tag === 'w:tr') {
      if (!close) {
        row = []
      } else if (row) {
        out += `${row.join(' | ')}\n`
        row = null
      }
    } else if (tag === 'w:tc') {
      if (!close) {
        cell = []
      } else if (cell) {
        row?.push(cell.join(' ').trim())
        cell = null
      }
    }
  }
  return out
}

/** 某个元素里所有文字拼起来（共享字符串、行内字符串） */
const innerTexts = (xml: string, item: string, textTag: string) => {
  const items: string[] = []
  let current: string | null = null
  let inText = false
  for (const token of tokens(xml)) {
    if ('text' in token) {
      if (current !== null && inText) {
        current += token.text
      }
    } else if (token.tag === item) {
      if (!token.close && !token.selfClose) {
        current = ''
      } else if (token.close && current !== null) {
        items.push(current)
        current = null
      } else if (token.selfClose) {
        items.push('')
      }
    } else if (token.tag === textTag) {
      inText = !token.close && !token.selfClose
    }
  }
  return items
}

const columnIndex = (ref: string | undefined) => {
  const letters = /^[A-Z]+/i.exec(ref ?? '')?.[0].toUpperCase() ?? ''
  let index = 0
  for (const letter of letters) {
    index = index * 26 + letter.charCodeAt(0) - 64
  }
  return index - 1
}

const sheetText = (xml: string, shared: string[]) => {
  const rows: string[] = []
  let cells: string[] = []
  let cell: { col: number; type: string } | null = null
  let value = ''
  let inValue = false
  for (const token of tokens(xml)) {
    if ('text' in token) {
      if (inValue) {
        value += token.text
      }
      continue
    }
    const { tag, close, selfClose } = token
    if (tag === 'row') {
      if (!close && !selfClose) {
        cells = []
      } else {
        rows.push(cells.join('\t').replace(/\t+$/, ''))
      }
    } else if (tag === 'c') {
      if (!close) {
        cell = { col: columnIndex(attr(token.attrs, 'r')), type: attr(token.attrs, 't') ?? '' }
        value = ''
      }
      if ((close || selfClose) && cell) {
        const text = cell.type === 's' ? (shared[Number(value)] ?? '')
          : cell.type === 'b' ? (value === '1' ? 'TRUE' : 'FALSE')
            : value
        const col = cell.col >= 0 ? cell.col : cells.length
        while (cells.length < col) {
          cells.push('')
        }
        cells[col] = text.replace(/[\t\n]+/g, ' ')
        cell = null
      }
    } else if (tag === 'v' || tag === 't') {
      inValue = !close && !selfClose && cell !== null
    }
  }
  return rows.join('\n').trim()
}

const excelText = (files: Record<string, string>) => {
  const workbook = files['xl/workbook.xml']
  if (!workbook) {
    throw new DocumentError('invalid')
  }
  const rels = relations(files['xl/_rels/workbook.xml.rels'], 'xl')
  const shared = innerTexts(files['xl/sharedStrings.xml'] ?? '', 'si', 't')
  const sections: string[] = []
  for (const token of tokens(workbook)) {
    if ('tag' in token && token.tag === 'sheet') {
      const name = attr(token.attrs, 'name') ?? ''
      const target = rels.get(attr(token.attrs, 'r:id') ?? '')
      const xml = target ? files[target] : undefined
      sections.push(`## 工作表：${name}\n${(xml && sheetText(xml, shared)) || '（空）'}`)
    }
  }
  return sections.join('\n\n')
}

const slideText = (xml: string) => {
  let out = ''
  let paragraph = ''
  let inText = false
  for (const token of tokens(xml)) {
    if ('text' in token) {
      if (inText) {
        paragraph += token.text
      }
    } else if (token.tag === 'a:t') {
      inText = !token.close && !token.selfClose
    } else if (token.tag === 'a:br' && !token.close) {
      paragraph += '\n'
    } else if (token.tag === 'a:p' && (token.close || token.selfClose)) {
      if (paragraph.trim()) {
        out += `${paragraph}\n`
      }
      paragraph = ''
    }
  }
  return out.trim()
}

const pptText = (files: Record<string, string>) => {
  const presentation = files['ppt/presentation.xml']
  if (!presentation) {
    throw new DocumentError('invalid')
  }
  const rels = relations(files['ppt/_rels/presentation.xml.rels'], 'ppt')
  const slides: string[] = []
  for (const token of tokens(presentation)) {
    if ('tag' in token && token.tag === 'p:sldid') {
      const target = rels.get(attr(token.attrs, 'r:id') ?? '')
      if (target && files[target] !== undefined) {
        slides.push(files[target])
      }
    }
  }
  return slides.map((xml, index) => `## 第 ${index + 1} 页\n${slideText(xml) || '（这一页没有文字）'}`).join('\n\n')
}

const BLOCK_TAGS = new Set(['p', 'div', 'br', 'li', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'section', 'article', 'dt', 'dd'])
const SKIP_TAGS = new Set(['head', 'script', 'style'])

const htmlText = (html: string) => {
  let out = ''
  let skipping = 0
  for (const token of tokens(html)) {
    if ('text' in token) {
      if (!skipping) {
        out += token.text.replace(/\s+/g, ' ')
      }
    } else if (SKIP_TAGS.has(token.tag) && !token.selfClose) {
      skipping = Math.max(0, skipping + (token.close ? -1 : 1))
    } else if (BLOCK_TAGS.has(token.tag) && (token.close || token.selfClose || token.tag === 'br')) {
      out += '\n'
    }
  }
  return out.split('\n').map((line) => line.trim()).join('\n')
}

const epubText = (bytes: Uint8Array) => {
  const meta = openZip(bytes, (name) => name === 'META-INF/container.xml')
  let opfPath = ''
  for (const token of tokens(meta['META-INF/container.xml'] ?? '')) {
    if ('tag' in token && token.tag === 'rootfile') {
      opfPath = attr(token.attrs, 'full-path') ?? ''
      break
    }
  }
  if (!opfPath) {
    throw new DocumentError('invalid')
  }
  const base = opfPath.split('/').slice(0, -1).join('/')
  const files = openZip(bytes, (name) => name === opfPath || /\.x?html?$/i.test(name))
  const manifest = new Map<string, string>()
  const spine: string[] = []
  for (const token of tokens(files[opfPath] ?? '')) {
    if ('tag' in token && token.tag === 'item') {
      const id = attr(token.attrs, 'id')
      const href = attr(token.attrs, 'href')
      if (id && href) {
        manifest.set(id, resolvePath(base, decodeURIComponent(href)))
      }
    } else if ('tag' in token && token.tag === 'itemref') {
      const id = attr(token.attrs, 'idref')
      if (id) {
        spine.push(id)
      }
    }
  }
  return spine.flatMap((id) => {
    const path = manifest.get(id)
    return path && files[path] !== undefined ? [htmlText(files[path])] : []
  }).join('\n\n')
}

const KIND_LABEL: Record<string, string> = { docx: 'Word 文档', xlsx: 'Excel 表格', pptx: 'PPT 演示文稿', epub: 'EPUB 电子书' }

/** Word / Excel / PPT / EPUB 取出纯文字；开头一行写明来源和没保留的东西 */
export const extractDocumentText = (name: string, bytes: Uint8Array): string => {
  const ext = extOf(name)
  let body: string
  if (ext === 'docx') {
    const files = openZip(bytes, (entry) => entry === 'word/document.xml')
    if (files['word/document.xml'] === undefined) {
      throw new DocumentError('invalid')
    }
    body = wordText(files['word/document.xml'])
  } else if (ext === 'xlsx') {
    body = excelText(openZip(bytes, (entry) => entry.startsWith('xl/') && entry.endsWith('.xml') || entry.endsWith('.rels')))
  } else if (ext === 'pptx') {
    body = pptText(openZip(bytes, (entry) =>
      entry === 'ppt/presentation.xml' || entry === 'ppt/_rels/presentation.xml.rels' || /^ppt\/slides\/slide\d+\.xml$/.test(entry)))
  } else if (ext === 'epub') {
    body = epubText(bytes)
  } else {
    throw new DocumentError('invalid')
  }
  const text = tidy(body)
  if (!text || /^(?:##[^\n]*\n(?:（空）|（这一页没有文字）)\s*)+$/.test(text)) {
    throw new DocumentError('empty')
  }
  return `（工作台已从${KIND_LABEL[ext]}「${name}」取出文字，排版、图片和公式没有保留。）\n\n${text}\n`
}

/** BMP / AVIF / ICO 画成 PNG（浏览器解码）。解不出来时抛错 */
export const convertImageToPng = async (file: File): Promise<File> => {
  const bitmap = await createImageBitmap(file)
  try {
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const context = canvas.getContext('2d')
    if (!context) {
      throw new Error('canvas unavailable')
    }
    context.drawImage(bitmap, 0, 0)
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
    if (!blob) {
      throw new Error('png encode failed')
    }
    return new File([blob], file.name, { type: 'image/png', lastModified: file.lastModified })
  } finally {
    bitmap.close()
  }
}

/** 上传前转换：返回要上传的文件（不需要转换就原样返回；PDF 可能是文字＋几张扫描页图片） */
export const prepareUploadFile = async (file: File): Promise<File | File[]> => {
  const kind = convertKind(file.name)
  if (kind === 'pdf') {
    // pdf.js 不小，用到才加载
    const { convertPdf } = await import('./pdfConvert.js').catch(() => {
      throw new ConverterUnavailable()
    })
    return convertPdf(file)
  }
  if (kind === 'document') {
    const text = extractDocumentText(file.name, new Uint8Array(await file.arrayBuffer()))
    return new File([text], file.name, { type: 'text/plain', lastModified: file.lastModified })
  }
  if (kind === 'image') {
    return convertImageToPng(file)
  }
  if (kind === 'text') {
    return new File([file], file.name, { type: 'text/plain', lastModified: file.lastModified })
  }
  return file
}

/** 转换后的纯文本上限，和后端一致 */
const MAX_TEXT_BYTES = 5 * 1024 * 1024

export type ConvertError = {
  key: 'uploadConvertFailed' | 'uploadConvertEmpty' | 'uploadConvertTooLarge' | 'uploadConvertTextTooLarge' | 'uploadConvertEncrypted'
    | 'uploadConvertLoaderFailed'
  params: { name: string }
}

/** 整批转换；任何一个失败就整批不加，报出是哪个文件、为什么 */
export const convertFiles = async (files: File[]): Promise<{ files: File[]; error?: undefined } | { error: ConvertError }> => {
  const out: File[] = []
  for (const file of files) {
    const name = file.name
    try {
      const prepared = [await prepareUploadFile(file)].flat()
      const kind = convertKind(name)
      if ((kind === 'document' || kind === 'pdf') && prepared.some((item) => item.type === 'text/plain' && item.size > MAX_TEXT_BYTES)) {
        return { error: { key: 'uploadConvertTextTooLarge', params: { name } } }
      }
      out.push(...prepared)
    } catch (error) {
      return { error: { key: convertErrorKey(error), params: { name } } }
    }
  }
  return { files: out }
}
