// 本地模型模式启动脚本
// 用法：node dev-local.mjs [后端地址] [模型名]
//   默认 http://127.0.0.1:8093（工作台后端，先 node server/index.mjs）和 qwen3.6；
//   也可用环境变量 LOCAL_LLM_TARGET / LOCAL_LLM_MODEL
//   开发服务器端口默认 8092，可用 LOCAL_DEV_PORT 改
// 思考由前端按 <think> 标签切分（src/services/api/local.ts），后端启动 llama-server 时固定带 --reasoning-format none。
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(fileURLToPath(import.meta.url))
const [target, model] = process.argv.slice(2)

const env = {
  ...process.env,
  LOCAL_LLM_TARGET: target ?? process.env.LOCAL_LLM_TARGET ?? 'http://127.0.0.1:8093',
  LOCAL_LLM_MODEL: model ?? process.env.LOCAL_LLM_MODEL ?? 'qwen3.6',
  // 这台机器不适合满核跑：限制 rspack 的编译线程
  RAYON_NUM_THREADS: process.env.RAYON_NUM_THREADS ?? '4',
}
console.log(`[dev-local] target=${env.LOCAL_LLM_TARGET} model=${env.LOCAL_LLM_MODEL}`)

const child = spawn(
  process.execPath,
  [path.join(root, 'node_modules/@rspack/cli/bin/rspack.js'), 'serve', '-c', 'rspack.config.ts'],
  { cwd: root, env, stdio: 'inherit' }
)
child.on('exit', (code) => process.exit(code ?? 0))
