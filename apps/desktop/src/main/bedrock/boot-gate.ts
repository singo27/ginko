/**
 * I1 / I7 单向启动门：`app.whenReady()` 之后、任何 `session.fromPath` 之前串行完成。
 *
 * 权威出处：`docs/design/architecture.md` §1、`docs/design/host-composition.md` §2 / §7。
 */
import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { GinkoError, systemClock, type Clock } from '@ginko/browser-core'
import type { LogSink } from '@ginko/desktop-contracts'
import { SessionPartitionHost, type SessionFactoryLike } from '../../adapters/partition'
import { SqliteBrowserStore } from '../../adapters/sqlite-store'
import { purgePendingTombstones } from '../../adapters/tombstone-purge'
import { DiagnosticLogger, logRecord, toErrorSummary } from '../diagnostics'
import { createDiagnosticService, type DiagnosticService } from '../diagnostics/service'
import { readHideClientUserAgent } from './tab-summary'
import type { CoreBootFlags, PermissionPort } from './types'

export type { PermissionPort }

export type BootBedrockOptions = {
  userDataDir: string
  sessionDataDir: string
  clock?: Clock
  sessionFactory: SessionFactoryLike
  logger?: DiagnosticLogger
  onAudit?: (event: { type: string; [key: string]: unknown }) => void
  onWarning?: (message: string, details?: Record<string, unknown>) => void
  isolateDownloads?: boolean
}

export type BootBedrockResult = {
  store: SqliteBrowserStore
  partitions: SessionPartitionHost
  logger: DiagnosticLogger
  diagnostics: DiagnosticService
  clock: Clock
  userDataDir: string
  sessionDataDir: string
  bootFlags: CoreBootFlags
  permissionPort: PermissionPort
}

function defaultAudit(event: { type: string; [key: string]: unknown }): void {
  try {
    console.error('[audit]', JSON.stringify(event))
  } catch {
    // 审计失败绝不阻塞启动
  }
}

function writeWarning(logger: LogSink | undefined, message: string, details?: Record<string, unknown>): void {
  try {
    logger?.write(
      logRecord({
        level: 'warn',
        subsystem: 'app.boot',
        event: 'app.warning',
        msg: message,
        ...(details !== undefined ? { data: details } : {}),
      }),
    )
  } catch {
    // 日志失败绝不反向影响业务
  }
  console.error('[warn]', message, details ?? {})
}

const SAFE_DIAGNOSTIC_SETTING_KEYS = [
  'preferences',
  'closeBehavior',
  'startedPackages',
  'lastRunClean',
  'mcp.httpPort',
] as const

function snapshotRedactedDiagnosticSettings(store: SqliteBrowserStore | null): Record<string, unknown> {
  if (store === null) return {}
  const out: Record<string, unknown> = {}
  for (const key of SAFE_DIAGNOSTIC_SETTING_KEYS) {
    try {
      const value = store.getSetting(key)
      if (value !== undefined) out[key] = value
    } catch {
      // 单项读取失败跳过
    }
  }
  try {
    out.sessionCount = store.listSessions().length
  } catch {
    // 忽略统计异常
  }
  return out
}

/**
 * 串行启动门：日志 → `browser.db` → 确认卡 / 下载对账 → 构造分区宿主（0 挂载）→ 墓碑清理。
 * 调用方必须已 `await app.whenReady()`。
 */
export async function bootBedrock(options: BootBedrockOptions): Promise<BootBedrockResult> {
  const clock = options.clock ?? systemClock
  const { userDataDir, sessionDataDir } = options
  const logger = options.logger ?? new DiagnosticLogger({ dir: join(userDataDir, 'logs') })
  const onAudit = options.onAudit ?? defaultAudit
  const onWarning = options.onWarning ?? ((message, details) => writeWarning(logger, message, details))
  let storeRef: SqliteBrowserStore | null = null
  const diagnostics = createDiagnosticService(logger, {
    ...(process.env.GINKO_GIT_SHA !== undefined ? { gitSha: process.env.GINKO_GIT_SHA } : {}),
    settings: () => snapshotRedactedDiagnosticSettings(storeRef),
  })

  if (options.isolateDownloads === true) {
    mkdirSync(join(userDataDir, 'downloads'), { recursive: true })
  }

  let bookmarksTreeUpgraded = false
  const storeStartedAt = Date.now()
  const store = new SqliteBrowserStore({
    dbPath: join(userDataDir, 'browser.db'),
    onSlowQuery: (info) => {
      logger.write(
        logRecord({
          level: 'warn',
          subsystem: 'store.sqlite',
          event: 'slow-query',
          msg: 'SQLite 慢查询',
          durationMs: info.durationMs,
          data: { sql: info.sql },
        }),
      )
    },
    onMigration: (info) => {
      if (info.memorySkip === true) {
        logger.write(
          logRecord({
            level: 'info',
            subsystem: 'store.sqlite',
            event: 'migration.memory-skip',
            msg: '内存库破坏性迁移跳过备份',
            data: { from: info.from, to: info.to },
          }),
        )
        return
      }
      if (info.from > 0 && info.from < 2 && info.to >= 2) bookmarksTreeUpgraded = true
      logger.write(
        logRecord({
          level: 'info',
          subsystem: 'store.sqlite',
          event: 'migration.applied',
          msg: 'schema 迁移完成',
          data: { from: info.from, to: info.to },
        }),
      )
    },
  })
  storeRef = store
  logger.write(
    logRecord({
      level: 'info',
      subsystem: 'store.sqlite',
      event: 'schema.ready',
      msg: 'browser.db 就绪',
      durationMs: Date.now() - storeStartedAt,
    }),
  )

  const permissionPort: PermissionPort = {
    check: () => false,
    request: async () => false,
  }
  const partitions = new SessionPartitionHost({
    sessionDataDir,
    factory: options.sessionFactory,
    isPermissionAllowed: (args) => permissionPort.check(args),
    requestPermission: (args) => permissionPort.request(args),
    shouldHideClientUserAgent: () => {
      try {
        return readHideClientUserAgent(store.getSetting('preferences'))
      } catch {
        return false
      }
    },
    onAudit,
    onWarning,
  })

  try {
    const recovered = store.expireConsumingConfirmations(clock.now())
    if (recovered > 0) {
      logger.write(
        logRecord({
          level: 'warn',
          subsystem: 'control.gate',
          event: 'confirmations.consuming-recovered',
          msg: `恢复 ${recovered} 张因进程中断卡在 consuming 的确认卡`,
          data: { count: recovered },
        }),
      )
    }
  } catch (error) {
    onWarning('启动恢复 consuming 确认卡失败', { cause: toErrorSummary(error).message })
  }

  try {
    const reconciled = store.interruptStaleDownloads(clock.now())
    if (reconciled > 0) {
      logger.write(
        logRecord({
          level: 'warn',
          subsystem: 'store.sqlite',
          event: 'downloads.reconciled',
          msg: `上次进程遗留 ${reconciled} 条下载已标记为中断`,
          data: { count: reconciled },
        }),
      )
    }
  } catch (error) {
    onWarning('启动下载对账失败', { cause: toErrorSummary(error).message })
  }

  if (partitions.mountedSessionIds().length !== 0) {
    throw new GinkoError('STAGE_UNAVAILABLE', '墓碑清理前分区宿主必须为零挂载（I1 / I7）')
  }

  await purgePendingTombstones({
    store,
    clock,
    sessionDataDir,
    fs: {
      existsSync: (path) => existsSync(path),
      rmSync: (path, options) => rmSync(path, options),
      lstatSync: (path) => lstatSync(path),
      realpathSync: (path) => realpathSync(path),
    },
    hasAnyPartitionMounted: () => partitions.mountedSessionIds().length > 0,
    onWarning,
    onAudit,
  })

  const lastRunClean = store.getSetting('lastRunClean') !== false
  store.setSetting('lastRunClean', false, clock.now())

  return {
    store,
    partitions,
    logger,
    diagnostics,
    clock,
    userDataDir,
    sessionDataDir,
    bootFlags: { lastRunClean, bookmarksTreeUpgraded },
    permissionPort,
  }
}
