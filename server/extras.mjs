// 可选扩展：server/extras/index.mjs 存在就加载，不存在就当没有。
// 只放和本机环境绑定、不适合公开的功能（开源版不带 extras/ 目录）。核心代码只通过下面这些挂载点用它：
//   tools            额外的工具（每个可带 label / groupLabel，界面上显示用）
//   unavailable      (tool, { route, config }) → 不可用原因或 null；只对扩展自己的工具调用
//   toolContext      (config) → 合进工具执行上下文的字段
//   configure        (config, serverDir) → 校验、规整扩展自己的配置项
//   protectedPaths   (config) → 执行工具不能碰的绝对路径
//   protectedNames   执行工具不能碰的文件名；protectedPrefixes 同理，按前缀（都不分大小写）
//   keywordSearch    按关键词搜索的工具名（循环保护按查询词判重）
import { existsSync } from 'node:fs';

const entry = new URL('./extras/index.mjs', import.meta.url);
const loaded = existsSync(entry) ? (await import(entry.href)).default : {};

export const extras = {
  tools: [],
  unavailable: () => null,
  toolContext: () => ({}),
  configure: () => {},
  protectedPaths: () => [],
  protectedNames: [],
  protectedPrefixes: [],
  keywordSearch: [],
  ...loaded
};
