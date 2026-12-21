import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire, registerHooks, stripTypeScriptTypes } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'
import path from 'node:path'
// 从仓库根运行。PDF 取文字用真实 pdf.js（Node 里用 legacy 版）；扫描页转图片要浏览器画布，另在浏览器里验。
const here = pathToFileURL(path.resolve('web/src') + path.sep)
registerHooks({
  resolve(spec, ctx, next) {
    if (ctx.parentURL?.startsWith(here.href) && spec.startsWith('.') && spec.endsWith('.js')) {
      return { url: new URL(spec, ctx.parentURL).href.replace(/\.js$/, '.ts'), shortCircuit: true }
    }
    return next(spec, ctx)
  },
  load(url, ctx, next) {
    if (url.startsWith(here.href) && url.endsWith('.ts')) {
      const source = stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), { mode: 'transform' })
      return { format: 'module', source, shortCircuit: true }
    }
    return next(url, ctx)
  },
})
const deps = createRequire(path.join(process.env.INKFALL_DEPS || path.resolve('web'), 'package.json'))
const pdfjsDir = path.dirname(deps.resolve('pdfjs-dist/package.json'))
const pdfjs = await import(pathToFileURL(path.join(pdfjsDir, 'legacy/build/pdf.mjs')).href)
pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(path.join(pdfjsDir, 'legacy/build/pdf.worker.mjs')).href
const { readPdf } = await import(new URL('services/pdfConvert.ts', here))
const { DocumentError } = await import(new URL('services/fileConvert.ts', here))

/** 手写一个最小 PDF：每个元素是一页的文字行，空数组 = 没有文字层的页（像扫描件） */
const makePdf = (pages) => {
  const objects = []
  const add = (body) => objects.push(body) // 编号 = 下标 + 1
  add('<< /Type /Catalog /Pages 2 0 R >>')
  add('') // 页树，最后补
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  const kids = []
  for (const lines of pages) {
    const ops = lines.map((line, i) => `BT /F1 12 Tf 72 ${720 - i * 20} Td (${line}) Tj ET`).join('\n')
    add(`<< /Length ${ops.length} >>\nstream\n${ops}\nendstream`)
    const content = objects.length
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${content} 0 R >>`)
    kids.push(`${objects.length} 0 R`)
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`
  let out = '%PDF-1.4\n'
  const offsets = []
  objects.forEach((body, i) => {
    offsets.push(out.length)
    out += `${i + 1} 0 obj\n${body}\nendobj\n`
  })
  const xref = out.length
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  out += offsets.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return new TextEncoder().encode(out)
}

test('PDF：逐页取文字，每页一节，同一页的行分开；没有文字层的页记下页码', async () => {
  const result = await readPdf(makePdf([['Inventory report', 'A19 total 131'], [], ['Last page']]), pdfjs)
  assert.equal(result.pageCount, 3)
  assert.deepEqual(result.emptyPages, [2])
  assert.match(result.text, /## 第 1 页\nInventory report\nA19 total 131/)
  assert.match(result.text, /## 第 3 页\nLast page/)
  assert.ok(!result.text.includes('第 2 页'), '没有文字的页不占一节')
})

test('PDF：全是扫描页时文字为空；坏文件报 invalid', async () => {
  const scanned = await readPdf(makePdf([[], []]), pdfjs)
  assert.equal(scanned.text, '')
  assert.deepEqual(scanned.emptyPages, [1, 2])
  await assert.rejects(readPdf(new TextEncoder().encode('不是 PDF'), pdfjs),
    (error) => error instanceof DocumentError && error.reason === 'invalid')
})

test('PDF：读取组件没加载上（worker 起不来）不说成文件坏了', async () => {
  const { ConverterUnavailable } = await import(new URL('services/fileConvert.ts', here))
  const brokenLib = { getDocument: () => ({
    promise: Promise.reject(new Error('Setting up fake worker failed: "Failed to fetch dynamically imported module"')),
    destroy: async () => {},
  }) }
  await assert.rejects(readPdf(new Uint8Array([1]), brokenLib), (error) => error instanceof ConverterUnavailable)
})
