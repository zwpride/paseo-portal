# 安装、配对、使用、卸载与回滚指南

> [!IMPORTANT]
> 本项目在开发与测试期间未修改宿主正在运行的 Paseo 配置，也未重启现有 daemon。请在你确认后再按以下步骤在 Mac 与远端 Linux 两端安装。

## 1. 环境与版本要求

- **Mac 客户端**：Paseo Desktop `0.22.3`（或 `>=0.22.0`）与本机 Paseo daemon（`paseo --version` 检查）。
- **远端 Linux 主机**：Paseo daemon `>=0.22.0`（本次实测环境为 `0.22.0`）、Node.js `>=22`。
- **网络**：两端可出站访问 `relay.paseo.sh:443`（支持 `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`）。无需 SSH、VPN 或开放公网入站端口。

安装前核对两端版本：

```bash
paseo --version
paseo daemon status
```

## 2. 两端安装插件

将仓库克隆或复制到两端（或从你的 Git 仓库 / npm 安装）：

### 方式 A：从本地目录安装（推荐开发与内网使用）

在 **远端 Linux** 上执行：

```bash
git clone https://github.com/zwpride/paseo-portal.git /path/to/paseo-portal
paseo plugin install /path/to/paseo-portal
paseo plugin ls
```

在 **Mac** 上执行（确保在 Mac 本机 daemon 安装）：

```bash
git clone https://github.com/zwpride/paseo-portal.git ~/paseo-portal
paseo plugin install ~/paseo-portal
paseo plugin ls
```

### 方式 B：从 Git 源安装

```bash
paseo plugin install git:zwpride/paseo-portal
```

若 Paseo 界面提示插件未启用，请前往 **Settings → Plugins** 开启插件总开关与 **Portal**。

## 3. 首次手动配对（零 SSH，每台主机只需一次）

1. 确保 Mac 的 Paseo Desktop 已通过 Paseo Relay 连接到远端 Linux 主机。
2. 在 Paseo 侧边栏点击 **Portal**。
3. 在右上角 Host Picker 切换到 **远端 Linux 主机**，进入 **「主机共享与配对」** 标签页：
   - 点击开启 **「启用本机 Relay 共享」**（状态应变为 `ready`）。
   - 填写设备名（如 `MacBook Pro`）和要授权的初始回环端口（如 `8000`）。
   - 点击 **「生成配对码」**，复制弹出窗口里的 `paseo-portal://pair#...` 配对码。
4. 在 Host Picker 切回 **Mac 本机**，仍在 **「主机共享与配对」** 标签页：
   - 将配对码粘贴进 **「配对远端主机」** 输入框，点击 **「确认配对」**。
   - 配对成功后主机状态会显示为 `connected`，并自动拉取远端已授权服务列表。

> [!WARNING]
> 配对码包含设备配对凭据，请勿粘贴到公开聊天或提交到 Git 仓库。如需作废，可在远端主机的 **「已配对的客户端设备」** 列表中点击 **「撤销」**，或点击 **「轮换密钥并撤销全部配对」**。

## 4. 日常一键使用

1. 在 Mac 的 Paseo 侧边栏打开 **Portal → 端口转发**。
2. 选中已配对主机，输入远端端口（如 `8000`）和路径（如 `/report/`），点击 **「打开」**。
3. 插件会在 Mac 的 `127.0.0.1` 上分配空闲端口（若首选端口冲突会自动换端口），并打开系统浏览器访问类似 `http://127.0.0.1:18321/report/` 的地址：
   - 如在 Paseo Desktop (Electron) 上且当前主机存在工作区，还会显示 **「内置浏览器」** 按钮（调用 `navigation.openBrowser`）。
   - 每一行始终提供 **「复制地址」** 按钮，供粘贴到其他浏览器标签。
   - 重复点击同一主机同一端口会直接复用已有转发。
   - 关闭 Portal 面板不会停止转发；点击 **「停止」** 后本地端口立即关闭，远端实验和 Web 服务继续运行。

## 5. 故障提示速查

| 状态/提示 | 原因与处理 |
| --- | --- |
| `HOST_UNPAIRED` | 尚未配对远端主机；按第 3 节生成并粘贴配对码 |
| `AUTH_INVALID` / `AUTH_REVOKED` | 配对凭据无效或已在远端撤销；删除旧主机记录后重新配对 |
| `PORT_NOT_AUTHORIZED` | 远端未授权该端口；切到远端 Portal →「已授权的回环端口」添加或审批 Agent 请求 |
| `RELAY_UNREACHABLE` | 无法到达 `relay.paseo.sh:443`；检查网络、`HTTPS_PROXY` 环境变量与设置页 Relay 地址 |
| `REMOTE_SERVICE_UNAVAILABLE` | 远端回环端口未监听服务；在远端确认 Web 服务已启动且监听在 `127.0.0.1:<port>` |
| `CONNECTION_INTERRUPTED` | 传输期间中继闪断；等待自动重连完成，页面中的 POST 不会自动重放 |
| `LOCAL_ORIGIN_REJECTED` | 本地入口拦截了非法 Host/Origin 或未认证请求；请从 Paseo Portal 点击「打开」以建立会话 Cookie |
| `INVALID_STATIC_ROOT` | 静态预览目录不合法（如 `$HOME`、`/etc`、含 `.ssh`/`.paseo` 或根目录无 `.html` 文件） |

## 6. 配置文件位置

- 插件配置与凭据：`$PASEO_HOME/portal/config.json`（POSIX 权限 `0600`，目录 `0700`）。
- 切勿将该文件提交到版本控制或发送给他人。

## 7. 卸载与回滚

在 Mac 或远端 Linux 上卸载插件：

```bash
paseo plugin disable paseo-portal
paseo plugin rm paseo-portal
```

如需彻底清除配对状态和本地密钥：

```bash
rm -rf "${PASEO_HOME:-$HOME/.paseo}/portal"
```

回滚到上一版本（如本地 Git 安装）：

```bash
cd /path/to/paseo-portal
git checkout <previous-tag-or-commit>
npm ci --omit=dev --ignore-scripts --no-audit --no-fund
paseo plugin reload paseo-portal
```
