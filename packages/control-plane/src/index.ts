/**
 * `@ginko/control-plane` 入口：纯 TypeScript 控制面（能力注册表、Grant 策略、配对、统一审批引擎、审计、写端点闸门）。
 *
 * 纪律（`docs/decisions/0033`）：**严禁 `import 'electron'` 与 `vue`**；只允许 `node:*` 内置、
 * `@ginko/desktop-contracts` 与 `@ginko/browser-core`。
 */
export * from './approval-engine'
export * from './audit-fields'
export * from './audit-log'
export * from './capabilities'
export * from './capability-catalog'
export * from './cause'
export * from './confirmations'
export * from './control-gate'
export * from './decisions'
export * from './grants'
export * from './json-schema'
export * from './pairing'
export * from './policy'
export * from './tool-schemas'
export * from './write-gate'
