# Carrox Dock

多内核 AI Agent 远程扩展坞：将本机（Windows PC）或云端（Linux VPS）运行的 **Claude Code** 与 **Antigravity CLI (`agy`)** 会话安全延伸到**手机浏览器（PWA）**、**飞书**和**Telegram**。

- **多内核适配器架构（v2.0）**：底层通过 `AgentAdapter` 统一驱动 **Claude Code** 与 **Antigravity CLI (`agy`)**，同一台设备可混跑多个不同内核的会话；独立在终端运行 `agy` 时插件按环境变量完全静默，零干扰。
- **端到端加密（E2EE）**：手机浏览器与宿主设备全程 AES-256-GCM 加密，自托管 Hub 仅转发密文，密钥仅保留在配对链接片段中。
- **双端并行与双向抢答**：电脑/SSH 终端与手机端同时可见可操作，权限确认、提问卡片（Claude Hook 与 `agy` `ask_question` 终端驱动）与计划审批谁先答谁生效，另一端即时收口同步。
- **双向文件与主动发文件**：手机网页支持 50 MiB 分片收发、多文件 ZIP 打包、在线 Markdown/代码/图片预览；会话内置 `send_file` MCP 工具，按提问来源自动回发文件到飞书 / Telegram / 网页。
- **飞书 / Telegram 原生体验**：本机长连接/长轮询直连，不经 Hub；工作期间自动静默降噪，切入飞书自动补齐近 3 轮对话，Telegram 静音落盘最终回复并自动注册原生命令菜单；任意 `/` 命令弹出的终端界面自动转为 2×4 按键卡片原地操控。
- **Windows PC + Linux VPS 全平台**：Windows 支持 Windows Terminal / PowerShell 与便携产品外壳；Linux VPS 支持一行安装、自动降权全局 `cdock` 命令、`tmux` 后台持久化托管（SSH 随时 `tmux attach`）与 `systemd` 24/7 常驻。

## 多端同步效果

同一个 Agent 会话，在电脑终端、手机浏览器、Telegram 与飞书四端实时同步，任意一端作答即刻生效：

<p align="center">
  <strong>电脑终端（CLI）</strong><br /><br />
  <img src="docs/screenshots/cli.png" alt="电脑终端（CLI）" width="640" />
</p>

<table align="center">
  <tr>
    <th align="center">手机浏览器（PWA）</th>
    <th align="center">Telegram</th>
    <th align="center">飞书</th>
  </tr>
  <tr>
    <td align="center"><img src="docs/screenshots/mobile-web.jpg" alt="手机浏览器（PWA）" width="250" /></td>
    <td align="center"><img src="docs/screenshots/telegram.jpg" alt="Telegram" width="250" /></td>
    <td align="center"><img src="docs/screenshots/feishu.jpg" alt="飞书" width="250" /></td>
  </tr>
</table>

## 架构

```text
手机浏览器 (PWA) ── E2EE WebSocket ──► Hub (自托管节点) ──► cdock Daemon
飞书 / Telegram   ──────── 本机直连（长连接 / 长轮询）─────► cdock Daemon
                                                                 │
                                                          AgentAdapter
                                                     ┌───────────┴───────────┐
                                                     ▼                       ▼
                                                Claude Code          Antigravity (agy)
```

仓库目录：

- `packages/shared`：统一通信协议（`AgentKind` / `AgentCapabilities` / 块 / 决策 / 文件 / 终端）与端到端加解密
- `packages/hub`：轻量自托管中转服务（Web 静态托管、WebSocket 转发与鉴权白名单更新中转）
- `packages/agent`：跨平台守护进程、多 Agent 适配器（`adapters/claude`、`adapters/agy`）、伪终端宿主、文件服务、聊天通道与双轨自更新
- `packages/web`：手机端 PWA（React + Vite）
- `deploy/`：systemd 与 Nginx 部署模板
- `tools/`：打包、验包与产品发布工具

## 快速使用

### Windows PC（x64）

从 [Releases](https://github.com/carroxaitech/carrox-dock/releases/latest) 免登录下载：

- `carrox-dock-v*-win-x64.zip`：标准版
- `carrox-dock-v*-win-x64-wt.zip`：自带 Windows Terminal Preview 便携版

1. 解压后双击 `start.bat` 自动初始化 `config.json`（不覆盖已有配置）。
2. 在菜单按 `h` 配置自托管 Hub 地址与设备令牌，按 `a` 添加工作目录，按 `q` 扫码配对手机浏览器，按 `m` 绑定飞书/Telegram，按 `u` 检查更新。
3. 若本机同时装有 `claude` 与 `agy`，手机网页新建会话弹窗自动提供内核切换，或在命令行通过 `cdock open --cwd <目录> --agent agy` 指定启动。

### Linux VPS（x64，无 PC 24/7 全天候运行）

在已安装 Claude Code 或 Antigravity CLI 的 Linux VPS 上执行一行安装：

```bash
curl -fsSL https://raw.githubusercontent.com/carroxaitech/carrox-dock/main/install-linux.sh | bash
```

> 安装脚本会自动注册全局命令 `/usr/local/bin/cdock`：
> - 以 `root` 执行时自动创建/复用非 root 用户 `cdock`（可用 `CARROXDOCK_USER` 覆盖）并安装自动降权包装脚本，避免 Linux Claude Code 的 root 限制；
> - 以普通用户执行时安装到 `~/.local/bin/cdock` 并自动配置全局软链或 `PATH`。

## 命令行参考（支持非交互 / 自动化调用）

所有配置与运维功能均提供独立的非交互子命令，方便通过 SSH、脚本或 `ssh-mcp` 直接调用（严禁在标准输出回显任何令牌或密钥）：

| 场景 | 命令示例 | 说明 |
| --- | --- | --- |
| 交互主菜单 | `cdock` 或 `cdock menu` | 交互终端无参运行自动进入主菜单 |
| 常用工作目录 | `cdock workdir list [--json]`<br>`cdock workdir add /path/to/dir [--create]`<br>`cdock workdir remove <path\|序号>` | 增删查常用目录（`--create` 自动建目录） |
| 远程 Hub 与默认内核 | `cdock hub status [--json]`<br>`cdock hub set --url wss://your-hub/agent --token <DEVICE_TOKEN> --name MyHost`<br>`cdock hub set --default-agent agy`<br>`cdock hub set --launcher tmux --allow-any-dir false`<br>`cdock hub set --mirror https://ghfast.top/`（清空用 `--clear-mirror`） | 配置 Hub、默认内核（`claude` / `agy`）、会话载体与镜像，守护进程 3 秒内热加载 |
| 飞书 / Telegram 通道 | `cdock channel status [--json]`<br>`cdock channel set-feishu --app-id cli_xxx --app-secret <SECRET>`<br>`cdock channel set-telegram --token <BOT_TOKEN> [--proxy http://127.0.0.1:7890]`<br>`cdock channel bind-code [--json]`<br>`cdock channel disable <feishu\|telegram>`<br>`cdock channel unbind <feishu\|telegram>` | 保存凭证后自动生成一次性绑定码（`/bind <码>`）；多台设备请各自使用独立机器人 |
| 手机配对链接 | `cdock pair` / `cdock pair --qr` / `cdock pair --rotate` | 输出 E2EE 配对链接、终端显示二维码或轮换密钥 |
| 会话管理 | `cdock open --cwd /path/to/dir [--agent claude\|agy] [--continue]`<br>`cdock sessions [--json]` | 按指定内核打开/继续会话；查询活动会话列表（Linux 附带 `tmux: cd-<短ID>`） |
| 守护进程与自启 | `cdock daemon` / `daemon stop` / `daemon restart`<br>`cdock autostart on\|off\|status` | 管理后台守护进程与 Windows Startup / Linux systemd 开机自启 |
| 自更新与诊断 | `cdock update [--check] [--core] [--product] [--all] [--mirror <url>]`<br>`cdock doctor` / `cdock selftest` | 检查或执行自更新；全面诊断双内核/Hub/通道状态；离线自检 |

## 自托管 Hub 与自定义产品

- 自托管 Hub 部署见 [docs/DEPLOY_HUB.md](docs/DEPLOY_HUB.md)
- 基于核心封装独立产品（如 `yy-claude` 或独立 `agy` 启动器）见 [docs/PRODUCT_GUIDE.md](docs/PRODUCT_GUIDE.md)

## 本地开发与构建

```powershell
bun install
bun run typecheck
bun run build:web
bun tools/package/build-github-release.ts --repo carroxaitech/carrox-dock
```

## License

[MIT](LICENSE)
