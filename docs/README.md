# docs/ 文档地图与任务路由（L1）

> **定位**：`docs/` 唯一地图与任务节级路由。**不管**：规则（`governance.md`）、契约（`design/`）、决策（`decisions/`）、进度（`state/status.md`）。**下游**：`check:docs`、`docs:report`。

读法：§3 路由 → 目标 §0 → `§`；符号/插件/事件见 `docs/code-map.md`。

## 1. 全仓文档地图

### 1.0 入口、代码地图、产品（`product/` 共 2 篇）与状态/索引

| 路径 | 职责 |
| --- | --- |
| `docs/overview.md` | 全局一页纸（九条稳定事实） |
| `docs/code-map.md` | 自动代码地图（包/16+1 插件/50 工具/事件） |
| `docs/governance.md` | L0–L3 治理、生命周期与门禁矩阵 |
| `docs/product/product-design.md` | 定位、七原则、里程碑、验收 S1–S17、非目标 N1–N9 |
| `docs/product/glossary.md` | UI/内部术语权威与禁用混称 |
| `docs/specs/README.md` | 施工规格（`specs/` 共 3 篇，2 在建） |
| `docs/specs/0032-mcp-activation-and-skills.md` | MCP 冷启动、工具面净化与协议化 Skill |
| `docs/specs/0033-multi-feed-store-and-peer-companion.md` | 多源商店、`author/private` 橱窗与 `peerAccess`（待开工） |
| `docs/state/status.md` | 活进度、路线图、门禁数字、缺口、P1–P5、待测 V |
| `docs/decisions/README.md` | 决策总索引与 5 篇主题合集 |
| `docs/research/README.md` | 外部研究提炼索引 |
| `docs/archive/README.md` | 已退役底座规格台账 |

> 模块卡片：[desktop](../apps/desktop/README.md) · [store-web](../apps/store-web/README.md) · [plugin-sdk](../packages/plugin-sdk/README.md) · [desktop-contracts](../packages/desktop-contracts/README.md) · [browser-core](../packages/browser-core/README.md) · [control-plane](../packages/control-plane/README.md)

### 1.1 `design/`（共 13 篇：顶层 4 + 三层 9）

| 路径 | 职责 |
| --- | --- |
| `docs/design/architecture.md` | 三铁律、单向拓扑、技术栈、多进程、存储与数据流 |
| `docs/design/invariants.md` | 跨域不变量 I1–I27 索引与验证 |
| `docs/design/event-plane.md` | 四类信息、信封、单出站流 `ginko:out`、因果与 E1–E9 |
| `docs/design/host-composition.md` | A1–A6、Bedrock、16+1 插件、Seam、`ginko:*`、168 归属 |
| `docs/design/01-browser/session-model.md` | 会话、分区/墓碑、健康机、并发锁与常量 §5.2 |
| `docs/design/01-browser/tab-model.md` | 三类标签、借出收回、保活/`watch`、OSR、原生 UI |
| `docs/design/01-browser/browser-shell.md` | 壳层骨架、视觉护栏、浏览、防错号、配对、路由 |
| `docs/design/01-browser/window-and-surface.md` | 窗口/浮层/决定/通知/焦点/三渲染器与 W·S·R |
| `docs/design/02-control/control-plane.md` | 对等、七档、Grant 与三表、卡、写闸门、审计、脱敏与 §9 |
| `docs/design/02-control/mcp-protocol.md` | HTTP/薄桥/CLI、50 工具 §3.1、动态网关、Tasks、错误码 |
| `docs/design/02-control/security.md` | 威胁模型、不承诺边界与安全不变量 S1–S8 |
| `docs/design/03-packages/packages.md` | 插件与声明、商店验签、脚本边界、白名单、组件图 |
| `docs/design/03-packages/companion-rpa.md` | 伴生托管、三原语、会话锁、动态 `<pkg>_*` 网关 |

## 2. 新增或修订

定层（`../AGENTS.md` §1）→ 元信息+状态+§0 → 登记本页 → `check:docs`（源码/能力/宿主另跑 `docs:code-map`/`check:caps`/`check:host`）。

## 3. 任务路由

| 任务 / 触发词 | 必读（文件 §节） | 代码落点 | 上限 |
| --- | --- | --- | --- |
| MCP 传输、工具、Tasks、错误码 | `02-control/mcp-protocol.md` §1、§2、§3.1、§5、§7 | `apps/desktop/src/adapters/mcp/` | 7KB |
| Grant、四层预设、确认卡 | `02-control/control-plane.md` §2、§3、§5 | `packages/control-plane/src/` | 6KB |
| 写端点闸门、两阶段审计、脱敏 | `02-control/control-plane.md` §6、§7、§8 | `packages/control-plane/src/write-gate.ts` | 4KB |
| 安全边界、威胁模型 S1–S8 | `02-control/security.md` §1、§2；`invariants.md` §2 | `apps/desktop/src/probe/` | 7KB |
| 会话表、分区代理、墓碑、并发常量 | `01-browser/session-model.md` §2、§3、§5 | `packages/browser-core/src/session/` | 5KB |
| 标签借出、两段收回、保活、OSR | `01-browser/tab-model.md` §1、§3、§4、§5 | `packages/browser-core/src/tab/` | 5KB |
| 窗口、槽位、浮层、决定、通知、焦点 | `01-browser/window-and-surface.md` §4、§5、§6、§7、§8 | `apps/desktop/src/main/window-runtime/` | 6KB |
| 壳层三渲染器契约与 R1–R6 | `01-browser/window-and-surface.md` §9 | `apps/desktop/src/shell/` | 2KB |
| 壳层布局、视觉护栏、浏览、防错号、配对 | `01-browser/browser-shell.md` §1、§2、§3、§4、§5 | `apps/desktop/src/shell/components/` | 7KB |
| 宿主、Bedrock、Seam、`ginko:*`、事件平面 | `host-composition.md` §1、§2、§4、§5；`event-plane.md` §4、§6 | `apps/desktop/src/main/bedrock/` | 6KB |
| 插件商店、组件图、脚本运行时 | `03-packages/packages.md` §4、§6、§7、§10 | `apps/desktop/src/main/plugins/packages/` | 5KB |
| 伴生托管、三原语、动态网关 | `03-packages/companion-rpa.md` §2、§3、§4、§5 | `packages/desktop-contracts/src/companion-rpa.ts` | 4KB |
| 查进度、缺口与治理 | `state/status.md` §1、§3；`governance.md` §1、§2 | `scripts/check-docs.mjs` | 5KB |
