# Paseo Portal 验收与性能基准报告

> [!NOTE]
> **当前交付状态**：**原型完成，真实 Relay 协议与 P1 应用已验证；物理双机 Mac Desktop GUI 与 30 分钟浸泡验收待在 Mac 端执行。**
>
> 本次已在远端 Linux 环境通过企业 `HTTPS_PROXY` 实际连接生产 **`wss://relay.paseo.sh:443/ws`**，完整跑通 `A1`、`A2`、`A4`（60 秒实时 SSE + 双向 WS）、`A5`、`A6`（30 秒断线恢复无 POST 重放）、`A7`（20 次开关无端口泄漏）、`A8`（安全拒绝与日志脱敏）、全部 4 款 P1 应用（JupyterLab / Vite HMR / Streamlit / TensorBoard）及基准与 3 分钟浸泡测试；但本测试环境无物理 macOS Desktop `0.22.3` 与真实浏览器，双机跨端 GUI 与 30 分钟长稳仍需在 Mac + Linux 上执行确认。

## 1. 核对环境与版本

| 项目 | 实测值 |
| --- | --- |
| 远端 Linux Paseo CLI / daemon | `0.22.0`（运行中 `pid 599`，开发与测试全程**未修改配置、未重启 daemon**） |
| Node.js | `v26.14.0` |
| 插件目标兼容范围 (`paseo-plugin.json`) | `requirements.paseo: ">=0.22.0"` |
| 目标 macOS 客户端 | Paseo Desktop `0.22.3` + 本机 daemon `0.22.3`（待双机实机确认） |
| 开发/运行时 SDK | `@getpaseo/plugin@0.22.3`、`@getpaseo/relay@0.22.3`、`@getpaseo/client@0.22.3`、`zod@4.6.7`、`ws@^8.18.1` |
| 真实中继地址 | `wss://relay.paseo.sh:443/ws`（`v=2`，`rt-<52>` preimage + `Noise_NK_25519_ChaChaPoly_SHA256`） |
| 网络环境 | 单台 Linux 宿主经 `HTTPS_PROXY` 访问 `relay.paseo.sh:443`（客户端腿与远端腿共享本机与代理） |

## 2. 功能与优先级完成情况

| 优先级 | 功能 | 状态 | 说明 |
| --- | --- | --- | --- |
| P0 | 仅通过 Relay 连接 | **通过（真实 Relay）** | 无需 SSH/VPN/公网端口，支持 `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY` |
| P0 | 多主机和手动端口 | **通过（真实 Relay）** | 两台远端主机同端口隔离不串线；`A5` 验证通过 |
| P0 | 普通网页和数据请求 | **通过（真实 Relay）** | `GET`、`HEAD`、`POST`、查询参数、相对重定向、PNG/10MB 二进制、gzip、`ETag`/`304` |
| P0 | 实时网页（SSE + WS） | **通过（真实 Relay）** | 60 秒逐条到达 SSE + 双向文本/96 KiB 分片二进制 WS + `portal-demo.v1` 子协议 + `1000` 正常关闭 |
| P0 | 本机渲染 | **通过（设计 & 示例）** | 示例页面使用纯相对 URL 与本机 `<canvas>`；10,000 点缩放筛选 0 网络请求；Mac 浏览器实机渲染待确认 |
| P0 | 生命周期 | **通过（真实 Relay）** | 复用转发、端口冲突自动避让、`openExternalUrl` / `navigation.openBrowser` / `copyText`、停止释放 |
| P0 | 故障提示 | **通过** | 完整区分 11 类结构化错误码与中英文界面提示 |
| P1 | Agent 联动 | **通过（单元/E2E）** | `portal_register_preview` / `portal_unregister_preview`、`workspace.archive.before` 警告与 `after` 清理已在 E2E 验证 |
| P1 | 便捷预览 | **通过（安全单测）** | `SafeStaticServer` 阻止 `$HOME`、`/etc`、`.` 隐藏文件、`..` 越界与外链符号链接 |
| P1 | 应用兼容性 | **通过（真实 Relay）** | JupyterLab `3.3.2`、Vite `6.4.6` HMR、Streamlit `1.65.0`、TensorBoard `2.22.0` 均 4/4 通过，见 [APP_COMPATIBILITY.md](APP_COMPATIBILITY.md) |

## 3. 验收用例记录（A1–A8）

原始记录见 [real-relay-results.json](artifacts/real-relay-results.json) 与 Vitest `npm test`（`3 passed / 11 passed`）。

| 编号 | 验收场景 | 本地 Relay DO | 真实 `relay.paseo.sh:443` | 实测详情 |
| --- | --- | --- | --- | --- |
| A1 | 仅通过 Relay 打开示例并验证完整 HTTP 特性 | **通过** | **通过**（5352 ms） | HTML/CSS/JS/PNG/JSON/`HEAD`/`POST`/相对 `302`/gzip/`ETag 304` 全部成功，未走 SSH |
| A2 | 修改远端 JSON 后刷新及切换实验 | **通过** | **通过**（9797 ms） | 修改 `exp-cosine-warmup.json`（`bestValLoss=0.7777`）后直接返回新值，无需重建转发 |
| A3 | 断开网络后缩放筛选已加载数据，新请求提示离线 | **计算通过 / 浏览器待测** | **未测（无桌面浏览器）** | 示例 `app.js` 缩放筛选纯本地内存执行（10,000 点计算 P95 `1.3 ms`，0 请求），离线时展示顶部离线横幅 |
| A4 | 每秒 1 条 SSE 持续 60 秒 + 双向 WS 文本/二进制 | **通过**（快速 30ms 间隔） | **通过**（60346 ms） | 60 条 SSE 在 **58.4 秒**内逐条到达；WS 文本与 **96 KiB** 二进制分片 SHA-256 一致；`1000` 关闭无残留 |
| A5 | 双主机同端口 + 本地端口冲突自动避让 + 复用 | **通过** | **通过**（769 ms） | `host-alpha`（`:44381`）与 `host-beta`（`:43603`）隔离不串线，冲突自动切换空闲端口，重复打开 `reused=true` |
| A6 | 中继断开 30 秒后恢复，无 POST 重放 | **通过**（短断线） | **通过**（33926 ms） | 断线 30 秒期间 `POST` 立即返回 `503`；恢复后同一本地端口可用，远端 `annotationCount` 保持 `1`（零重放） |
| A7 | 开关 20 次无遗留端口 | **通过** | **通过**（1 ms） | 20 次开关循环后监听端口数量未增长（保持 `2`） |
| A8 | 未授权端口、非许可 Origin、已撤销配对、日志脱敏 | **通过** | **通过**（306 ms） | 跨站 `Origin` → `403`、缺失会话 → `403`、撤销配对立即踢线并返回 `AUTH_REVOKED`、日志 0 凭据泄露 |

## 4. 流畅度与性能基准（实测对比）

原始数据见 [benchmark-results.json](artifacts/benchmark-results.json)（采样均在 `Node v26.14.0` 下采集）。

### 4.1 本地 10,000 点交互计算（零网络请求）

| 指标 | 样本数 | Min | P50（中位数） | P95 | Max | 目标 |
| --- | --- | --- | --- | --- | --- | --- |
| 缩放降采样 + 表格关键词筛选（10,000 点） | 100 | `0.37 ms` | **`0.39 ms`** | **`1.30 ms`** | `1.74 ms` | `< 100 ms` ✅（实际浏览器渲染帧率待 Mac Chrome/Safari 实测） |

### 4.2 本机回环 vs 本地 Relay DO vs 真实 `relay.paseo.sh:443`

> [!WARNING]
> **网络路径说明**：本表中的「真实 Relay」列系在**单台 Linux 宿主**经企业 `HTTPS_PROXY` 往返 `wss://relay.paseo.sh:443/ws` 采集（客户腿与远端腿共享同一跨洋代理与主机带宽），**不代表**家庭/办公宽带 Mac 直连的最终网速；本地 `RelayDurableObject` 列仅用于隔离协议自身开销。

| 指标 | 本机回环直连 | 本地 `RelayDurableObject` | 真实 `relay.paseo.sh:443`（经代理） |
| --- | --- | --- | --- |
| **1 MB JS（未压缩）** | N=15, P50 `5.88 ms`, P95 `34.88 ms` | N=15, P50 `27.16 ms`, P95 `61.20 ms` | N=2, P50 `10,721.47 ms`, P95 `24,463.66 ms` |
| **1 MB JS（gzip）** | N=15, P50 `10.29 ms`, P95 `16.75 ms` | N=15, P50 `8.43 ms`, P95 `19.92 ms` | N=5, P50 **`785.73 ms`**, P95 **`1,168.32 ms`** |
| **100 KB JSON（未压缩）** | N=30, P50 `0.86 ms`, P95 `1.21 ms` | N=30, P50 `3.75 ms`, P95 `6.81 ms` | N=8, P50 `3,399.18 ms`, P95 `4,722.62 ms` |
| **100 KB JSON（gzip）** | N=30, P50 `3.16 ms`, P95 `3.31 ms` | N=30, P50 `3.86 ms`, P95 `4.21 ms` | N=10, P50 **`778.85 ms`**, P95 **`1,000.61 ms`** |
| **WebSocket 文本 RTT** | N=50, P50 `0.07 ms`, P95 `0.20 ms` | N=50, P50 `0.30 ms`, P95 `0.43 ms` | N=25, P50 **`390.04 ms`**, P95 **`810.01 ms`** |
| **WebSocket 4 KB 二进制 RTT** | N=50, P50 `0.06 ms`, P95 `0.34 ms` | N=50, P50 `0.44 ms`, P95 `0.60 ms` | N=20, P50 **`607.36 ms`**, P95 **`1,195.96 ms`** |
| **10 MB 二进制吞吐（SHA-256 校验通过）** | N=5, P50 `343.98 MB/s`（`29.07 ms`） | N=5, P50 **`38.42 MB/s`**（`260.28 ms`） | N=1, **`0.037 MB/s`**（`273.35 s`） |

### 4.3 真实 Relay 浸泡测试（3 分钟实测；完整 30 分钟命令已提供）

原始数据见 [soak-results.json](artifacts/soak-results.json)。

- 采样周期：每 10 秒 1 次，共 **17 次采样**，**17/17 全部成功**，**断线次数 `0`**。
- 内存变化：`RSS 131.14 MB → 117.61 MB`，`Heap 32.54 MB → 22.76 MB`（无持续上涨或泄漏）。
- 并发宿主 `paseo daemon status` 响应时间：`198–259 ms`（未对宿主 daemon 造成阻塞）。
- 完整 30 分钟双机浸泡命令：`npm run benchmark:soak -- --minutes 30`。

## 5. 主要瓶颈与后续优化建议

1. **高 RTT 代理链路下的未压缩大文件吞吐**：
   - 本地 `RelayDurableObject` 上协议自身吞吐达 **38.4 MB/s**、WS RTT 仅 **0.30 ms**，证明瓶颈**不在** Noise NK 或二进制多路复用实现，而在当前跨国 `HTTPS_PROXY -> relay.paseo.sh:443` 路径。
   - **立竿见影的收益**：启用 **gzip** 后 1 MB JS 耗时从 `10.7–24.5 s` 骤降至 **`0.40–1.17 s`**（提速约 20×），100 KB JSON 从 `3.4 s` 降至 **`0.78 s`**。
2. **可改进项**：
   - 当远端上游未返回 `Content-Encoding` 时，支持在 `PortalRemoteNode` 内部对 `>1 KiB` 的可压缩文本/JSON/JS 响应做透明 gzip（并按 `Accept-Encoding` 协商），显著加快 TensorBoard/JupyterLab/Streamlit 首屏冷加载。
   - 将单流信用窗口（当前 `512 KiB`）设为可配置/按 RTT 自适应放大（如 `2 MiB`），提升高带宽高延迟直连链路的 BDP 利用率。
   - 在真实 Mac Desktop `0.22.3` + 家庭/办公宽带完成 **A3 浏览器交互录屏/帧率测量**、**UI 端到端配对点击验证** 与 **30 分钟双机浸泡测试**。
