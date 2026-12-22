/**
 * 一次性提示中心（main 权威，纯 TS，可单测）。
 *
 * 权威出处：`docs/design/event-plane.md` §5、`docs/design/01-browser/window-and-surface.md` §7.2。
 *
 * 语义：提示是**事件**，不是状态——但为了「渲染器重载不丢、几何由 main 求解」，
 * 由 main 持有每个窗口的存活提示并主动投递 `notice.show / hide`；
 * 壳层只做镜像渲染，点击关闭走 `notice_dismiss`。
 * 限流与冷却：同 `dedupeKey` 手动 dismiss 后 5s 冷却去重；每窗口每分钟 ≤3 条合并计数限流（`error` 关键通知永不丢弃）。
 */
import { newId, type Clock } from '@ginko/browser-core'
import {
  NOTICE_DEFAULT_TTL_MS,
  NOTICE_MAX_PER_WINDOW,
  type NoticeEvent,
  type NoticeSeverity,
  type NoticeSpec,
} from '@ginko/contracts'

/** 同 `dedupeKey` 主动关闭后的冷却去重窗口（window-and-surface.md §7.2：同 dedupeKey ≥5s）。 */
export const NOTICE_DEDUPE_COOLDOWN_MS = 5_000
/** 单窗口每分钟允许新建提示条数上限（超限合并计数，不丢弃关键错误）。 */
export const NOTICE_RATE_LIMIT_MAX_PER_WINDOW = 3
export const NOTICE_RATE_LIMIT_WINDOW_MS = 60_000

export type NoticeInput = {
  severity: NoticeSeverity
  message: string
  detail?: string
  /** 0 表示常驻（只能手动关闭）；缺省 6s。 */
  ttlMs?: number
  dedupeKey?: string
  untrusted?: boolean
}

export type NoticeCenterOptions = {
  clock: Clock
  onEvent: (windowId: string, event: NoticeEvent) => void
  /** 存活条数变化（用于通知平面几何与广播）。 */
  onChanged?: (windowId: string) => void
  newId?: (prefix: 'notice') => string
  defaultTtlMs?: number
  maxPerWindow?: number
  dedupeCooldownMs?: number
  rateLimitMaxPerWindow?: number
  rateLimitWindowMs?: number
}

export class NoticeCenter {
  private readonly clock: Clock
  private readonly onEvent: NoticeCenterOptions['onEvent']
  private readonly onChanged?: (windowId: string) => void
  private readonly nextId: (prefix: 'notice') => string
  private readonly defaultTtlMs: number
  private readonly maxPerWindow: number
  private readonly dedupeCooldownMs: number
  private readonly rateLimitMaxPerWindow: number
  private readonly rateLimitWindowMs: number
  private readonly byWindow = new Map<string, NoticeSpec[]>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  /** 受 `critical` 模态挂起中的窗口：暂停计时与展示，解除挂起后按序补发（W4 / window-and-surface.md §7.2）。 */
  private readonly suspendedWindows = new Set<string>()
  /** 同窗口同 `dedupeKey` 手动关闭冷却记录：`${windowId}\0${dedupeKey}` → `{ at, notice }`。 */
  private readonly dismissedCooldown = new Map<string, { at: number; notice: NoticeSpec }>()
  /** 每窗口最近一分钟内新建提示的时间戳（滑动窗口限流）。 */
  private readonly recentRaisesByWindow = new Map<string, number[]>()

  constructor(options: NoticeCenterOptions) {
    this.clock = options.clock
    this.onEvent = options.onEvent
    if (options.onChanged !== undefined) this.onChanged = options.onChanged
    this.nextId = options.newId ?? ((prefix) => newId(prefix))
    this.defaultTtlMs = options.defaultTtlMs ?? NOTICE_DEFAULT_TTL_MS
    this.maxPerWindow = options.maxPerWindow ?? NOTICE_MAX_PER_WINDOW
    this.dedupeCooldownMs = options.dedupeCooldownMs ?? NOTICE_DEDUPE_COOLDOWN_MS
    this.rateLimitMaxPerWindow = options.rateLimitMaxPerWindow ?? NOTICE_RATE_LIMIT_MAX_PER_WINDOW
    this.rateLimitWindowMs = options.rateLimitWindowMs ?? NOTICE_RATE_LIMIT_WINDOW_MS
  }

  raise(windowId: string, input: NoticeInput): NoticeSpec {
    const now = this.clock.now()
    const list = this.byWindow.get(windowId) ?? []
    const ttlMs = input.ttlMs ?? this.defaultTtlMs
    const suspended = this.suspendedWindows.has(windowId)
    const existing = input.dedupeKey === undefined ? undefined : list.find((item) => item.dedupeKey === input.dedupeKey)
    if (existing !== undefined) {
      // 同键合并：保留 id 与位置，只累加计数并刷新存活时间，避免刷屏。
      this.mergeIntoNotice(existing, input, now, ttlMs)
      if (!suspended) {
        if (existing.expanded !== true) this.schedule(existing)
        this.onEvent(windowId, { v: 1, type: 'notice.show', notice: { ...existing } })
        this.onChanged?.(windowId)
      }
      return { ...existing }
    }
    if (input.dedupeKey !== undefined && this.dedupeCooldownMs > 0) {
      const cooldownKey = this.cooldownKey(windowId, input.dedupeKey)
      const cooled = this.dismissedCooldown.get(cooldownKey)
      if (cooled !== undefined) {
        if (now - cooled.at < this.dedupeCooldownMs) {
          cooled.notice.repeatCount = (cooled.notice.repeatCount ?? 1) + 1
          return { ...cooled.notice }
        }
        this.dismissedCooldown.delete(cooldownKey)
      }
    }

    const recent = this.pruneRecentRaises(windowId, now)
    const overRateLimit = this.rateLimitMaxPerWindow > 0 && recent.length >= this.rateLimitMaxPerWindow
    if (overRateLimit && input.severity !== 'error') {
      if (list.length > 0) {
        // 超限合并：绝不覆写/降级常驻 error（ttlMs===0）或用户展开中的通知（BR-PRJ2）。
        const target =
          list.length >= this.maxPerWindow ? this.pickOldestFoldedAndMoveToTail(list) : this.pickLatestMergeTarget(list)
        if (target !== null) {
          this.mergeIntoNotice(target, input, now, ttlMs, true)
          this.byWindow.set(windowId, list)
          if (!suspended) {
            if (target.expanded !== true) this.schedule(target)
            this.onEvent(windowId, { v: 1, type: 'notice.show', notice: { ...target } })
            this.onChanged?.(windowId)
          }
          return { ...target }
        }
      }
      // 本分钟已弹出达到上限且当前无可合并的普通存活提示：静默限流非关键通知，不刷屏。
      return {
        noticeId: this.nextId('notice'),
        severity: input.severity,
        message: input.message,
        at: now,
        ttlMs,
        ...(input.detail !== undefined ? { detail: input.detail } : {}),
        ...(input.dedupeKey !== undefined ? { dedupeKey: input.dedupeKey } : {}),
        ...(input.untrusted !== undefined ? { untrusted: input.untrusted } : {}),
      }
    }

    const notice: NoticeSpec = {
      noticeId: this.nextId('notice'),
      severity: input.severity,
      message: input.message,
      at: now,
      ttlMs,
      ...(input.detail !== undefined ? { detail: input.detail } : {}),
      ...(input.dedupeKey !== undefined ? { dedupeKey: input.dedupeKey } : {}),
      ...(input.untrusted !== undefined ? { untrusted: input.untrusted } : {}),
    }
    list.push(notice)
    if (list.length > this.maxPerWindow) {
      // 优先淘汰最旧的普通折叠通知；绝不为了非 error 通知淘汰常驻 error（BR-PRJ2）。
      let evictIndex = list.findIndex((item) => item !== notice && !this.isProtectedFromMergeOrEvict(item))
      if (evictIndex < 0) {
        evictIndex = list.findIndex((item) => item !== notice && !this.isPermanentError(item))
      }
      if (evictIndex < 0 && input.severity !== 'error') {
        list.pop()
        return { ...notice }
      }
      const [removed] = list.splice(evictIndex >= 0 ? evictIndex : 0, 1)
      if (removed !== undefined) {
        this.clearTimer(removed.noticeId)
        if (!suspended) this.onEvent(windowId, { v: 1, type: 'notice.hide', noticeId: removed.noticeId })
      }
    }
    recent.push(now)
    this.recentRaisesByWindow.set(windowId, recent)
    this.byWindow.set(windowId, list)
    if (!suspended) {
      this.schedule(notice)
      this.onEvent(windowId, { v: 1, type: 'notice.show', notice: { ...notice } })
      this.onChanged?.(windowId)
    }
    return { ...notice }
  }

  dismiss(windowId: string, noticeId: string): void {
    this.removeNotice(windowId, noticeId, true)
  }

  private removeNotice(windowId: string, noticeId: string, recordCooldown: boolean): void {
    const list = this.byWindow.get(windowId)
    if (list === undefined) return
    const index = list.findIndex((item) => item.noticeId === noticeId)
    if (index < 0) return
    const [removed] = list.splice(index, 1)
    if (list.length === 0) this.byWindow.delete(windowId)
    this.clearTimer(noticeId)
    if (recordCooldown && removed?.dedupeKey !== undefined && this.dedupeCooldownMs > 0) {
      this.dismissedCooldown.set(this.cooldownKey(windowId, removed.dedupeKey), {
        at: this.clock.now(),
        notice: { ...removed },
      })
    }
    this.onEvent(windowId, { v: 1, type: 'notice.hide', noticeId })
    this.onChanged?.(windowId)
  }

  /**
   * 切换单条通知的展开态：
   * - 展开时暂停 TTL 并收起同窗口其他已展开项（手风琴，保证总高度不超上限）；
   * - 收起时恢复 TTL 倒计时。
   */
  setExpanded(windowId: string, noticeId: string, expanded: boolean): void {
    const list = this.byWindow.get(windowId)
    if (list === undefined) return
    const target = list.find((item) => item.noticeId === noticeId)
    if (target === undefined) return
    if (Boolean(target.expanded) === expanded) return
    if (expanded) {
      for (const other of list) {
        if (other.noticeId !== noticeId && other.expanded === true) {
          delete other.expanded
          this.schedule(other)
          this.onEvent(windowId, { v: 1, type: 'notice.show', notice: { ...other } })
        }
      }
      target.expanded = true
      this.clearTimer(noticeId)
      // 展开时先通知几何计划器扩大 noticeView 边界，再投递展开态，杜绝顶部裁切闪烁。
      this.onChanged?.(windowId)
      this.onEvent(windowId, { v: 1, type: 'notice.show', notice: { ...target } })
      return
    }
    delete target.expanded
    this.schedule(target)
    this.onEvent(windowId, { v: 1, type: 'notice.show', notice: { ...target } })
    this.onChanged?.(windowId)
  }

  /** `critical` 模态挂起 / 恢复窗口通知：挂起时暂停 TTL 并隐藏视图，关闭后按序补发。 */
  setSuspended(windowId: string, suspended: boolean): void {
    const currentlySuspended = this.suspendedWindows.has(windowId)
    if (currentlySuspended === suspended) return
    const list = this.byWindow.get(windowId) ?? []
    if (suspended) {
      this.suspendedWindows.add(windowId)
      for (const notice of list) {
        this.clearTimer(notice.noticeId)
        this.onEvent(windowId, { v: 1, type: 'notice.hide', noticeId: notice.noticeId })
      }
      if (list.length > 0) this.onChanged?.(windowId)
      return
    }
    this.suspendedWindows.delete(windowId)
    if (list.length === 0) return
    for (const notice of list) {
      if (notice.expanded !== true) this.schedule(notice)
      this.onEvent(windowId, { v: 1, type: 'notice.show', notice: { ...notice } })
    }
    this.onChanged?.(windowId)
  }

  isSuspended(windowId: string): boolean {
    return this.suspendedWindows.has(windowId)
  }

  queuedCount(windowId: string): number {
    return this.byWindow.get(windowId)?.length ?? 0
  }

  list(windowId: string): NoticeSpec[] {
    if (this.suspendedWindows.has(windowId)) return []
    return (this.byWindow.get(windowId) ?? []).map((item) => ({ ...item }))
  }

  count(windowId: string): number {
    if (this.suspendedWindows.has(windowId)) return 0
    return this.byWindow.get(windowId)?.length ?? 0
  }

  expandedCount(windowId: string): number {
    if (this.suspendedWindows.has(windowId)) return 0
    const list = this.byWindow.get(windowId)
    if (list === undefined) return 0
    let count = 0
    for (const item of list) {
      if (item.expanded === true) count += 1
    }
    return count
  }

  clear(windowId: string): void {
    this.suspendedWindows.delete(windowId)
    this.recentRaisesByWindow.delete(windowId)
    const prefix = `${windowId}\0`
    for (const key of [...this.dismissedCooldown.keys()]) {
      if (key.startsWith(prefix)) this.dismissedCooldown.delete(key)
    }
    const list = this.byWindow.get(windowId)
    if (list === undefined) return
    for (const notice of list) this.clearTimer(notice.noticeId)
    this.byWindow.delete(windowId)
    this.onChanged?.(windowId)
  }

  dispose(): void {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    this.byWindow.clear()
    this.suspendedWindows.clear()
    this.dismissedCooldown.clear()
    this.recentRaisesByWindow.clear()
  }

  private isPermanentError(notice: NoticeSpec): boolean {
    return notice.severity === 'error' && notice.ttlMs === 0
  }

  private isProtectedFromMergeOrEvict(notice: NoticeSpec): boolean {
    return notice.expanded === true || this.isPermanentError(notice)
  }

  private mergeIntoNotice(
    target: NoticeSpec,
    input: NoticeInput,
    now: number,
    ttlMs: number,
    replaceDedupeKey = false,
  ): void {
    // 常驻 error 不得被非 error 降级或覆写 TTL/严重度（BR-PRJ2）。
    if (this.isPermanentError(target) && input.severity !== 'error') {
      target.at = now
      target.repeatCount = (target.repeatCount ?? 1) + 1
      if (target.untrusted !== true && input.untrusted === true) target.untrusted = true
      return
    }
    target.message = input.message
    if (input.detail !== undefined) target.detail = input.detail
    target.at = now
    target.ttlMs = ttlMs
    target.severity = input.severity
    target.repeatCount = (target.repeatCount ?? 1) + 1
    if (replaceDedupeKey) {
      if (input.dedupeKey !== undefined) target.dedupeKey = input.dedupeKey
      else delete target.dedupeKey
    }
    // 不可信标记只升不降：页面派生文案并入可信提示时，角标不得被合并抹掉。
    if (target.untrusted !== true && input.untrusted === true) target.untrusted = true
  }

  private pickOldestFoldedAndMoveToTail(list: NoticeSpec[]): NoticeSpec | null {
    const idx = list.findIndex((item) => !this.isProtectedFromMergeOrEvict(item))
    if (idx < 0) return null
    const [target] = list.splice(idx, 1)
    if (target === undefined) return null
    list.push(target)
    return target
  }

  private pickLatestMergeTarget(list: NoticeSpec[]): NoticeSpec | null {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (!this.isProtectedFromMergeOrEvict(list[i]!)) return list[i]!
    }
    return null
  }

  private cooldownKey(windowId: string, dedupeKey: string): string {
    return `${windowId}\0${dedupeKey}`
  }

  private pruneRecentRaises(windowId: string, now: number): number[] {
    const existing = this.recentRaisesByWindow.get(windowId)
    if (existing === undefined) return []
    const cutoff = now - this.rateLimitWindowMs
    const pruned = existing.filter((ts) => ts > cutoff)
    if (pruned.length === 0) this.recentRaisesByWindow.delete(windowId)
    else this.recentRaisesByWindow.set(windowId, pruned)
    return pruned
  }

  private schedule(notice: NoticeSpec): void {
    this.clearTimer(notice.noticeId)
    if (notice.ttlMs <= 0) return
    const timer = setTimeout(() => {
      this.timers.delete(notice.noticeId)
      const windowId = this.windowOf(notice.noticeId)
      if (windowId !== null) this.removeNotice(windowId, notice.noticeId, false)
    }, notice.ttlMs)
    timer.unref?.()
    this.timers.set(notice.noticeId, timer)
  }

  private clearTimer(noticeId: string): void {
    const timer = this.timers.get(noticeId)
    if (timer !== undefined) clearTimeout(timer)
    this.timers.delete(noticeId)
  }

  private windowOf(noticeId: string): string | null {
    for (const [windowId, list] of this.byWindow) {
      if (list.some((item) => item.noticeId === noticeId)) return windowId
    }
    return null
  }
}
