# `@ginko/browser-core`（浏览器纯领域层）

## 1. 职责与依赖红线

承载与 Electron 解耦的浏览器核心领域模型：身份会话、标签与借出租约、会话/实体双锁、存储端口与 `browser.db` SQLite Schema、运行时常量与 Chrome 迁移解析。

- **允许依赖**：`@ginko/desktop-contracts`、Node 标准库（纯逻辑/解析）。
- **depcruise 硬红线**：**严禁**依赖 `electron`、`vue`、`pinia`、`@ginko/control-plane`、`@ginko/cordis` 或 `apps/`。

## 2. 目录与关键入口

| 路径 | 职责与主导出 |
| --- | --- |
| `src/index.ts` | 包统一出口 |
| `src/limits.ts` | 运行时并发、超时、收回与策略默认常量唯一真源 |
| `src/session/` | `session-registry.ts`（会话表）、`locks.ts`（会话/实体并发锁）、`storage-path.ts`（`Partitions/session/<id>` 路径规范）、`types.ts`、`user-agent.ts` |
| `src/tab/` | `tab-registry.ts`（三类标签状态机）、`lease-manager.ts`（借出租约与两段收回状态机）、`types.ts` |
| `src/store/` | `schema.ts`（`browser.db` DDL 真源）、`types.ts`（`BrowserStore` 端口）、`memory-store.ts`（单测内存实现）、`bookmark-tree.ts` |
| `src/migration/` | `bookmarks.ts`、`history.ts`、`passwords.ts`（Chrome 数据导入解析） |
| `src/{url,clipboard,download-policy,favicon,errors,ids,time}.ts` | URL 协议校验、跨会话剪贴板来源 LRU、下载策略、图标与错误码工具 |

> 逐文件顶部摘要见 [docs/code-map.md](../../docs/code-map.md) §6.3；设计契约见 [session-model.md](../../docs/design/01-browser/session-model.md) 与 [tab-model.md](../../docs/design/01-browser/tab-model.md)。

## 3. 核心数据流

```text
apps/desktop (main/plugins & bedrock)
  ├─▶ SessionRegistry / TabRegistry / LeaseManager / SessionLockTable (纯内存状态与规则)
  └─▶ BrowserStore 端口 ◀── apps/desktop/src/adapters/sqlite-store (node:sqlite 落盘)
```

## 4. 高频改动落点

- **调整超时/并发/剪贴板 TTL 常量**：改 `src/limits.ts` 并同步 `docs/design/01-browser/session-model.md` §5.2 或 `control-plane.md` §9。
- **改 `browser.db` 表结构**：改 `src/store/schema.ts` + `src/store/types.ts` + `src/store/memory-store.ts`，并同步 `apps/desktop/src/adapters/sqlite-store/migrations.ts`。
- **改借出租约或收回状态机**：改 `src/tab/lease-manager.ts` + `src/tab/types.ts`，对应测试在 `tests/`。

## 5. 定向调试与单测命令（在 `ginko/` 根目录执行）

```sh
pnpm --filter @ginko/browser-core test                                # 跑全部 browser-core 单测
pnpm --filter @ginko/browser-core exec vitest run tests/<file>.test.ts # 按文件名定向跑单测
pnpm --filter @ginko/browser-core typecheck                           # 仅跑本包类型检查
```
