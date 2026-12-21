import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from '@rspack/cli'
import { rspack, type Configuration } from '@rspack/core'

const dev = process.env.NODE_ENV !== 'production'
const targets = ['chrome >= 105', 'edge >= 105', 'safari >= 16', 'firefox >= 110']
const root = path.dirname(fileURLToPath(import.meta.url))
const { version } = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8')
) as { version: string }

const cssLoader = {
  loader: 'builtin:lightningcss-loader',
  options: { targets },
}

type ConfigOptions = {
  /** 公开 API 的地址，注入为 __API_ORIGIN__ */
  apiOrigin?: string
  /** 开发服务器配置，支持本地接口代理 */
  devServer?: Configuration['devServer']
}

/** 创建构建配置，支持自定义 API 地址和开发服务器选项 */
export const createConfig = ({
  apiOrigin = 'https://api.deepseek.com',
  devServer,
}: ConfigOptions = {}): Configuration => ({
  mode: dev ? 'development' : 'production',
  entry: './src/main.tsx',
  output: {
    path: path.resolve(root, 'dist'),
    // 运行时按当前脚本地址推导资源路径，file:// 下异步 chunk、字体都按相对位置加载
    publicPath: 'auto',
    filename: 'static/js/[name].[contenthash:8].js',
    chunkFilename: 'static/js/async/[name].[contenthash:8].js',
    cssFilename: 'static/css/[name].[contenthash:8].css',
    cssChunkFilename: 'static/css/async/[name].[contenthash:8].css',
    assetModuleFilename: 'static/media/[name].[contenthash:8][ext]',
    clean: true,
  },
  devtool: dev ? 'cheap-module-source-map' : false,
  // 开发模式预编译异步模块，保持首次加载代码高亮和公式时的页面状态
  lazyCompilation: false,
  resolve: {
    extensions: ['.tsx', '.ts', '.js'],
    // 将 .js 导入路径解析到同名 .ts、.tsx 或 .js 文件
    extensionAlias: { '.js': ['.ts', '.tsx', '.js'] },
  },
  module: {
    // CSS Modules 使用默认导出：`import styles from './x.module.css'`
    parser: { 'css/module': { namedExports: false } },
    generator: { 'css/module': { localIdentName: '[local]-[hash:6]' } },
    rules: [
      { test: /\.module\.css$/, type: 'css/module', use: [cssLoader] },
      { test: /\.css$/, exclude: /\.module\.css$/, type: 'css', use: [cssLoader] },
      {
        test: /\.(j|t)sx?$/,
        exclude: /[\\/]node_modules[\\/]/,
        loader: 'builtin:swc-loader',
        options: {
          jsc: {
            parser: { syntax: 'typescript', tsx: true },
            transform: { react: { runtime: 'automatic', development: dev } },
            externalHelpers: true,
          },
          env: { targets },
        },
        type: 'javascript/auto',
      },
      // pdfjs 的 Node 分支里有 import.meta.url，打包会写进本机绝对路径：换成占位地址（浏览器里用不到）
      { test: /pdfjs-dist[\\/]build[\\/]pdf\.mjs$/, loader: path.resolve(root, 'loaders/hide-import-meta-loader.cjs') },
      { test: /\.(woff2?|ttf)$/, type: 'asset/resource' },
      {
        test: /\.ttf$/,
        include: path.resolve(root, 'src/fonts'),
        type: 'asset/resource',
        generator: { filename: 'fonts/[name][ext]' },
      },
    ],
  },
  plugins: [
    // 经典 defer 脚本支持 file:// 页面的资源加载
    new rspack.HtmlRspackPlugin({
      template: './src/index.html',
      scriptLoading: 'defer',
      meta: { 'application-version': version },
    }),
    new rspack.DefinePlugin({ __API_ORIGIN__: JSON.stringify(apiOrigin) }),
    new rspack.CopyRspackPlugin({
      patterns: [
        { from: path.resolve(root, 'LICENSE'), to: 'LICENSE', toType: 'file' },
        { from: path.resolve(root, 'src/favicon.png'), to: 'favicon.png', toType: 'file' },
        { from: path.resolve(root, 'src/favicon.svg'), to: 'favicon.svg', toType: 'file' },
        // PDF 附件（pdfConvert.ts）：pdf.js 的 worker、中文等字体映射表、扫描件图片解码器和许可证
        { from: path.resolve(root, 'node_modules/pdfjs-dist/build/pdf.worker.min.mjs'), to: 'pdfjs/pdf.worker.min.mjs', toType: 'file' },
        { from: path.resolve(root, 'node_modules/pdfjs-dist/cmaps'), to: 'pdfjs/cmaps' },
        { from: path.resolve(root, 'node_modules/pdfjs-dist/wasm'), to: 'pdfjs/wasm' },
        { from: path.resolve(root, 'node_modules/pdfjs-dist/LICENSE'), to: 'pdfjs/LICENSE', toType: 'file' },
        ...['LXGWWenKai', 'JetBrainsMono'].map((name) => ({
          from: path.resolve(root, `src/fonts/OFL-${name}.txt`),
          to: `fonts/OFL-${name}.txt`,
          toType: 'file' as const,
        })),
      ],
    }),
  ],
  performance: { hints: false },
  devServer: { port: 8090, ...devServer },
})

/**
 * 本地模型模式（副本新增）：设置 LOCAL_LLM_TARGET 即启用。
 *   LOCAL_LLM_TARGET  工作台后端地址（server/，默认 http://127.0.0.1:8093）
 *   LOCAL_LLM_MODEL   请求里的模型名
 * 浏览器只请求同源 /llm 和 /api，开发服务器原样转发给后端；/llm 的路径改写由后端做（见 server/README.md）。
 */
const localTarget = process.env.LOCAL_LLM_TARGET
const localModel = process.env.LOCAL_LLM_MODEL ?? ''

const baseConfig = localTarget
  ? createConfig({
      apiOrigin: '/llm',
      devServer: {
        // 8091 是 llama-server；本地模式默认用 8092
        port: Number(process.env.LOCAL_DEV_PORT ?? 8092),
        // 压缩会缓冲 SSE，流式输出就变成一次性吐出
        compress: false,
        proxy: [
          {
            context: ['/llm', '/api'],
            target: localTarget,
            changeOrigin: true,
            on: {
              // 后端只认它自己的 Origin（server/guard.mjs）。只有开发页面自己发的请求才改写，
              // 别的网页借开发服务器转发的，Origin 原样带过去，照样被后端拒绝。
              proxyReq: (proxyReq: { setHeader: (name: string, value: string) => void },
                req: { headers: Record<string, string | string[] | undefined> }) => {
                if (req.headers.origin === `http://${req.headers.host}`) {
                  proxyReq.setHeader('origin', new URL(localTarget).origin)
                }
              },
            },
          },
        ],
      },
    })
  : createConfig()

baseConfig.plugins = [
  ...(baseConfig.plugins ?? []),
  new rspack.DefinePlugin({ __LOCAL_LLM_MODEL__: JSON.stringify(localTarget ? localModel : '') }),
]

// eslint-disable-next-line import/no-default-export
export default defineConfig(baseConfig)
