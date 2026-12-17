/**
 * 启动期墓碑物理清理适配器（两段式墓碑删除的**第二段**）。
 *
 * 权威出处：`docs/design/01-browser/session-model.md` §3.2、`docs/decisions/0028`
 * （历史依据：`docs/archive/README.md` 步骤 3）。
 *
 * 关键语义（缺一不可）：
 * 1. **时序铁律**：必须在 `app.whenReady()` 之后、**任何 `session.fromPath` 之前**执行。
 *    已存在挂载分区时抛 `STAGE_UNAVAILABLE`（`hasAnyPartitionMounted` 由 main 注入断言）。
 * 2. **只读墓碑行**：全程不创建任何 `Session` 对象，只按 `session_tombstones.storage_path` 删目录。
 * 3. **删除前先校验**：`checkSessionStoragePath()` 不通过就绝不调用 `fs.rmSync`
 *    （`{ force: true }` 对拼错路径会静默成功，造成验收假绿）。
 * 4. **删除后双检**：`rmSync` 返回成功不算数，必须再次 `existsSync` 确认目录消失才回填
 *    `purged_at`；仍存在则保留 `purged_at = NULL`，重启重试。
 * 5. **占用不标记**：`EBUSY` / `EPERM` 等任何 rm 异常都保留 `purged_at = NULL`，下次启动重试。
 */
import { dirname, join, resolve, sep } from 'node:path'
import { checkSessionStoragePath, GinkoError } from '@ginko/browser-core'
import type { BrowserStore, Clock } from '@ginko/browser-core'

/** 墓碑端口最小面：只读取待清理行 + 标记已 purge。 */
export type TombstoneStoreLike = Pick<BrowserStore, 'listPendingTombstones' | 'markTombstonePurged'>

/**
 * 文件系统最小面（注入实现便于测试 EBUSY 与「rm 静默成功但目录仍在」的假绿场景）。
 * 生产直接用 `node:fs` 的同名方法；提供 `lstatSync` / `realpathSync` 时额外启用符号链接越界与悬空软链校验（BR-TP1）。
 */
export type TombstonePurgeFsLike = {
  existsSync(path: string): boolean
  rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void
  lstatSync?: (path: string) => { isSymbolicLink(): boolean }
  realpathSync?: (path: string) => string
}

/** 墓碑清理审计事件（事件名是验收契约的一部分；由 main 侧审计层持久化）。 */
export type TombstonePurgeAuditEvent = {
  type: string
  sessionId?: string
  [key: string]: unknown
}

/** `purgePendingTombstones()` 入参。 */
export type PurgePendingTombstonesOptions = {
  store: TombstoneStoreLike
  clock: Clock
  /** `<sessionData>` 根目录；校验路径必须严格位于其 `Partitions/session/` 下。 */
  sessionDataDir: string
  fs: TombstonePurgeFsLike
  /**
   * 时序断言：为 true 说明本进程已创建过分区，物理删除已不安全（§3.2）。
   * main 接线传 `() => partitionHost.mountedSessionIds().length > 0`。
   */
  hasAnyPartitionMounted?: () => boolean
  onWarning?: (message: string, details?: Record<string, unknown>) => void
  onAudit?: (event: TombstonePurgeAuditEvent) => void
}

/** 单条墓碑的处理结论。 */
export type TombstonePurgeSummary = {
  /** 目录确认已消失并回填 purged_at 的 sessionId（按 deletedAt 升序）。 */
  purged: string[]
  /** 目录本来就不存在（外部已清理），直接回填 purged_at 的 sessionId。 */
  alreadyMissing: string[]
  /** 路径未通过 0028 校验：未删除、未标记（保留 NULL 待人工处理）。 */
  skipped: { sessionId: string; reason: string }[]
  /** 删除或双检失败：未标记（保留 NULL 下次启动重试）。 */
  failed: { sessionId: string; reason: string }[]
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 取 Node 文件系统错误的 `code`（EBUSY / EPERM / EACCES 等）；没有则返回 null。 */
function errorCodeOf(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && code !== '' ? code : null
}

/** 优先用 `lstatSync` 探测条目（可发现悬空符号链接），降级才回退 `existsSync`。 */
function entryExists(fs: TombstonePurgeFsLike, targetPath: string): boolean {
  if (typeof fs.lstatSync === 'function') {
    try {
      fs.lstatSync(targetPath)
      return true
    } catch (error) {
      const code = errorCodeOf(error)
      if (code === 'ENOENT' || code === 'ENOTDIR') return false
      return true
    }
  }
  return fs.existsSync(targetPath)
}

/** 校验 `storagePath` 的父目录 `Partitions/session` 经 `realpathSync` 后仍严格落在 `sessionDataDir` 内（BR-TP1）。 */
function checkParentRealpathContainment(
  fs: TombstonePurgeFsLike,
  storagePath: string,
  sessionDataDir: string,
): string | null {
  if (typeof fs.realpathSync !== 'function') return null
  const parentDir = dirname(storagePath)
  try {
    const realBase = resolve(fs.realpathSync(sessionDataDir))
    const realParent = resolve(fs.realpathSync(parentDir))
    const expectedParent = resolve(join(realBase, 'Partitions', 'session'))
    if (realParent !== expectedParent && !realParent.startsWith(`${expectedParent}${sep}`)) {
      return `父目录符号链接越界：${realParent} 不在 ${expectedParent} 内`
    }
    return null
  } catch (error) {
    const code = errorCodeOf(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    return `校验父目录 realpath 失败：${errorMessageOf(error)}`
  }
}

/**
 * 启动期物理清理全部 `purged_at IS NULL` 的墓碑。
 *
 * 调用约定：本函数自身不校验平台生命周期，main 必须保证它在任何 `session.fromPath` 之前被
 * `await`；传入 `hasAnyPartitionMounted` 时再叠加运行时断言（双保险）。
 */
export async function purgePendingTombstones(options: PurgePendingTombstonesOptions): Promise<TombstonePurgeSummary> {
  const warn = options.onWarning ?? (() => {})
  const audit = options.onAudit ?? (() => {})

  // 0) 时序断言：任何分区已挂载时绝不做物理删除（Electron Session 进程内不可析构，§3.2）。
  if (options.hasAnyPartitionMounted?.() === true) {
    throw new GinkoError('STAGE_UNAVAILABLE', '墓碑清理必须在任何 session.fromPath 之前执行', {
      reason: 'partition_already_mounted',
    })
  }

  const summary: TombstonePurgeSummary = {
    purged: [],
    alreadyMissing: [],
    skipped: [],
    failed: [],
  }

  // store 已按 deletedAt 升序返回；清理顺序即删除发生顺序（不重排）。
  const tombstones = options.store.listPendingTombstones()

  for (const tombstone of tombstones) {
    const sessionId = tombstone.sessionId
    const storagePath = tombstone.storagePath

    // 1) 删除前先校验「目录曾经存在」的证据（绝对路径 + 位于 Partitions/session/ 下 + 末段 = id）。
    const pathCheck = checkSessionStoragePath(storagePath, sessionId, options.sessionDataDir)
    if (!pathCheck.valid) {
      const reason = pathCheck.reason ?? 'storage_path 未通过校验'
      summary.skipped.push({ sessionId, reason })
      warn('墓碑 storage_path 未通过校验，不删除并保留 purged_at=NULL', {
        sessionId,
        storagePath,
        reason,
      })
      safeAudit(audit, warn, {
        type: 'tombstone_path_invalid',
        sessionId,
        storagePath,
        reason,
      })
      continue
    }

    // 1.5) BR-TP1：若提供 realpathSync，校验父目录 Partitions/session 未经符号链接跳出 sessionDataDir。
    const realpathViolation = checkParentRealpathContainment(options.fs, storagePath, options.sessionDataDir)
    if (realpathViolation !== null) {
      summary.skipped.push({ sessionId, reason: realpathViolation })
      warn('墓碑父目录符号链接越界，拒绝删除并保留 purged_at=NULL', {
        sessionId,
        storagePath,
        reason: realpathViolation,
      })
      safeAudit(audit, warn, {
        type: 'tombstone_path_invalid',
        sessionId,
        storagePath,
        reason: realpathViolation,
      })
      continue
    }

    // 2) 目录/符号链接均不存在：外部清理过，直接标记完成（仍需审计留痕）。
    if (!entryExists(options.fs, storagePath)) {
      options.store.markTombstonePurged(sessionId, options.clock.now())
      summary.alreadyMissing.push(sessionId)
      safeAudit(audit, warn, {
        type: 'tombstone_already_missing',
        sessionId,
        storagePath,
      })
      continue
    }

    // 3) 物理删除；EBUSY / EPERM / 任意 rm 异常都保留 NULL（下次启动重试），绝不假绿。
    try {
      options.fs.rmSync(storagePath, { recursive: true, force: true })
    } catch (error) {
      const code = errorCodeOf(error)
      const message = errorMessageOf(error)
      const reason = code === null ? message : message === '' ? code : `${code}: ${message}`
      summary.failed.push({ sessionId, reason })
      warn('墓碑目录物理删除失败，保留 purged_at=NULL 下次启动重试', {
        sessionId,
        storagePath,
        reason,
      })
      safeAudit(audit, warn, {
        type: 'tombstone_purge_failed',
        sessionId,
        storagePath,
        reason,
      })
      continue
    }

    // 4) 双检：rmSync 返回成功不算数，必须经 lstat/exists 确认条目真的消失（含悬空软链与假绿防护）。
    if (entryExists(options.fs, storagePath)) {
      const reason = 'rmSync 返回成功但双检仍存在（拒绝假绿，不标记 purged_at）'
      summary.failed.push({ sessionId, reason })
      warn('墓碑目录删除后双检仍存在，保留 purged_at=NULL 下次启动重试', {
        sessionId,
        storagePath,
      })
      safeAudit(audit, warn, {
        type: 'tombstone_purge_incomplete',
        sessionId,
        storagePath,
      })
      continue
    }

    // 5) 确认消失后才回填 purged_at（墓碑行永久保留，杜绝 sessionId / partitionKey 复用）。
    options.store.markTombstonePurged(sessionId, options.clock.now())
    summary.purged.push(sessionId)
    safeAudit(audit, warn, {
      type: 'tombstone_purged',
      sessionId,
      storagePath,
    })
  }

  return summary
}

/**
 * 审计出口 best-effort：审计写入失败不得改变「目录是否删除 / 是否标记」的物理结论，
 * 但必须告警，避免静默丢失验收证据。
 */
function safeAudit(
  audit: (event: TombstonePurgeAuditEvent) => void,
  warn: (message: string, details?: Record<string, unknown>) => void,
  event: TombstonePurgeAuditEvent,
): void {
  try {
    audit(event)
  } catch (error) {
    try {
      warn('墓碑清理审计事件写入失败', { type: event.type, cause: errorMessageOf(error) })
    } catch {
      // 告警出口自身异常时静默，保证清理主流程不受影响。
    }
  }
}
