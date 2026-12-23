# Paseo Portal 端口转发

单端安装、开箱即用的 Paseo 增强 Web 预览与 VS Code 风格 `PORTS` 插件（要求 Paseo `>=0.22.0`）。只需在远端主机安装一次，即可在 Paseo Web（`app.paseo.sh`）、Desktop 与移动端直接打开并实时调试远端回环 Web 服务，无需在 Mac 重复安装、无需配对码或公网端口。

## 核心特性（v1.1.0）

- **单端安装、全端可用**：远端装一次即开箱即用，界面清爽无催装弹窗；仅当检测到本机转发控制器时才显示可选的外部「本机浏览器」映射功能。
- **增强型内置 Web 预览**：支持多端口标签页、前进/后退/刷新、可编辑 `:port` + `/path` 地址栏、实时 HTTP 状态/耗时/`SSE`/`WS` 徽章、`自适应`/`1280`/`390` 视口预设。
- **内置 `Console / Network` 调试台**：实时捕获页面日志、未捕获异常与代理请求记录，提供 **一键复制诊断日志** 方便直接贴给 Paseo Agent 排查。
- **完整 RPC 虚拟浏览器桥**：服务端安全回环内联 CSS / 图片 / JS / ES Module，配合 `portal.web.*` 实时代理 `fetch`、`XHR`、逐条 SSE、双向文本/二进制 WebSocket（含子协议协商）与前端路由。
- **工作区分屏联动**：独立 `portal-web` 分屏面板，点击输入框上方 `:port` 胶囊「打开」或输入 `/ports <port> [path]` 即可在 Agent 对话旁并排预览。
- **Apache-2.0 洁净室实现**：独立实现（`Copyright 2026 zwpride`，详见 `LICENSE` 与 `NOTICE`）。
