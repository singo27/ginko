/**
 * `@ginko/browser-core` 入口：浏览器纯 TypeScript 领域层（会话、标签、租约、双锁、存储端口、迁移解析）。
 *
 * 纪律（`docs/decisions/0033`）：**严禁 `import 'electron'`**；Electron API 全部封装在
 * `apps/desktop/src/adapters/`；只允许 `node:*` 内置与 `@ginko/desktop-contracts`。
 */
export * from './errors'
export * from './favicon'
export * from './ids'
export * from './limits'
export * from './time'
export * from './url'
export * from './clipboard'
export * from './download-policy'
export * from './session/types'
export * from './session/user-agent'
export * from './session/locks'
export * from './session/session-registry'
export * from './session/storage-path'
export * from './tab/types'
export * from './tab/lease-manager'
export * from './tab/tab-registry'
export * from './store/types'
export * from './store/bookmark-tree'
export * from './store/schema'
export * from './store/memory-store'
export * from './migration/bookmarks'
export * from './migration/history'
export * from './migration/passwords'
