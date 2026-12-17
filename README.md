# Ginko

> **开源多身份日常浏览器 × Agent 控制面地基**（[MPL-2.0](LICENSE)）：面向多账号物理隔离日常浏览与外部 Agent 协同；外部 harness 经本机 MCP 操作浏览器，签名平台插件通过 `ginko-pkg://` 沙箱视图与独立伴生进程按需扩展工作台与 `<pkg>.*` 工具。架构导览：[`docs/overview.md`](docs/overview.md) · [`docs/state/status.md`](docs/state/status.md)。

## 1. 快速上手（Node >= 24 / pnpm >= 11）

```sh
pnpm install && pnpm run setup   # 安装依赖、Git hooks 与本机运行环境自检
pnpm run build && pnpm run start # 构建 SDK 与桌面产物并启动 Ginko
pnpm run dev                     # 启动 Ginko-Dev 隔离开发态（内置签名商店 + Vite HMR）
```

插件开发范本与外部插件目录挂载（`GINKO_DEV_PACKAGES_DIR`）见 [`examples/README.md`](examples/README.md) 与 [`@ginko/contracts`](packages/contracts/README.md)。

## 2. 仓库拓扑与常用命令

- `apps/desktop/`（Electron 宿主 + 壳层 + MCP）· `apps/store-web/`（静态插件商店页）
- `packages/{contracts,cordis,browser-core,control-plane}/` · `examples/hello-plugin/` · `scripts/` · `docs/`
- 单向依赖：`{contracts,cordis} → browser-core → control-plane → apps/desktop`（由 depcruise + oxlint 强制）。

| 命令 | 作用 |
| --- | --- |
| `pnpm run check` / `check:all` | 唯一静态+单测门禁（支持 `--only=typecheck\|lint\|test`）/ 追加构建与真机三阶段自测 |
| `pnpm run m1:check` / `m1:report` | 静默真机自测（`m1:check:show` 上屏）与验收报告（`--full` 含压测） |
| `pnpm run dist:{linux,deb,mac,win}` | 本机纯净桌面安装包构建（零内置插件，附带 MPL-2.0 与第三方许可声明） |

**MCP 接入**：默认回环 Streamable HTTP（`http://127.0.0.1:47821/mcp` + Bearer，`GINKO_MCP_HTTP_PORT` 可改或 `off`），兼容 `<userData>/mcp.sock`（Win 管道）与 `ginko mcp` stdio 薄桥。

## 3. 贡献、安全与许可证

提交前由 `scripts/pre-commit.mjs` 守门。详见 [`AGENTS.md`](AGENTS.md) · [`CONTRIBUTING.md`](CONTRIBUTING.md) · [`SECURITY.md`](SECURITY.md) · [`LICENSE`](LICENSE)（MPL-2.0）。
