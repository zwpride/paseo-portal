# P1 真实应用兼容性测试报告

所有兼容性测试均通过 **真实 Paseo Relay（`wss://relay.paseo.sh:443/ws`）+ Noise NK 端到端加密通道** 执行，由远端 Linux 主机上的 `PortalRemoteNode` 仅访问目标应用的 `127.0.0.1` 回环端口，测试完成后所有进程与临时虚拟环境均已清理。原始结果见 [compat-results.json](artifacts/compat-results.json)。

## 兼容性矩阵

| 应用 | 实测版本 | 状态 | 已验证能力 | 已知限制与使用建议 |
| --- | --- | --- | --- | --- |
| **JupyterLab** | `3.3.2` | **通过** | `GET /lab` HTML 200、`GET /api/status` 200、`POST /api/kernels` 创建 Python 3 内核（保留 `_xsrf` Cookie 与 `X-XSRFToken`）、WebSocket `/api/kernels/<id>/channels` 实际执行 `1 + 1` 返回 `2` | 首次冷加载 JS bundle 体积较大，经过跨洋中继时首屏耗时较长；首次打开 URL 需保留 `?token=...` 或在页面输入一次 token；若宿主配置了自定义 `ServerApp.base_url`，填写路径时需带上对应前缀 |
| **Vite (HMR)** | `6.4.6` | **通过** | `GET /` HTML 200、`GET /main.js` ESM 200、WebSocket 子协议 `vite-hmr` 协商（含 Vite 6 `?token=<wsToken>` 校验）、修改源文件后通过 WebSocket 实时推送 `full-reload` | 推荐直接映射根路径 `http://127.0.0.1:<localPort>/`；若需挂载到子路径，请在 Vite 配置中设置 `base` |
| **Streamlit** | `1.65.0` | **通过** | `GET /_stcore/health` 200、`GET /` SPA HTML 200、WebSocket `/_stcore/stream` 握手连接成功 | 需根路径映射或配合 `--server.baseUrlPath`；首次静态资源加载体积较大，建议依赖浏览器缓存与 gzip |
| **TensorBoard** | `2.22.0` | **通过** | `GET /` SPA HTML 200、`GET /data/runs` 200、`GET /data/plugin/scalars/tags` 200 | 本次使用空合成 `logdir` 测试；大规模 scalar 事件文件依赖压缩响应与浏览器缓存 |

## 关键兼容机制说明

1. **同源 Origin/Referer 重写**：Mac 入口先严格校验本地 `Host`、`Origin`、`Sec-Fetch-Site` 和 `__paseo_portal_sid` 会话 Cookie（拒绝跨站/跨端口 CSWSH），随后在转发至远端回环时把已校验的 `Origin`/`Referer` 重写为远端 `http://127.0.0.1:<remotePort>`，从而直接通过 JupyterLab、Streamlit 和 Vite HMR 的 CSRF/Origin 检查。
2. **上游 Cookie 隔离与保留**：Portal 仅剥离自身的 `__paseo_portal_sid` Cookie 与 `X-Paseo-Portal-Token` 头，完整保留 `_xsrf`、Session Cookie 与上游 `Authorization`。
3. **WebSocket 子协议透传**：`PortalRemoteNode` 在 `upgrade` 事件中直接读取 `res.headers["sec-websocket-protocol"]`，`PortalClientNode` 将响应头精确替换为上游协商的子协议（如 `vite-hmr`、`portal-demo.v1`）。
4. **未实测项提示**：上述验证覆盖 HTTP 资源加载、API、鉴权、WebSocket 连接/执行与 HMR 推送；尚未在真实 macOS Desktop 浏览器中对大型真实 Notebook / Streamlit 多控件交互 / TensorBoard 大日志目录进行人工目视验收。
