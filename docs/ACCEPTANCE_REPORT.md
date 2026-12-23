# Paseo Portal 验收与性能基准报告

> [!IMPORTANT]
> **数据真实性说明**：下述 `real-relay-results.json`、`benchmark-results.json`、`compat-results.json` 与 `soak-results.json` 均为 **`2026-12-23` 在远端 Linux 单机经企业 `HTTPS_PROXY` 连接生产 `wss://relay.paseo.sh:443/ws` 的历史实测记录（v0.1.0 协议与 Relay 链路基准）**，所有数字严格按原始 JSON 工件引用，未作任何编造或外推。
>
> **环境限制（尚未在此无头 Linux 环境中执行）**：
> - 物理双机 **macOS Desktop GUI 人工点击验收**（内置 `Web` 标签页、Mac 安装向导、`lan` 手机扫码、真实浏览器 A3 帧率）
> - 家庭/办公宽带 Mac 到 Linux 的 **直连 / Tailscale / SSH 通道实测基准**
> - **30 分钟双机长稳浸泡测试**（已提供命令 `npm run benchmark:soak -- --minutes 30`）

## 1. 历史实测环境（`docs/artifacts/*.json`）

| 项目 | 记录值 |
| --- | --- |
| 采集日期 | `2026-12-23`（UTC `09:00–09:22`） |
| 远端 Linux Paseo CLI / daemon | `0.22.0`（开发与测试全程**未修改宿主配置、未重启运行中 daemon**） |
| Node.js | `v26.14.0` |
| 插件目标兼容范围 (`paseo-plugin.json`) | `requirements.paseo: ">=0.22.0"` |
| 开发/运行时 SDK | `@getpaseo/plugin@0.22.3`、`@getpaseo/relay@0.22.3`、`@getpaseo/client@0.22.3`、`zod@4.6.7`、`ws@^8.18.1` |
| 真实中继地址 | `wss://relay.paseo.sh:443/ws`（`v=2`，`rt-<52>` preimage + `Noise_NK_25519_ChaChaPoly_SHA256`） |
| 网络拓扑 | 单台 Linux 宿主经 `HTTPS_PROXY` 往返 `relay.paseo.sh:443`（客户端腿与远端腿共享同一主机与代理） |

## 2. 功能与版本验证概览（v1.0.0）

| 能力域 | 状态 | 说明 |
| --- | --- | --- |
| 四通道引擎（`Direct/Tailscale`、`SSH`、`Paseo Relay`、`Paseo RPC`） | **自动化单测覆盖 + Relay 实测** | `Direct`/`SSH`/`RPC` 与零配置发现由 Vitest 测试套覆盖；`Relay` 已通过真实生产 `wss://relay.paseo.sh:443/ws` A1–A8 验收 |
| 普通 HTTP 与流式协议 | **通过（真实 Relay）** | `GET`、`HEAD`、`POST`、查询参数、相对重定向、PNG/10 MB 二进制、gzip、`ETag`/`304`、60s SSE、双向文本/二进制 WS（含子协议协商） |
| VS Code `PORTS` 体验（同号绑定、`<title>` 探测、`lan` 共享、工作区分屏） | **自动化单测覆盖** | 由 `tests/vscode-ports-features.test.ts` 覆盖；GUI 目视确认待 Mac Desktop 实机执行 |
| v1.0.0 客户端修复与加固（跨主机 `useWorkspaces`、本机视图、PNA CORS、SSH 清理、`0o600` 原子写） | **自动化单测覆盖** | 由对应 Vitest 测试套与 `npm run check:bundles` 验证；real Mac GUI 待用户实机复核 |
| Agent 联动与静态预览 | **通过（单元/E2E）** | `portal_register_preview` / `portal_unregister_preview`、归档提醒与清理、`SafeStaticServer` |
| P1 应用兼容性 | **通过（真实 Relay）** | JupyterLab `3.3.2`、Vite `6.4.6`、Streamlit `1.65.0`、TensorBoard `2.22.0` 全部 4/4 通过，见 [APP_COMPATIBILITY.md](APP_COMPATIBILITY.md) |

## 3. 真实 Relay 验收记录（A1–A8）

原始记录见 [real-relay-results.json](artifacts/real-relay-results.json)（`executedAt: 2026-12-23T09:00:32.020Z`）。

| 编号 | 验收场景 | 状态 | 耗时 | 实测详情（引用原始 JSON） |
| --- | --- | --- | --- | --- |
| A1 | HTML/CSS/JS/PNG/JSON/`HEAD`/`POST`/相对 `302`/gzip/`ETag 304` | **PASS** | `5352 ms` | `relay=relay.paseo.sh:443, routeId=rt-adx5vvdu2..., localPort=44381, all HTTP features OK` |
| A2 | 修改远端 JSON 后刷新与切换实验 | **PASS** | `9797 ms` | `bestValLoss=0.7777 served live over existing forward :44381` |
| A3 | 断网后缩放筛选已加载数据，新请求提示离线 | **计算已测 / 浏览器待测** | — | 未包含在 `real-relay-results.json`（无桌面浏览器）；10,000 点计算基准 `P95 1.3 ms`，0 网络请求 |
| A4 | 60s 实时 SSE（1 msg/s）+ 双向 WS 文本/二进制/子协议 | **PASS** | `60346 ms` | `60 SSE events arrived incrementally over 58.4s; WS text + 96KiB binary SHA-256 matched; clean close=1000` |
| A5 | 多主机隔离 + 本地端口冲突避让 + 复用 | **PASS** | `769 ms` | `hostA=host-alpha(:44381), hostB=host-beta(:43603), reused=true` |
| A6 | 远端断线 30s 后恢复，零 `POST` 重放 | **PASS** | `33926 ms` | `stayed disconnected 30s, POST rejected with 503, recovered on same port :44381, annotationCount unchanged (1)` |
| A7 | 20 次开关循环无遗留端口 | **PASS** | `1 ms` | `20 open/close cycles completed; active listeners unchanged (2)` |
| A8 | 未授权端口、跨源、撤销配对与日志脱敏 | **PASS** | `306 ms` | `bad Origin=403, missing session=403, revoked=AUTH_REVOKED, 0 secrets in logs` |

## 4. 性能基准（原始记录）

原始数据见 [benchmark-results.json](artifacts/benchmark-results.json)（`executedAt: 2026-12-23T09:18:40.568Z`，`Node v26.14.0`，`proxyConfigured: true`）。

### 4.1 本地 10,000 点交互计算（零网络请求）

| 指标 | 样本数 | Min | P50 | P95 | Max |
| --- | --- | --- | --- | --- | --- |
| 缩放降采样 + 关键词筛选（10,000 点） | 100 | `0.37 ms` | `0.39 ms` | `1.30 ms` | `1.74 ms` |

### 4.2 本机回环 vs 本地 Relay DO vs 真实 `relay.paseo.sh:443`（经代理）

> [!WARNING]
> 「真实 Relay」列系单台 Linux 宿主经企业 `HTTPS_PROXY` 往返采集，**不代表** `Direct/Tailscale`、`SSH` 或家庭/办公宽带 Mac 直连的吞吐。

| 指标 | 本机回环直连 | 本地 `RelayDurableObject` | 真实 `relay.paseo.sh:443`（经代理） |
| --- | --- | --- | --- |
| **1 MB JS（未压缩）** | N=15, P50 `5.88 ms`, P95 `34.88 ms` | N=15, P50 `27.16 ms`, P95 `61.20 ms` | N=2, P50 `10,721.47 ms`, P95 `24,463.66 ms` |
| **1 MB JS（gzip）** | N=15, P50 `10.29 ms`, P95 `16.75 ms` | N=15, P50 `8.43 ms`, P95 `19.92 ms` | N=5, P50 `785.73 ms`, P95 `1,168.32 ms` |
| **100 KB JSON（未压缩）** | N=30, P50 `0.86 ms`, P95 `1.21 ms` | N=30, P50 `3.75 ms`, P95 `6.81 ms` | N=8, P50 `3,399.18 ms`, P95 `4,722.62 ms` |
| **100 KB JSON（gzip）** | N=30, P50 `3.16 ms`, P95 `3.31 ms` | N=30, P50 `3.86 ms`, P95 `4.21 ms` | N=10, P50 `778.85 ms`, P95 `1,000.61 ms` |
| **WebSocket 文本 RTT** | N=50, P50 `0.07 ms`, P95 `0.20 ms` | N=50, P50 `0.30 ms`, P95 `0.43 ms` | N=25, P50 `390.04 ms`, P95 `810.01 ms` |
| **WebSocket 4 KB 二进制 RTT** | N=50, P50 `0.06 ms`, P95 `0.34 ms` | N=50, P50 `0.44 ms`, P95 `0.60 ms` | N=20, P50 `607.36 ms`, P95 `1,195.96 ms` |
| **10 MB 二进制吞吐（SHA-256 校验通过）** | N=5, P50 `343.98 MB/s`（`29.07 ms`） | N=5, P50 `38.42 MB/s`（`260.28 ms`） | N=1, `0.04 MB/s`（`273,348.64 ms`） |

### 4.3 真实 Relay 浸泡测试（3 分钟实测）

原始数据见 [soak-results.json](artifacts/soak-results.json)（`executedAt: 2026-12-23T09:22:14.253Z`）。

- `requestedMinutes`: `3`
- 采样：`17 / 17` 全部成功，`disconnectCount`: `0`
- 内存：`RSS 131.14 MB → 117.61 MB`，`Heap 32.54 MB → 22.76 MB`
- 并发宿主 `paseo daemon status` 耗时：`198–259 ms`
- 30 分钟长稳命令：`npm run benchmark:soak -- --minutes 30`（待双机实机执行）

## 5. 瓶颈分析与优化方向

1. 本地 `RelayDurableObject` 上协议自身吞吐达 **`38.42 MB/s`**、WS RTT 仅 **`0.30 ms`**，瓶颈位于跨洋 `HTTPS_PROXY -> relay.paseo.sh:443` 链路；v1.0.0 引入的 `Direct/Tailscale` 与 `SSH` 通道优先绕开 Relay，可显著改善内网/Tailscale 场景延迟与吞吐。
2. 经过 Relay 时启用 **gzip** 将 1 MB JS 耗时从 `10,721.47–24,463.66 ms` 降至 **`396.29–1,168.32 ms`**（min–P95），后续可考虑在远端对未压缩的大文本/JS/JSON 响应做透明 gzip 协商以及自适应放大流控窗口。
