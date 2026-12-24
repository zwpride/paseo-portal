<div align="center">

# Paseo Portal

[English](README.md) | **简体中文**

**为 [Paseo](https://paseo.sh) 打造的「单端安装、开箱即用」增强型内置 Web 预览与 VS Code 风格 `PORTS` 面板。**

无需 SSH 隧道、VPN、开放公网端口或手动下载文件，直接在 Paseo Web、Desktop 和移动端实时打开并调试远端回环 Web 服务，严格遵循 **「一主机一视图」** 多主机隔离，并支持可选的端到端加密本地端口映射。

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](LICENSE)
[![Paseo](https://img.shields.io/badge/Paseo-%3E%3D0.22.0-5B8DEF.svg)](https://paseo.sh)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22-339933.svg)](https://nodejs.org)
[![Release](https://img.shields.io/badge/Release-v0.4.1-success.svg)](https://github.com/zwpride/paseo-portal/releases/tag/v0.4.1)
[![Marketplace](https://img.shields.io/badge/Paseo%20Marketplace-zwpride%2Fportal-6E56CF.svg)](https://paseo.sh/plugins/zwpride/portal)

<br />

![Paseo Portal 界面预览](assets/screenshot-zh-CN.png)

[快速安装](#安装方式) · [架构图](#架构图) · [核心特性](#核心特性v041) · [使用指南](#使用指南) · [安全边界](#安全边界) · [参与贡献](#欢迎试用与参与贡献) · [更新日志](CHANGELOG.md)

</div>

---

## 为什么做 Paseo Portal？

当远端 Linux 上的 AI Coding Agent 帮你写好了实验对比看板、JupyterLab、Vite 前端或内部调试台时，平时想打开看看往往得配置 SSH 转发、连 VPN、开公网端口，或者把 HTML 下载到本地。

**Paseo Portal** 让这件事变得像在 VS Code 里点一下 `PORTS` 一样自然：

- **远端装一次，全端直接看**：只需在运行服务的远端主机安装一次，就能在 `https://app.paseo.sh`、Paseo Desktop 和移动端内秒开并实时交互——无需在 Mac 重复安装、无需配对码、无需 SSH 或公网端口。
- **本机执行 JS + 实时数据流**：浏览器在本机流畅渲染图表与交互，数据请求、SSE（Server-Sent Events）和双向 WebSocket 通过 Paseo 现有 RPC 通道实时透传。
- **按需解锁本地浏览器 / `curl`**：如果你也希望在 Chrome、Safari 或命令行直接访问 `http://127.0.0.1:<port>`，在本机也装一次 Portal（或经用户显式点击一键互装），即可解锁四通道端到端加密本地转发。

---

## 安装方式

环境要求：**Paseo `>= 0.22.0`**、**Node.js `>= 22`**、macOS 或 Linux；通过 Git 安装时需保证 daemon 的 `PATH` 中包含 `npm`。

```bash
# 从官方 Paseo 插件市场安装
paseo plugin add zwpride/portal

# 或直接从 GitHub 安装最新提交
paseo plugin add git:zwpride/paseo-portal

# 或从本地源码目录安装
paseo plugin add /path/to/paseo-portal

# 查看运行状态
paseo plugin ls
```

> **离线 / 内网环境**：也可以前往 [Releases](https://github.com/zwpride/paseo-portal/releases/tag/v0.4.1) 下载未混淆的 `paseo-portal-0.4.1.tar.gz` 离线包，解压后使用 `paseo plugin add <解压目录>` 安装。完成后请在 **Settings → Plugins** 中确认已启用 **Portal**。

### 更新、热重载与卸载

```bash
# 更新到最新版本
paseo plugin update paseo-portal

# 本地开发热重载
paseo plugin reload paseo-portal

# 禁用并卸载
paseo plugin disable paseo-portal
paseo plugin remove paseo-portal

# 可选：清除本地配置与密钥
rm -rf "${PASEO_HOME:-$HOME/.paseo}/portal"
```

---

## 架构图

```text
+-----------------------------------------------------------------------------+
| Paseo Web (app.paseo.sh) / Paseo Desktop / Mobile                           |
| - 一主机一视图：严格随右上角主机切换器隔离显示当前主机端口                   |
| - 增强 Web 预览 (PortalWebViewer：多标签、视口预设、Console / Network)       |
| - 工作区顶栏 Ports 弹窗 / 独立 portal-web 分屏 / Composer Pill / /ports      |
+--------------------------------------+--------------------------------------+
                                       | 现有 Paseo RPC 连接 (portal.web.*)
                                       | fetch / XHR / SSE / WebSocket
                                       v
+-----------------------------------------------------------------------------+
| 远端 Paseo Portal 插件 (v0.4.1，只需在此安装一次)                            |
| - PortalWebViewerService (回环 HTML/CSS/JS/图片内联 + 流式 SSE/WS 代理)      |
| - 自动端口扫描 + HTTP 状态码 / <title> 探测 + 内部控制端口保护               |
+--------------------------------------+--------------------------------------+
                                       | 默认仅访问回环地址 127.0.0.1 / ::1
                                       v
+-----------------------------------------------------------------------------+
| 远端回环服务 (实验看板 / JupyterLab / Vite / Streamlit / 内部调试台)         |
+-----------------------------------------------------------------------------+
```

> **可选本地端口转发模式**：当本机电脑也运行了 Portal 时，右上角状态胶囊会自动显示为 **本地映射已就绪**，并自动探测 `127.0.0.1:18765-18774` 本机控制器，解锁外部系统浏览器与 `curl` 访问以及四通道端到端加密选路（`Direct/Tailscale` → `SSH` → `Paseo Relay` → `Paseo RPC`）。未安装本机控制器时，默认保持轻量的 **内置预览模式**，开箱即用。

---

## 核心特性（v0.4.1）

| 能力 | 说明 |
| --- | --- |
| **单端安装、全端可用** | 只需在远端安装一次，即可在 Paseo Web（`app.paseo.sh`）、Desktop 与移动端内直接打开和调试回环服务 |
| **一主机一视图多主机隔离** | `Portal · <Host>` 严格只展示当前选中主机自身的检测端口与对应转发，杜绝串线、串标签或误调本地 RPC |
| **三态模式状态胶囊** | 清晰区分 **本机直连**、**本地映射已就绪** 与 **内置预览模式**，点击即可查看控制器、通道与 Tailscale 详情 |
| **VS Code 风格 `PORTS` 体验** | 顶栏 `Ports` 弹窗按「当前工作区 / 其他运行中服务」分组，悬停高亮卡片点击即分屏，配备紧凑 `分屏`、`↗`、`⋯` 与对话底栏轻量提醒 |
| **增强型内置 Web 预览** | 多端口标签页、前进/后退/刷新、统一 `:port` + `/path` 地址栏、实时 `HTTP 200 · 延迟 · SSE / WS` 徽章与 `Auto / 1280 / 390` 视口预设 |
| **内置 `Console / Network` 调试台** | 实时捕获页面日志、未捕获异常与代理请求状态，支持 **一键复制诊断日志** 直接粘贴给 Agent 排查 |
| **完整 RPC 虚拟浏览器桥** | 服务端回环内联静态资源与 ES 模块，实时代理 `fetch`、`XMLHttpRequest`、逐条 SSE 与双向文本/二进制 `WebSocket`（含子协议协商） |
| **显式确认一键互装** | 内置由同源仓库构建的未混淆 `assets/self-install.tar.gz`，仅在用户明确点击后通过 Paseo 原生 `terminals` API 部署，附实时日志与无 CLI 兜底 |
| **可选四通道 E2EE 本地转发** | 本机有控制器时支持同号端口偏好、`private`/`lan` 共享及 `Direct/Tailscale`、`SSH`、`Paseo Relay`、`Paseo RPC` 自动选路 |

进阶文档：[架构设计](docs/ARCHITECTURE.md) · [安装与运维](docs/INSTALL_AND_OPERATIONS.md) · [应用兼容性](docs/APP_COMPATIBILITY.md) · [验收与基准报告](docs/ACCEPTANCE_REPORT.md)

---

## 使用指南

### 常用入口

1. **侧边栏 `Portal` 视图**：总控台页面，统一展示当前主机检测到的监听服务、`:port | /path` 快捷地址栏、转发记录与三态连接胶囊。
2. **工作区顶栏 `Ports` 按钮**：按「当前工作区 / 其他运行中服务」分组，一键分屏预览或外开浏览器。
3. **输入框上方 `:port` 胶囊**：当监听端口匹配当前工作区目录时自动出现，点开即可与 Agent 对话并排分屏预览。
4. **斜杠命令**：输入 `/ports` 打开工作区 `Ports` 面板，或输入 `/ports <port> [path]`（例如 `/ports 8000 /report/`）直接打开独立 `portal-web` 分屏标签。
5. **外部浏览器（`↗`）**：查看本机时直接打开 `127.0.0.1`；远端服务监听 `0.0.0.0` 且具备 Tailscale 时提供一键直连链接；其余场景自动弹出本机映射引导。

### 给远端 Agent 的网页生成提示词模板

```text
请帮我在当前目录创建一个轻量级实验对比 Web 看板，并确保兼容 Paseo Portal 的增强 Web 预览：
1. 服务只监听 127.0.0.1，优先读取环境变量 PORT（默认 8000）。
2. 所有 HTML/CSS/JS/API/图片/SSE/WebSocket 资源一律使用相对路径（如 ./app.js、./api/metrics、./events），不要硬编码 http://127.0.0.1:<port>。
3. 后端重定向只使用相对路径（如 /report/）。
4. 写清楚页面 <title>，便于 Portal 自动探测展示。
5. 若使用 WebSocket，根据 location.protocol 自动切换 ws:/wss: 并使用相对路径拼接。
```

---

## 安全边界

- **回环上游隔离**：内置预览器与远端转发节点默认仅访问 `127.0.0.1` 与 `::1`，并显式拒绝访问 Portal 自身内部控制端口。
- **本地入口校验**：本地转发服务强制校验 `Host`（防范 DNS 重绑定）、`Origin` 与 `Sec-Fetch-Site`，通过一次性令牌引导写入 `HttpOnly`、`SameSite=Lax` 会话 Cookie；开启 `lan` 共享时对非回环来源始终强制鉴权。
- **元数据与本地存储**：主机仅在工作区元数据 `portal/auto-discovery` 写入自动发现摘要，Agent 注册的预览写入 `portal/previews`；本地配置与密钥保存在 `${PASEO_HOME:-$HOME/.paseo}/portal`（目录 `0o700`、文件 `0o600`）。
- **可读、可审计的离线安装包**：`assets/self-install.tar.gz` 采用 `minifyWhitespace: false` 与 `minifySyntax: false` 确定性构建，无混淆，方便社区与 `getpaseo/plugins` 安全审查。

---

## 本地开发与示例套件

```bash
npm install
npm run build:self-bundle      # 重新构建确定性、未混淆的 assets/self-install.tar.gz
npm run typecheck              # TypeScript 全量类型检查
npm run check:bundles          # 客户端/服务端边界与禁用全局变量检查
npm test                       # 运行全量 Vitest 测试（11 个文件 / 78 项用例）
```

仓库内置零外部依赖的可交互示例应用，方便直接体验：

```bash
npm run demo:start             # 实验对比面板：http://127.0.0.1:18000/report/
npm run showcase:start         # 3 个交互示例页：
                               #   :18081 LLM 推理流式游乐场 (SSE)
                               #   :18082 粒子引力场 · 60FPS 交互沙盒 (Canvas)
                               #   :18083 API 测速与响应式看板 (WebSocket RTT + 多页路由)
```

---

## 欢迎试用与参与贡献

非常欢迎大家试用 **Paseo Portal**！无论是不同框架（JupyterLab、Streamlit、TensorBoard、Vite、Gradio、Marimo 等）的兼容性反馈、UI 交互建议，还是 Bug 修复与新特性 PR，都非常期待。

- **反馈问题 / 提建议**：欢迎前往 [GitHub Issues](https://github.com/zwpride/paseo-portal/issues) 提交 Paseo 版本、框架名称、复现步骤以及 **调试台 → 复制诊断日志** 的脱敏输出。
- **提交 PR**：请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 了解本地开发、插件市场清单规范与 PR 检查项，提交前确保 `npm run build:self-bundle && npm run typecheck && npm run check:bundles && npm test` 全部通过。
- **开源协议**：本项目基于 [Apache-2.0](LICENSE) 开源，保留 `Copyright 2026 zwpride` 与 [NOTICE](NOTICE)。
