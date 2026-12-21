import type { CommandApproval } from '../../services/approvals.js'

/** 程序路径只显示文件名（完整路径放在详情里） */
export const programName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path

/** 卡片第一行里的命令：程序名加参数，带空格或空的参数加引号；太长截断（完整的在详情里） */
export const commandLine = (command: Pick<CommandApproval, 'program' | 'args'>, max = 160) => {
  const parts = [programName(command.program), ...command.args.map((arg) =>
    arg === '' || /[\s"']/.test(arg) ? JSON.stringify(arg) : arg)]
  const line = parts.join(' ')
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/** MCP 参数压成一行摘要；完整参数在详情里 */
export const paramsLine = (input: unknown, max = 120) => {
  let line: string
  try {
    line = JSON.stringify(input) ?? ''
  } catch {
    line = String(input)
  }
  if (line === '{}' || line === '') {
    return ''
  }
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}
