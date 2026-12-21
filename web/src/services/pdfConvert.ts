import type { PDFPageProxy } from 'pdfjs-dist'
import { ConverterUnavailable, DocumentError } from './fileConvert.js'

/**
 * PDF 附件（2026-12-20 用户要求支持，引入 Mozilla pdf.js，Apache-2.0）：
 * - 有文字层的页取出文字，按页分节；
 * - 没有文字层的页（多半是扫描件）画成 PNG 另附，模型用现有的识图工具读；最多画 MAX_SCANNED_PAGES 页。
 * pdf.js 按需加载（不进首屏），字体映射表（cmaps）和图片解码器（wasm）随前端一起打包在 pdfjs/ 下，离线可用。
 */
type PdfLib = typeof import('pdfjs-dist')

/** 一页少于这么多个非空白字符，就当它没有文字层 */
const MIN_PAGE_CHARS = 5
export const MAX_SCANNED_PAGES = 10
/** 扫描页画成图片的宽度（像素），够识字又不太大 */
const RENDER_WIDTH = 1600

export type PdfText = { text: string; pageCount: number; emptyPages: number[] }

const pageText = async (page: PDFPageProxy) => {
  const content = await page.getTextContent()
  let text = ''
  for (const item of content.items) {
    if ('str' in item) {
      text += item.str + (item.hasEOL ? '\n' : '')
    }
  }
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

/** 逐页取文字。onEmptyPage：没有文字层的页交给调用方（浏览器里画成图片） */
export const readPdf = async (
  data: Uint8Array,
  lib: PdfLib,
  options: { cMapUrl?: string; wasmUrl?: string; onEmptyPage?: (page: PDFPageProxy, pageNumber: number) => Promise<void> } = {}
): Promise<PdfText> => {
  const task = lib.getDocument({
    data,
    ...(options.cMapUrl ? { cMapUrl: options.cMapUrl, cMapPacked: true } : {}),
    ...(options.wasmUrl ? { wasmUrl: options.wasmUrl } : {}),
    verbosity: 0,
  })
  let doc
  try {
    doc = await task.promise
  } catch (error) {
    await task.destroy()
    // worker 脚本没加载上（比如产物的 MIME 不对）时 pdf.js 报这类错：不是文件坏了
    if (error instanceof Error && /fake worker|dynamically imported module|worker/i.test(error.message)) {
      throw new ConverterUnavailable()
    }
    throw new DocumentError(error instanceof Error && error.name === 'PasswordException' ? 'encrypted' : 'invalid')
  }
  try {
    const sections: string[] = []
    const emptyPages: number[] = []
    for (let number = 1; number <= doc.numPages; number++) {
      const page = await doc.getPage(number)
      const text = await pageText(page)
      if (text.replace(/\s/g, '').length < MIN_PAGE_CHARS) {
        emptyPages.push(number)
        await options.onEmptyPage?.(page, number)
      } else {
        sections.push(`## 第 ${number} 页\n${text}`)
      }
      page.cleanup()
    }
    return { text: sections.join('\n\n'), pageCount: doc.numPages, emptyPages }
  } finally {
    await task.destroy()
  }
}

const renderPagePng = async (page: PDFPageProxy, name: string): Promise<File> => {
  const base = page.getViewport({ scale: 1 })
  const viewport = page.getViewport({ scale: Math.min(3, RENDER_WIDTH / base.width) })
  const canvas = document.createElement('canvas')
  canvas.width = Math.ceil(viewport.width)
  canvas.height = Math.ceil(viewport.height)
  const context = canvas.getContext('2d')
  if (!context) {
    throw new Error('canvas unavailable')
  }
  // 扫描件可能是透明底，先铺白
  context.fillStyle = '#fff'
  context.fillRect(0, 0, canvas.width, canvas.height)
  await page.render({ canvas, canvasContext: context, viewport }).promise
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
  if (!blob) {
    throw new Error('png encode failed')
  }
  return new File([blob], name, { type: 'image/png' })
}

let libPromise: Promise<PdfLib> | null = null

/** 浏览器里按需加载 pdf.js；worker、cmaps、wasm 在前端产物的 pdfjs/ 目录 */
const loadLib = () => {
  libPromise ??= import('pdfjs-dist').then((lib) => {
    lib.GlobalWorkerOptions.workerSrc = new URL('pdfjs/pdf.worker.min.mjs', document.baseURI).href
    return lib
  }, () => {
    // 加载失败不缓存，下次再试
    libPromise = null
    throw new ConverterUnavailable()
  })
  return libPromise
}

/** 页码列成「第 2、5、9 页」 */
const pageList = (pages: number[]) => `第 ${pages.join('、')} 页`

/** 一个 PDF 变成要上传的文件：一份文字（有文字层时）＋扫描页的图片 */
export const convertPdf = async (file: File): Promise<File[]> => {
  const lib = await loadLib()
  const stem = file.name.replace(/\.pdf$/i, '')
  const images: File[] = []
  const result = await readPdf(new Uint8Array(await file.arrayBuffer()), lib, {
    cMapUrl: new URL('pdfjs/cmaps/', document.baseURI).href,
    wasmUrl: new URL('pdfjs/wasm/', document.baseURI).href,
    onEmptyPage: async (page, number) => {
      if (images.length < MAX_SCANNED_PAGES) {
        images.push(await renderPagePng(page, `${stem}-第${number}页.png`))
      }
    },
  })
  const rendered = result.emptyPages.slice(0, images.length)
  const skipped = result.emptyPages.slice(images.length)
  if (!result.text && images.length === 0) {
    throw new DocumentError('empty')
  }
  if (!result.text) {
    return images
  }
  const notes = [
    rendered.length ? `${pageList(rendered)}没有文字层（可能是扫描件），已转成图片另附` : '',
    skipped.length ? `${pageList(skipped)}也没有文字层，超过 ${MAX_SCANNED_PAGES} 页没有转换` : '',
  ].filter(Boolean)
  const header = `（工作台已从 PDF「${file.name}」取出文字，共 ${result.pageCount} 页。` +
    `${notes.length ? `${notes.join('；')}。` : ''}排版、图片和公式没有保留。）`
  const text = new File([`${header}\n\n${result.text}\n`], file.name, { type: 'text/plain', lastModified: file.lastModified })
  return [text, ...images]
}
