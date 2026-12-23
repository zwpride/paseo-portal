# Paseo Portal 端口转发

仅通过端到端加密的 **Paseo Relay**，实现类似 **VS Code Remote Port Forwarding** 的本地端口转发体验。在 Mac 浏览器中以原生速度打开远端 Linux 上的实验对比面板、JupyterLab、Streamlit、TensorBoard 与 Vite 开发服务器，无需 SSH、VPN、开放公网端口或远程桌面。

## 核心特性

- **纯 Relay 端到端加密**：基于 `wss://relay.paseo.sh:443/ws`（`v=2`）与 `rt-<52>` preimage 路由鉴权，强制 `Noise_NK_25519_ChaChaPoly_SHA256`（`minimumMode: "protected"`）。
- **完整 Web 协议**：静态资源、`GET`/`HEAD`/`POST`、查询参数、相对重定向、二进制、gzip、`ETag`/`304`、逐条到达的 SSE，以及双向文本/二进制 WebSocket 与子协议协商。
- **本机原生渲染**：JS、Canvas 图表、10,000 点缩放与筛选全部在本机浏览器完成，无需远端 Chrome 或截图流。
- **零 SSH 首次配对与 Agent 联动**：借助 Paseo 主机切换器完成一次性配对；远端 Agent 可通过 `portal_register_preview` 登记待确认预览，工作区归档时提示并自动清理。
- **内置企业代理支持**：支持 `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` 环境变量并自动绕过回环地址。
- **Apache-2.0 洁净室实现**：独立实现二进制多路复用与流控协议。
