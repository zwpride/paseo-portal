# Paseo Portal 端口转发

Paseo Portal 为 Paseo 提供 VS Code 风格的 `Ports` 面板与增强型内置 Web 预览器。只需在远端主机安装一次，即可自动发现监听中的回环 Web 服务，并在 Paseo Web、Desktop 与移动端内直接预览与调试，无需开放公网端口或手动配置 SSH 隧道。

每个主机视图仅展示当前选中主机自身检测到的端口，配合 Paseo 原生右上角主机切换器实现多主机隔离。

## 工作原理

Portal 提供两种共享同一端口列表与预览界面的运行模式：

- **基于 RPC 虚拟浏览器桥的内置预览**：远端插件从本机回环地址（`127.0.0.1` 或 `::1`）读取 HTML、CSS、JavaScript、ES 模块与图片资源，内联静态资源以适配 Paseo 沙箱预览框架，并通过现有 Paseo RPC 连接实时代理 `fetch`、`XMLHttpRequest`、SSE（`EventSource`）以及双向文本或二进制 `WebSocket`（含子协议协商）。
- **可选本地端口转发**：当本地电脑也安装了 Portal 时，远端面板会自动探测 `127.0.0.1:18765-18774` 上的本地控制器，解锁外部系统浏览器打开与端到端加密转发。本地控制器支持在四条通道（`direct`、`ssh`、`relay`、`paseo-rpc`）间切换，优先绑定相同本地端口号，并支持 `private` 或 `lan` 可见性设置。

## 运行环境与配置

- 运行 Web 服务的主机需使用 Paseo `>= 0.22.0` 并启用插件运行时。
- 操作系统为 macOS 或 Linux，Node.js `>= 22`。
- 通过 Git 安装时，daemon 的 `PATH` 中需包含 `npm`，用于执行 `paseo-plugin.json` 中定义的依赖安装步骤。
- 如需外部系统浏览器本地转发，请在本地电脑同样安装 Portal；仅使用内置预览时无需在本地重复安装。

在 **Settings -> Plugins** 中启用 Portal 后，可从侧边栏 **Portal** 视图或工作区顶栏 **Ports** 弹窗查看检测到的服务。点击输入框上方端口胶囊或输入 `/ports <port> [path]` 即可在 Agent 对话旁分屏打开预览。

## 功能与设置

- **服务发现**：扫描监听端口，规范化进程名称，匹配工作区目录，并探测 HTTP 状态码与页面 `<title>`。
- **多端口增强 Web 预览器**：支持多端口标签页、前进、后退、刷新、可编辑的 `:port` 与 `/path` 地址栏、实时 HTTP 状态码、耗时、`SSE` 与 `WS` 徽章、视口预设（`Auto`、`1280`、`390`），以及可折叠的 `Console` 和 `Network` 调试台（支持一键复制诊断日志）。
- **工作区联动**：提供按当前工作区和其他运行中服务分组的顶栏 `Ports` 弹窗、独立 `portal-web` 分屏预览标签、新服务启动时的轻量对话底栏提示，以及 Agent 预览注册工具（`portal_register_preview`、`portal_unregister_preview`）。
- **主机模式状态胶囊**：按当前主机显示三种状态：本机直连视图、远端主机（本地转发已就绪）以及远端主机（内置预览模式）。
- **设置项**：可配置 `relayEndpoint`、`relayUseTls`、`requireLocalAuth`（默认开启）、`defaultAutoOpen`、`autoForwardNewPorts`（默认关闭）与 `notifyOnNewPort`（默认开启）。

## 数据访问与安全边界

- **默认仅访问回环上游**：内置预览器与转发节点仅访问 `127.0.0.1` 与 `::1`，并拒绝代理 Portal 自身内部控制端口。
- **本地入口校验**：本地转发入口强制执行 `Host` 头校验（防范 DNS 重绑定）、`Origin` 与 `Sec-Fetch-Site` 检查，并通过一次性令牌跳转写入 `HttpOnly`、`SameSite=Lax` 会话 Cookie。启用 `lan` 局域网共享时，即使关闭了回环鉴权，非回环来源仍强制校验会话 Cookie。
- **工作区元数据**：各主机会在工作区元数据键 `portal/auto-discovery` 中写入主机标签、直连地址、中继路由标识、配对令牌与已检测服务摘要，用于已连接 Paseo 主机间协同本地转发；Agent 注册的预览元数据保存在 `portal/previews` 中。
- **对端主机部署**：Portal 提供需用户显式确认的一键互装操作，通过 Paseo 原生 `terminals` API 将同源仓库构建的未混淆安装包 `assets/self-install.tar.gz` 传输至目标主机并执行安装，不在运行时从外部源下载代码。
- **本地存储**：配置、密钥、配对记录与端口属性规则保存在本地 `${PASEO_HOME:-$HOME/.paseo}/portal` 目录。

## 已知限制

- 内置预览器最适合使用相对路径引用静态资源、API、重定向、SSE 与 WebSocket 的 Web 应用；硬编码 `http://127.0.0.1:<port>` 绝对地址或依赖顶级浏览器 Cookie 的应用建议使用本地端口转发并在外部浏览器中打开。
- 为控制 RPC 负载大小，资源内联与代理存在上限（HTML `2 MB`、总内联预算 `2.5 MB`、代理响应体 `3 MB`、解压后 `8 MB`）。
- 一键互装的 POSIX 终端脚本目前不支持 Windows 主机。
- 仅当远端主机检测到 Tailscale 地址且服务明确绑定在非回环地址（如 `0.0.0.0`）时，才会展示 Tailscale 直连入口。
