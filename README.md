# Paseo Portal

**对齐完整 VS Code Port Forwarding (`PORTS` 面板) 体验的 Paseo 插件。**

零配置、免配对、自动发现远端 Web/实验服务并探测网页 `<title>` 与 HTTP 状态码；支持 **Paseo 内置 `Web` 标签页免安装直连** 和 **Mac 本机真实端口映射（同号优先 + 局域网共享 + 多通道加密传输）**，并深度集成工作区分屏面板、侧边栏端口徽章、聊天输入框胶囊与 `/ports` 命令。

- **开源协议**：[Apache-2.0](LICENSE)（独立洁净室实现，详见 [NOTICE](NOTICE)）
- **版本**：`0.3.0`（要求 Paseo `>=0.22.0`）
- **文档导航**：[架构设计](docs/ARCHITECTURE.md) · [安装与运维](docs/INSTALL_AND_OPERATIONS.md) · [应用兼容性](docs/APP_COMPATIBILITY.md) · [验收与基准报告](docs/ACCEPTANCE_REPORT.md)

---

## 核心特性（v0.3.0）

1. **双模式一键打开（内置 `Web` 免安装 + 系统浏览器）**：
   - **「内置 Web」**：直接调用 Paseo Desktop 原生工作区 `Web` 标签页（内置 `networkTunnel`），**即使 Mac 未安装插件也能秒开远端服务**。
   - **「浏览器」**：在 Mac 本机绑定真实端口（Chrome / Safari / Arc / `curl` / 本地脚本均可直接访问）。
2. **VS Code 同号本地端口优先 + 动态改端口**：
   - 默认优先绑定与远端相同的端口号（如 `8000 -> 127.0.0.1:8000`），双栈检测 `127.0.0.1` 与 `[::1]` 冲突并自动无感避让；支持随时 **「编辑」** 指定任意本地端口并实时重绑。
3. **自动探测网页 `<title>`、协议与端口属性管理**：
   - 轻量探测 HTTP 状态码与 HTML `<title>`（带 30 秒缓存、750ms 超时与 16 KiB 截断保护），自定义脚本也能直接显示真实网页标题。
   - 支持单端口 **重命名标签、默认路径、自动转发、忽略/恢复**，以及全局 **「自动转发新端口」** 开关与新端口上线 Toast 提示。
4. **可见范围切换（`本机私有` ↔ `局域网共享`）**：
   - 默认严格绑定 `127.0.0.1`（`private`）；一键切到 **`lan`**（`0.0.0.0`）后自动生成带鉴权令牌的局域网/Tailscale 链接，且非回环访问**强制校验会话鉴权**，方便手机/平板扫码预览。
5. **实时流量与延迟监控**：
   - 在已转发条目下实时显示通道类型（`Direct / Tailscale`、`SSH`、`Paseo Relay`、`Paseo RPC`）、最近 HTTP 状态码、首字节耗时（ms）、活跃请求/WS 连接数及累计流量。
6. **工作区深度联动**：
   - **分屏 `Ports` 面板**（可与 `Agent` / `Terminal` / `Web` 并排显示，也可放进 Explorer）
   - **侧边栏工作区端口徽章**（如 `:18000`）
   - **输入框上方快捷胶囊**（一键预览当前工作区服务）
   - **`/ports` 斜杠命令**（快速打开当前工作区右侧 `Ports` 分屏面板）

---

## 全通道架构图

```mermaid
flowchart LR
  B["Mac 浏览器 / 局域网设备"] -- "HTTP / SSE / WebSocket (默认同号 127.0.0.1:P)" --> C["Mac 插件 PortalClientNode"]
  WTab["Paseo Desktop 内置 Web 标签页"] -. "原生 networkTunnel（免装 Mac 插件）" .-> S
  C -- "1. Tailscale / LAN 直连 (Noise NK)" --> S["Linux 插件 PortalRemoteNode"]
  C -- "2. SSH stdio 隧道 (Noise NK)" --> S
  C -- "3. Paseo Relay (Noise NK, wss://)" --> S
  C -- "4. Paseo 原生二进制 RPC 桥接" --> S
  S -- "自动回环转发 (127.0.0.1 / ::1)" --> W["远端 Web 服务 / 实验数据"]
```

---

## 安装与使用

```bash
# 从 GitHub 安装
paseo plugin install git:zwpride/paseo-portal

# 或从本地目录安装
paseo plugin install /path/to/paseo-portal
paseo plugin ls
```

- **仅需在 Paseo 内置 `Web` 标签页预览**：只需在远端 Linux 安装本插件，点「内置 Web」即可秒开。
- **需在外部 Chrome / Safari / `curl` 访问本机端口**：在 Mac 与远端 Linux 两端都安装本插件，零配对、开箱即用。
- 高级配置（自定义 Relay、本地会话校验、自动转发新端口、新端口提示）位于 **Settings → Portal**。

---

## 常用开发与测试命令

```bash
npm install
npm run typecheck
npm run check:bundles
npm test                      # 全量单测、安全测试、多通道测试与 v0.3.0 VS Code Ports 专项测试
npm run demo:generate         # 生成可重复合成实验数据
PORT=18000 npm run demo:start # 启动示例实验面板
npm run verify:real-relay     # 真实 Paseo Relay 端到端验收（A1-A8）
npm run benchmark             # 本机直连 vs 真实 Relay 基准测试
npm run verify:compat         # JupyterLab / Vite / Streamlit / TensorBoard 兼容性测试
```
