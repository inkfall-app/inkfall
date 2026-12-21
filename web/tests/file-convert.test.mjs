import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire, registerHooks, stripTypeScriptTypes } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'
import path from 'node:path'
// 从仓库根运行。附件转换的纯函数：Word / Excel / PPT / EPUB 取文字。图片转 PNG 要浏览器，另在浏览器里验。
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
const { zipSync, strToU8 } = deps('fflate')
const { extractDocumentText, convertKind, DocumentError, convertFiles } = await import(new URL('services/fileConvert.ts', here))

const zip = (files) => zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])))

test('哪些文件要转换、转成什么', () => {
  assert.equal(convertKind('报告.DOCX'), 'document')
  for (const name of ['a.xlsx', 'a.pptx', 'a.epub']) assert.equal(convertKind(name), 'document')
  for (const name of ['a.bmp', 'a.avif', 'a.ico', 'a.dib']) assert.equal(convertKind(name), 'image')
  assert.equal(convertKind('图.svg'), 'text')
  assert.equal(convertKind('扫描.PDF'), 'pdf')
  for (const name of ['a.txt', 'a.png', 'a.doc']) assert.equal(convertKind(name), null)
})

test('Word：段落分行，表格一行一行、单元格用 | 隔开，实体还原', () => {
  const xml = '<w:document><w:body>' +
    '<w:p><w:r><w:t>第一段</w:t></w:r><w:r><w:t xml:space="preserve"> 接着</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>A&amp;B &lt;x&gt;</w:t><w:tab/><w:t>制表</w:t><w:br/><w:t>换行</w:t></w:r></w:p>' +
    '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>名称</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>数量</w:t></w:r></w:p></w:tc></w:tr>' +
    '<w:tr><w:tc><w:p><w:r><w:t>A19</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>131</w:t></w:r></w:p></w:tc></w:tr></w:tbl>' +
    '</w:body></w:document>'
  const text = extractDocumentText('报告.docx', zip({ 'word/document.xml': xml, '[Content_Types].xml': '<x/>' }))
  assert.match(text, /^（工作台已从Word 文档「报告.docx」取出文字/)
  assert.match(text, /第一段 接着\n/)
  assert.match(text, /A&B <x>\t制表\n换行/)
  assert.match(text, /名称 \| 数量\nA19 \| 131/)
})

test('Excel：每个工作表一节，单元格按列号对齐，用制表符隔开；共享字符串和直接数值都认', () => {
  const files = {
    'xl/workbook.xml': '<workbook><sheets><sheet name="库存" sheetId="1" r:id="rId1"/><sheet name="空表" sheetId="2" r:id="rId2"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<sst><si><t>编号</t></si><si><r><t>数</t></r><r><t>量</t></r></si><si><t>A19</t></si></sst>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData>' +
      '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>' +
      '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="C2"><v>131</v></c></row>' +
      '<row r="3"><c r="A3" t="inlineStr"><is><t>备注&amp;</t></is></c><c r="B3" t="b"><v>1</v></c></row>' +
      '</sheetData></worksheet>',
    'xl/worksheets/sheet2.xml': '<worksheet><sheetData/></worksheet>',
  }
  const text = extractDocumentText('库存.xlsx', zip(files))
  assert.match(text, /## 工作表：库存\n编号\t数量\nA19\t\t131\n备注&\tTRUE/)
  assert.match(text, /## 工作表：空表\n（空）/)
})

test('PPT：按页序取文字，每页一节', () => {
  const files = {
    'ppt/presentation.xml': '<p:presentation><p:sldIdLst><p:sldId id="257" r:id="rId3"/><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="rId2" Target="slides/slide1.xml"/><Relationship Id="rId3" Target="slides/slide2.xml"/></Relationships>',
    'ppt/slides/slide1.xml': '<p:sld><a:p><a:r><a:t>后讲的</a:t></a:r></a:p></p:sld>',
    'ppt/slides/slide2.xml': '<p:sld><a:p><a:r><a:t>标题</a:t></a:r></a:p><a:p><a:r><a:t>要点一</a:t></a:r><a:r><a:t>（续）</a:t></a:r></a:p></p:sld>',
  }
  const text = extractDocumentText('汇报.pptx', zip(files))
  assert.match(text, /## 第 1 页\n标题\n要点一（续）\n\n## 第 2 页\n后讲的/)
})

test('EPUB：按目录顺序读章节，去掉标签，块级元素分行', () => {
  const files = {
    'mimetype': 'application/epub+zip',
    'META-INF/container.xml': '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>',
    'OEBPS/content.opf': '<package><manifest><item id="c2" href="text/ch2.xhtml"/><item id="c1" href="text/ch1.xhtml"/><item id="css" href="s.css"/></manifest>' +
      '<spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>',
    'OEBPS/text/ch1.xhtml': '<html><head><title>不要</title><style>p{}</style></head><body><h1>第一章</h1><p>开头&nbsp;一句<br/>第二行</p></body></html>',
    'OEBPS/text/ch2.xhtml': '<html><body><p>第二章&#x4E00;</p></body></html>',
  }
  const text = extractDocumentText('书.epub', zip(files))
  assert.ok(!text.includes('不要') && !text.includes('p{}'))
  assert.match(text, /第一章\n开头 一句\n第二行[\s\S]*第二章一/)
})

test('坏文件、空文档、解压后过大都给明确的错误', () => {
  assert.throws(() => extractDocumentText('坏.docx', strToU8('不是压缩包')), DocumentError)
  assert.throws(() => extractDocumentText('空.docx', zip({ 'word/document.xml': '<w:document><w:body/></w:document>' })),
    (error) => error instanceof DocumentError && error.reason === 'empty')
  assert.throws(() => extractDocumentText('缺.xlsx', zip({ 'a.txt': 'x' })),
    (error) => error instanceof DocumentError && error.reason === 'invalid')
  const huge = zipSync({ 'word/document.xml': new Uint8Array(60 * 1024 * 1024) })
  assert.throws(() => extractDocumentText('大.docx', huge), (error) => error instanceof DocumentError && error.reason === 'tooLarge')
})

test('上传前整批转换：文档变成同名纯文本、SVG 当文本、其余原样；失败报出是哪个文件', async () => {
  const docx = new File([zip({ 'word/document.xml': '<w:p><w:r><w:t>正文</w:t></w:r></w:p>' })], '报告.docx')
  const svg = new File(['<svg/>'], '图.svg', { type: 'image/svg+xml' })
  const txt = new File(['你好'], 'a.txt', { type: 'text/plain' })
  const done = await convertFiles([docx, svg, txt])
  assert.deepEqual(done.files.map((f) => [f.name, f.type]), [['报告.docx', 'text/plain'], ['图.svg', 'text/plain'], ['a.txt', 'text/plain']])
  assert.match(await done.files[0].text(), /正文/)
  assert.equal(done.files[2], txt)
  const broken = await convertFiles([txt, new File(['坏的'], '坏.xlsx')])
  assert.deepEqual(broken.error, { key: 'uploadConvertFailed', params: { name: '坏.xlsx' } })
  const empty = await convertFiles([new File([zip({ 'word/document.xml': '<w:body/>' })], '空.docx')])
  assert.deepEqual(empty.error, { key: 'uploadConvertEmpty', params: { name: '空.docx' } })
})

test('读取组件没加载上：提示重启工作台，不说文件坏了', async () => {
  const { convertErrorKey, ConverterUnavailable } = await import(new URL('services/fileConvert.ts', here))
  assert.equal(convertErrorKey(new ConverterUnavailable()), 'uploadConvertLoaderFailed')
  assert.equal(convertErrorKey(new DocumentError('invalid')), 'uploadConvertFailed')
  assert.equal(convertErrorKey(new Error('decode')), 'uploadConvertFailed')
})
