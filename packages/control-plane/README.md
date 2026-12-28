# `@ginko/control-plane`（控制面纯内核）

## 1. 职责与依赖红线

实现 Ginko 100% 能力对等与安全边界的纯 TypeScript 控制面：唯一入口 `ControlGate`、161 静态能力目录、49 暴露工具 Schema、配对令牌、Grant 策略（`tldts` PSL）、唯一 SQLite 审批引擎、串行异步两阶段哈希链审计、`ajv` 预编译校验与 `session.webRequest` 写端点闸门规则。

- **允许依赖**：`@ginko/desktop-contracts`、`@ginko/browser-core`、Node 标准库。
- **depcruise 硬红线**：**严禁**依赖 `electron`、`vue`、`pinia` 或 `apps/`。

## 2. 目录与关键入口

| 路径 | 职责与主导出 |
| --- | --- |
| `src/index.ts` | 包统一出口 |
| `src/control-gate.ts` | `ControlGate`：壳层 / 插件视图 / MCP 共用的唯一调用裁决与两阶段审计入口 |
| `src/capability-catalog.ts` | `M1_CAPABILITY_SPECS`（161 条能力元数据真源，受 `check:caps` 强校验） |
| `src/tool-schemas.ts` | `TOOL_INPUT_SCHEMAS`（49 个 MCP 暴露工具输入 Schema 真源，受 `check:caps` 强校验） |
| `src/capabilities.ts` | `CapabilityRegistry`：静态绑定与伴生动态 `<pkg>_*` 工具注册表 |
| `src/policy.ts` & `src/grants.ts` | `GrantService`：七档策略评估、四层预设、`tldts` PSL 公用托管域、实体锁（I21）与授权管理 |
| `src/approval-engine.ts` & `src/confirmations.ts` & `src/decisions.ts` | 唯一 SQLite 审批引擎（`approvals` 表严格 CAS 状态迁移、确认卡与决定内核统一落库与对账） |
| `src/audit-log.ts` & `src/audit-fields.ts` | 只追加 JSONL 哈希链两阶段审计（零主线程 `fsyncSync`、EOF 截断隔离、媒体轮转）与脱敏字段裁剪 |
| `src/write-gate.ts` | `session.webRequest` 写端点闸门规则匹配、路径规范化、一次性放行凭证与实体写锁 |
| `src/pairing.ts` | `PairingService`（`ginko_pat_*` 令牌签发、标准 `node:crypto` sha256/`timingSafeEqual` 校验与伴生凭据识别） |
| `src/json-schema.ts` & `src/cause.ts` | `ajv` 预编译 JSON Schema 强校验（未知关键字 fail-closed）与因果链路追踪 |

> 逐文件顶部摘要与 50 工具归属见 [docs/code-map.md](../../docs/code-map.md) §3 与 §6.4；设计契约见 [control-plane.md](../../docs/design/02-control/control-plane.md) 与 [mcp-protocol.md](../../docs/design/02-control/mcp-protocol.md)。

## 3. 核心调用链

```text
Caller (human / MCP client / companion)
  └─▶ ControlGate.invoke()
        ├─ 1. CapabilityRegistry 校验定义与入参 (json-schema.ts)
        ├─ 2. GrantService / Policy 评估档位、作用域与 I21 锁
        ├─ 3. 越界非 read ──▶ ConfirmationService 挂起确认卡 (CAS 单次消费)
        └─ 4. AuditLog 写 intent ──▶ 执行 handler ──▶ AuditLog 写 result
```

## 4. 高频改动落点

- **新增或改名 MCP 工具**：同时改 `src/capability-catalog.ts`、`src/tool-schemas.ts`、`apps/desktop/src/main/plugins/mount.ts` 与 `docs/design/02-control/mcp-protocol.md` §3.1，跑 `pnpm run check:caps`。
- **调整 Grant 预设或确认卡语义**：改 `src/policy.ts`、`src/grants.ts`、`src/confirmations.ts`。
- **调整审计字段或脱敏**：改 `src/audit-fields.ts`、`src/audit-log.ts`。

## 5. 定向调试与单测命令（在 `ginko/` 根目录执行）

```sh
pnpm --filter @ginko/control-plane test     # 跑全部 control-plane 单测
pnpm --filter @ginko/control-plane typecheck
pnpm run check:caps                         # 校验 168 能力 / 50 工具 / mount / 文档四处一致
```
