# Paseo Portal

**单端安装、开箱即用：直接在 Paseo Web / Desktop 内预览和调试远端 Web 服务，对齐 VS Code `PORTS` 体验。**

只需在 **远端 Linux 主机安装一次**，无需在 Mac 重复安装、无需配对码、无需 SSH 或公网端口。自动发现远端监听中的看板/服务并探测网页 `<title>` 与 HTTP 状态码，在 **`https://app.paseo.sh`**、**Paseo Desktop** 和 **移动端** 里直接打开 **增强型内置浏览器**（支持实时 HTTP / SSE / 双向 WebSocket、多标签页、视口切换、与 Agent 对话分屏并排，以及可折叠 `Console / Network` 调试台与一键复制诊断日志）。

- **版本**：`1.3.0`（要求 Paseo `>=0.22.0`，Node.js `>=22`）
- **开源协议**：[Apache-2.0](LICENSE) · `Copyright 2026 zwpride`（独立洁净室实现，详见 [NOTICE](NOTICE)）
- **更新日志**：[CHANGELOG.md](CHANGELOG.md)
- **文档导航**：[架构设计](docs/ARCHITECTURE.md) · [安装与运维](docs/INSTALL_AND_OPERATIONS.md) · [应用兼容性](docs/APP_COMPATIBILITY.md) · [验收与基准报告](docs/ACCEPTANCE_REPORT.md)

---

## 架构图

```text
+-------------------------------------------------------------------------+
| Paseo Web (app.paseo.sh) / Paseo Desktop / Mobile                       |
| - 增强 Web 预览 (PortalWebViewer, 基于 <HtmlFrame>)                      |
|   * 多端口标签页 + 前进/后退/刷新/地址栏 + 视口预设 (自适应/1280/390)     |
|   * 与 Agent 对话分屏并排 (portal-web 面板 / Composer Pill / /ports)     |
|   * 调试台 (Console / Network + 一键复制诊断日志贴给 Agent)               |
+------------------------------------+------------------------------------+
                                     | 现有 Paseo RPC 连接 (portal.web.*)
                                     | fetch / XHR / SSE / WebSocket (文本+二进制)
                                     v
+-------------------------------------------------------------------------+
| Linux 远端 Paseo Portal 插件（只需在此安装一次！）                        |
| - PortalWebViewerService (回环 HTML/CSS/JS/PNG 内联 + 流式 SSE/WS 代理)  |
| - 自动端口扫描 + HTTP 状态码 / <title> 探测 + 禁止访问内部敏感端口         |
+------------------------------------+------------------------------------+
                                     | 仅访问回环地址 127.0.0.1 / ::1
                                     v
+-------------------------------------------------------------------------+
| 远端回环服务 (系统监控 / 实验对比面板 / JupyterLab / Vite / Streamlit)    |
+-------------------------------------------------------------------------+
```

> **高级可选**：如果你希望在系统外部浏览器（Chrome / Safari）或 `curl` 中直接访问 `http://127.0.0.1:<port>`，同样兼容可选的双端本地端口映射模式（`Direct/Tailscale` → `SSH` → `Paseo Relay` → `Paseo RPC` 四通道 E2EE）；未检测到本机转发控制器时界面保持极简无打扰，不会弹窗催促安装。

---

## 单端安装、更新与卸载（开箱即用）

### 安装（仅需在运行服务的远端主机执行一次）

```bash
# 推荐：从 GitHub 安装
paseo plugin install git:zwpride/paseo-portal

# 或从本地目录安装
paseo plugin install /path/to/paseo-portal

# 查看安装状态
paseo plugin ls
```

> 安装后如侧边栏未显示 **Portal**，前往 **Settings → Plugins** 确认已启用 **Portal**。打开任意已检测到的端口即可直接在 Paseo 内置增强预览中查看；在工作区点击输入框上方 `:port` 胶囊的 **「打开」** 或输入 `/ports 18000 /report/`，即可在 Agent 对话旁分屏打开实时面板。

### 更新

```bash
paseo plugin rm paseo-portal && paseo plugin install git:zwpride/paseo-portal
```

### 卸载

```bash
paseo plugin disable paseo-portal
paseo plugin rm paseo-portal
# 可选：清除本地配置与密钥
rm -rf "${PASEO_HOME:-$HOME/.paseo}/portal"
```

---

## 核心能力（v1.2.0）

| 能力 | 状态 | 说明 |
| --- | --- | --- |
| **单端安装、全端可用** | ✅ | 仅需远端装一次插件，`app.paseo.sh` Web、Desktop 与移动端开箱即用，顶部模式状态胶囊随时查看当前连接模式 |
| **工作区顶栏 `Ports` 弹窗 & 新服务底栏** | ✅ | 按「当前工作区 / 其他运行中服务」分组展示；检测到新服务时在对话底栏轻量提示，一键右侧分屏或 `↗ 浏览器` 打开 |
| **独立多端口分屏标签** | ✅ | 在工作区分屏面板中为不同端口打开独立预览标签页，与 Agent 对话并行查看 |
| **智能 `↗ 浏览器` 与 Tailscale 直连** | ✅ | 自动探测本机 Mac 控制器（轮询 `18765-18774`）；未安装时弹出 2 步 GUI 引导 + 命令行复制；若服务绑定 `0.0.0.0` 且存在 Tailscale IP，提供一键 Tailscale 直连卡片 |
| **低密度 VS Code / Linear 行布局** | ✅ | 每行仅保留主按钮（分屏预览/预览）、常驻 `↗ 浏览器` 与行内展开的 `⋯` 菜单（标签预览、桌面标签、复制、局域网共享、编辑、停止/忽略） |
| **增强型内置 Web 预览** | ✅ | 服务端回环内联 CSS / `url(...)` / 图片 / JS / ES Module，自动处理 gzip/deflate/br 与相对重定向 |
| **全协议 RPC 虚拟浏览器桥** | ✅ | 完整代理 `fetch`、`XMLHttpRequest`、`EventSource` (SSE)、双向文本/二进制 `WebSocket`（含子协议协商）、动态 `<img>` 与 `history.pushState` |
| **开发者调试台 (`Console` / `Network`)** | ✅ | 实时捕获控制台输出、JS 异常与代理请求状态/耗时，支持 **一键复制诊断日志** 直接贴给 Agent |
| **多标签页与视口预设** | ✅ | 同时打开多个端口（如 `:8787` 与 `:18000`），自由切换 `自适应` / `1280` / `390` 宽度 |
| **工作区分屏联动** | ✅ | 独立 `portal-web` 分屏面板、侧边栏 `:port` 徽章、Composer Pill 一键分屏打开、`/ports [port] [path]` 斜杠命令 |
| **自动发现与标题探测** | ✅ | 自动扫描远端监听端口、规范化进程名（如 `node-MainThread` → `node`、`VS Code Web`）并探测 HTTP 状态码与 `<title>` |
| **可选本机端口映射（四通道 E2EE）** | ✅ | 当检测到本机控制器或处于本机视图时，自动解锁同号绑定、`private`/`lan` 共享与 `Direct/Tailscale` / `SSH` / `Relay` / `RPC` 隧道 |
| **Agent 工具与安全静态预览** | ✅ | `portal_register_preview` / `portal_unregister_preview`、归档提醒与清理、`SafeStaticServer` |

---

## 让远端 Agent 生成可完美预览的相对路径看板（可直接复制）

```text
请帮我在当前目录创建一个轻量级实验对比 Web 看板，并确保兼容 Paseo Portal 的增强 Web 预览与本地端口转发：
1. 服务只监听 127.0.0.1（不要绑公网），优先读取环境变量 PORT（默认 18000）。
2. 所有 HTML/CSS/JS/API/图片/SSE/WebSocket 资源一律使用相对路径（如 ./app.js、./api/runs、./events），严禁硬编码 http://127.0.0.1:<port> 或 http://localhost:<port>。
3. 后端返回的 302 重定向只使用相对路径（如 /report/），不要拼接绝对主机名。
4. 页面 <title> 写清楚看板名称（方便 Portal 自动探测展示），图表与筛选尽量在前端本地渲染。
5. 如果有 WebSocket，根据 location.protocol 自动切换 ws:/wss:，并用相对路径拼接 URL。
6. 启动服务后告诉我端口号和默认打开路径（如 /）。
```

---

## 故障排查

| 现象 / 错误提示 | 原因与处理 |
| --- | --- |
| 打开页面显示加载失败 / `ECONNREFUSED` | 远端回环端口暂无进程监听；在远端确认服务已启动且监听在 `127.0.0.1:<port>` 或 `[::1]:<port>` |
| `Port ... is reserved by Paseo Portal` | 出于安全考虑，内置预览禁止访问 Portal 自身内部控制端口 |
| 页面某些静态资源或接口报错 | 打开底部 **「调试台」→ `Console` / `Network`** 查看具体失败请求，点击 **「复制诊断日志」** 直接发给 Agent 排查 |
| 页面点击链接没跳到外部 | 局域网/回环内链接自动在预览内导航；外部 `https://` 链接会调用 Paseo 统一外链打开策略 |
| 在桌面端想用系统浏览器访问 `127.0.0.1:<port>` | 可选能力：在本地机也安装一次 `paseo-portal` 后，行操作会自动出现「本机浏览器」按钮与活跃转发列表 |

---

## 开发与验证

```bash
npm install
npm run typecheck
npm run check:bundles
npm test                       # 含增强 Web 预览 RPC 桥、安全、多通道与 UI 交互测试
npm pack --dry-run             # 检查发布包文件清单
npm run build:self-bundle      # 生成预打包零依赖一键互装包 (assets/self-install.tar.gz)
npm run demo:generate          # 生成示例实验数据
PORT=18000 npm run demo:start  # 启动示例相对路径实验看板
npm run showcase:start         # 启动 3 个交互示例页 (:18081 LLM SSE / :18082 粒子沙盒 / :18083 WS 测速)
```

---

## English Summary

**Paseo Portal v1.3.0** is a **single-install**, zero-config Enhanced Paseo Web Viewer and VS Code-style `PORTS` plugin for [Paseo](https://paseo.sh) (`>=0.22.0`), with **bidirectional 1-click peer host auto-install (`Mac ↔ Linux`)**.

- **One-click bidirectional install (zero npm / git / internet)**: Ships a pre-bundled zero-`node_modules` `assets/self-install.tar.gz` (`portal.self.bundle` RPC) deployed over Paseo's native `terminals` API — click **`⚡ Install to <host>`** in either direction (`Linux → Mac` from the External Browser modal, or `Mac → Linux` from the Portal screen).

- **Install once, works everywhere**: Install `paseo-portal` once on your remote host (`paseo plugin install git:zwpride/paseo-portal`) and open loopback web apps directly inside Paseo Web (`app.paseo.sh`), Desktop, and Mobile, with a quiet top-right Mode Status Pill (`In-App Preview Mode` / `Local Forwarding Ready`).
- **Workspace Header, Per-Port Tabs & Chat Footer**: Grouped `Ports` header popover (`Current workspace` / `Other running services`), independent per-port split preview tabs, and a dismissible chat footer bar when a new service starts.
- **Smart `↗ Browser` & Low-Density Rows**: Always-visible `↗ Browser` probes `127.0.0.1:18765-18774`, offers optional **Tailscale Direct** open for `0.0.0.0` services when a Tailscale IP is available, or opens a 2-step GUI install guide with live auto-detection. Each service row keeps 3 clean controls: **Split Preview / Preview**, **`↗ Browser`**, and an inline expandable **`⋯`** menu.
- **Enhanced Paseo Web Viewer**: Server-side loopback bundler (inlines CSS/images/JS/ES modules) + real-time RPC Virtual Browser Bridge (`fetch`, `XHR`, streaming `EventSource`/SSE, bidirectional text/binary `WebSocket` with subprotocol negotiation, dynamic images, SPA `history`, and console/error capture) inside `<HtmlFrame>`.
- **Built-in DevTools & Split Preview**: Multi-port tabs, Back/Forward/Reload/address bar, `Auto` / `1280` / `390` viewport presets, collapsible `Console` / `Network` drawer with 1-click **Copy diagnostics** for Agent debugging, and a dedicated `portal-web` split panel opened side-by-side from the Composer Pill or `/ports <port> [path]`.
- **Optional Local Port Forwarding**: Retains full 4-transport E2EE local forwarding (`Direct/Tailscale`, `SSH`, `Paseo Relay`, `Paseo RPC`) and `private`/`lan` visibility whenever a local Portal controller is present.
- **License**: [Apache-2.0](LICENSE) · `Copyright 2026 zwpride` · See [NOTICE](NOTICE) and [CHANGELOG.md](CHANGELOG.md).
