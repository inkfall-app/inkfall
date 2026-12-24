# 模型工作台桌面版

Electron 桌面外壳使用自带的 Node.js 启动工作台后端，并在独立窗口打开 http://127.0.0.1:8093/。

**状态（2026-11-26）**　Windows x64 目录包已生成并通过资源检查。NSIS 安装和窗口交互待实机验收。

## 启动与数据

- 桌面版先检查工作台的 /api/profile 接口。8093 已有工作台后端时直接复用，关闭桌面窗口后该后端继续运行。端口被其他服务占用时，桌面版会提示并退出。
- 桌面版启动仓库后端时，浏览器也可打开同一地址。两个入口使用同一后端，读取同一个会话数据库、数据目录和 config.local.json。默认会话库为 server/data/workbench.db，后端也会遵循仓库配置中的 dataDir。主题和语言等界面偏好由各客户端单独保存。
- 先启动其中一个入口，等后端就绪后再打开另一个。8093 只允许一个后端监听，仓库后端会在监听前初始化数据库，同时手工启动两个后端仍可能同时进入初始化。
- 关闭桌面窗口会退出应用。若后端由桌面版启动，桌面版会先请求停止该后端启动的对话模型，再结束后端。后端进程日志位于 Electron 用户数据目录的 logs/backend.log。

## 桌面配置与备用后端

打包版首次启动会在 Electron 用户数据目录下创建 desktop.json，默认内容如下。serverDir 留空时用安装包自带的后端；要用自己检出的仓库，就填包含 index.mjs 的 server 目录的绝对路径（例如 `D:\\Projects\\model-workbench\\server`）。

~~~json
{
  "serverDir": ""
}
~~~

当该目录有 index.mjs 时，桌面版启动仓库后端。若同一仓库的 web/dist/index.html 存在，就使用仓库的网页产物，否则使用安装包自带的网页。

找不到仓库后端时，桌面版使用安装包自带的后端和网页。备用后端把会话、设置等数据写入 Electron 用户数据目录下的 data，把模型日志写入 logs。填了 serverDir 却找不到后端时，会提示一次正在使用自带后端和独立的空库；没填就直接使用，不提示。若要切回共享数据，按对话框显示的路径编辑 desktop.json，再重启桌面版。

## 开发运行与 Windows 打包

以下命令在桌面和前端依赖已安装的环境下执行。开发运行时使用当前检出的 server 和 web/dist。

~~~powershell
cd desktop
node ../web/build-local.mjs
corepack pnpm@10.18.0 start
~~~

准备好 web/dist 后，在 desktop 目录运行以下命令之一。

~~~powershell
# 生成免安装目录
corepack pnpm@10.18.0 run pack

# 生成 NSIS 安装包
corepack pnpm@10.18.0 dist
~~~

产物位于 desktop/release。NSIS 安装包按用户安装，可选择安装目录，并创建桌面和开始菜单快捷方式。备用后端资源排除 server/data、server/logs、server/tests 和 server/config.local.json，网页资源来自 web/dist。

Linux 的 deb 和 tar.gz 在 Linux 上打：`corepack pnpm@10.18.0 run dist:linux`。Ubuntu 24.04 限制了普通程序建用户命名空间，Electron 的沙箱要靠 AppArmor 配置才能启动，deb 安装时会自动放好；tar.gz 解压运行需要自己处理，所以优先用 deb。

应用标识（`appId`）在 0.4.0 之后改成了 `io.github.inkfall-app.inkfall`，安装程序认不出 0.4.0：先在 Windows「设置 → 应用」里卸载 0.4.0 再装新版，聊天记录和设置在用户数据目录，不会被卸载删掉。`package.json` 的 `name` 决定这个数据目录的名字（`%APPDATA%\model-workbench-desktop`），不要改，改了旧数据就找不到了。

安装包未签名，Windows SmartScreen 可能显示「已保护你的电脑」。确认文件来自自己的构建后，可选择「更多信息」→「仍要运行」。
