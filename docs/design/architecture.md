# 架构总览

> **定位**：`docs/design/` 总纲——三条架构铁律、三层与单向拓扑、技术栈、多进程隔离、物理存储布局与六条数据流。
> **不管**：单模块契约（`01-browser/`..`03-packages/`）；宿主插件细则（`host-composition.md`）；决策理由（`../decisions/`）。

状态：现行（M1/M2 纯净浏览器底座、签名商店、`ginko-pkg://` 视图容器与伴生网关已落地；数字见 `../state/status.md`）。

## 0. 速览

- **铁律与拓扑**：纯净浏览器独立地基、100% 能力对等且全进程零模型调用、独立全栈插件通过协议扩展；单向依赖由 depcruise + oxlint 强制（§1）。
- **栈与多进程隔离**：固定 Electron + `node:sqlite` + 自研 MCP + 伴生子进程托管（§2–§3），外部插件视图与伴生崩溃绝不伤浏览与收回。
- **存储与数据流**：`<userData>` 宿主运行态与 `plugin-data/<id>/` 插件业务数据目录物理分离（§4）；六条核心数据流（§5）。

## 1. 三条铁律、分层与单向拓扑

| 铁律 | 落点 | 验收判据 |
| --- | --- | --- |
| **1. 纯净浏览器地基** | 浏览器核与控制面驻 `main`，宿主零行业 UI 与外部原生数据引擎 | 零插件可主力日用；强杀伴生浏览/收回/撤权无损 |
| **2. 100% 能力对等** | 壳层/插件视图/MCP 共用唯一 `ControlGate`；非 `human-only` 全暴露 | `capability-parity.test.ts` 零私有写 IPC；`check:host` 零模型依赖 |
| **3. 协议化全栈插件** | 签名包声明白名单，独立插件自持 `ui/` 与 `companion/` 动态注册 `<pkg>_*` | 接入新平台插件时宿主与控制面零平台硬编码分支改动 |

**三层契约与单向拓扑**：`01-browser` / `02-control` / `03-packages`（宿主组装见 [`host-composition.md`](host-composition.md)）。底座单向依赖：`{contracts,cordis}`（纯 TS，禁 `node:`/`electron`/`vue`）→ `browser-core` → `control-plane` → `apps/desktop`（`src/{shell,pages,mcp}/` 禁引 `electron`）；外部插件仅依赖 `@ginko/desktop-contracts` 纯类型与清单协议。`01-browser` 不识业务领域，仅经 `pkg.entityBindings` 锁 I21；伴生不碰分区与 DOM；前端零 DB 句柄。

## 2. 技术栈与工程约束

| 层次 | 选型 | 关键约束 |
| --- | --- | --- |
| 运行时与库 | Electron + TS + `node:sqlite`（`browser.db` WAL） | 单实例锁；生产禁 `--remote-debugging-port`；`main` 经 `Store` 独占写（`BEGIN IMMEDIATE`） |
| 审计与页面 | 只追加 JSONL；逐标签 CDP + 隔离探针 + OSR | 审计文本永留、与诊断分离；未借 ① 永不挂 CDP；OSR 2/24fps 单槽丢旧帧 |
| 壳层与插件 | Vue 3 + Pinia + Tailwind v4；Layer 1 `ginko-pkg://` | 壳层纯快照驱动；插件内存零 Cookie 分区 + 严 CSP + 窄桥 `window.ginkoPlugin` |
| MCP 控制面 | 自研 JSON-RPC + Streamable HTTP | 回环 HTTP 主入口 + CLI/薄桥 + 动态 `<pkg>_*` 网关；Tasks 双模与轮询降级 |
| 测试与门禁 | Vitest + 静默 Electron 自测 + oxlint/oxfmt/depcruise | 入口 `pnpm run check`；CI 设 `ELECTRON_OVERRIDE_DIST_PATH` |

## 3. 多进程隔离拓扑

```text
MCP 客户端×N ──HTTP(127.0.0.1:<port>/mcp + Bearer)──┐
             └─stdio─▶ ginko mcp ─UDS(0600)/Pipe────┤
                                                    ▼
Electron main（Bedrock + 16 常驻 Cordis 插件 + ControlGate 动态网关）
  ├─ 窄 IPC ─────▶ 壳层三渲染器（chrome / overlay / notice）
  ├─ 窄桥 IPC ───▶ 插件视图×N（Layer 1 ginko-pkg://<id>/）
  ├─ CDP + 探针 ─▶ 页面进程×N（原生/OSR + Layer 3 透明拦截层）
  └─ 回环 HTTP ◀▶ 平台伴生进程×N（CompanionHost 派生：采集编排 + 插件本地数据存储）
```

- **`main`**：独占窗口/Z-Order/分区/CDP/控制面/审计/`safeStorage`（SOCKS5、遮罩、验链与 Chrome 导入卸载至 `worker_threads`）；禁重计算、禁加载未审计外部 JS。
- **页面 / 插件视图 / 伴生**：页面零 SDK 暴露、崩单页恢复；插件视图零 Node/持久化 Cookie、崩单视图重载；伴生独占 `<userData>/plugin-data/<id>/`，无 Electron/Cookie，崩由 `CompanionHost` 退避重启，浏览与控制面无损。

## 4. 物理存储布局

```text
<userData>/                           【宿主运行态，禁随业务导出】
  Partitions/session/<sessionId>/       Chromium 分区（仅 session.fromPath，清理以 getStoragePath 为准）
  browser.db · audit/ · logs/ · backup/ 核心库 · 只追加审计 JSONL/media · 诊断日志 · 迁移备份
  mcp.sock · mcp-runtime.json           UDS 0600（Win 管道）· 无 Token 运行态
  packages/<id>@<ver>/ · runs/          签名插件资产（含 ui/、companion/）· 受控下载临时区
  plugin-data/<id>/                   【插件隔离业务数据目录，零宿主凭据，停包/卸载保留】
```

## 5. 六条核心数据流

1. **日常浏览**：壳层 → `ginko:invoke` → `ControlGate(human)` → Bedrock/插件 → 单出站投影 `ginko:out`。
2. **借出收回**：harness → MCP → Grant/确认卡 → 租约 → 探针读或 CDP 写（写闸门）→ 审计；人按拦截层同 tick 吊租约摘层写 intent，结清挂起请求再 detach。
3. **伴生采集**：伴生按调度 → 回环 MCP 调后台 OSR + 声明式只读三原语 → 校验并落入 `plugin-data/<id>/` → `reportState`。
4. **受控写（M2+）**：结构化写 → Grant + `watch` → 写锁 + 身份预检 + 前值 → 提交回读 → 审计双态与补偿模板。
5. **动态工具调用**：插件视图或外部 MCP 调 `<pkg>_*` → `ControlGate` 审批与两阶段审计 → 回环转发伴生进程执行并返回结果。
6. **起草新包（M3）**：探索 → `pkg.draft` → 静态/夹具/只读试跑 → 风险摘要入收件箱 → 人批钉版，核心零改动。
