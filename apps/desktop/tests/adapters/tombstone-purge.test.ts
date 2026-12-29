/**
 * 启动期墓碑物理清理契约测试（M1a，两段式墓碑删除第二段）：
 * 合法墓碑删除成功并 mark / 目录已不存在直接 mark / 非法路径 skipped 且不 rm /
 * EBUSY 失败保留 purged_at=NULL / **rmSync 静默成功但目录仍在 → failed 且不 mark（假绿防护）** /
 * 已挂载分区时抛 STAGE_UNAVAILABLE / 审计事件齐全且按 deletedAt 顺序处理。
 *
 * 运行：`node node_modules/vitest/vitest.mjs run tests/adapters/tombstone-purge.test.ts`
 */
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  purgePendingTombstones,
  type TombstonePurgeAuditEvent,
  type TombstonePurgeFsLike,
  type TombstonePurgeSummary,
} from '../../src/adapters/tombstone-purge'
import { GinkoError } from '@ginko/browser-core'
import { partitionKeyForSession } from '@ginko/browser-core'
import type { SessionTombstone } from '@ginko/browser-core'
import { MemoryBrowserStore } from '@ginko/browser-core'
import { ManualClock } from '@ginko/browser-core'

const SESSION_DATA_DIR = resolve('/var/ginko-fixture/Ginko')

const SESSION_A = 'ses_01jz5r2k7m8n9p0q1r2s3t4v5a'
const SESSION_B = 'ses_01jz5r2k7m8n9p0q1r2s3t4v5b'
const SESSION_C = 'ses_01jz5r2k7m8n9p0q1r2s3t4v5c'
const SESSION_D = 'ses_01jz5r2k7m8n9p0q1r2s3t4v5d'
const SESSION_E = 'ses_01jz5r2k7m8n9p0q1r2s3t4v5e'
const SESSION_F = 'ses_01jz5r2k7m8n9p0q1r2s3t4v5f'

const storagePathFor = (sessionId: string): string => join(SESSION_DATA_DIR, 'Partitions', 'session', sessionId)

type WarningRecord = { message: string; details?: Record<string, unknown> }

type RmCall = {
  path: string
  options?: { recursive?: boolean; force?: boolean; maxRetries?: number; retryDelay?: number }
}

/** fake 文件系统：可预置目录是否存在、记录 rm 调用、并注入任意 rm 行为（EBUSY / 静默不删）。 */
class FakeFs implements TombstonePurgeFsLike {
  readonly existing = new Set<string>()
  readonly rmCalls: RmCall[] = []
  private readonly behavior: (path: string, fakeFs: FakeFs) => void

  constructor(behavior?: (path: string, fakeFs: FakeFs) => void) {
    this.behavior =
      behavior ??
      ((path, fakeFs) => {
        fakeFs.existing.delete(path)
      })
  }

  existsSync(path: string): boolean {
    return this.existing.has(path)
  }

  lstatSync(path: string): { isSymbolicLink(): boolean } {
    if (!this.existing.has(path)) {
      throw fsError('ENOENT', `no such file or directory: ${path}`)
    }
    return { isSymbolicLink: () => false }
  }

  realpathSync(path: string): string {
    return path
  }

  rmSync(
    path: string,
    options?: { recursive?: boolean; force?: boolean; maxRetries?: number; retryDelay?: number },
  ): void {
    this.rmCalls.push({ path, options })
    this.behavior(path, this)
  }
}

function makeTombstone(sessionId: string, overrides: Partial<SessionTombstone> = {}): SessionTombstone {
  return {
    sessionId,
    partitionKey: partitionKeyForSession(sessionId),
    storagePath: storagePathFor(sessionId),
    deletedAt: 1_000,
    purgedAt: null,
    ...overrides,
  }
}

function createStore(tombstones: readonly SessionTombstone[]): MemoryBrowserStore {
  const store = new MemoryBrowserStore()
  for (const tombstone of tombstones) store.insertTombstone(tombstone)
  return store
}

function createCollectors(): {
  warnings: WarningRecord[]
  audits: TombstonePurgeAuditEvent[]
  onWarning: (message: string, details?: Record<string, unknown>) => void
  onAudit: (event: TombstonePurgeAuditEvent) => void
} {
  const warnings: WarningRecord[] = []
  const audits: TombstonePurgeAuditEvent[] = []
  return {
    warnings,
    audits,
    onWarning: (message, details) => {
      warnings.push({ message, details })
    },
    onAudit: (event) => {
      audits.push(event)
    },
  }
}

async function expectStageUnavailable(promise: Promise<unknown>): Promise<GinkoError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(GinkoError)
    const ginkoError = error as GinkoError
    expect(ginkoError.code).toBe('STAGE_UNAVAILABLE')
    expect(ginkoError.details).toMatchObject({ reason: 'partition_already_mounted' })
    return ginkoError
  }
  throw new Error('预期抛出 STAGE_UNAVAILABLE（分区已挂载），但调用成功')
}

/** Node 文件系统错误形状（`code` 为 EBUSY / EPERM 等）。 */
function fsError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

describe('tombstone-purge：正常删除', () => {
  it('合法墓碑：rmSync(recursive, force) 后双检消失才回填 purged_at 并审计', async () => {
    const clock = new ManualClock(100_000)
    const store = createStore([makeTombstone(SESSION_A)])
    const fs = new FakeFs()
    fs.existing.add(storagePathFor(SESSION_A))
    const collectors = createCollectors()

    const summary = await purgePendingTombstones({
      store,
      clock,
      sessionDataDir: SESSION_DATA_DIR,
      fs,
      onWarning: collectors.onWarning,
      onAudit: collectors.onAudit,
    })

    const expected: TombstonePurgeSummary = {
      purged: [SESSION_A],
      alreadyMissing: [],
      skipped: [],
      failed: [],
    }
    expect(summary).toEqual(expected)
    expect(fs.rmCalls).toEqual([
      { path: storagePathFor(SESSION_A), options: { recursive: true, force: true, maxRetries: 5, retryDelay: 100 } },
    ])
    expect(store.getTombstone(SESSION_A)?.purgedAt).toBe(100_000)
    expect(collectors.audits).toEqual([
      { type: 'tombstone_purged', sessionId: SESSION_A, storagePath: storagePathFor(SESSION_A) },
    ])
    expect(collectors.warnings).toEqual([])
  })

  it('目录已不存在：直接回填 purged_at，不调用 rmSync，审计 tombstone_already_missing', async () => {
    const clock = new ManualClock(200_000)
    const store = createStore([makeTombstone(SESSION_A)])
    const fs = new FakeFs()
    const collectors = createCollectors()

    const summary = await purgePendingTombstones({
      store,
      clock,
      sessionDataDir: SESSION_DATA_DIR,
      fs,
      onWarning: collectors.onWarning,
      onAudit: collectors.onAudit,
    })

    expect(summary.alreadyMissing).toEqual([SESSION_A])
    expect(fs.rmCalls).toEqual([])
    expect(store.getTombstone(SESSION_A)?.purgedAt).toBe(200_000)
    expect(collectors.audits).toEqual([
      {
        type: 'tombstone_already_missing',
        sessionId: SESSION_A,
        storagePath: storagePathFor(SESSION_A),
      },
    ])
  })

  it('重复运行幂等：已 purge 的墓碑不再进入待清理列表', async () => {
    const clock = new ManualClock(300_000)
    const store = createStore([makeTombstone(SESSION_A)])
    const fs = new FakeFs()
    fs.existing.add(storagePathFor(SESSION_A))
    const collectors = createCollectors()
    const options = {
      store,
      clock,
      sessionDataDir: SESSION_DATA_DIR,
      fs,
      onWarning: collectors.onWarning,
      onAudit: collectors.onAudit,
    }

    await purgePendingTombstones(options)
    const second = await purgePendingTombstones(options)

    expect(second).toEqual({ purged: [], alreadyMissing: [], skipped: [], failed: [] })
    expect(fs.rmCalls).toHaveLength(1)
  })
})

describe('tombstone-purge:0028 路径校验（不合法绝不 rmSync）', () => {
  it('路径不在 Partitions/session/ 下或不在当前 sessionData 下 → skipped 且 purged_at 仍 NULL', async () => {
    const clock = new ManualClock(400_000)
    const wrongLayoutPath = join(SESSION_DATA_DIR, 'Partitions', 'other', SESSION_A)
    const outsideDataDirPath = resolve('/tmp', 'elsewhere', 'Partitions', 'session', SESSION_C)
    const store = createStore([
      makeTombstone(SESSION_A, { storagePath: wrongLayoutPath }),
      makeTombstone(SESSION_C, { storagePath: outsideDataDirPath, deletedAt: 2_000 }),
    ])
    const fs = new FakeFs()
    // 即使目录真实存在，也不得对被拒路径调用 rmSync
    fs.existing.add(wrongLayoutPath)
    fs.existing.add(outsideDataDirPath)
    const collectors = createCollectors()

    const summary = await purgePendingTombstones({
      store,
      clock,
      sessionDataDir: SESSION_DATA_DIR,
      fs,
      onWarning: collectors.onWarning,
      onAudit: collectors.onAudit,
    })

    expect(summary.skipped.map((item) => item.sessionId)).toEqual([SESSION_A, SESSION_C])
    expect(summary.skipped.every((item) => item.reason.length > 0)).toBe(true)
    expect(summary.purged).toEqual([])
    expect(summary.failed).toEqual([])
    expect(fs.rmCalls).toEqual([])
    expect(store.getTombstone(SESSION_A)?.purgedAt).toBeNull()
    expect(store.getTombstone(SESSION_C)?.purgedAt).toBeNull()
    expect(collectors.audits.map((event) => event.type)).toEqual(['tombstone_path_invalid', 'tombstone_path_invalid'])
    expect(collectors.audits.map((event) => event.sessionId)).toEqual([SESSION_A, SESSION_C])
    expect(collectors.warnings).toHaveLength(2)
  })
})

describe('tombstone-purge：失败保留重试（绝不假绿）', () => {
  it('rmSync 抛 EBUSY / EPERM → failed 且 purged_at 仍 NULL（下次启动重试）', async () => {
    for (const code of ['EBUSY', 'EPERM']) {
      const clock = new ManualClock(500_000)
      const store = createStore([makeTombstone(SESSION_A)])
      const fs = new FakeFs(() => {
        throw fsError(code, `${code.toLowerCase()} while purging`)
      })
      fs.existing.add(storagePathFor(SESSION_A))
      const collectors = createCollectors()

      const summary = await purgePendingTombstones({
        store,
        clock,
        sessionDataDir: SESSION_DATA_DIR,
        fs,
        onWarning: collectors.onWarning,
        onAudit: collectors.onAudit,
      })

      expect(summary.purged).toEqual([])
      expect(summary.failed).toHaveLength(1)
      expect(summary.failed[0]?.sessionId).toBe(SESSION_A)
      expect(summary.failed[0]?.reason).toContain(code)
      expect(store.getTombstone(SESSION_A)?.purgedAt).toBeNull()
      expect(collectors.audits).toEqual([
        expect.objectContaining({
          type: 'tombstone_purge_failed',
          sessionId: SESSION_A,
          reason: expect.stringContaining(code),
        }),
      ])
      expect(collectors.warnings).toHaveLength(1)
    }
  })

  it('rmSync 静默成功但目录仍存在 → failed 且不 mark（force:true 空删的假绿防护）', async () => {
    const clock = new ManualClock(600_000)
    const store = createStore([makeTombstone(SESSION_A)])
    // 模拟拼错路径 / 映射失败：rmSync 不抛错，但目录根本没被删掉
    const fs = new FakeFs(() => {})
    fs.existing.add(storagePathFor(SESSION_A))
    const collectors = createCollectors()

    const summary = await purgePendingTombstones({
      store,
      clock,
      sessionDataDir: SESSION_DATA_DIR,
      fs,
      onWarning: collectors.onWarning,
      onAudit: collectors.onAudit,
    })

    expect(summary.purged).toEqual([])
    expect(summary.failed).toHaveLength(1)
    expect(summary.failed[0]?.reason).toContain('双检')
    expect(fs.rmCalls).toHaveLength(1)
    // 关键断言：绝不允许在目录仍存在时回填 purged_at
    expect(store.getTombstone(SESSION_A)?.purgedAt).toBeNull()
    expect(collectors.audits).toEqual([
      expect.objectContaining({
        type: 'tombstone_purge_incomplete',
        sessionId: SESSION_A,
        storagePath: storagePathFor(SESSION_A),
      }),
    ])
  })
})

describe('tombstone-purge：时序铁律（任何 session.fromPath 之前）', () => {
  it('已有分区挂载时抛 STAGE_UNAVAILABLE，且不做任何删除 / 标记', async () => {
    const clock = new ManualClock(700_000)
    const store = createStore([makeTombstone(SESSION_A)])
    const fs = new FakeFs()
    fs.existing.add(storagePathFor(SESSION_A))
    const collectors = createCollectors()

    const error = await expectStageUnavailable(
      purgePendingTombstones({
        store,
        clock,
        sessionDataDir: SESSION_DATA_DIR,
        fs,
        hasAnyPartitionMounted: () => true,
        onWarning: collectors.onWarning,
        onAudit: collectors.onAudit,
      }),
    )

    expect(error.message).toContain('session.fromPath')
    expect(fs.rmCalls).toEqual([])
    expect(store.getTombstone(SESSION_A)?.purgedAt).toBeNull()
    expect(collectors.audits).toEqual([])
  })
})

describe('tombstone-purge：审计事件齐全与处理顺序', () => {
  it('按 deletedAt 升序逐条处理，五类结论都留审计、失败项一律保留 NULL', async () => {
    const clock = new ManualClock(800_000)
    // 故意乱序插入：store.listPendingTombstones() 必须按 deletedAt 升序返回
    const tombstones = [
      makeTombstone(SESSION_F, { deletedAt: 60 }),
      makeTombstone(SESSION_E, { deletedAt: 50 }),
      makeTombstone(SESSION_D, { deletedAt: 40 }),
      makeTombstone(SESSION_C, { deletedAt: 30 }),
      makeTombstone(SESSION_B, { deletedAt: 20 }),
      makeTombstone(SESSION_A, { deletedAt: 10 }),
    ]
    // C 的路径非法（不在 Partitions/session/ 下）：必须 skipped 且不 rm
    const invalidPath = join(SESSION_DATA_DIR, 'Partitions', 'stale', SESSION_C)
    const patched = tombstones.map((tombstone) =>
      tombstone.sessionId === SESSION_C ? { ...tombstone, storagePath: invalidPath } : tombstone,
    )
    const store = createStore(patched)

    const fs = new FakeFs((path) => {
      if (path === storagePathFor(SESSION_D)) throw fsError('EBUSY', 'held by chromium')
      if (path === storagePathFor(SESSION_E)) return // 静默成功但目录仍在（假绿）
      fs.existing.delete(path)
    })
    // A / B / D / E 目录存在；F 目录已不存在；C 非法路径即使存在也不得触碰
    fs.existing.add(storagePathFor(SESSION_A))
    fs.existing.add(storagePathFor(SESSION_B))
    fs.existing.add(storagePathFor(SESSION_D))
    fs.existing.add(storagePathFor(SESSION_E))
    fs.existing.add(invalidPath)
    const collectors = createCollectors()

    const summary = await purgePendingTombstones({
      store,
      clock,
      sessionDataDir: SESSION_DATA_DIR,
      fs,
      onWarning: collectors.onWarning,
      onAudit: collectors.onAudit,
    })

    expect(summary).toEqual({
      purged: [SESSION_A, SESSION_B],
      alreadyMissing: [SESSION_F],
      skipped: [{ sessionId: SESSION_C, reason: expect.stringContaining('Partitions/session') }],
      failed: [
        { sessionId: SESSION_D, reason: expect.stringContaining('EBUSY') },
        { sessionId: SESSION_E, reason: expect.stringContaining('双检') },
      ],
    })
    expect(collectors.audits.map((event) => [event.type, event.sessionId])).toEqual([
      ['tombstone_purged', SESSION_A],
      ['tombstone_purged', SESSION_B],
      ['tombstone_path_invalid', SESSION_C],
      ['tombstone_purge_failed', SESSION_D],
      ['tombstone_purge_incomplete', SESSION_E],
      ['tombstone_already_missing', SESSION_F],
    ])
    // 只有通过校验且目录存在的条目才真正发起 rm（顺序 = deletedAt 升序）
    expect(fs.rmCalls.map((call) => call.path)).toEqual([
      storagePathFor(SESSION_A),
      storagePathFor(SESSION_B),
      storagePathFor(SESSION_D),
      storagePathFor(SESSION_E),
    ])
    expect(store.getTombstone(SESSION_A)?.purgedAt).toBe(800_000)
    expect(store.getTombstone(SESSION_B)?.purgedAt).toBe(800_000)
    expect(store.getTombstone(SESSION_C)?.purgedAt).toBeNull()
    expect(store.getTombstone(SESSION_D)?.purgedAt).toBeNull()
    expect(store.getTombstone(SESSION_E)?.purgedAt).toBeNull()
    expect(store.getTombstone(SESSION_F)?.purgedAt).toBe(800_000)
    // 告警只针对 skipped / failed 三类：非法路径、rm 异常、双检未消失
    expect(collectors.warnings).toHaveLength(3)
  })
})
