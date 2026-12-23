# Paseo Portal

**在 Mac 上仅通过 Paseo Relay 连接远端 Linux 主机时，获得与 VS Code Remote Port Forwarding 一致的本地浏览器体验。**

用户无需 SSH、VPN、开放公网端口、自建中继或手工下载实验数据。远端 Web 服务仅监听 `127.0.0.1`，Mac 浏览器以原生 JS / Canvas 速度直接渲染、缩放与筛选实验曲线，实时接收 SSE 与双向 WebSocket。

- **开源协议**：[Apache-2.0](LICENSE)（独立洁净室实现，详见 [NOTICE](NOTICE)）
- **兼容版本**：`requirements.paseo: ">=0.22.0"`（已在 Linux daemon `0.22.0` + SDK `@getpaseo/plugin@0.22.3` / `@getpaseo/relay@0.22.3` 下验证）
- **文档导航**：[架构设计](docs/ARCHITECTURE.md) · [安装与运维](docs/INSTALL_AND_OPERATIONS.md) · [应用兼容性](docs/APP_COMPATIBILITY.md) · [验收与基准报告](docs/ACCEPTANCE_REPORT.md)

---

## 连接架构图

```text
Mac 浏览器 (原生 JS / Canvas / EventSource / WebSocket)
   │  HTTP / SSE / WebSocket（仅 127.0.0.1:<freePort>）
   │  本地安全校验：Host + Origin + Sec-Fetch-Site + HttpOnly Session Cookie
Mac Paseo daemon 插件 (PortalClientNode)
   │  二进制多路复用帧 (PortalMuxSession: 512 KiB/流 信用窗口 + 公平轮询)
   │  端到端加密：Noise_NK_25519_ChaChaPoly_SHA256 (minimumMode: "protected")
Paseo Relay (wss://relay.paseo.sh:443/ws, v=2, rt-<52> preimage 路由鉴权)
   │  （自动支持企业内网 HTTPS_PROXY / HTTP_PROXY / NO_PROXY，绕过回环地址）
Linux Paseo daemon 插件 (PortalRemoteNode)
   │  SHA-256 配对令牌校验 + 显式端口白名单（仅允许 127.0.0.1 / ::1）
远端回环 Web 服务 (127.0.0.1:8000 → 报告页 / 数据 API / SSE / WebSocket)
```

```mermaid
flowchart LR
  B["Mac 浏览器 (127.0.0.1:freePort)"] -- "HTTP / SSE / WebSocket" --> C["Mac 插件 PortalClientNode"]
  C -- "Noise NK + 二进制多路复用 (wss://)" --> R["Paseo Relay (relay.paseo.sh:443)"]
  R -- "rt-<52> preimage + Noise NK" --> S["Linux 插件 PortalRemoteNode"]
  S -- "仅授权回环端口 (127.0.0.1:8000)" --> W["远端 Web 服务 / 实验数据"]
```

## 与现有社区插件的对比

| 插件 | 许可 | 传输方式 | WebSocket | 本地浏览器转发 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `lyhu/paseo-plugin-tunnel` (0.3.3) | AGPL-3.0-only | 独立 Relay (legacy box) | 不支持 | 手动 Egress/Ingress | 架构参考来源，本项目未复制任何代码 |
| `alessandrocornacchia/paseo-port-forward` | 开源 | 依赖本机 SSH | 支持 | 支持 | 借鉴了全局 Screen 体验；本项目纯走 Relay |
| `kevguy/screen` (0.5.3) | MIT | Paseo RPC 截屏流 | 不适用 | 无 | 远程桌面方案 |
| `zhjiang22/server-browser` | 开源 | 远端 Chromium | 不适用 | 无 | 远端浏览器方案 |
| **Paseo Portal（本项目）** | **Apache-2.0** | **独立 Noise NK 多路复用 Relay** | **双向文本/二进制/子协议** | **VS Code 式一键转发/复用/避让冲突** | 零 SSH、零公网端口、支持 Agent 预览审批 |

---

## 快速安装与首次配对

完整安装、故障排查、卸载与回滚说明见 [docs/INSTALL_AND_OPERATIONS.md](docs/INSTALL_AND_OPERATIONS.md)。

### 1. 在远端 Linux 和 Mac 两端安装插件

```bash
# 从 GitHub 安装（推送到 zwpride/paseo-portal 后可用）
paseo plugin install git:zwpride/paseo-portal

# 或从本地目录安装（替换为你克隆的路径）
paseo plugin install /path/to/paseo-portal
paseo plugin ls
```

### 2. 零 SSH 首次配对（每台主机一次）

1. 在 Mac 的 Paseo Desktop 打开侧边栏 **Portal**。
2. 右上角 Host Picker 切换到 **远端 Linux 主机** → 进入 **「主机共享与配对」**：
   - 开启 **「启用本机 Relay 共享」**（等待状态变为 `ready`）。
   - 输入设备名与初始授权端口（如 `8000`），点击 **「生成配对码」** 并复制。
3. 在 Host Picker 切回 **Mac 本机** → 粘贴配对码并点击 **「确认配对」**。

### 3. 日常一键打开

1. 侧边栏打开 **Portal → 端口转发**，选中已配对主机，输入端口 `8000`、路径 `/report/`。
2. 点击 **「打开」**：插件在 Mac 分配空闲 `127.0.0.1` 端口，并在默认浏览器打开（Paseo Desktop Electron 上也提供 **「内置浏览器」** 按钮及 **「复制地址」** 按钮）。
3. 关闭 Portal 面板不会停止转发；点击 **「停止」** 后本地地址失效，远端 Web 服务与实验继续运行。

---

## 可直接交给远端 Agent 的网页生成提示词

把下面这段提示词直接发给远端 Linux 工作区里的 Paseo Agent：

```text
请在当前工作区创建一个用于对比实验结果的轻量 Web 面板，要求严格兼容 Paseo Portal 本地端口转发：

1. 仅绑定远端回环地址 `127.0.0.1`（例如 `127.0.0.1:8000`），不要监听 `0.0.0.0` 或尝试开放公网端口。
2. 页面放在 `/report/` 路径下，所有 CSS、JS、图片、API 请求都必须使用相对路径（如 `./styles.css`、`./app.js`、`../api/experiments`）。
3. 实时事件流使用相对路径 `new EventSource("../api/events")`，WebSocket 基于当前页面地址动态构造（`(location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws"`），禁止硬编码 `localhost:8000` 或远端 IP。
4. 图表绘制（推荐 Canvas）、缩放、平移、实验曲线切换和表格筛选全部在浏览器本地内存中完成，不要在每次滚轮/筛选时请求后端。仅在切换未加载的新实验或用户点击刷新时请求远端 JSON API。
5. 如果远端数据更新或断线重连，页面应保留已加载曲线可继续交互，并在底部/顶部友好提示离线状态。
6. 安全边界：只暴露明确的静态资源目录和白名单 JSON API，禁止把工作区根目录、用户主目录或任意文件路径映射为下载接口；拒绝 `..` 与越界符号链接。
7. 如果当前环境已提供 `portal_register_preview` 工具，请在启动服务后调用它登记端口、`/report/` 路径和标题，等待我在 Portal 侧边栏确认授权后打开。
```

---

## 内置示例应用与常用命令

```bash
# 安装依赖
npm install

# 类型检查与 Paseo 前后端模块边界检查
npm run typecheck
npm run check:bundles

# 生成可重复的合成实验数据（4 组实验 × 10,000 点 + 100KB JSON + 1MB JS + 10MB bin）
npm run demo:generate

# 启动示例实验面板（默认监听 127.0.0.1:8000）
PORT=8000 npm run demo:start

# 运行单元测试、安全测试（A8）与离线 RelayDurableObject 全流程测试（A1-A8 + P1）
npm test

# 运行真实 Paseo Relay（wss://relay.paseo.sh:443/ws）完整端到端验收
# 含 60 秒 1条/秒 SSE + 双向 WS + 30 秒断线恢复无 POST 重放
npm run verify:real-relay

# 运行本机直连 vs 真实 Paseo Relay 基准对比
npm run benchmark

# 运行真实 Paseo Relay 稳定性浸泡测试（完整 30 分钟请传 --minutes 30）
npm run benchmark:soak -- --minutes 30

# 运行 P1 应用兼容性测试（JupyterLab / Vite HMR / Streamlit / TensorBoard）
npm run verify:compat
```

> [!NOTE]
> `server/proxy-agent.ts` 会自动识别 `HTTPS_PROXY`、`HTTP_PROXY` 和 `NO_PROXY` 环境变量，并在访问 `127.0.0.1` / `localhost` / `::1` 时自动绕过代理，适合企业或科研集群内网环境。
