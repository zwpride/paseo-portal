# P1 真实应用兼容性测试报告

所有历史兼容性测试结果均于 `2026-12-23` 通过 **真实 Paseo Relay（`wss://relay.paseo.sh:443/ws`）+ Noise NK 端到端加密通道** 采集，由远端 Linux 主机上的 `PortalRemoteNode` 仅访问目标应用的 `127.0.0.1` 回环端口，测试结束后所有进程与临时环境均已清理。原始结果见 [compat-results.json](artifacts/compat-results.json)（`executedAt: 2026-12-23T09:04:16.230Z`）。

> [!NOTE]
> **v1.0.0 说明**：`Direct/Tailscale`、`SSH` 与 `Paseo RPC` 通道复用完全相同的 `PortalMuxSession` 与 HTTP/WebSocket 头部改写层，但本表实测数据仅在 `Paseo Relay` 通道采集；大型真实 Notebook / Streamlit 多控件交互 / TensorBoard 大日志目录及真实 macOS Desktop 浏览器目视验收仍待双机实机确认。

## 兼容性矩阵

| 应用 | 实测版本（原始记录） | 状态 | 已验证能力 | 已知限制与使用建议 |
| --- | --- | --- | --- | --- |
| **JupyterLab** | `3.3.2` | **PASS** | `GET /lab` HTML 200、`GET /api/status` 200、`POST /api/kernels` 创建内核（`971a9984`）、`WS /api/kernels/<id>/channels` 执行 `1 + 1` → `2` | 经 Relay 首次冷加载 JS bundle 较大；首次打开 URL 需保留 `?token=...` 或输入一次 token |
| **Vite (HMR)** | `vite/6.4.6 linux-x64 node-v26.14.0` | **PASS** | `GET /` HTML 200、`GET /main.js` ESM 200、WebSocket 子协议 `vite-hmr` 协商、实时触发 `full-reload` | 推荐根路径映射 `http://127.0.0.1:<localPort>/`（v1.0.0 默认优先同号绑定）；子路径需配置 Vite `base` |
| **Streamlit** | `Streamlit, version 1.65.0` | **PASS** | `GET /_stcore/health` 200、`GET /` SPA HTML 200、`WS /_stcore/stream` 连接成功 | 需根路径映射或 `--server.baseUrlPath`；首次静态资源体积较大，建议依赖 gzip 与浏览器缓存 |
| **TensorBoard** | `2.22.0` | **PASS** | `GET /` SPA HTML 200、`GET /data/runs` 200（`[]`）、`GET /data/plugin/scalars/tags` 200 | 本次使用空合成 `logdir`；大规模日志目录依赖 gzip 与浏览器缓存 |

## 关键兼容机制说明

1. **同源 Origin/Referer 重写**：本地入口严格校验 `Host`、`Origin`、`Sec-Fetch-Site` 与 `__paseo_portal_sid` 会话 Cookie（`lan` 模式对非回环访问强制鉴权），随后在转发至远端回环时把已校验的 `Origin`/`Referer` 重写为远端 `http://127.0.0.1:<remotePort>`，兼容 JupyterLab、Streamlit 和 Vite HMR 的同源/CSRF 检查。
2. **上游 Cookie 隔离与保留**：Portal 仅剥离自身的 `__paseo_portal_sid` Cookie 与 `X-Paseo-Portal-Token` 头，保留上游 `_xsrf`、Session Cookie 与 `Authorization`。
3. **WebSocket 子协议透传**：`PortalRemoteNode` 读取 `sec-websocket-protocol`，`PortalClientNode` 精确回传上游协商的子协议（如 `vite-hmr`、`portal-demo.v1`）。
4. **相对路径自定义看板**：自定义实验脚本建议使用相对路径资源与相对 `302` 重定向（可参考 [README.md](../README.md) 中的提示词模板与 `examples/experiment-dashboard/`），在 Paseo Desktop 内置 `Web` 与本地端口转发下均可稳定加载。
