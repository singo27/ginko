/**
 * `browser.db` SQLite 行读取、类型收窄、JSON 编解码与约束错误映射工具。
 *
 * `browser.db` 是外部持久化事实，读库必须显式校验列类型；
 * 主键 / UNIQUE / CHECK / FK / NOT NULL 约束冲突统一收敛为 `GinkoError('INVALID_INPUT')`。
 */
import { GinkoError } from '@ginko/browser-core'

/** `node:sqlite` 返回的行（`Record<string, SQLOutputValue>` 的窄化视图，避免 any）。 */
export type SqlRow = Record<string, unknown>

/** 允许绑定到 SQLite 的标量参数（JSON 列一律先序列化成 string）。 */
export type BindValue = null | number | bigint | string

export type WriteResult = { changes: number; lastInsertRowid: number }

/** SQLite 主结果码：`SQLITE_CONSTRAINT`（主键 / UNIQUE / CHECK / FK / NOT NULL 的公共高位）。 */
const SQLITE_CONSTRAINT = 19

export function storageUnavailable(message: string, details?: Record<string, unknown>): GinkoError {
  return new GinkoError('STAGE_UNAVAILABLE', message, details)
}

export function readColumn(row: SqlRow, column: string): unknown {
  const value = row[column]
  if (value === undefined) throw storageUnavailable(`browser.db 行缺少列：${column}`)
  return value
}

export function readString(row: SqlRow, column: string): string {
  const value = readColumn(row, column)
  if (typeof value !== 'string') {
    throw storageUnavailable(`browser.db 列 ${column} 不是字符串：${String(value)}`)
  }
  return value
}

export function readNullableString(row: SqlRow, column: string): string | null {
  const value = readColumn(row, column)
  if (value === null) return null
  if (typeof value !== 'string') {
    throw storageUnavailable(`browser.db 列 ${column} 不是字符串或 NULL：${String(value)}`)
  }
  return value
}

export function readNumber(row: SqlRow, column: string): number {
  const value = readColumn(row, column)
  if (typeof value === 'number') return value
  if (typeof value === 'bigint') return Number(value)
  throw storageUnavailable(`browser.db 列 ${column} 不是整数：${String(value)}`)
}

export function readNullableNumber(row: SqlRow, column: string): number | null {
  const value = readColumn(row, column)
  if (value === null) return null
  if (typeof value === 'number') return value
  if (typeof value === 'bigint') return Number(value)
  throw storageUnavailable(`browser.db 列 ${column} 不是整数或 NULL：${String(value)}`)
}

export function readBooleanInt(row: SqlRow, column: string): boolean {
  const value = readNumber(row, column)
  if (value !== 0 && value !== 1) {
    throw storageUnavailable(`browser.db 列 ${column} 不是 0/1 布尔值：${String(value)}`)
  }
  return value === 1
}

export function readNullableBooleanInt(row: SqlRow, column: string): boolean | undefined {
  const value = readNullableNumber(row, column)
  if (value === null) return undefined
  if (value !== 0 && value !== 1) {
    throw storageUnavailable(`browser.db 列 ${column} 不是 0/1/NULL 布尔值：${String(value)}`)
  }
  return value === 1
}

export function parseStoredJson(raw: string, field: string): unknown {
  try {
    return JSON.parse(raw) as unknown
  } catch (error) {
    throw new GinkoError('STAGE_UNAVAILABLE', `browser.db 字段 ${field} 不是合法 JSON`, {
      cause: error instanceof Error ? error.message : String(error),
    })
  }
}

export function readJson(row: SqlRow, column: string, field: string): unknown {
  return parseStoredJson(readString(row, column), field)
}

/** 领域值 → JSON 列；`undefined` 与非 JSON 值一律拒绝（不静默丢字段）。 */
export function toJsonValue(value: unknown, label: string): string {
  if (value === undefined) {
    throw new GinkoError('INVALID_INPUT', `${label} 不得为 undefined（用 null 表达空值）`)
  }
  try {
    const raw = JSON.stringify(value)
    if (raw === undefined) {
      throw new GinkoError('INVALID_INPUT', `${label} 必须可 JSON 序列化`)
    }
    return raw
  } catch (error) {
    if (error instanceof GinkoError) throw error
    throw new GinkoError('INVALID_INPUT', `${label} 必须可 JSON 序列化`, {
      cause: error instanceof Error ? error.message : String(error),
    })
  }
}

export function isConstraintViolation(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const errcode = (error as { errcode?: unknown }).errcode
  if (typeof errcode === 'number' && (errcode & 0xff) === SQLITE_CONSTRAINT) return true
  return /constraint failed/i.test(error.message)
}

/** 约束冲突收敛为 `INVALID_INPUT`；其他异常原样抛出（不吞错、不误报）。 */
export function rethrowWriteError(error: unknown, context: string): never {
  if (isConstraintViolation(error)) {
    throw new GinkoError('INVALID_INPUT', `${context}：${error instanceof Error ? error.message : String(error)}`)
  }
  throw error
}
