// 桌面版给页面开的唯一一个口子：告诉主进程当前深浅色，好把右上角三个按钮的颜色跟着换。
// sandbox 下的 preload 只能用 CommonJS 和 electron 的这几个模块。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('workbenchDesktop', {
  setTitleBarTheme: (theme) => ipcRenderer.send('titlebar-theme', theme === 'light' ? 'light' : 'dark')
});
