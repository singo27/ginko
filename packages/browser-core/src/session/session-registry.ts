/**
 * 会话（身份）注册表：会话生命周期的唯一领域入口。
 *
 * 权威出处：`docs/design/01-browser/session-model.md` §1–§4 / §2.1 / §4，
 * 两段式墓碑删除 §3.2，`decisions/0002`、`0007`、`0023`、`0028`。
 *
 * 分层纪律：
 * - 本类为纯领域逻辑（零 Electron / 零文件系统），只依赖 `BrowserStore` 端口与 `Clock`；
 * - Electron 分区创建 / `clearData()` / 物理删目录由 `SessionDeletionPorts` 注入
 *   （适配器实现：`src/adapters/partition.ts`、`src/adapters/tombstone-purge.ts`）；
 * - 删除拆两段：**在线段**（本文件 `deleteSession`：吊销 -> 关标签 -> 清分区 -> 单事务写墓碑）
 *   与**启动段**（`tombstone-purge.ts`，在任何 `session.fromPath` 之前物理抹除）。
 */
import { GinkoError } from '../errors'
import { newId } from '../ids'
import { limitsWithOverrides, type Limits } from '../limits'
import type { Clock } from '../time'
import type { BrowserStore, SessionTombstone } from '../store/types'
import {
  applySessionPatch,
  assertHealthTransition,
  createSessionRecord,
  pickIdentityColor,
  sortSessionsForDisplay,
  type Session,
  type SessionCreateInput,
  type SessionPatch,
} from './types'
import { assertSessionStoragePath, checkSessionStoragePath } from './storage-path'

export type SessionEvent =
  | { type: 'session.created'; session: Session }
  | { type: 'session.updated'; session: Session; changed: string[] }
  | {
      type: 'session.health_changed'
      sessionId: string
      from: Session['health']
      to: Session['health']
      identityEpoch: number
    }
  | { type: 'session.deleted'; sessionId: string; tombstone: SessionTombstone }

/**
 * 删除会话第一段（在线清空）需要的外部副作用端口。
 * 全部由 main 侧的适配器 / 控制面 / 内核实现；失败时按 §3.2 中止删除并保留会话。
 */
export type SessionDeletionPorts = {
  /** 吊销该会话全部标签租约与会话锁，并取消进行中的脚本运行。 */
  revokeSessionLeases?: (sessionId: string) => void
  /** 销毁该会话全部标签（人的标签 + 所有客户端标签）及其承载窗口处理。 */
  destroySessionTabs: (sessionId: string) => Promise<void> | void
  /** `await ses.clearData()`；失败必须抛出（由注册表中止删除）。 */
  clearPartitionData: (sessionId: string) => Promise<void> | void
  /** `await ses.clearAuthCache()`；失败必须抛出。 */
  clearAuthCache: (sessionId: string) => Promise<void> | void
  /** 若当前进程已创建该 Session，返回 `ses.getStoragePath()` 实值用于复核（0028）。 */
  getLiveStoragePath?: (sessionId: string) => string | null
  /** 控制面：自动吊销或收缩引用该 sessionId 的 Grant 作用域。 */
  revokeSessionGrants?: (sessionId: string) => void
  /** 数据内核：关联绑定置为失效并暂停计划（M2 生效）。 */
  notifyKernelSessionDeleted?: (sessionId: string) => void
  /** 告警通道（复核不一致、清理失败等），默认 no-op。 */
  onWarning?: (message: string, details?: Record<string, unknown>) => void
}

export type SessionRegistryOptions = {
  store: BrowserStore
  clock: Clock
  limits?: Partial<Limits>
  /** `<sessionData>` 根目录；传入时强制校验分区路径前缀。 */
  sessionDataDir?: string
  /** 新会话 id 生成器（测试可注入确定性实现）。 */
  idGenerator?: (now: number) => string
  /** 领域事件出口（壳层快照 / 审计）；默认 no-op。 */
  onEvent?: (event: SessionEvent) => void
  /**
   * 该会话是否已存在业务实体绑定（数据内核，M2）。存在绑定时按 §4：
   * `platform` / `boundPackageId` 不可更改，`policy.evaluate` 强制锁死为 false（I21）。
   */
  hasEntityBinding?: (sessionId: string) => boolean
}

const IMMUTABLE_WHEN_BOUND = new Set(['platform', 'boundPackageId', 'policy'])
/** 合法会话 ID（小写 `ses_` 前缀，禁止大写、空白或路径分隔符；兼容短测试夹具如 `ses_a`）。 */
const SESSION_ID_PATTERN = /^ses_[a-z0-9][a-z0-9_-]{0,63}$/

export class SessionRegistry {
  private readonly store: BrowserStore
  private readonly clock: Clock
  private readonly limits: Limits
  private readonly sessionDataDir?: string
  private readonly idGenerator: (now: number) => string
  private readonly onEvent: (event: SessionEvent) => void
  private readonly hasEntityBinding: (sessionId: string) => boolean
  /** 测试 / 宿主注入的额外绑定（M1 数据内核未接入时由 E2E 标记）。 */
  private readonly extraBindings = new Set<string>()
  /** 正在异步删除中的会话集合（BC-07：防止并发删除与删除期间写入）。 */
  private readonly deletingSessions = new Set<string>()

  constructor(options: SessionRegistryOptions) {
    this.store = options.store
    this.clock = options.clock
    this.limits = limitsWithOverrides(options.limits ?? {})
    this.idGenerator = options.idGenerator ?? ((now) => newId('ses', now))
    this.onEvent = options.onEvent ?? (() => {})
    this.hasEntityBinding = options.hasEntityBinding ?? (() => false)
    if (options.sessionDataDir !== undefined) this.sessionDataDir = options.sessionDataDir
  }

  /** 该会话是否已绑定业务实体（I21：绑定后 `page.evaluate` 永久锁死）。 */
  isBound(sessionId: string): boolean {
    return this.extraBindings.has(sessionId) || this.hasEntityBinding(sessionId)
  }

  /** 测试夹具：把会话标记为已绑定业务实体，并在标记前锁死 `policy.evaluate = false`（I21）。 */
  markEntityBound(sessionId: string): void {
    const existing = this.store.getSession(sessionId)
    if (existing !== null && existing.policy.evaluate) {
      const locked: Session = { ...existing, policy: { ...existing.policy, evaluate: false } }
      this.store.updateSession(locked)
      this.onEvent({ type: 'session.updated', session: locked, changed: ['policy'] })
    }
    this.extraBindings.add(sessionId)
  }

  /**
   * 创建会话（身份）。`storagePath` 必须是分区适配器回填的实值。
   *
   * `options.id` 供适配器在**先建分区、后写库**的顺序下复用同一个 id
   * （`session.fromPath` 的目录名必须等于 sessionId，分区挂载完成后才能拿到 `getStoragePath()` 实值）。
   */
  create(input: SessionCreateInput, options: { id?: string } = {}): Session {
    const now = this.clock.now()
    const id = options.id ?? this.idGenerator(now)
    if (typeof id !== 'string' || !SESSION_ID_PATTERN.test(id)) {
      throw new GinkoError(
        'INVALID_INPUT',
        `非法会话 ID（必须为小写 ses_ 标识符且不含空白或路径分隔符）：${String(id)}`,
      )
    }
    if (this.store.getTombstone(id) !== null) {
      throw new GinkoError('INVALID_INPUT', `会话 ID 已在墓碑中永久退役，禁止复用：${id}`)
    }
    assertSessionStoragePath(input.storagePath, id, this.sessionDataDir)
    const existing = this.store.listSessions()
    const color = input.color ?? pickIdentityColor(existing.map((session) => session.color))
    const targetPinned = input.pinned ?? false
    const position =
      input.position ??
      existing.reduce(
        (max, session) => (session.pinned === targetPinned ? Math.max(max, session.position + 1) : max),
        0,
      )
    const session = createSessionRecord({ ...input, color, position }, id, now)
    this.store.insertSession(session)
    this.onEvent({ type: 'session.created', session })
    return session
  }

  get(sessionId: string): Session {
    const session = this.store.getSession(sessionId)
    if (!session) throw new GinkoError('NOT_FOUND', `会话不存在：${sessionId}`)
    return session
  }

  /** 是否存在（壳层快照渲染用，不抛错）。 */
  has(sessionId: string): boolean {
    return this.store.getSession(sessionId) !== null
  }

  /** 按 createdAt 升序返回全部会话。 */
  list(): Session[] {
    return this.store.listSessions()
  }

  /** 按展示顺序返回全部会话（固定组置顶 → 各组内 position 升序）。 */
  listOrdered(): Session[] {
    return sortSessionsForDisplay(this.store.listSessions())
  }

  /**
   * 固定 / 取消固定会话并重排两组连续 position：
   * - 未固定 → 固定：追加到固定组末尾；
   * - 固定 → 未固定：插到普通组首位，避免取消固定后掉到底部。
   */
  togglePin(sessionId: string): Session {
    this.assertNotDeleting(sessionId)
    const updatedTarget = this.store.transaction(() => {
      const current = this.get(sessionId)
      const ordered = sortSessionsForDisplay(this.store.listSessions())
      const otherPinned = ordered.filter((session) => session.pinned && session.id !== sessionId)
      const otherUnpinned = ordered.filter((session) => !session.pinned && session.id !== sessionId)
      const nextPinned = current.pinned ? otherPinned : [...otherPinned, { ...current, pinned: true }]
      const nextUnpinned = current.pinned ? [{ ...current, pinned: false }, ...otherUnpinned] : otherUnpinned

      let targetResult: Session | null = null
      const commitGroup = (group: Session[], pinnedFlag: boolean): void => {
        for (let index = 0; index < group.length; index += 1) {
          const item = group[index]
          if (item === undefined) continue
          const next: Session = { ...item, pinned: pinnedFlag, position: index }
          if (item.id === sessionId) targetResult = next
          const original = ordered.find((candidate) => candidate.id === item.id)
          if (original === undefined || original.pinned !== next.pinned || original.position !== next.position) {
            this.store.updateSession(next)
          }
        }
      }
      commitGroup(nextPinned, true)
      commitGroup(nextUnpinned, false)
      return targetResult ?? { ...current, pinned: !current.pinned, position: 0 }
    })
    this.onEvent({ type: 'session.updated', session: updatedTarget, changed: ['pinned', 'position'] })
    return updatedTarget
  }

  /**
   * 调整会话展示顺序（`toIndex` 为完整展示列表中的目标下标）。
   * 仅限同组内调整：跨组 `toIndex` 会被 clamp 到目标所属分组边界。
   */
  reorder(sessionId: string, toIndex: number): Session[] {
    this.assertNotDeleting(sessionId)
    if (!Number.isInteger(toIndex) || toIndex < 0) {
      throw new GinkoError('INVALID_INPUT', 'toIndex 必须是非负整数')
    }
    let updatedTarget: Session | null = null
    const result = this.store.transaction(() => {
      const target = this.get(sessionId)
      const ordered = sortSessionsForDisplay(this.store.listSessions())
      const pinnedList = ordered.filter((session) => session.pinned)
      const unpinnedList = ordered.filter((session) => !session.pinned)
      const group = target.pinned ? [...pinnedList] : [...unpinnedList]
      const groupStart = target.pinned ? 0 : pinnedList.length
      const localFrom = group.findIndex((session) => session.id === sessionId)
      if (localFrom < 0) return ordered

      const clampedGlobal = Math.max(groupStart, Math.min(toIndex, groupStart + group.length - 1))
      const localTo = clampedGlobal - groupStart
      if (localFrom !== localTo) {
        const [moved] = group.splice(localFrom, 1)
        if (moved !== undefined) group.splice(localTo, 0, moved)
      }
      for (let index = 0; index < group.length; index += 1) {
        const item = group[index]
        if (item === undefined) continue
        if (item.position !== index) {
          const next: Session = { ...item, position: index }
          this.store.updateSession(next)
          if (item.id === sessionId) updatedTarget = next
        } else if (item.id === sessionId && localFrom !== localTo) {
          updatedTarget = item
        }
      }
      return sortSessionsForDisplay(this.store.listSessions())
    })
    if (updatedTarget !== null) {
      this.onEvent({ type: 'session.updated', session: updatedTarget, changed: ['position'] })
    }
    return result
  }

  /**
   * 更新会话可编辑字段。
   * 存在业务实体绑定时 `platform` / `boundPackageId` / `policy` 一律不可更改（§4 / I21）。
   */
  update(sessionId: string, patch: SessionPatch): Session {
    this.assertNotDeleting(sessionId)
    const current = this.get(sessionId)
    const bound = this.isBound(sessionId)
    if (bound) {
      for (const key of Object.keys(patch)) {
        if (IMMUTABLE_WHEN_BOUND.has(key)) {
          throw new GinkoError('INVALID_INPUT', `会话已绑定业务实体，${key} 不可更改（需先解绑）`)
        }
      }
      if (patch.policy !== undefined && patch.policy.evaluate) {
        throw new GinkoError('INVALID_INPUT', '存在业务实体绑定的会话永久禁用 page.evaluate（I21）')
      }
    }
    const next = applySessionPatch(current, patch)
    if (next.platform === 'generic' && next.health !== 'unknown') {
      throw new GinkoError('INVALID_INPUT', 'generic 会话不做平台身份探测，health 恒为 unknown')
    }
    if (bound && next.policy.evaluate) {
      throw new GinkoError('INVALID_INPUT', '存在业务实体绑定的会话永久禁用 page.evaluate（I21）')
    }
    this.store.updateSession(next)
    const changed = (Object.keys(patch) as (keyof SessionPatch)[]).filter((key) => {
      if (key === 'policy' || key === 'proxy') {
        return JSON.stringify(current[key]) !== JSON.stringify(next[key])
      }
      return current[key] !== next[key]
    })
    if (changed.length > 0) {
      this.onEvent({ type: 'session.updated', session: next, changed: changed.map(String) })
    }
    return next
  }

  /** 更新 lastUsedAt（切换身份 / 打开标签时调用）。 */
  touch(sessionId: string): Session {
    const now = this.clock.now()
    this.store.touchSession(sessionId, now)
    return this.get(sessionId)
  }

  /** 记录「上次激活的人标签 URL」（窗口恢复用）。 */
  setLastActiveTabUrl(sessionId: string, url: string | null): void {
    this.get(sessionId) // 不存在则 NOT_FOUND
    this.store.setSessionLastActiveTabUrl(sessionId, url)
  }

  getLastActiveTabUrl(sessionId: string): string | null {
    this.get(sessionId)
    return this.store.getSessionLastActiveTabUrl(sessionId)
  }

  /**
   * 平台包真实身份探测结果写入（I26：只允许真实探测写入，绝不被测试桩调用）。
   * - `generic` 会话恒为 `unknown`，不接受探测结果；
   * - `identityEpoch` 只在真实探测的 `identityFingerprint` 变化时 +1（§4）。
   */
  applyProbeResult(sessionId: string, result: { health: Session['health']; identityFingerprint: string }): Session {
    this.assertNotDeleting(sessionId)
    const current = this.get(sessionId)
    if (current.platform === 'generic') {
      throw new GinkoError('INVALID_INPUT', 'generic 会话不做平台身份探测，health 恒为 unknown')
    }
    assertHealthTransition(current.health, result.health)
    const fingerprintChanged =
      result.identityFingerprint !== current.identityFingerprint && result.identityFingerprint !== 'unknown'
    const next: Session = {
      ...current,
      health: result.health,
      healthCheckedAt: this.clock.now(),
      identityFingerprint: fingerprintChanged ? result.identityFingerprint : current.identityFingerprint,
      identityEpoch: fingerprintChanged ? current.identityEpoch + 1 : current.identityEpoch,
    }
    this.store.updateSession(next)
    if (current.health !== next.health) {
      this.onEvent({
        type: 'session.health_changed',
        sessionId,
        from: current.health,
        to: next.health,
        identityEpoch: next.identityEpoch,
      })
    }
    return next
  }

  /** 人手动标记「需要重新登录」（唯一允许的人工健康写入：置 `expired`）。 */
  markNeedsRelogin(sessionId: string): Session {
    this.assertNotDeleting(sessionId)
    const current = this.get(sessionId)
    if (current.platform === 'generic') {
      throw new GinkoError('INVALID_INPUT', 'generic 会话没有登录态，无需标记重新登录')
    }
    assertHealthTransition(current.health, 'expired')
    const next: Session = { ...current, health: 'expired', healthCheckedAt: this.clock.now() }
    this.store.updateSession(next)
    this.onEvent({
      type: 'session.health_changed',
      sessionId,
      from: current.health,
      to: 'expired',
      identityEpoch: next.identityEpoch,
    })
    return next
  }

  /** 会话是否可继续执行平台任务（探测健康门；generic 不阻断）。 */
  isUsableForAutomation(sessionId: string): boolean {
    const session = this.get(sessionId)
    if (session.platform === 'generic') return true
    return session.health === 'valid'
  }

  /**
   * 删除会话 —— 两段式墓碑删除的**第一段（在线清空）**。
   *
   * 顺序严格按 session-model §3.2：
   * 吊销租约与锁 -> 销毁全部标签 -> `clearData()` + `clearAuthCache()`（失败即中止、
   * 保留会话并告警）-> 以 `storage_path` 实值单事务写墓碑 -> 通知控制面/内核。
   *
   * 第二段（下次启动前物理删目录）见 `src/adapters/tombstone-purge.ts`。
   * 二次确认由 `human-only` 壳层交互负责，本方法不重复询问。
   */
  async deleteSession(sessionId: string, ports: SessionDeletionPorts): Promise<SessionTombstone> {
    this.assertNotDeleting(sessionId)
    const session = this.get(sessionId)
    const warn = ports.onWarning ?? (() => {})
    this.deletingSessions.add(sessionId)
    try {
      // 1. 同步吊销全部标签租约与会话锁（后续持旧代次调用立即 LEASE_LOST）
      ports.revokeSessionLeases?.(sessionId)

      // 2. 销毁该会话全部标签（人的 + 客户端的）
      await ports.destroySessionTabs(sessionId)

      // 3. 在线清空分区数据；任一步失败则中止删除、保留会话并告警
      try {
        await ports.clearPartitionData(sessionId)
        await ports.clearAuthCache(sessionId)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw new GinkoError('STAGE_UNAVAILABLE', '分区数据清理失败，已中止删除并保留会话', {
          reason: 'partition_clear_failed',
          cause: message,
        })
      }

      // 4. 复核 storage_path：以建会话时实值为准；livePath 必须通过路径 containment 校验才可写入墓碑（BC-06）
      const livePath = ports.getLiveStoragePath?.(sessionId) ?? null
      let tombstoneStoragePath = session.storagePath
      if (livePath !== null) {
        const liveCheck = checkSessionStoragePath(livePath, sessionId, this.sessionDataDir)
        if (!liveCheck.valid) {
          warn('会话 live storage_path 未通过安全校验，拒绝写入墓碑并回退建库实值', {
            sessionId,
            recorded: session.storagePath,
            live: livePath,
            reason: liveCheck.reason,
          })
        } else {
          if (livePath !== session.storagePath) {
            warn('会话 storage_path 实值与库内记录不一致，按当前实值写墓碑', {
              sessionId,
              recorded: session.storagePath,
              live: livePath,
            })
          }
          tombstoneStoragePath = livePath
        }
      }

      // 5. 单事务删除会话行族 + 写墓碑（分区键永不复用）
      const tombstone: SessionTombstone = {
        sessionId,
        partitionKey: session.partitionKey,
        storagePath: tombstoneStoragePath,
        deletedAt: this.clock.now(),
        purgedAt: null,
      }
      this.store.deleteSessionWithTombstone(sessionId, tombstone)

      // 6. 通知控制面与数据内核（它们的失效处理不得反过来阻塞删除）
      ports.revokeSessionGrants?.(sessionId)
      ports.notifyKernelSessionDeleted?.(sessionId)
      this.onEvent({ type: 'session.deleted', sessionId, tombstone })
      return tombstone
    } finally {
      this.deletingSessions.delete(sessionId)
    }
  }

  private assertNotDeleting(sessionId: string): void {
    if (this.deletingSessions.has(sessionId)) {
      throw new GinkoError('SESSION_BUSY', `会话 ${sessionId} 正在删除中`, {
        sessionId,
        reason: 'session_deleting',
      })
    }
  }

  /** 待物理抹除的墓碑（启动清理用，按 deletedAt 升序）。 */
  listPendingTombstones(): SessionTombstone[] {
    return this.store.listPendingTombstones()
  }

  /** 标记墓碑已物理抹除（由启动清理适配器在删除并双检成功后调用）。 */
  markTombstonePurged(sessionId: string, purgedAt: number = this.clock.now()): void {
    this.store.markTombstonePurged(sessionId, purgedAt)
  }

  /** 会话名长度等限制（壳层表单校验复用，避免另立真源）。 */
  get limitsSnapshot(): Pick<Limits, 'SESSION_NAME_MAX_CHARS' | 'SESSION_USER_AGENT_MAX_CHARS'> {
    return {
      SESSION_NAME_MAX_CHARS: this.limits.SESSION_NAME_MAX_CHARS,
      SESSION_USER_AGENT_MAX_CHARS: this.limits.SESSION_USER_AGENT_MAX_CHARS,
    }
  }
}
