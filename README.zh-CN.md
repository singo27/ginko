<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/logo-light.svg" />
  <img alt="Ginko（四杏）" src=".github/assets/logo-light.svg" width="312" />
</picture>

<p><strong>开源多身份日常浏览器 × 原生 MCP Agent 控制面底座</strong></p>

<p>
  <a href="https://github.com/singo27/ginko/releases/latest"><img alt="最新版本" src="https://img.shields.io/github/v/release/singo27/ginko?style=flat-square&label=release&color=181A1F" /></a>
  <a href="https://github.com/singo27/ginko/actions/workflows/test.yml"><img alt="CI 状态" src="https://img.shields.io/github/actions/workflow/status/singo27/ginko/test.yml?branch=main&style=flat-square&label=CI" /></a>
  <a href="https://github.com/singo27/ginko/releases"><img alt="支持平台" src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-5B9BFF?style=flat-square" /></a>
  <a href="#接入你的-aimcp"><img alt="MCP 协议" src="https://img.shields.io/badge/MCP-Streamable%20HTTP%20%26%20stdio-38C98D?style=flat-square" /></a>
  <a href="LICENSE"><img alt="许可证 MPL-2.0" src="https://img.shields.io/github/license/singo27/ginko?style=flat-square&color=7B7BFF" /></a>
</p>

<p>
  <a href="#下载安装">下载安装</a> ·
  <a href="#为什么选择-ginko">核心特性</a> ·
  <a href="#接入你的-aimcp">接入 AI（MCP）</a> ·
  <a href="#系统架构">系统架构</a> ·
  <a href="#插件开发">插件开发</a> ·
  <a href="#源码构建与常用命令">源码构建</a>
</p>

<p>
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

</div>

---

**Ginko（四杏）** 是一款面向多账号高频切换者与外部 AI Agent 协同场景的开源桌面浏览器。你用它做多身份物理隔离的日常浏览，外部 harness（**Claude Code**、**Codex**、**Cursor**、**Antigravity** 或任意 MCP 客户端）则通过本机 MCP 协议在清晰授权边界内与你同窗协作。

它坚持 **浏览器先行、人始终掌握控制权**：按身份物理隔离 Chromium 分区、人机同窗秒级收回、渐进式授权与六要素确认卡、写端点闸门、不可篡改哈希链审计，以及 Ed25519 签名全栈插件沙箱——**全进程零内置模型调用**。

## 下载安装

全平台桌面安装包发布在 [GitHub Releases](https://github.com/singo27/ginko/releases/latest)，每个版本均附带 `SHA256SUMS.txt` 校验文件：

| 平台 | 安装包 | 说明 |
| --- | --- | --- |
| **macOS**（Apple Silicon） | `Ginko-<ver>-arm64.dmg` | 构建期已完成 ad-hoc 深度封签，首次打开见下方说明 |
| **Windows**（x64） | `Ginko-<ver>-x64-setup.exe` · `Ginko-<ver>-x64-portable.exe` | NSIS 安装包 / 免安装便携版 |
| **Linux**（x64） | `Ginko-<ver>-x86_64.AppImage` · `Ginko-<ver>-amd64.deb` | 通用 AppImage / Debian & Ubuntu 安装包 |

> [!NOTE]
> **macOS 首次启动提示**：当前版本尚未完成 Apple 公证。将 `Ginko.app` 拖入 `/Applications` 后，若系统提示「已损坏」或被 Gatekeeper 拦截，在终端执行一次即可：
> ```sh
> xattr -cr /Applications/Ginko.app
> ```
> 或前往「**系统设置 → 隐私与安全性**」点击「**仍要打开**」。

## 为什么选择 Ginko

- **一等公民多身份物理隔离** — 每个身份拥有独立 Chromium 分区（`Partitions/session/<id>/`），Cookie、存储、缓存、代理、站点权限、书签、历史与站点缩放彻底隔离；配合 10 色身份锚点、跨身份粘贴路由拦截、本地加密密码金库（`safeStorage`）自动填充与一键 Chrome 迁移，可直接替代主力日常浏览器。
- **人机同窗、秒级收回** — 可将当前标签页借出给 Agent，也可让它在后台离屏标签（OSR）运行并实时只读镜像预览。借出页覆盖透明拦截层，点击任意位置即同 tick 同步收回，绝不漏发在途写请求。
- **渐进授权与白盒可审计控制面** — 壳层与 MCP 共用唯一 `ControlGate`（100% 能力对等）。默认 0 预授或按预设起步；越界操作自动弹出六要素单次 CAS 确认卡，写请求经 CDP `Fetch` 写端点闸门把关，快照与截图自动遮罩敏感输入框，所有非只读动作按两阶段写入只追加哈希链审计日志。
- **零内置模型、纯净底座** — 宿主不嵌入对话侧栏、不引入任何大模型 SDK、不做云同步，完整复用你日常信赖的外部 Agent。
- **Ed25519 签名全栈插件沙箱** — 无需修改浏览器内核即可扩展工作台与自动化采集。经签名校验的插件包在无持久化 Cookie 的 `ginko-pkg://<id>/` 内存分区中渲染界面，由独立伴生进程动态注册 `<pkg>_*` MCP 工具与 `skills/*.md` 技能剧本；插件或伴生崩溃绝不伤浏览与收回。

| 相邻形态 | Ginko 核心差异 |
| --- | --- |
| **常规浏览器**（Chrome / Arc） | 一等公民多身份物理隔离（色标锚点 + 跨粘贴防错号）+ 100% MCP 控制面 + 签名全栈插件容器 |
| **无头 Agent 浏览器** | 面向长期驻留的人类真实登录态，支持同窗秒级收回、带约束 Grant、写端点闸门且零模型绑定 |
| **指纹 / RPA 工具** | 仅提供独立代理与环境一致化，不做指纹伪装与拟人鼠标模拟；人机同窗透明可控 |

## 接入你的 AI（MCP）

Ginko 内置 **45 个外部可见 MCP 工具**（另含 5 个伴生专用只读原语，启用签名插件后热注册 `<pkg>_*` 动态工具，并原生支持 MCP `prompts/*`、`resources/*` 与 Tasks），默认提供本机回环 **Streamable HTTP**（`127.0.0.1:47821/mcp`）与零 Node 依赖 **stdio 兼容桥**（`ginko mcp`）。

### 1. 30 秒完成配对（Streamable HTTP）

1. 打开 Ginko →「**设置 → Agent 配对与授权**」（或点击起始页引导入口）创建配对令牌。
2. 直接点击复制内置的 **一键 AI 接入指令** 发给你的 Agent，或在 MCP 客户端（`Claude Code`、`Codex`、`Cursor`、`Antigravity` 等）中添加配置：

```json
{
  "mcpServers": {
    "ginko": {
      "url": "http://127.0.0.1:47821/mcp",
      "headers": {
        "Authorization": "Bearer <你的配对令牌>"
      }
    }
  }
}
```

3. 握手绿灯亮起后，按需点选起步授权预设（**只看不动** / **允许操作网页** / **严格 0 预授**）即可开始协作。

<details>
<summary><strong>stdio 兼容桥与 CLI 工具（<code>ginko mcp</code> / <code>ginko skill sync</code>）</strong></summary>

在「**设置 → Agent 配对与授权**」中将 `ginko` 命令安装到 `PATH` 后，仅支持 stdio 的客户端可按如下配置接入（未启动时自动按需拉起 Ginko）：

```json
{
  "mcpServers": {
    "ginko": {
      "command": "ginko",
      "args": ["mcp"],
      "env": {
        "GINKO_PAIRING_TOKEN": "<你的配对令牌>"
      }
    }
  }
}
```

常用 CLI 子命令：

```sh
ginko mcp status         # 查看本机 MCP HTTP / Socket 运行态（不输出令牌）
ginko skill status       # 探测本机 Agent 技能目录（Claude / Codex / Cursor / Antigravity）
ginko skill sync --yes   # 经显式确认将极薄 Ginko Router Skill 同步至已探测目录
```

</details>

> [!TIP]
> **本机回环防线**：HTTP 服务严格绑定 `127.0.0.1`，强校验 `Host` 并拒绝一切携带 `Origin` 的跨站请求（零 CORS）；令牌仅以 SHA-256 哈希落盘且可随时秒级吊销。可通过环境变量 `GINKO_MCP_HTTP_PORT=<端口|off>` 修改或关闭 HTTP 监听。

## 系统架构

```mermaid
flowchart LR
  Clients["外部 MCP 客户端<br/>Claude Code · Codex · Cursor · Antigravity"]
  Main["Electron 主进程<br/>Bedrock · 16 常驻插件 · ControlGate · 审计 · Store"]
  Shell["壳层界面（Vue 3 + Tailwind v4）<br/>chrome · overlay · notice"]
  Pages["多身份隔离页面<br/>Partitions/session/&lt;id&gt; · 探针 · OSR"]
  PkgUI["沙箱插件视图<br/>ginko-pkg://&lt;id&gt;/（纯内存零 Cookie）"]
  Companion["伴生子进程<br/>CompanionHost · plugin-data/&lt;id&gt;/"]

  Clients -- "回环 HTTP :47821/mcp<br/>或 ginko mcp（UDS/管道）" --> Main
  Main -- "窄 IPC" --> Shell
  Main -- "CDP + 页面探针" --> Pages
  Main -- "window.ginkoPlugin" --> PkgUI
  Main <-- "回环 MCP &lt;pkg&gt;.*<br/>声明式只读三原语" --> Companion
```

### 仓库拓扑

底座严格遵循单向依赖，由 `dependency-cruiser` 与 `oxlint` 自动守门：

```text
{packages/desktop-contracts, packages/cordis} ──▶ packages/browser-core ──▶ packages/control-plane ──▶ apps/desktop
```

| 目录 | 职责 |
| --- | --- |
| `apps/desktop/` | Electron 宿主、Vue 3 壳层、MCP 服务与 CLI 薄桥、`ginko-pkg://` 容器及真机自测 |
| `apps/store-web/` | 官方 Ed25519 签名插件商店静态前端 |
| `packages/desktop-contracts/` | 零运行时依赖的跨仓协议类型、清单校验与插件窄桥契约（`@ginko/desktop-contracts`） |
| `packages/cordis/` | 轻量可逆宿主插件组合运行时 |
| `packages/browser-core/` | 多身份会话、标签、租约与核心领域模型 |
| `packages/control-plane/` | 能力注册表、`ControlGate`、Grant、确认卡、写闸门与哈希链审计 |
| `examples/hello-plugin/` | 零构建、零外部依赖全栈参考插件（`hello@1.0.0`） |

## 插件开发

外部全栈插件（隔离工作台 + 伴生子进程 + 动态 `<pkg>_*` MCP 工具 + `skills/*.md`）只需依赖 [`@ginko/desktop-contracts`](packages/desktop-contracts/README.md)，可从参考范本 [`examples/hello-plugin`](examples/README.md) 起步。

开发期可通过环境变量将本地插件目录挂载至 `pnpm run dev` 的内置签名商店与热重载链路：

```sh
GINKO_DEV_PACKAGES_DIR=/path/to/packages \
GINKO_DEV_PLUGINS_DIR=/path/to/plugins \
pnpm run dev
```

## 源码构建与常用命令

**前置环境**：`Node.js >= 24.0.0`（内置 `node:sqlite`）与 `pnpm >= 11.0.0`。

```sh
pnpm install && pnpm run setup    # 安装依赖、Git hooks 与本机运行环境自检
pnpm run build && pnpm run start  # 构建 SDK 与桌面产物并启动 Ginko
pnpm run dev                      # 启动 Ginko-Dev 隔离开发态（内置签名商店 + Vite HMR）
```

| 命令 | 作用 |
| --- | --- |
| `pnpm run check` | 统一静态与单测门禁（文档、能力面、插件、宿主、UI 规则、依赖图、lint、format、typecheck、vitest，支持 `--only=typecheck\|lint\|test`） |
| `pnpm run check:all` | 全量门禁 + 构建 + 静默三阶段真机自测（`m1:check`） |
| `pnpm run m1:check` / `m1:report` | 静默真机自测（`m1:check:show` 上屏查看）与验收报告（`--full` 含压测与性能基线） |
| `pnpm run dist:{mac,win,linux,deb}` | 本机纯净桌面安装包构建（零内置插件，附带 MPL-2.0 与第三方许可声明） |

## 文档导航

| 文档 | 内容 |
| --- | --- |
| [`docs/overview.md`](docs/overview.md) | 全局一页纸：九条稳定事实与真源指针 |
| [`docs/README.md`](docs/README.md) | 全仓文档地图与按任务节级路由 |
| [`docs/product/product-design.md`](docs/product/product-design.md) | 产品定位、七条原则、验收矩阵（S1–S17）与非目标 |
| [`docs/design/architecture.md`](docs/design/architecture.md) | 三条铁律、多进程隔离、物理存储布局与六条数据流 |
| [`docs/design/02-control/mcp-protocol.md`](docs/design/02-control/mcp-protocol.md) | MCP 传输防线、48 静态工具、Tasks 双模与错误码 |
| [`docs/design/02-control/security.md`](docs/design/02-control/security.md) | 威胁模型与明确不承诺的安全边界 |
| [`docs/state/status.md`](docs/state/status.md) | 活进度、实测数字、里程碑路线图与未决问题 |

## 贡献、安全与许可证

- **参与贡献**：提交前请先阅读 [`AGENTS.md`](AGENTS.md) 与 [`CONTRIBUTING.md`](CONTRIBUTING.md)，所有 PR 由 `pnpm run check` 与 `.githooks` 守门。
- **安全报告**：请勿在公开 Issue 中披露未修复漏洞，请通过 [GitHub Security Advisories](https://github.com/singo27/ginko/security/advisories/new) 私密提交，详见 [`SECURITY.md`](SECURITY.md)。
- **开源许可**：采用 [Mozilla Public License 2.0 (MPL-2.0)](LICENSE)。通过 `ginko-pkg://` 与回环 MCP 接入的独立签名平台插件作为独立进程/归档运行，可采用各自独立的许可证。
