# Paseo Portal 架构设计说明

## 1. 设计目标与 VS Code Port Forwarding 对标

Paseo Portal 的目标是让用户在 Mac 上仅通过 **Paseo Relay** 连接远端 Linux 主机时，获得与 **VS Code Remote Port Forwarding** 一致的本地浏览器体验：

- 本机只监听 `127.0.0.1:<freePort>`，默认浏览器打开 `http://127.0.0.1:<port>/report/`。
- 页面 JS、CSS、Canvas 图表渲染、10,000 点缩放/筛选全部在本机浏览器执行，无需远端 Chrome、截图流或远程桌面。
- 复用 Paseo 现有生态能力：
  - **UI 与主机切换**：使用 Paseo 0.22 的插件侧边栏入口、全局 Screen、Settings Screen、`CommandCenterItem`、内置 `i18n`（`en` / `zh-CN`）、`copyText`、`useToast`、`Modal`。
  - **打开方式**：默认调用 `openExternalUrl()` 打开系统浏览器；在 Paseo Desktop (Electron) 上同时支持 `navigation.openBrowser({ url, workspaceId, serverId })` 在工作区内置浏览器标签打开。
  - **零 SSH 首次配对**：用户在 Paseo Desktop 现有 Relay 连接中切换左上角 Host Picker，在远端生成一次性配对码，切回 Mac 粘贴即可完成配对。
  - **Agent 联动**：通过 `server.addHook("agent.open.before")` 与 `defineAgentTool` 为 Agent 挂载 `portal_register_preview` / `portal_unregister_preview` 工具，非敏感预览元信息同步至 `workspace.metadata["portal/previews"]`；归档工作区时通过 `workspace.archive.before` 提示用户，在 `workspace.archive.after` 清理授权与静态预览。
  - **独立加密数据面**：由于 Paseo 0.22 的 `useRpc` 仅路由到当前选中 host，`getPaseoClient(serverId)` 不暴露跨主机插件 RPC，且 `HtmlFrame` 禁止 `http://127.0.0.1`、Cookie/Storage 与页面导航，数据面采用独立的端到端加密 Relay 连接，不阻塞 Paseo 聊天连接，关闭侧边栏也不会中断转发。

## 2. 数据面与控制面分层

```text
Mac 浏览器 (原生 JS / Canvas / EventSource / WebSocket)
   │  HTTP / SSE / WebSocket（仅 127.0.0.1:<localPort>）
   │  本地校验：Host + Origin + Sec-Fetch-Site + HttpOnly Session Cookie
Mac Paseo daemon 插件 (PortalClientNode)
   │  二进制多路复用帧 (PortalMuxSession: 15B header + JSON meta + <=32KiB payload)
   │  流控 credit window (512KiB/stream) + 控制帧优先 + 数据帧轮询调度
   │  Noise_NK_25519_ChaChaPoly_SHA256 (minimumMode: "protected")
Paseo Relay (wss://relay.paseo.sh:443/ws, v=2, rt-<52> preimage route auth)
   │  中继不可解密明文，也无法伪造 role=server（需 Bearer preimage.v1.<secret>）
Linux Paseo daemon 插件 (PortalRemoteNode)
   │  校验配对令牌 (SHA-256 + timingSafeEqual) + 显式端口白名单 (仅 127.0.0.1 / ::1)
远端回环 Web 服务 (127.0.0.1:8000 → 报告页 / JSON API / SSE / WebSocket)
```

## 3. 关键协议与安全设计

### 3.1 二进制多路复用帧 (`server/protocol.ts`)

相比每请求建立一条 Relay WebSocket，多路复用将同一远端主机的所有 HTTP、SSE、WebSocket 复用到一条持久 E2EE 通道上，减少握手延迟并避免 Durable Object 频繁建连/断连：

- 固定 15 字节帧头：`magic("PP", 2B) | version(1B) | type(1B) | flags(1B) | streamId(4B) | metaLen(2B) | payloadLen(4B)`。
- 严格同流保序：
  - 高优先级控制队列：`AUTH_*`、`PING/PONG`、`LIST_SERVICES`、`SERVICES_SNAPSHOT`、`STREAM_WINDOW_UPDATE`、`STREAM_RESET`、`WS_OPEN*`。
  - 每流 FIFO 公平轮询队列：`HTTP_REQ_HEAD/DATA/END`、`HTTP_RES_HEAD/DATA/END`、`WS_FRAME`、`WS_CLOSE`。确保 `HTTP_RES_END` 和 `WS_CLOSE` 永远不会越过仍在排队的 `DATA` 分片，同时大文件下载不会饿死 SSE 或 WebSocket 心跳。
- 信用窗口流控：每条流初始信用 `512 KiB`，消费累计满 `128 KiB` 且下游可写/已完成 `drain` 时发送 `STREAM_WINDOW_UPDATE`，避免慢客户端或大文件造成内存无限增长。
- 大 WebSocket 消息自动分片（单帧 `<= 32 KiB`），通过 `flags` 的 `BINARY (0x01)` 与 `FIN (0x02)` 严格保留消息边界。

### 3.2 端点安全与中继鉴权

- 使用 `@getpaseo/relay@0.22.3` 公开导出：
  - `@getpaseo/relay/route-auth`：`generateRelayRouteSecret()`、`deriveRelayRouteId()`、`formatRelayPreimageAuthHeader()`。
  - `@getpaseo/relay/e2ee`：`openClientSecureChannel()`、`openDaemonSecureChannel()`（强制 `minimumMode: "protected"`，拒绝无重放保护的 legacy 降级）。
- 所有 `role=server`（控制连接 + 每条数据连接）必须携带 `Authorization: Bearer preimage.v1.<routeSecret>`；配对码 `paseo-portal://pair#...` **仅**包含公开 `routeId`、`publicKeyB64`、`pairingId`、`pairingToken`，不含 `routeSecret`。
- 撤销配对：远端立即向对应活跃会话发送 `AUTH_ERROR(AUTH_REVOKED)` 并关闭连接，后续重连直接被拒。

### 3.3 本地回环入口与上游 CSRF/Origin 兼容

1. Mac 入口先校验：
   - `Host` 仅允许 `127.0.0.1:<localPort>` 或 `localhost:<localPort>`（防 DNS Rebinding）。
   - `Origin`（如存在）仅允许 `http://127.0.0.1:<localPort>` 或 `http://localhost:<localPort>`（防跨站与跨端口 CSWSH）。
   - `Sec-Fetch-Site` 拒绝 `cross-site` 以及非顶层导航的 `same-site`。
   - `/__paseo_portal_auth?token=...&next=...` 校验启动令牌后写入 `HttpOnly; SameSite=Lax` 的 `__paseo_portal_sid` Cookie，并 302 跳转至干净路径。
   - 后续 HTTP/WS 必须携带合法 `__paseo_portal_sid` Cookie 或 `X-Paseo-Portal-Token` 头。
2. 转发到远端前：
   - 剥离 `__paseo_portal_sid`（保留上游 `_xsrf` 等其他 Cookie）、`X-Paseo-Portal-Token` 及 hop-by-hop 头，保留上游 `Authorization`。
   - 将已验证的本地 `Host`/`Origin`/`Referer` 重写为远端 `127.0.0.1:<remotePort>`，使 JupyterLab、Streamlit、Vite HMR 等严格校验同源的应用正常工作。
3. 响应回传时：
   - 若 `Location` 指向远端 `http://127.0.0.1:<remotePort>/...` 或 `localhost:<remotePort>/...`，改写为当前本地 `http://127.0.0.1:<localPort>/...`，防止重定向跳出隧道。
4. 断线重连安全：
   - 中继断开期间保留本地监听端口，状态转为 `reconnecting`，现有 WebSocket 收到 `1012` 由页面重连；在途 HTTP 请求立即失败（`503`），**绝不自动重放 POST 等可能产生副作用的请求**。

### 3.4 代理环境支持 (`server/proxy-agent.ts`)

企业/科研内网 Linux 节点常通过 `HTTPS_PROXY` / `HTTP_PROXY` 访问外网 `relay.paseo.sh:443`。Node 的 `ws` 默认忽略这些环境变量，因此内置了零依赖的 HTTP `CONNECT` 隧道 Agent，同时自动绕过 `127.0.0.1`、`localhost`、`::1` 和 `NO_PROXY` 匹配的域名。

## 4. 公开接口与不稳定依赖清单

| 依赖 | 路径 / API | 稳定性 | 备注 |
| --- | --- | --- | --- |
| `@getpaseo/plugin` (`0.22.3`) | `defineRpc`, `defineSubscription`, `defineAgentTool`, `addHook`, `addScreen`, `addSidebarHeaderItem`, `addSettingsScreen`, `addCommandCenterItem`, `openExternalUrl`, `navigation.openBrowser`, `copyText`, `useToast`, `useWorkspaces` | 公开 API | `requirements.paseo` 设为 `>=0.22.0` |
| `@getpaseo/relay` (`0.22.3`) | `./e2ee` (`openClientSecureChannel`, `openDaemonSecureChannel`), `./route-auth` (`deriveRelayRouteId`, `formatRelayPreimageAuthHeader`) | 公开子路径导出 | 若未来 Paseo 调整 Relay v2 握手或强制账号鉴权，需同步更新适配层 |
| `@getpaseo/relay` (`0.22.3`) | `./cloudflare` (`RelayDurableObject`) | 仅测试使用 | 用于离线 Vitest + Miniflare E2E，不进入生产包 |
| Paseo Relay 服务协议 | `wss://<relay>/ws?serverId=<rt-...>&role=<client\|server>&v=2` | 服务端协议依赖 | 已在 `wss://relay.paseo.sh:443/ws` 实测通过 |

## 5. 与现有社区插件的对比（洁净室实现）

| 项目 | 许可 | 传输方式 | WebSocket | 本地端口转发 | 与本项目的关系 |
| --- | --- | --- | --- | --- | --- |
| `lyhu/paseo-plugin-tunnel` (0.3.3) | AGPL-3.0-only | 独立 Relay (legacy box) | 不支持 (拒绝 Upgrade) | 手动 Egress/Ingress | 仅作架构参考，**未复制任何源码** |
| `alessandrocornacchia/paseo-port-forward` | 开源 | 依赖本机 SSH | 支持 | 支持 | 借鉴了本机 daemon 全局 Screen 体验，本项目改为纯 Relay |
| `kevguy/screen` (0.5.3) | MIT | Paseo RPC 截屏流 | 不适用 | 无 | 远程桌面方案，本项目坚持本机浏览器原生渲染 |
| `zhjiang22/server-browser` | 开源 | 远端 Chromium | 不适用 | 无 | 远端浏览器方案 |
| **Paseo Portal (本项目)** | **Apache-2.0** | **独立 Noise NK + `rt-<52>` 多路复用 Relay** | **完整双向文本/二进制/子协议** | **VS Code 式一键转发、复用与自动避让端口** | 本仓库独立实现 |
