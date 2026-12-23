# Paseo Portal 端口转发

零配置、免配对、对齐 **VS Code `PORTS` 面板** 体验的 Paseo（`>=0.22.0`）端口转发插件。自动发现远端 Linux 上的 Web 应用、实验对比看板、SSE 与 WebSocket 服务，支持 **Paseo 内置 `Web` 标签页免安装直开**，以及 **Mac 本机 `127.0.0.1:<port>` 真实端口映射**，无需手动配对码或开放公网端口。

## 核心特性（v1.0.0）

- **零配置自动发现与四通道加密传输**：通过 `portal/auto-discovery` 自动发现主机与监听端口，在 `Direct/Tailscale`、`SSH` stdio 隧道、`Paseo Relay`（`wss://relay.paseo.sh:443/ws`，`v=2`，`rt-<52>` + `Noise_NK_25519_ChaChaPoly_SHA256`，`minimumMode: "protected"`）与 `Paseo RPC` 二进制桥接之间自动择优。
- **双模式一键打开**：支持 Paseo Desktop 原生「内置 `Web`」（仅远端装插件即可秒开）与系统「浏览器」（Mac 本机真实端口绑定，未装 Mac 插件时弹出安装向导）。
- **对齐 VS Code `PORTS` 体验**：同号本地端口优先绑定与双栈冲突避让、HTTP 状态码与 `<title>` 自动探测、`private` ↔ `lan` 可见性切换（局域网链接强制鉴权）、实时流量与延迟监控、重命名/默认路径/忽略恢复、全局与单端口自动转发开关。
- **工作区联动与 Agent 工具**：分屏 `Ports` 面板、侧边栏 `:port` 徽章、输入框快捷胶囊、`/ports` 斜杠命令，`portal_register_preview` / `portal_unregister_preview` Agent 工具与工作区归档提醒清理。
- **完整 Web 协议与安全加固**：静态资源、`GET`/`HEAD`/`POST`、相对重定向、gzip、`ETag`/`304`、逐条 SSE 与双向文本/二进制 WebSocket（含子协议协商）；本地 `Host`/`Origin`/`Sec-Fetch-Site`/Cookie 校验、`app.paseo.sh` Chromium PNA CORS 预检、原子 `0o600` 配置持久化与 `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY` 支持。
- **Apache-2.0 洁净室实现**：独立实现（`Copyright 2026 zwpride`，详见 `LICENSE` 与 `NOTICE`）。
