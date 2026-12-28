# 历史规格归档台账（`docs/archive/`）

> **定位**：开源浏览器底座已验收退役实施规格的紧凑索引台账。现行契约全部以 `docs/design/` 为唯一真源。
> **不管**：现行契约（`docs/design/`）、架构决策（`docs/decisions/`）、在建规格（`docs/specs/`）、活进度（`docs/state/status.md`）。

## 1. 归档与查阅纪律

- 实施规格验收并把契约回写 `docs/design/` 后，在此台账登记一行并移除 `docs/specs/` 施工稿。
- 代码注释与现行文档统一指向 `docs/design/` 与 `docs/decisions/`，不再引用已清理的归档文件路径。

## 2. 已退役底座规格台账

| 编号 | 主题 | 验收/归档 | 现行契约落点 |
| --- | --- | --- | --- |
| `0001` | M1 浏览器与 MCP 底座（M1a/M1b/M1c） | 2026-12-16 | `design/01-browser/*`、`design/02-control/*`、`product/product-design.md` |
| `0002` | Monorepo 工程化与质量门禁 | 2026-11-18 | `AGENTS.md`、`README.md`、`docs/governance.md` |
| `0003` | 窗口运行时与事件平面 | 2026-11-18 | `design/01-browser/window-and-surface.md`、`design/event-plane.md` |
| `0004` | 底座收敛与四阶段重构（ControlGate/SessionRuntime） | 2026-11-18 | `design/02-control/control-plane.md`、`design/01-browser/window-and-surface.md` |
| `0005` | 首屏门控与诊断日志底座 | 2026-11-18 | `design/01-browser/window-and-surface.md`、`design/02-control/control-plane.md` |
| `0006` | Chrome 书签双根树与管理器 | 2026-11-18 | `design/01-browser/session-model.md`、`design/01-browser/browser-shell.md` |
| `0007` | 界面缩放 `uiScale` 与三单位域字号基线 | 2026-11-18 | `design/01-browser/window-and-surface.md`、`design/01-browser/browser-shell.md` |
| `0008` | Agent 控制态、收回宽限与六要素卡分层 | 2026-11-18 | `design/01-browser/tab-model.md`、`design/02-control/control-plane.md` |
| `0009` | 最小特权核与 `@ginko/cordis` 插件化重构 | 2026-11-19 | `design/architecture.md`、`design/host-composition.md` |
| `0010` | 系统托盘、任务栏入口与关闭行为 A/B | 2026-12-16 | `design/01-browser/browser-shell.md`、`design/01-browser/window-and-surface.md` |
| `0013` | MCP Tasks 双模与异步长任务确认闭环 | 2026-11-26 | `design/02-control/mcp-protocol.md`、`design/02-control/control-plane.md` |
| `0014` | 多身份标准代理池与环境卫生 | 2026-12-01 | `design/01-browser/session-model.md`、`state/status.md`（V23） |
| `0015` | 现代中性壳层重设计与零视口抖动 | 2026-12-02 | `design/01-browser/browser-shell.md`、`design/01-browser/window-and-surface.md` |
| `0016` | 页面读控简化核心（增强探针 + 7 原语） | 2026-12-08 | `design/02-control/mcp-protocol.md`、`design/02-control/control-plane.md` |
| `0017` | 多帧与跨源 OOPIF 探针聚合及截图遮罩 | 2026-12-08 | `design/02-control/mcp-protocol.md`、`design/02-control/security.md` |
| `0018` | `page.wait` SPA 等待与零 CDP `networkidle` | 2026-12-08 | `design/02-control/mcp-protocol.md`、`design/02-control/control-plane.md` |
| `0019` | 浏览器底座性能封板六刀与 `bench:gate` | 2026-12-16 | `design/01-browser/session-model.md`、`design/01-browser/tab-model.md` |
| `0020` | 全局与身份双作用域书签（v7） | 2026-12-09 | `design/01-browser/session-model.md`、`design/01-browser/browser-shell.md` |
| `0021` | 历史虚拟滚动、审计配对折叠与诊断早停 | 2026-12-09 | `design/01-browser/browser-shell.md`、`design/02-control/control-plane.md` |
| `0022` | 跨层契约与写闸门诚实披露收敛 | 2026-12-09 | `design/02-control/control-plane.md` |
| `0023` | 浏览器运行时与工具链加速（P0/P1） | 2026-12-10 | `design/architecture.md`、`design/01-browser/*`、`design/02-control/control-plane.md` |
| `0024` | 签名插件商店与 `Ginko-Dev` 闭环 | 2026-12-16 | `design/03-packages/packages.md`、`design/02-control/security.md`、`README.md` |
| `0025` | MCP 一站式接入、四层权限预设与 `ginko` CLI | 2026-12-16 | `design/02-control/mcp-protocol.md`、`design/02-control/control-plane.md`、`design/01-browser/browser-shell.md` |
| `0026` | 伴生进程托管与声明式只读三原语 | 2026-12-15 | `design/03-packages/companion-rpa.md`、`design/03-packages/packages.md` |
| `0029` | 彻底插件化与纯净开源浏览器底座 | 2026-12-16 | `design/architecture.md`、`design/host-composition.md`、`design/03-packages/companion-rpa.md` |
| `0032` | MCP 激活体验、`ginko mcp setup` 与协议化 Skill（v0.6.0 演进收口） | 2026-12-28 | `design/02-control/mcp-protocol.md`、`design/02-control/control-plane.md` |
| `0033` | 多源商店、`custom-key` 与 `peerAccess` 双伴生协议（已退役，由 v0.6.0 官方双轨源 + `extendsPackage` 进程内扩展取代） | 2026-12-28 | `design/03-packages/packages.md`、`design/03-packages/companion-rpa.md` |
