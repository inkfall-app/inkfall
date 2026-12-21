// 本地模式打包：产物在 web/dist，由工作台后端（server/）直接提供，桌面版也用它。
// 用法：node build-local.mjs [模型名]（默认 qwen3.6）
// package.json 里原来的 build 脚本是 POSIX 写法（NODE_ENV=... rspack build），Windows cmd 跑不了，所以单独写这个。
import { spawn } from 'node:child_process'
import { rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(fileURLToPath(import.meta.url))
const [model] = process.argv.slice(2)

rmSync(path.join(root, 'dist'), { recursive: true, force: true })

const env = {
  ...process.env,
  NODE_ENV: 'production',
  // 只用来打开本地模式（apiOrigin=/llm）；打包产物里不含这个地址
  LOCAL_LLM_TARGET: process.env.LOCAL_LLM_TARGET ?? 'http://127.0.0.1:8093',
  LOCAL_LLM_MODEL: model ?? process.env.LOCAL_LLM_MODEL ?? 'qwen3.6',
  RAYON_NUM_THREADS: process.env.RAYON_NUM_THREADS ?? '4',
}
console.log(`[build-local] model=${env.LOCAL_LLM_MODEL} -> ${path.join(root, 'dist')}`)

const child = spawn(
  process.execPath,
  [path.join(root, 'node_modules/@rspack/cli/bin/rspack.js'), 'build', '-c', 'rspack.config.ts'],
  { cwd: root, env, stdio: 'inherit' }
)
child.on('exit', (code) => process.exit(code ?? 0))
