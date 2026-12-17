# 贡献指南（Contributing to Ginko）

感谢你关注并参与 Ginko 开源浏览器与 Agent 控制面底座的建设。提交变更前请先阅读 [`AGENTS.md`](AGENTS.md) 与 [`docs/overview.md`](docs/overview.md)。

## 1. 开发环境准备

- **运行环境**：Node.js `>= 24.0.0`（内置 `node:sqlite`）、`pnpm >= 11.0.0`（仓库唯一锁定包管理器）。
- **一键初始化**：
  ```sh
  pnpm run setup
  ```
  该脚本会校验 Node/pnpm 版本、安装依赖、配置 `.githooks` 并完成 Electron 启动冒烟。

## 2. 架构红线与提交前门禁

1. **单向依赖与纯净底座**：严守 `{contracts,cordis} → browser-core → control-plane → apps/desktop`，底座不引入任何内置模型 SDK（I14）、不耦合具体行业业务。
2. **能力对等与安全边界**：新增或修改能力必须同步维护 `capability-catalog.ts`、`tool-schemas.ts` 与 [`docs/design/02-control/mcp-protocol.md`](docs/design/02-control/mcp-protocol.md) §3.1，严守分区隔离（I1）与两阶段审计（I17/I19）。
3. **文档即代码**：契约变更须同提交更新 `docs/design/`，不得通过调大 `scripts/doc-budgets.json` 绕过文档体积预算。
4. **本地验收**：提交 Pull Request 前请确保通过：
   ```sh
   pnpm run check
   ```
   涉及宿主运行时、窗口壳层或插件容器时，请在本机额外执行 `pnpm run check:all`（静默真机自测）。

## 3. 许可证

向本仓库提交代码即表示你同意所提交的修改按 [Mozilla Public License 2.0 (MPL-2.0)](LICENSE) 授权分发。通过 `ginko-pkg://` 协议与回环 MCP 接入的独立签名平台插件作为独立进程/归档运行，可采用各自独立的许可证。
