/**
 * 平台包加载错误（M2 D1 / P1）。
 *
 * 单独成文件是为了让 `loader.ts`、`content.ts` 与 `content-validation.ts` 共用同一错误类，
 * 同时避免 `loader ↔ content` 的循环 import。`loader.ts` 继续原样 re-export，公共 API 不变。
 */
import type { GraphIssue } from '@ginko/desktop-contracts'

/**
 * 包加载失败的稳定错误码闭集（不引入 `GinkoError`，loader 不依赖控制面）。
 *
 * - `UNSAFE_PATH`：安全树校验失败（符号链接 / 非普通文件）；
 * - `IO_ERROR`：不是「文件不存在」的读错误（EACCES / EISDIR / 兜底非包错误）。
 */
export type PackageLoadErrorCode =
  | 'MISSING_MANIFEST'
  | 'INVALID_YAML'
  | 'INVALID_MANIFEST'
  | 'INVALID_CONTENT'
  | 'HASH_MISMATCH'
  | 'UNSAFE_PATH'
  | 'IO_ERROR'

/** 包 loader 的可诊断错误；`issues` 只在清单校验失败时携带。 */
export class PackageLoadError extends Error {
  readonly code: PackageLoadErrorCode
  readonly issues?: readonly GraphIssue[]

  constructor(
    code: PackageLoadErrorCode,
    message: string,
    options: { issues?: readonly GraphIssue[]; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'PackageLoadError'
    this.code = code
    if (options.issues !== undefined) this.issues = options.issues
  }
}
