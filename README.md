# Paseo Portal

**零配置、免配对、对齐 VS Code `PORTS` 体验的 Paseo 端口转发插件。**

自动发现远端 Linux 上的 Web / 实验服务并探测网页 `<title>` 与 HTTP 状态码；支持 **Paseo Desktop 内置 `Web` 标签页（Mac 免装插件直开）** 与 **Mac 本机真实端口映射（同号优先 + 局域网共享 + 四通道端到端加密）**，并深度集成工作区分屏 `Ports` 面板、侧边栏徽章、输入框胶囊与 `/ports` 斜杠命令。

- **版本**：`1.0.0`（要求 Paseo `>=0.22.0`，Node.js `>=22`）
- **开源协议**：[Apache-2.0](LICENSE) · `Copyright 2026 zwpride`（独立洁净室实现，详见 [NOTICE](NOTICE)）
- **更新日志**：[CHANGELOG.md](CHANGELOG.md)
- **文档导航**：[架构设计](docs/ARCHITECTURE.md) · [安装与运维](docs/INSTALL_AND_OPERATIONS.md) · [应用兼容性](docs/APP_COMPATIBILITY.md) · [验收与基准报告](docs/ACCEPTANCE_REPORT.md)

---

## 架构图

```text
+-----------------------------------+     +--------------------------------------------+
|   外部浏览器 / curl / 局域网设备    |     |     Paseo Desktop 内置 Web 标签页 (免装)     |
+-----------------+-----------------+     +----------------------+---------------------+
                  | http://127.0.0.1:<port>                      |
                  | (或 lan 模式带鉴权分享链接)                    | 原生 networkTunnel
                  v                                              |
+-----------------------------------+                            |
|   Mac 本机 Paseo Portal 插件       |                            |
|   - Local Controller (18765-18774)|                            |
|   - Client Proxy (同号优先避让)    |                            |
|   - Host/Origin/Cookie/PNA 校验   |                            |
+-----------------+-----------------+                            |
                  | 四通道自动择优 (Noise NK E2EE, minimumMode: "protected")
                  |  1. Direct / Tailscale (TCP/WS 直连)
                  |  2. SSH stdio 隧道 (无公网直连时自动复用 ssh)
                  |  3. Paseo Relay (wss://relay.paseo.sh:443/ws, v=2, rt-<52>)
                  |  4. Paseo RPC 二进制桥接 (兜底复用现有 Paseo 连接)
                  v                                              v
+-----------------------------------------------------------------------+
|  Linux 远端 Paseo Portal 插件 (PortalRemoteNode)                       |
|  - 自动端口扫描 + HTTP 状态码 / <title> 探测 + portal/auto-discovery 同步|
|  - 禁止暴露敏感系统端口 (如 6767 / directPort / controllerPort)         |
+----------------------------------+------------------------------------+
                                   | 仅访问回环地址 127.0.0.1 / ::1
                                   v
+-----------------------------------------------------------------------+
|  远端回环服务 (JupyterLab / Vite / Streamlit / TensorBoard / 实验面板)  |
+-----------------------------------------------------------------------+
```

---

## 零配置安装、更新与卸载（免手动配对）

无需生成或粘贴配对码，也无需开放公网端口或手动配置端口白名单。

### 安装

- **仅在 Paseo Desktop 内置 `Web` 标签页预览**：只需在 **远端 Linux** 安装本插件，点击 **「内置 Web」** 即可秒开。
- **在系统浏览器（Chrome / Safari / Arc）、`curl` 或手机/平板局域网访问**：在 **Mac 与远端 Linux 两端** 都安装本插件，零配对、自动发现、开箱即用。

```bash
# 推荐：从 GitHub 安装（Mac 与 Linux 相同命令）
paseo plugin install git:zwpride/paseo-portal

# 或从本地目录安装
paseo plugin install /path/to/paseo-portal

# 查看安装状态
paseo plugin ls
```

> 安装后如侧边栏未显示 **Portal**，请前往 **Settings → Plugins** 确认插件总开关与 **Portal** 已开启；高级设置位于 **Settings → Portal**。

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

## 功能对比（对齐 VS Code `PORTS`）

| 能力 | Paseo Portal v1.0.0 | 说明 |
| --- | --- | --- |
| 零配置自动发现监听端口 | ✅ | 自动扫描远端/本机回环服务，过滤 `sshd`/`agy`/VS Code Server/Paseo 自身等噪音进程，规范化 `node-MainThread` 等进程名 |
| HTTP 状态码与 `<title>` 探测 | ✅ | 轻量 `GET` 探测（30s 缓存、750ms 超时、16 KiB 截断），自定义脚本自动显示网页标题 |
| 同号本地端口绑定 + 自动避让 | ✅ | 默认优先绑定与远端相同的端口号，检测 `127.0.0.1` / `[::1]` 冲突后自动回退到空闲端口 |
| 动态编辑本地端口 / 标签 / 默认路径 | ✅ | 随时修改映射端口并实时重绑，支持按端口持久化别名与默认打开路径 |
| 自动转发（全局 + 单端口）与新端口通知 | ✅ | 支持全局「自动转发新端口」开关（host 与本地控制器同步）、单端口自动转发与上线 Toast 提示 |
| 忽略 / 恢复端口 | ✅ | 一键隐藏无关端口并随时恢复显示 |
| 可见性切换（`private` ↔ `lan`） | ✅ | 默认仅绑定 `127.0.0.1`；切到 `lan` 生成带鉴权令牌的局域网/Tailscale 分享链接，非回环请求强制鉴权 |
| 实时流量与延迟监控 | ✅ | 展示当前通道、最近 HTTP 状态码、首字节耗时（ms）、活跃请求/WS 连接数及累计字节数 |
| 双模式打开 + 防拦截链接 | ✅ | 支持 Paseo Desktop「内置 Web」与系统「浏览器」；Mac 未装插件时弹出安装向导；活跃地址提供同步 `ExternalLink` |
| 四通道端到端加密传输 | ✅ | 自动择优 `Direct/Tailscale` → `SSH` → `Paseo Relay` → `Paseo RPC`（强制 Noise NK `protected`） |
| 工作区深度联动 | ✅ | 分屏 `Ports` 面板、侧边栏 `:port` 徽章、输入框上方快捷胶囊、`/ports` 斜杠命令 |
| Agent 工具与安全静态预览 | ✅ | `portal_register_preview` / `portal_unregister_preview`、归档提醒与清理、`SafeStaticServer` |

---

## 让远端 Agent 生成可完美转发的相对路径看板（可直接复制）

将下面这段提示词直接发给远端 Paseo Agent，即可生成无需硬编码 `localhost:端口`、在 **内置 `Web`** 和 **本机端口转发** 下都能正常加载的实验看板：

```text
请帮我在当前目录创建一个轻量级实验对比 Web 看板，并确保兼容 Paseo Portal 的内置 Web 与本地端口转发：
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
| 点「浏览器」弹出 **Mac 本地转发向导** | 「浏览器」需要在 **Mac 本机**绑定真实端口（`127.0.0.1:<port>`），所以要求 Mac 端也安装 `paseo-portal`；若不想在 Mac 安装，直接点向导里的 **「内置 Web」**（仅需远端装插件） |
| 在 `https://app.paseo.sh` 等 Web 端访问本地控制器被拦截 | Chromium 的 Private Network Access (PNA) 会发送预检请求；请确保 Mac 与远端已升级到 **v1.0.0**（已完整支持 PNA CORS 预检），且仅从受信任来源（Paseo Desktop、`https://app.paseo.sh`、`localhost`/`127.0.0.1`）访问 |
| 远端显示离线 / `REMOTE_OFFLINE` / `RELAY_UNREACHABLE` | 检查远端 Linux 的 Paseo daemon 与网络连通性；若在内网/代理后，确认 `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` 环境变量已正确设置，或前往 **Settings → Portal** 核对 Relay 地址 |
| `REMOTE_SERVICE_UNAVAILABLE`（502） | 远端回环端口暂无进程监听；在远端确认服务已启动且监听在 `127.0.0.1:<port>` 或 `[::1]:<port>` |
| 切换远端主机后点「内置 Web」报错或无工作区 | v1.0.0 已修复跨主机 `useWorkspaces` 筛选问题；请确认目标远端主机至少有一个已打开的工作区，否则先打开工作区或改用「浏览器」 |
| 在本机视图下看不到端口 | v1.0.0 已支持 `__local__` 本机视图，即使未配对任何远端主机也会列出本机检测到的端口并支持直接打开 |
| `PORT_NOT_AUTHORIZED` / 敏感端口被拒绝 | 默认自动阻止高风险/内部端口（如 `6767`、`directPort`、`localControllerPort`）；若运行在受限白名单模式，请先授权对应端口 |
| `LOCAL_ORIGIN_REJECTED`（403） | 本地入口拦截了非法 `Host`/`Origin` 或缺少会话 Cookie；请从 Paseo Portal 点击「打开」/「浏览器」以写入会话 Cookie，或使用 `lan` 模式生成的带鉴权分享链接 |
| `CONNECTION_INTERRUPTED`（503） | 传输链路闪断，等待自动重连完成即可；为安全起见，在途 `POST` 请求**绝不会自动重放** |
| `AUTH_INVALID` / `AUTH_REVOKED` | 旧的手动配对凭据已失效或被撤销；删除旧主机记录后重新自动同步或重新配对 |

---

## 开发与验证

```bash
npm install
npm run typecheck
npm run check:bundles
npm test                       # 单元、安全、多通道、VS Code Ports 与客户端 UI 交互测试
npm pack --dry-run             # 检查发布包文件清单
npm run demo:generate          # 生成示例实验数据
PORT=18000 npm run demo:start  # 启动示例相对路径实验看板
npm run verify:real-relay      # 真实 Paseo Relay 端到端验收（A1-A8）
npm run benchmark              # 本机回环 / 本地 Relay DO / 真实 Relay 性能基准
npm run verify:compat          # JupyterLab / Vite / Streamlit / TensorBoard 兼容性测试
```

---

## English Summary

**Paseo Portal v1.0.0** is a zero-config, zero-pairing VS Code-style `PORTS` plugin for [Paseo](https://paseo.sh) (`>=0.22.0`).

- **Dual open modes**: Open remote services immediately in Paseo Desktop's built-in `Web` tab (Linux plugin only) or bind them to your Mac's `127.0.0.1:<port>` for Chrome/Safari/`curl`/LAN devices (Mac + Linux plugins, with an interactive Mac setup wizard if not yet installed on Mac).
- **4-transport E2EE engine**: Automatically discovers hosts/ports via `portal/auto-discovery` workspace metadata and connects over `Direct/Tailscale`, `SSH` stdio tunnel, `Paseo Relay` (`wss://relay.paseo.sh:443/ws`, `v=2`, `rt-<52>` + `Noise_NK_25519_ChaChaPoly_SHA256`), or `Paseo RPC` binary bridge.
- **VS Code `PORTS` parity**: Same-port local binding with dual-stack conflict fallback, HTTP status & `<title>` probing, `private`/`lan` visibility with mandatory auth on LAN links, live telemetry, ignore/restore, auto-forward toggles, split `Ports` panel, sidebar badges, composer pill popover, and `/ports` slash command.
- **Install**: `paseo plugin install git:zwpride/paseo-portal` (Mac & Linux).
- **License**: [Apache-2.0](LICENSE) · `Copyright 2026 zwpride` · See [NOTICE](NOTICE) and [CHANGELOG.md](CHANGELOG.md).
