/**
 * `@ginko/desktop-contracts` 入口：协议、快照、探针契约与共享纯数据/纯常量的唯一出口。
 *
 * 纪律（`docs/decisions/0033`）：本包**零 `node:` / `electron` / `vue` 与第三方运行时依赖**，
 * 只允许纯 TypeScript 类型与纯函数；shell / probe / mcp 薄桥都能安全引用。
 */
export * from './geometry'
export * from './protocol'
export * from './surface'
export * from './probe-protocol'
export * from './theme'
export * from './window-chrome'
export * from './packages'
export * from './platform-package'
export * from './platform-declarations'
export * from './tool-derivation'
export * from './events'
export * from './capability-spec'
export * from './window'
export * from './ui-scale'
export * from './permissions'
export * from './search-engines'
export * from './system-integration'
export * from './decision'
export * from './diagnostics'
export * from './projection'
export * from './outbound'
export * from './shell-ui'
export * from './view-allowlist'
export * from './companion-rpa'
export * from './plugin-bridge'
export * from './skills'
