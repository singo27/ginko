/**
 * 诊断服务端口：把 `DiagnosticLogger` 的查询 / 导出能力包成 main 内部接口，
 * 由 capabilities 的 `human-only` 能力调用；不暴露给渲染器的全量日志。
 */
import { app } from 'electron'
import type { DiagnosticQueryInput, DiagnosticQueryResult } from '@ginko/desktop-contracts'
import { buildDiagnosticPackage, type DiagnosticPackageMeta } from './export'
import type { DiagnosticLogger } from './logger'

export type DiagnosticService = {
  query(input: DiagnosticQueryInput): DiagnosticQueryResult
  queryAsync(input: DiagnosticQueryInput): Promise<DiagnosticQueryResult>
  exportPackage(): Buffer
}

export type DiagnosticServiceOptions = {
  /** 版本 / 平台等元信息（导出包用）。 */
  version?: string
  gitSha?: string
  /** 已脱敏的设置快照（只允许非敏感偏好）。 */
  settings?: () => Record<string, unknown>
  /** 导出最近多少分钟（默认 30）。 */
  windowMinutes?: number
}

export function createDiagnosticService(
  logger: DiagnosticLogger,
  options: DiagnosticServiceOptions = {},
): DiagnosticService {
  return {
    query: (input) => logger.query(input),
    queryAsync: (input) => logger.queryAsync(input),
    exportPackage: () => {
      const meta: DiagnosticPackageMeta = {
        version: options.version ?? app.getVersion(),
        platform: process.platform,
        arch: process.arch,
        ...(options.gitSha !== undefined ? { gitSha: options.gitSha } : {}),
        generatedAt: Date.now(),
        settings: options.settings?.() ?? {},
        windowMinutes: options.windowMinutes ?? 30,
      }
      return buildDiagnosticPackage(logger, meta)
    },
  }
}
