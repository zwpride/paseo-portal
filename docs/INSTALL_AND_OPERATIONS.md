# 安装、使用、运维、卸载与回滚指南（v1.0.0）

> [!NOTE]
> Paseo Portal v1.0.0 默认开启**零配置、免手动配对**模式：安装后自动发现主机与监听端口，无需手动生成/粘贴配对码，也无需预先维护端口白名单。

## 1. 环境与版本要求

- **Mac 客户端**：Paseo Desktop `>=0.22.0`（推荐最新版本）与本机 Paseo daemon。
- **远端 Linux 主机**：Paseo daemon `>=0.22.0`、Node.js `>=22`。
- **网络**：支持 Tailscale/局域网直连、SSH 隧道、`relay.paseo.sh:443`（支持 `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY`）以及 Paseo RPC 桥接兜底。无需开放公网入站端口。

安装前核对两端版本：

```bash
paseo --version
paseo daemon status
```

## 2. 安装插件

根据使用方式选择安装范围：

- **仅使用 Paseo Desktop 内置 `Web` 标签页预览**：只需在 **远端 Linux** 安装本插件，点「内置 Web」即可秒开（Mac 可免装）。
- **使用外部浏览器（Chrome / Safari / Arc）、`curl` 或手机/平板局域网访问**：在 **Mac 与远端 Linux 两端** 都安装本插件。

### 方式 A：从 GitHub 安装（推荐）

```bash
paseo plugin install git:zwpride/paseo-portal
paseo plugin ls
```

### 方式 B：从本地目录安装（开发 / 内网）

```bash
git clone https://github.com/zwpride/paseo-portal.git ~/paseo-portal
paseo plugin install ~/paseo-portal
paseo plugin ls
```

若侧边栏未显示 **Portal**，请前往 **Settings → Plugins** 确认插件总开关与 **Portal** 已开启。

## 3. 日常零配置使用

1. 在 Paseo 侧边栏打开 **Portal**，或直接在任意工作区：
   - 打开分屏 **`Ports`** 面板（与 `Agent` / `Terminal` / `Web` 并排或放入 Explorer）
   - 输入 **`/ports`** 斜杠命令快速呼出右侧 `Ports` 面板
   - 点击侧边栏工作区 `:port` 徽章或聊天输入框上方快捷胶囊
2. 插件会自动列出检测到的服务（含进程名、框架、HTTP 状态码与探测到的网页 `<title>`）。
   - 在本机视图下（即使未配对任何远端主机），会通过 `__local__` 视图展示本机监听端口。
3. 选择打开方式：
   - **「内置 Web」**：直接在 Paseo Desktop 工作区标签页打开（免装 Mac 插件）。
   - **「浏览器」**：通过 Mac 本机 `LocalControllerServer`（`127.0.0.1:18765–18774`）绑定真实本地端口（默认优先同号，冲突自动避让），并在系统浏览器打开。若 Mac 尚未安装本插件，会弹出 **Mac 本地转发向导**（可一键复制安装命令、重试检测，或直接改用内置 `Web`）。
4. 常用 `PORTS` 操作：
   - **编辑**：修改本地映射端口（实时重绑）、别名与默认打开路径。
   - **可见性**：在 `private`（仅 `127.0.0.1`）与 `lan`（局域网/Tailscale 共享，生成带鉴权令牌链接）间切换。
   - **自动转发 / 忽略**：切换单端口或全局「自动转发新端口」，隐藏或恢复无关端口。
   - **停止 / 删除**：关闭 Portal 面板不会停止转发；点击「停止」立即释放本地端口，远端服务继续运行。
5. 高级设置（Relay 地址、本地会话校验、默认自动打开、自动转发新端口、新端口提示）位于 **Settings → Portal**。

## 4. 旧版手动配对与撤销（可选兼容）

v1.0.0 默认零配对运行，无需再走 v0.1.0 的手动配对流程。如因安全审计或跨账号共享仍需手动管理设备凭据：

- 可在远端主机共享设置中生成 `paseo-portal://pair#...` 配对码并撤销单个设备或轮换密钥。
- 切勿将配对码提交到 Git 或粘贴至公开聊天。

## 5. 故障排查速查

| 现象 / 错误提示 | 原因与处理 |
| --- | --- |
| 点「浏览器」弹出 **Mac 本地转发向导** | Mac 端尚未运行 `paseo-portal` 本地控制器；在 Mac 安装后点重试，或直接点「内置 Web」（免装 Mac 插件） |
| `https://app.paseo.sh` 等 Web 端访问 `127.0.0.1` 失败 | Chromium Private Network Access (PNA) 预检需要 v1.0.0 控制器响应 CORS 头；请升级至 v1.0.0 并确认来源在允许列表中 |
| `REMOTE_OFFLINE` / `RELAY_UNREACHABLE` | 远端离线或无法连接 `relay.paseo.sh:443`；检查远端 daemon、网络与 `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY` |
| `REMOTE_SERVICE_UNAVAILABLE`（502） | 远端回环端口未监听服务；确认目标进程已启动并监听 `127.0.0.1:<port>` 或 `[::1]:<port>` |
| `PORT_NOT_AUTHORIZED` | 目标端口命中内部保护黑名单（如 `6767`、`directPort`、`localControllerPort`），或处于受限白名单模式尚未授权 |
| `LOCAL_ORIGIN_REJECTED`（403） | 本地入口拦截非法 `Host`/`Origin` 或未认证请求；从 Portal 点击打开以写入会话 Cookie，或使用 `lan` 鉴权分享链接 |
| `CONNECTION_INTERRUPTED`（503） | 传输期间闪断，等待自动重连完成；在途 `POST` 请求不会自动重放 |
| `AUTH_INVALID` / `AUTH_REVOKED` | 旧配对凭据无效或已撤销；移除旧记录后重新自动同步或重新配对 |
| `INVALID_STATIC_ROOT`（400） | 静态预览目录不合法（如 `$HOME`、`/etc`、含 `.ssh`/`.paseo` 或根目录无 `.html` 文件） |
| 外部浏览器点击后无反应 | 检查浏览器弹窗拦截设置；或直接点击活跃转发条目上的同步 `ExternalLink` 链接 / 「复制地址」 |

## 6. 配置文件与权限

- 插件配置与凭据：`$PASEO_HOME/portal/config.json`（默认 `~/.paseo/portal/config.json`）。
- 文件权限：`0600`（原子临时文件 + `fsync` + `rename` 写入），目录权限 `0700`。
- 请勿将该文件提交到版本控制或发送给他人。

## 7. 更新、卸载与回滚

更新到最新版：

```bash
paseo plugin rm paseo-portal && paseo plugin install git:zwpride/paseo-portal
```

卸载插件：

```bash
paseo plugin disable paseo-portal
paseo plugin rm paseo-portal
```

彻底清除本地配置与密钥：

```bash
rm -rf "${PASEO_HOME:-$HOME/.paseo}/portal"
```

回滚到上一版本（本地 Git 安装）：

```bash
cd /path/to/paseo-portal
git checkout <previous-tag-or-commit>
npm ci --omit=dev --ignore-scripts --no-audit --no-fund
paseo plugin reload paseo-portal
```
