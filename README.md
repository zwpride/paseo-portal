# Paseo Portal

**零配置、免配对的 VS Code 式 Paseo 端口转发插件。**

自动扫描远端主机正在监听的 Web/实验服务，自动兼容 **Tailscale / LAN 直连、SSH、Paseo Relay 与 Paseo 原生二进制 RPC** 全部连接方式。只要 Paseo 连通，开箱即用，一键在 Mac 本机浏览器流畅操作图表、接收 SSE 与双向 WebSocket。

- **开源协议**：[Apache-2.0](LICENSE)（独立洁净室实现，详见 [NOTICE](NOTICE)）
- **版本**：`0.2.0`（要求 Paseo `>=0.22.0`）
- **文档导航**：[架构设计](docs/ARCHITECTURE.md) · [安装与运维](docs/INSTALL_AND_OPERATIONS.md) · [应用兼容性](docs/APP_COMPATIBILITY.md) · [验收与基准报告](docs/ACCEPTANCE_REPORT.md)

---

## 核心特性（v0.2.0 零配置升级）

1. **零配置、免配对**：无需手动开启 Relay 共享、无需复制粘贴配对码、无需手动添加端口白名单、无需选择静态目录。两端安装插件后开箱即用。
2. **全通道自动协商**：
   - **`Direct / Tailscale`**：优先走 Tailscale（`100.64.0.0/10`）或局域网直连（Noise NK 端到端加密，绕过 HTTP 代理，毫秒级延迟）。
   - **`SSH`**：复用已配置的 `ssh://` 主机目标建立管道隧道（无需远端开放防火墙端口）。
   - **`Paseo Relay`**：自动回退 `wss://relay.paseo.sh:443/ws`（Noise NK 端到端加密，自动适配 `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY`）。
   - **`Paseo RPC`**：极度受限的内网/跳板机环境下自动启用 Paseo 原生二进制 RPC 桥接兜底。
3. **自动发现远端端口**：像 VS Code **Ports** 面板一样，自动扫描并标注远端监听中的 `实验对比面板`、`JupyterLab`、`Vite`、`Streamlit`、`TensorBoard`、`Gradio`、`FastAPI/Uvicorn`、`Next.js`、`Nginx` 等服务（自动过滤 SSH、Paseo daemon 与插件自身端口），同时支持 `127.0.0.1` -> `::1` 自动回退。
4. **单页极简体验**：无论在 Paseo 左上角停留在 **`Portal · develop`（远端）** 还是 **`Portal · Mac`（本机）**，均直接展示自动检测到的服务与快速打开栏，点击 **「打开」** 即可在 Mac 本机浏览器访问 `http://127.0.0.1:<freePort>/...`。

---

## 连接架构图

```mermaid
flowchart LR
  B["Mac 浏览器 (127.0.0.1:freePort)"] -- "HTTP / SSE / WebSocket" --> C["Mac 插件 PortalClientNode"]
  C -- "1. Tailscale / LAN 直连 (Noise NK)" --> S["Linux 插件 PortalRemoteNode"]
  C -- "2. SSH stdio 隧道 (Noise NK)" --> S
  C -- "3. Paseo Relay (Noise NK, wss://)" --> S
  C -- "4. Paseo 原生二进制 RPC 桥接" --> S
  S -- "自动回环转发 (127.0.0.1 / ::1)" --> W["远端 Web 服务 / 实验数据"]
```

---

## 安装与使用

### 1. 在远端 Linux 和 Mac 两端安装插件（每台机器一次）

```bash
# 从 GitHub 安装
paseo plugin install git:zwpride/paseo-portal

# 或从本地目录安装
paseo plugin install /path/to/paseo-portal
paseo plugin ls
```

### 2. 开箱即用

1. 在 Mac Paseo 侧边栏打开 **Portal**（无需切换回本机，直接停留在远端主机页面即可）。
2. 页面会自动列出远端正在监听的 Web/实验服务（例如 `:18000 实验对比面板 /report/`）。
3. 点击 **「打开」**（或在上方输入任意端口与路径后点击 **「打开」**），插件自动挑选最快可用通道并在 Mac 默认浏览器打开本地地址。

> [!NOTE]
> 高级选项（自定义 Relay 地址、开关本机会话校验、自动打开浏览器）已收纳在 **Settings → Portal** 中，日常使用无需调整。

---

## 可直接交给远端 Agent 的网页生成提示词

```text
请在当前工作区创建一个用于对比实验结果的轻量 Web 面板，要求兼容 Paseo Portal 本地端口转发：

1. 仅绑定远端回环地址 `127.0.0.1`（或 `localhost`）。
2. 页面放在 `/report/` 路径下，所有 CSS、JS、图片、API 请求都使用相对路径（如 `./styles.css`、`./app.js`、`../api/experiments`）。
3. SSE 使用相对路径 `new EventSource("../api/events")`，WebSocket 基于当前页面地址动态构造（`(location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws"`），不要硬编码远端 IP 或固定端口。
4. 图表渲染（推荐 Canvas）、缩放、平移、实验切换和表格筛选都在浏览器本地内存中完成。
5. 安全边界：只暴露明确的静态资源和白名单 JSON API，拒绝 `..` 与越界符号链接。
6. 启动服务后它会自动出现在 Paseo Portal 的「检测到的远端服务」列表中；如果环境提供 `portal_register_preview` 工具，也可调用它标注标题和 `/report/` 路径。
```

---

## 常用开发与测试命令

```bash
npm install
npm run typecheck
npm run check:bundles
npm test                      # 包含零配置多通道、IPv6回退、端口扫描、本地控制器安全与 A1-A8 端到端测试
npm run demo:generate         # 生成可重复合成实验数据
PORT=18000 npm run demo:start # 启动示例实验面板
npm run verify:real-relay     # 真实 Paseo Relay 端到端验收（A1-A8）
npm run benchmark             # 本机直连 vs 真实 Relay 基准测试
npm run verify:compat         # JupyterLab / Vite / Streamlit / TensorBoard 兼容性测试
```
