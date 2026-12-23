# Paseo Portal 架构设计说明（v1.0.0）

## 1. 设计目标与 VS Code `PORTS` 对标

Paseo Portal v1.0.0 的目标是在 Paseo（`>=0.22.0`）中提供 **零配置、免配对、对齐 VS Code `PORTS` 面板** 的远端服务预览与本地端口转发体验：

- **双模式一键打开**：
  - **Paseo Desktop 内置 `Web` 标签页**：调用 `navigation.openBrowser({ url, workspaceId, serverId })` 走 Paseo 原生 `networkTunnel`，**Mac 未安装本插件也可秒开**。
  - **外部系统浏览器 / `curl` / 局域网设备**：在 Mac 本机绑定真实端口（默认优先与远端同号，检测 `127.0.0.1` / `[::1]` 冲突后自动避让），所有 JS、CSS、Canvas 图表渲染、10,000 点缩放/筛选均在本机浏览器执行。
- **零配置自动发现（免手动配对）**：远端与本机插件启动后自动开启 `sharingEnabled`（含从 v0.1.0 旧配置的 `zeroConfigMigrated` 一次性迁移），通过 `PaseoMetadataSync`（`server/paseo-sync.ts`）将 `AutoConnectBundle` 写入工作区 metadata 的 `portal/auto-discovery` 键，并在客户端自动同步。v0.1.0 的手动配对码（`paseo-portal://pair#...`）与受限端口白名单模式（`#restrictToAuthorizedPorts`）仍作为底层可选/兼容能力保留。
- **工作区深度集成**：复用 Paseo 0.22+ 插件能力提供全局 Screen、侧边栏入口、分屏 `Ports` 面板（`workspace` / `explorer`）、工作区行 `:port` 徽章、输入框上方胶囊（`ComposerPill`）、`/ports` 斜杠命令、`CommandCenterItem`、Settings Screen、内置 `i18n`（`en` / `zh-CN`）、`ExternalLink`、`copyText`、`useToast`、`Modal`。
- **Agent 联动**：通过 `server.addHook("agent.open.before")` 与 `defineAgentTool` 挂载 `portal_register_preview` / `portal_unregister_preview`，非敏感预览元信息同步至 `workspace.metadata["portal/previews"]`；归档工作区时通过 `workspace.archive.before` 提示用户，在 `workspace.archive.after` 清理授权与静态预览。
- **独立加密数据面**：独立于聊天连接运行，关闭侧边栏或切换面板不会中断已有端口转发。

## 2. 全通道数据面与控制面分层

```text
+-----------------------------------+     +--------------------------------------------+
|   外部浏览器 / curl / 局域网设备    |     |     Paseo Desktop 内置 Web 标签页 (免装)     |
+-----------------+-----------------+     +----------------------+---------------------+
                  | HTTP / SSE / WebSocket                       |
                  | 127.0.0.1:<port> (或 lan 鉴权 URL)           | 原生 networkTunnel
                  | 校验：Host / Origin / Sec-Fetch-Site / Cookie|
                  v                                              |
+-----------------------------------+                            |
|   Mac daemon (PortalClientNode)   |                            |
|   - LocalControllerServer         | <-- REST/WS (18765-18774,  |
|     (支持 app.paseo.sh PNA CORS)  |     含客户端 UI 状态同步)   |
|   - 同号优先监听 + 双栈冲突避让     |                            |
+-----------------+-----------------+                            |
                  | 15B 二进制多路复用帧 (PortalMuxSession, 512KiB/stream credit)
                  | Noise_NK_25519_ChaChaPoly_SHA256 (minimumMode: "protected")
                  | 四通道自动择优：
                  |   1. Direct / Tailscale TCP/WS 直连 (server/net-discovery.ts)
                  |   2. SSH stdio 隧道 (`ssh -W 127.0.0.1:<directPort>`)
                  |   3. Paseo Relay (wss://relay.paseo.sh:443/ws, v=2, rt-<52>)
                  |   4. Paseo RPC 二进制桥接 (shared/bridge-codec.ts)
                  v                                              v
+-----------------------------------------------------------------------+
|  Linux daemon (PortalRemoteNode)                                      |
|  - 校验会话令牌 (SHA-256 + timingSafeEqual)                             |
|  - 默认拒绝敏感内部端口 (6767 / directPort / localControllerPort 等)    |
|  - server/port-scanner.ts + server/port-probe.ts (状态码 & <title>)    |
+----------------------------------+------------------------------------+
                                   | 仅访问回环地址 127.0.0.1 / ::1
                                   v
+-----------------------------------------------------------------------+
|  远端回环 Web 服务 (报告页 / JSON API / SSE / WebSocket / Jupyter / Vite)|
+-----------------------------------------------------------------------+
```

## 3. 核心模块与设计细节

### 3.1 四通道连接与自动发现

1. **候选直连地址发现 (`server/net-discovery.ts`)**：枚举本机网卡并跳过回环、链路本地与 `docker0`/`br-`/`veth` 等虚拟网桥，按优先级排序：Tailscale IPv4 (`100.64.0.0/10`) → Tailscale IPv6 (`fd7a:115c:a1e0::/48`) → 局域网私有 IPv4 → 其他可达 IPv4 → 其他 IPv6。
2. **SSH 目标发现 (`server/paseo-sync.ts`)**：从 `paseo.hosts.list()` 读取 `ssh://...` 连接目标并写入 `sshTargetOverrides`。
3. **传输回退顺序 (`server/client-node.ts`)**：依次尝试 `Direct/Tailscale`（默认 1.5s 超时）→ `SSH` stdio 隧道（默认 4s 超时，断线/关闭时清理子进程）→ `Paseo Relay`（支持 `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY`）→ `Paseo RPC` 二进制桥接（`bridgeOpen`/`bridgeSend`/`bridgeSubscribe`/`bridgeClose`）。所有通道上层均运行完全一致的 Noise NK 与 `PortalMuxSession` 协议。
4. **本地控制器 (`server/local-controller.ts`)**：默认监听 `127.0.0.1:18765–18774`，校验受信任来源（`null` Electron 渲染进程、`https://app.paseo.sh`、`app://`/`file://`/`paseo://`、`localhost`/`127.0.0.1`/`[::1]`），在 v1.0.0 支持 Chromium Private Network Access (PNA) 预检，供跨主机 UI 面板直接驱动 Mac 本机转发与设置同步（如 `autoForwardNewPorts`）。

### 3.2 端口扫描、`<title>` 探测与本机视图

- **扫描器 (`server/port-scanner.ts`)**：解析 Linux `/proc/net/tcp`、`/proc/net/tcp6` 及进程信息（macOS 使用系统命令），过滤数据库/SSH/系统噪音端口（如 `22`、`5432`、`6379`、`6767` 等）以及 `sshd`/`agy`/VS Code Server/Paseo 自身进程；v1.0.0 规范化 `node-MainThread` / VS Code Web 等进程识别。
- **轻量探测 (`server/port-probe.ts`)**：向回环端口发起 `GET` 探测 HTTP 状态码与 HTML `<title>`（带实体解码、30s 缓存、256 条上限、750ms 超时、16 KiB HTML 截断保护）。
- **客户端状态与跨主机修复**：
  - `useWorkspaces` 按当前 `host.id` 严格过滤（防御性 `.filter((w) => w.hostId === host.id)`），避免跨主机把其他机器的 `workspaceId` 传给 `openBrowser`。
  - 同一台机器本机视图通过 `__local__` 选择器保留并展示本机检测到的端口，即使尚未同步任何远端主机也可直接打开与管理。
  - 活跃转发 URL 使用同步 `ExternalLink`，避免异步回调后触发浏览器弹窗拦截。

### 3.3 二进制多路复用帧 (`server/protocol.ts`)

- 固定 15 字节帧头：`magic("PP", 2B) | version(1B) | type(1B) | flags(1B) | streamId(4B) | metaLen(2B) | payloadLen(4B)`。
- 严格同流保序：控制队列（`AUTH_*`、`PING/PONG`、`LIST_SERVICES`、`SERVICES_SNAPSHOT`、`STREAM_WINDOW_UPDATE`、`STREAM_RESET`、`WS_OPEN*`）优先，每流 FIFO 公平轮询数据队列（`HTTP_*`、`WS_FRAME`、`WS_CLOSE`）。
- 信用窗口流控：初始 `512 KiB/stream`，消费满 `128 KiB` 且下游可写时回送 `STREAM_WINDOW_UPDATE`。
- WebSocket 大消息自动分片（单帧 `<= 32 KiB`），使用 `BINARY (0x01)` / `FIN (0x02)` 保持消息边界。

### 3.4 端点安全、可见性与持久化

- **加密与路由鉴权**：使用 `@getpaseo/relay@0.22.3` 的 `./route-auth`（`deriveRelayRouteId`、`formatRelayPreimageAuthHeader`）与 `./e2ee`（`openClientSecureChannel`、`openDaemonSecureChannel`，强制 `minimumMode: "protected"`）。Relay `role=server` 必须携带 `Authorization: Bearer preimage.v1.<routeSecret>`。
- **远端端口保护 (`server/remote-node.ts`)**：零配置模式下允许转发回环 Web 服务，但强制拒绝敏感/内部端口（`ALWAYS_BLOCKED_PORTS = {6767}`、`directPort`、`localControllerPort` 等）；受限模式可开启 `#restrictToAuthorizedPorts` 回到显式白名单。
- **本地入口与 `lan` 可见性 (`server/local-security.ts`)**：
  - `private`（默认）：仅监听 `127.0.0.1`，严格校验 `Host`、`Origin`、`Sec-Fetch-Site` 与 `__paseo_portal_sid`（`HttpOnly; SameSite=Lax`）Cookie 或 `X-Paseo-Portal-Token`。
  - `lan`：生成带启动令牌的局域网/Tailscale 分享 URL；**即使关闭本机回环鉴权，非回环请求也强制校验会话鉴权**。
- **上游头改写与断线不重放**：剥离 Portal 自身 Cookie/Token，保留上游 `_xsrf` 与 `Authorization`；重写 `Origin`/`Referer`/`Location` 兼容 JupyterLab/Streamlit/Vite；断线期间在途 HTTP 立即失败（`503`），**绝不自动重放 `POST`**。
- **配置存储 (`server/storage.ts`)**：持久化到 `$PASEO_HOME/portal/config.json`，v1.0.0 采用原子写回（临时文件 + `fsync` + `rename`）与 `0o600` 文件权限（目录 `0o700`）。
- **企业代理 (`server/proxy-agent.ts`)**：零依赖 HTTP `CONNECT` 隧道 Agent，支持 `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY` 并自动绕过回环地址。

## 4. 公开接口与依赖清单

| 依赖 | 路径 / API | 稳定性 | 备注 |
| --- | --- | --- | --- |
| `@getpaseo/plugin` (`0.22.3`) | `defineRpc`, `defineSubscription`, `defineAgentTool`, `addHook`, `addScreen`, `addSidebarHeaderItem`, `addWorkspacePanel`, `addWorkspaceRowBadgeItem`, `addComposerPillItem`, `addSlashCommand`, `addSettingsScreen`, `addCommandCenterItem`, `openExternalUrl`, `ExternalLink`, `navigation.openBrowser`, `copyText`, `useToast`, `useWorkspaces` | 公开 API | `requirements.paseo` 设为 `>=0.22.0` |
| `@getpaseo/relay` (`0.22.3`) | `./e2ee`, `./route-auth` | 公开子路径导出 | 若未来 Relay v2 协议变更需同步适配 |
| `@getpaseo/relay` (`0.22.3`) | `./cloudflare` (`RelayDurableObject`) | 仅测试使用 | 离线 Vitest + Miniflare E2E，不进入生产包 |
| Paseo Relay 服务协议 | `wss://<relay>/ws?serverId=<rt-...>&role=<client\|server>&v=2` | 服务端协议依赖 | 已在 `wss://relay.paseo.sh:443/ws` 实测（详见 [ACCEPTANCE_REPORT.md](ACCEPTANCE_REPORT.md)） |

## 5. 与现有社区插件的对比（洁净室实现）

| 项目 | 许可 | 传输方式 | WebSocket | 本地端口转发 | 与本项目的关系 |
| --- | --- | --- | --- | --- | --- |
| `lyhu/paseo-plugin-tunnel` (0.3.3) | AGPL-3.0-only | 独立 Relay (legacy box) | 不支持 | 手动 Egress/Ingress | 仅作架构参考，**未复制任何源码** |
| `alessandrocornacchia/paseo-port-forward` | 开源 | 依赖本机 SSH | 支持 | 支持 | 借鉴了本机 daemon 全局 Screen 体验，本项目支持四通道自动择优 |
| `kevguy/screen` (0.5.3) | MIT | Paseo RPC 截屏流 | 不适用 | 无 | 远程桌面方案，本项目坚持本机浏览器原生渲染 |
| `zedobaia/ports` | 开源 | 工作区预览发现 | — | — | 参考了工作区端口发现体验 |
| **Paseo Portal (本项目)** | **Apache-2.0** | **Direct/Tailscale · SSH · Noise NK Relay · Paseo RPC** | **完整双向文本/二进制/子协议** | **零配置、同号优先、LAN 共享与工作区分屏联动** | 本仓库独立实现（`Copyright 2026 zwpride`） |
