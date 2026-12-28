# `@ginko/desktop`（桌面宿主与壳层应用）

## 1. 职责与依赖红线

Electron 桌面宿主、壳层三渲染器、基础设施适配层、页面探针、零依赖 `ginko` CLI 与无头真机自测入口。

- **允许依赖**：`@ginko/{contracts,cordis,browser-core,control-plane}`、`electron`、`vue`、`pinia`。
- **depcruise + oxlint 硬红线**：
  - `src/shell/`：仅可引 `@ginko/desktop-contracts` 与 `vue`/`pinia`；**严禁**引 `electron`、`node:*`、`browser-core`、`control-plane`、`cordis`。
  - `src/preload/`、`src/probe/`：仅可引 `electron` 与 `@ginko/desktop-contracts`；**严禁**引 `node:*` 及领域包。
  - `src/pages/`：零特权网页，**严禁**引 `node:*`/`electron`。
  - `src/main/plugins/<id>/`：仅可引 `bedrock/api.ts` 白名单与核心包；**严禁**插件间横向 import 或直引 `bedrock/*`；Bedrock 单文件 ≤400 行、插件单文件 ≤350 行（`check:host` 校验）。
  - 严禁直接引用任何外部 `@ginko/plugin-*` 商业插件包。

## 2. 目录与关键入口

| 目录 | 核心入口 | 职责 |
| --- | --- | --- |
| `src/main/bedrock/` | `index.ts`、`boot-gate.ts`、`context.ts`、`session-host.ts`、`window-manager.ts`、`seams.ts`、`types.ts` | 不可卸载底座核（启动门、会话/窗口平面、6+1 Seam、`ginko:*` 事件类型真源） |
| `src/main/plugins/` | `mount.ts` + 16 常驻插件目录 + `self-test/` | 8 `required` + 8 `optional` Cordis 插件与 168 静态能力实现 |
| `src/main/session-runtime/` | `session-runtime-manager.ts`、`session-tab-runtime.ts` | 会话标签挂载、保活、导航与网络追踪 |
| `src/main/window-runtime/` | `plan.ts` | 窗口视图与 Z-Order 唯一布局计划器 |
| `src/main/{decision,event,diagnostics}/` | `decision/service.ts`、`event/hub.ts`、`diagnostics/service.ts` | 跨重启决定核、单出站事件流 `ginko:out` 与诊断日志 |
| `src/adapters/electron/` | `window-host.ts`、`cdp-session.ts`、`plugin-protocol.ts`、`probe-bridge.ts`、`self-test.ts` | Electron 原生封装、`ginko-pkg://` 协议、CDP/OSR 与真机自测 |
| `src/adapters/mcp/` | `mcp-server.ts`、`http-transport.ts`、`tasks.ts` | 回环 Streamable HTTP + UDS/Pipe MCP 服务端与 Tasks 状态机 |
| `src/adapters/sqlite-store/` | `core.ts`、`migrations.ts`、`sessions.ts`、`tabs.ts`、`control-decisions.ts` | `browser.db`（`node:sqlite` WAL）持久化实现 |
| `src/shell/` | `App.vue`、`OverlayApp.vue`、`NoticeApp.vue`、`store.ts`、`bridge.ts`、`styles.css` | 壳层三渲染器（纯快照驱动，`check:ui` 视觉护栏） |
| `src/mcp/` | `ginko-cli.ts`、`ginko-mcp.ts`、`router-skill.ts` | 轻量 `ginko` CLI、stdio 薄桥与 Skill 同步 |
| `src/probe/` & `src/preload/` | `probe/page-probe.ts`、`preload/{shell,plugin,shield}.ts` | 页面隔离探针与沙箱 Preload 窄桥 |
| `src/pages/` | `start/`、`error/`、`crash/`、`proxy-blocked/` | 内置零特权页面（严 CSP 零内联） |

> 全部 16+1 插件、50 静态 MCP 工具与 `ginko:*` 事件收发矩阵见 [docs/code-map.md](../../docs/code-map.md)。

## 3. 主调用链

```text
壳层 UI (src/shell) ──window.ginko.invoke──▶ preload/shell.ts ──IPC──▶ main/plugins/*
外部 Agent ──HTTP/UDS──▶ adapters/mcp/mcp-server.ts ──▶ ControlGate ──▶ main/plugins/*
                                                                             │
          ginko:out 单出站快照 ◀── main/event/hub.ts ◀── Bedrock / Adapters ◀┘
```

## 4. 高频改动落点

- **新增/修改能力或 MCP 工具**：先改 `packages/control-plane/src/{capability-catalog,tool-schemas}.ts`，再改对应 `src/main/plugins/<id>/` 与 `src/main/plugins/mount.ts`，同步 `docs/design/02-control/mcp-protocol.md` §3.1，跑 `pnpm run check:caps`。
- **改窗口几何、顶栏或新增浮层**：`packages/desktop-contracts/src/{window-chrome,surface}.ts` + `src/main/window-runtime/plan.ts` + `src/adapters/electron/window-host.ts` + `src/shell/overlay-registry.ts`。
- **增删 `ginko:*` 内部事件**：`src/main/bedrock/types.ts` + 收发插件 + `docs/design/host-composition.md` §5.2，跑 `pnpm run check:host`。
- **改壳层样式或组件**：`src/shell/styles.css` + `src/shell/components/`，改完跑 `pnpm run check:ui`。

## 5. 定向调试与单测命令（在 `ginko/` 根目录执行）

```sh
pnpm run dev                                                        # 启动桌面热联调
pnpm --filter @ginko/desktop exec vitest run tests/mcp              # 仅跑 MCP 相关单测（可选 adapters/main/parity/perf/probe/shell）
pnpm --filter @ginko/desktop exec vitest run tests/main/<file>.test.ts # 定向跑单个测试文件
pnpm --filter @ginko/desktop typecheck                              # 仅跑桌面 main/pages/shell 类型检查
pnpm run m1:check                                                   # 静默无头真机三阶段自测（目视加 :show）
```
