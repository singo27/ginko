/**
 * 诊断包导出：最近 N 分钟脱敏日志 + 元信息，store-only ZIP。
 *
 * 不含书签、历史、页面内容与登录态；`meta.settings` 由调用方传入**已脱敏**的快照。
 */
import type { LogRecord } from '@ginko/desktop-contracts'
import { redactDiagnosticValue } from './redact'
import { buildZip } from './zip'

export type DiagnosticPackageMeta = {
  version: string
  platform: NodeJS.Platform
  arch: string
  gitSha?: string
  generatedAt: number
  settings: Record<string, unknown>
  windowMinutes: number
}

export type DiagnosticPackageSource = {
  recent(minutes: number): LogRecord[]
}

export function buildDiagnosticPackage(source: DiagnosticPackageSource, meta: DiagnosticPackageMeta): Buffer {
  const records = source.recent(meta.windowMinutes)
  const jsonl = records.map((record) => JSON.stringify(record)).join('\n')
  const sanitizedMeta: DiagnosticPackageMeta = {
    ...meta,
    settings: (redactDiagnosticValue(meta.settings) ?? {}) as Record<string, unknown>,
  }
  const metaJson = JSON.stringify(sanitizedMeta, null, 2)
  return buildZip([
    { name: 'meta.json', data: Buffer.from(metaJson, 'utf8') },
    { name: 'logs.jsonl', data: Buffer.from(jsonl === '' ? '' : `${jsonl}\n`, 'utf8') },
  ])
}
