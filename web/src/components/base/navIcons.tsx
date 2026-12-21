import type { ReactNode } from 'react'

/**
 * 墨雨自己的设置导航图标：16 网格、1.3 线宽、圆头圆角的线条图标，每个分组各不相同。
 * 颜色跟随文字（currentColor）。
 */
const NavIcon = ({ children }: { children: ReactNode }) => (
  <svg
    width={16}
    height={16}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.3}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    xmlns="http://www.w3.org/2000/svg"
  >
    {children}
  </svg>
)

/** 通用：两根滑杆 */
export const NavIconGeneral = () => (
  <NavIcon>
    <path d="M2.5 4.5h5M10.5 4.5h3M2.5 11.5h2M7.5 11.5h6" />
    <circle cx="9" cy="4.5" r="1.5" />
    <circle cx="6" cy="11.5" r="1.5" />
  </NavIcon>
)

/** 外部接口：云 */
export const NavIconRemote = () => (
  <NavIcon>
    <path d="M4.6 12.5h6.9a2.75 2.75 0 0 0 .3-5.48A3.9 3.9 0 0 0 4.3 7.6a2.45 2.45 0 0 0 .3 4.9Z" />
  </NavIcon>
)

/** 本地模型：芯片 */
export const NavIconLocal = () => (
  <NavIcon>
    <rect x="4.5" y="4.5" width="7" height="7" rx="1.5" />
    <path d="M6.5 2v2.5M9.5 2v2.5M6.5 11.5V14M9.5 11.5V14M2 6.5h2.5M2 9.5h2.5M11.5 6.5H14M11.5 9.5H14" />
  </NavIcon>
)

/** 工具：扳手 */
export const NavIconTools = () => (
  <NavIcon>
    <path d="M10.3 2.6a3 3 0 0 0-3.8 3.9l-3.8 3.8a1.4 1.4 0 0 0 2 2l3.8-3.8a3 3 0 0 0 3.9-3.8l-1.8 1.8-1.7-.4-.4-1.7Z" />
  </NavIcon>
)

/** MCP 服务：插头 */
export const NavIconMcp = () => (
  <NavIcon>
    <path d="M6 2v3M10 2v3M4.5 5h7v2.5a3.5 3.5 0 0 1-7 0ZM8 11v3" />
  </NavIcon>
)

/** 插件：三块方块加一枚圆，表示可以加装 */
export const NavIconPlugins = () => (
  <NavIcon>
    <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" />
    <rect x="9" y="2.5" width="4.5" height="4.5" rx="1" />
    <rect x="2.5" y="9" width="4.5" height="4.5" rx="1" />
    <circle cx="11.25" cy="11.25" r="2.25" />
  </NavIcon>
)

/** 记忆：书签 */
export const NavIconMemory = () => (
  <NavIcon>
    <path d="M4.5 2.5h7v11L8 11l-3.5 2.5Z" />
  </NavIcon>
)

/** 技能：四角星火 */
export const NavIconSkills = () => (
  <NavIcon>
    <path d="M8 2.5C8.4 5.9 10.1 7.6 13.5 8 10.1 8.4 8.4 10.1 8 13.5 7.6 10.1 5.9 8.4 2.5 8 5.9 7.6 7.6 5.9 8 2.5Z" />
  </NavIcon>
)

/** 数据管理：数据库 */
export const NavIconData = () => (
  <NavIcon>
    <ellipse cx="8" cy="4" rx="5" ry="1.75" />
    <path d="M3 4v8c0 1 2.24 1.75 5 1.75S13 13 13 12V4M3 8c0 1 2.24 1.75 5 1.75S13 9 13 8" />
  </NavIcon>
)

/** 诊断：脉搏线 */
export const NavIconDiagnostics = () => (
  <NavIcon>
    <path d="M1.5 8.5h3L6 4.5l3 7 1.5-3h4" />
  </NavIcon>
)

/** 云端主管：上一块分派给下面两块 */
export const NavIconSupervisor = () => (
  <NavIcon>
    <rect x="5.75" y="1.75" width="4.5" height="3.75" rx="1" />
    <path d="M8 5.5v2.25M3.75 10.25V7.75h8.5v2.5" />
    <rect x="1.75" y="10.25" width="4" height="4" rx="1" />
    <rect x="10.25" y="10.25" width="4" height="4" rx="1" />
  </NavIcon>
)

/** 隐私模式：划掉的眼睛 */
export const NavIconIncognito = () => (
  <NavIcon>
    <path d="M2 8s2.2-4 6-4c1.1 0 2.1.33 2.95.82M14 8s-2.2 4-6 4c-1.1 0-2.1-.33-2.95-.82" />
    <path d="M6.6 9.4A2 2 0 0 1 9.4 6.6M2.5 13.5l11-11" />
  </NavIcon>
)
