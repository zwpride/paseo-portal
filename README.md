# Paseo Portal

**单端安装、开箱即用：直接在 Paseo Web / Desktop / Mobile 内预览和调试远端回环 Web 服务，对齐 VS Code `PORTS` 体验，并严格遵循「一主机一视图」多主机隔离。**

![Paseo Portal](assets/screenshot-zh-CN.png)

- **当前版本**：`0.4.0`（要求 Paseo `>=0.22.0`，Node.js `>=22`）
- **开源协议**：[Apache-2.0](LICENSE) · `Copyright 2026 zwpride`（详见 [NOTICE](NOTICE)）
- **快速入口**：[更新日志](CHANGELOG.md) · [贡献指南](CONTRIBUTING.md) · [架构设计](docs/ARCHITECTURE.md) · [安装与运维](docs/INSTALL_AND_OPERATIONS.md) · [应用兼容性](docs/APP_COMPATIBILITY.md)

## Quick Start (English)

**Paseo Portal (`0.4.0`)** is a single-install enhanced in-app web viewer and VS Code-style `PORTS` panel for [Paseo](https://paseo.sh) (`>=0.22.0`, Node.js `>=22`). Install it once on your remote host to discover listening loopback services and preview them inside Paseo Web, Desktop, and Mobile with strict **1-host-1-view** multi-host isolation.

```bash
# Install on the remote host (requires npm on daemon PATH)
paseo plugin add git:zwpride/paseo-portal
```

Optional offline release `.tar.gz` archives are also supported if your environment does not have Git access. Enable **Portal** under **Settings → Plugins**, open the **Portal** sidebar view or workspace **Ports** popover, and use `/ports <port> [path]` to open a live split preview beside your Agent chat.

---

## 一行命令安装（单端安装、全端可用）

只需在运行 Web 服务的远端主机执行一次：

```bash
# 推荐：一行命令直接安装
paseo plugin add git:zwpride/paseo-portal

# 或从本地目录安装
paseo plugin add /path/to/paseo-portal

# 查看安装状态
paseo plugin ls
```

> 离线或内网环境也可以下载 Release 发布的 `.tar.gz` 离线包，解压后使用本地目录安装。若插件已运行，可在 **Settings → Plugins** 中确认启用 **Portal**；开发调试时使用 `paseo plugin reload paseo-portal` 热重载。

### 更新与卸载

```bash
# 更新（或重新安装最新代码）
paseo plugin rm paseo-portal && paseo plugin add git:zwpride/paseo-portal

# 卸载
paseo plugin disable paseo-portal
paseo plugin rm paseo-portal
# 可选：清除本地配置与密钥
rm -rf "${PASEO_HOME:-$HOME/.paseo}/portal"
```

---

## 架构图

```text
+-----------------------------------------------------------------------------+
| Paseo Web (app.paseo.sh) / Paseo Desktop / Mobile                           |
| - 一主机一视图：严格随右上角主机切换器隔离显示当前主机端口                   |
| - 增强 Web 预览 (PortalWebViewer, 多标签 + 视口预设 + Console/Network)       |
| - 工作区顶栏 Ports 弹窗 / 独立 portal-web 分屏 / Composer Pill / /ports      |
+--------------------------------------+--------------------------------------+
                                       | 现有 Paseo RPC 连接 (portal.web.*)
                                       | fetch / XHR / SSE / WebSocket
                                       v
+-----------------------------------------------------------------------------+
| 远端 Paseo Portal 插件 (v0.4.0，只需在此安装一次)                            |
| - PortalWebViewerService (回环 HTML/CSS/JS/图片内联 + 流式 SSE/WS 代理)      |
| - 自动端口扫描 + HTTP 状态码 / <title> 探测 + 内部控制端口保护               |
+--------------------------------------+--------------------------------------+
                                       | 默认仅访问回环地址 127.0.0.1 / ::1
                                       v
+-----------------------------------------------------------------------------+
| 远端回环服务 (实验看板 / JupyterLab / Vite / Streamlit / 内部调试台)         |
+-----------------------------------------------------------------------------+
```

> **可选本地端口转发**：当本地电脑也安装了 Portal 时，右上角状态胶囊会切换为 **本地映射已就绪**，自动通过 `127.0.0.1:18765-18774` 探测本地控制器，解锁外部浏览器打开与四通道端到端加密转发（`Direct/Tailscale` → `SSH` → `Paseo Relay` → `Paseo RPC`）。未安装本地控制器时，界面保持轻量 **内置预览模式**，开箱即用。

---

## 核心特性（v0.4.0）

| 能力 | 说明 |
| --- | --- |
| **单端安装、全端可用** | 只需在远端安装一次，即可在 Paseo Web（`app.paseo.sh`）、Desktop 和移动端内直接打开与调试回环服务 |
| **一主机一视图多主机隔离** | `Portal · <Host>` 严格展示当前选中主机自身的检测端口与相关转发，不混入其他已连接主机的服务 |
| **三态模式状态胶囊** | 清晰区分 `本机直连`、`本地映射已就绪` 与 `内置预览模式`，点击可查看控制器、通道与 Tailscale 详情 |
| **VS Code 风格 `PORTS` 体验** | 顶栏 `Ports` 弹窗按「当前工作区 / 其他运行中服务」分组，每行提供简洁的 `分屏`、`↗` 与 `⋯` 菜单，新服务在对话底栏轻量提示 |
| **增强型内置 Web 预览** | 多端口标签页、前进/后退/刷新、统一 `:port` + `/path` 地址栏、实时 `HTTP 200 · 延迟 · SSE / WS` 徽章与 `Auto / 1280 / 390` 视口预设 |
| **内置 `Console / Network` 调试台** | 实时捕获页面日志、未捕获异常与代理请求状态，支持 **一键复制诊断日志** 直接贴给 Agent 排查 |
| **完整 RPC 虚拟浏览器桥** | 回环内联静态资源与 ES 模块，实时代理 `fetch`、`XMLHttpRequest`、SSE 与双向文本/二进制 `WebSocket`（含子协议协商） |
| **双端显式确认一键互装** | 内置由同源仓库构建的未混淆 `assets/self-install.tar.gz`，需用户明确确认后通过 Paseo 原生 `terminals` API 部署 |
| **可选四通道 E2EE 本地转发** | 本机存在控制器时支持同号绑定、`private`/`lan` 共享与 `Direct/Tailscale`、`SSH`、`Relay`、`RPC` 自动选路 |

---

## 安全边界

- **回环上游隔离**：内置预览器与远端转发节点默认仅访问 `127.0.0.1` 与 `::1`，并拒绝访问 Portal 自身内部控制端口。
- **本地入口校验**：本地转发服务强制校验 `Host`（防范 DNS 重绑定）、`Origin` 与 `Sec-Fetch-Site`，并使用一次性令牌引导写入 `HttpOnly`、`SameSite=Lax` 会话 Cookie；启用 `lan` 共享时对非回环来源始终强制鉴权。
- **元数据与本地存储**：主机仅在 `portal/auto-discovery` 写入自动发现摘要，Agent 注册的预览写入 `portal/previews`；本地配置与密钥存储在 `${PASEO_HOME:-$HOME/.paseo}/portal`。
- **可审计自安装包**：`assets/self-install.tar.gz` 采用 `minifyWhitespace: false` 与 `minifySyntax: false` 构建，内容可读、无混淆，便于开源社区与 `getpaseo/plugins` 安全审计。

---

## 使用小贴士：让 Agent 生成兼容相对路径的看板

```text
请帮我在当前目录创建一个轻量级实验对比 Web 看板，并确保兼容 Paseo Portal 的增强 Web 预览：
1. 服务只监听 127.0.0.1，优先读取环境变量 PORT（默认 8000）。
2. 所有 HTML/CSS/JS/API/图片/SSE/WebSocket 资源一律使用相对路径（如 ./app.js、./api/metrics、./events），不要硬编码 http://127.0.0.1:<port>。
3. 后端重定向只使用相对路径（如 /report/）。
4. 写清楚页面 <title>，便于 Portal 自动探测展示。
5. 若使用 WebSocket，根据 location.protocol 自动切换 ws:/wss: 并使用相对路径拼接。
```

---

## 开发与验证

```bash
npm install
npm run build:self-bundle
npm run typecheck
npm run check:bundles
npm test
npm run showcase:start         # 启动 3 个交互示例页 (:18081 SSE / :18082 粒子沙盒 / :18083 WS 测速)
```

---

## 欢迎试用与参与贡献 (Community & Contributing)

非常欢迎大家试用 **Paseo Portal**、反馈实际使用中的框架兼容性问题或界面建议，并一起参与共建！

- **报告问题 / 提出建议**：在 [GitHub Issues](https://github.com/zwpride/paseo-portal/issues) 提交复现步骤、Paseo 版本与 **调试台 → 复制诊断日志** 的脱敏输出。
- **提交代码 / 文档改进**：阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 了解本地开发、测试流程与 PR 规范，提交前请确保 `npm run build:self-bundle && npm run typecheck && npm run check:bundles && npm test` 全部通过。
- **开源许可**：本项目遵循 [Apache-2.0](LICENSE) 协议，保留 `Copyright 2026 zwpride` 与 [NOTICE](NOTICE)。
