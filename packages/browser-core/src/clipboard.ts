/**
 * 跨会话剪贴板来源登记簿（`ClipboardOriginRegistry`）。
 *
 * 权威出处：`docs/design/01-browser/browser-shell.md` §3.2、`docs/design/invariants.md` I8。
 *
 * 背景：把身份 A 复制的 URL 粘贴到身份 B 的地址栏直接导航，会让 B 带着自己的登录态访问
 * 外部链接，形成防错号体系的盲区。main 进程因此维护一个**纯内存、不落盘**的轻量登记簿：
 * 只登记应用内复制 URL 的入口（右键「复制链接地址」、地址栏复制、壳层菜单复制），
 * 页面内 `Cmd/Ctrl+C` 不经过壳层能力通道，不在登记范围（调用方只在这些入口调用本类）。
 *
 * 规则：
 * - **严格比对**：用 `normalizeUrlForCompare`（仅协议 / host 小写、去默认端口、去首尾空白，
 *   path / query / hash 原样保留），绝不把不同页面当成同一个 URL；
 * - **同身份直通、跨身份提示**：粘贴目标会话与来源会话相同 → `direct`；不同 origin
 *   （会话身份）才返回 `confirm` 与三种路由选择；
 * - **有效期**：超过 `CLIPBOARD_SOURCE_TTL_MS` 视为未登记（`direct`）；
 * - **LRU**：最多保留 `CLIPBOARD_SOURCE_MAX_ENTRIES`（20）条，register 与成功命中的
 *   resolve 都视为一次使用并移到队首，超出丢最久未使用的一条；
 * - 同一规范化 URL 重复复制只保留最新一条（以最新来源身份为准）。
 */
import { GinkoError } from './errors'
import { limitsWithOverrides, type Limits } from './limits'
import type { Clock } from './time'
import { normalizeUrlForCompare } from './url'

/** 跨身份粘贴确认框的三种路由选择（browser-shell §3.2 三按钮）。 */
export type ClipboardPasteOption = 'current' | 'switch' | 'newWindow'

/** 三种路由选择的固定顺序（壳层按钮顺序与 MCP 文案共用）。 */
export const CLIPBOARD_PASTE_OPTIONS: readonly ClipboardPasteOption[] = ['current', 'switch', 'newWindow'] as const

/**
 * 登记簿最多保留条数。
 *
 * 注：文档未给该上限的具名常量（`docs/design/02-control/control-plane.md` §9 只定义
 * `CLIPBOARD_SOURCE_TTL_MS`），因此先在本模块内定义；后续如要可配置，建议上提到
 * `src/core/limits.ts` 后改为从 `Limits` 注入（本模块已支持构造期覆盖）。
 */
export const CLIPBOARD_SOURCE_MAX_ENTRIES = 20

/** 应用内复制 URL 的来源登记入参。 */
export type ClipboardCopySource = {
  /** 被复制的 URL（必须是应用内复制入口的原文）。 */
  url: string
  /** 发起复制的会话（身份）id。 */
  fromSessionId: string
}

/** 地址栏粘贴（或右键「粘贴并前往」）的路由解析入参。 */
export type ClipboardPasteRequest = {
  /** 剪贴板里的 URL。 */
  url: string
  /** 当前接收粘贴的会话（身份）id。 */
  toSessionId: string
}

/** 粘贴路由判定：直通，或弹跨身份路由确认框。 */
export type ClipboardPasteDecision =
  | { action: 'direct' }
  | {
      action: 'confirm'
      fromSessionId: string
      options: ClipboardPasteOption[]
    }

/** 登记项（`url` 已规范化，只用于内存比对）。 */
type RegisteredCopy = {
  /** `normalizeUrlForCompare` 后的 URL。 */
  url: string
  fromSessionId: string
  copiedAt: number
}

export type ClipboardOriginRegistryOptions = {
  clock: Clock
  /** 只覆盖本模块用到的常量（TTL）；其余使用默认值。 */
  limits?: Partial<Pick<Limits, 'CLIPBOARD_SOURCE_TTL_MS'>>
  /** 最多保留条数；默认 `CLIPBOARD_SOURCE_MAX_ENTRIES`（测试可注入小值）。 */
  maxEntries?: number
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new GinkoError('INVALID_INPUT', `${field} 必须是非空字符串`)
  }
  return value
}

function normalizeForRegistry(raw: unknown): string {
  const url = requireNonEmptyString(raw, 'url')
  return normalizeUrlForCompare(url)
}

/**
 * 跨会话剪贴板来源登记簿（纯内存状态机，零 Electron / 零持久化，可单测）。
 */
export class ClipboardOriginRegistry {
  private readonly clock: Clock
  private readonly ttlMs: number
  private readonly maxEntries: number
  /** 最近使用在前（LRU）；元素为已规范化 URL 的登记项。 */
  private readonly entries: RegisteredCopy[] = []

  constructor(options: ClipboardOriginRegistryOptions) {
    this.clock = options.clock
    const limits = limitsWithOverrides(options.limits ?? {})
    this.ttlMs = limits.CLIPBOARD_SOURCE_TTL_MS
    const maxEntries = options.maxEntries ?? CLIPBOARD_SOURCE_MAX_ENTRIES
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new GinkoError('INVALID_INPUT', `maxEntries 必须是正整数，当前 ${String(maxEntries)}`)
    }
    this.maxEntries = maxEntries
  }

  /** 当前登记条数（诊断 / 测试用；不暴露内部条目，避免壳层绕开领域层）。 */
  get size(): number {
    return this.entries.length
  }

  /**
   * 登记一次应用内复制（只应由壳层复制 URL 的入口调用：右键「复制链接地址」、
   * 地址栏复制、壳层菜单复制）。
   *
   * 同一规范化 URL 重复复制时只保留最新一条；超出上限时丢最久未使用的一条。
   */
  registerCopiedUrl(source: ClipboardCopySource, now: number = this.clock.now()): void {
    const fromSessionId = requireNonEmptyString(source.fromSessionId, 'fromSessionId').trim()
    const url = normalizeForRegistry(source.url)
    this.pruneExpired(now)
    const existingIndex = this.entries.findIndex((entry) => entry.url === url)
    if (existingIndex >= 0) this.entries.splice(existingIndex, 1)
    this.entries.unshift({ url, fromSessionId, copiedAt: now })
    if (this.entries.length > this.maxEntries) {
      this.entries.length = this.maxEntries
    }
  }

  /**
   * 解析地址栏粘贴路由（I8）：
   * - 无匹配登记 / 已过期 → `direct`（正常导航）；
   * - 匹配且来源会话 === 目标会话 → `direct`（同身份直通）；
   * - 匹配且来源会话 !== 目标会话 → `confirm`（拦截直接导航，弹轻量路由确认框）。
   */
  resolvePaste(request: ClipboardPasteRequest, now: number = this.clock.now()): ClipboardPasteDecision {
    const toSessionId = requireNonEmptyString(request.toSessionId, 'toSessionId').trim()
    const url = normalizeForRegistry(request.url)
    this.pruneExpired(now)
    const index = this.entries.findIndex((entry) => entry.url === url)
    const entry = index >= 0 ? this.entries[index] : undefined
    if (entry === undefined) return { action: 'direct' }
    // 命中即视为一次使用（LRU 触达刷新），TTL 仍按复制时间计算
    if (index > 0) {
      this.entries.splice(index, 1)
      this.entries.unshift(entry)
    }
    if (entry.fromSessionId === toSessionId) return { action: 'direct' }
    return {
      action: 'confirm',
      fromSessionId: entry.fromSessionId,
      options: [...CLIPBOARD_PASTE_OPTIONS],
    }
  }

  /** 当前仍然有效的登记条数（TTL 惰性清理后），壳层设置页诊断用。 */
  activeCount(now: number = this.clock.now()): number {
    this.pruneExpired(now)
    return this.entries.length
  }

  /** 清空登记簿（设置页「清除复制来源记录」或退出登录时调用）。 */
  clear(): void {
    this.entries.length = 0
  }

  /** 惰性淘汰过期条目：`now - copiedAt > CLIPBOARD_SOURCE_TTL_MS` 视为未登记。 */
  private pruneExpired(now: number): void {
    for (let index = this.entries.length - 1; index >= 0; index -= 1) {
      const entry = this.entries[index]
      if (entry === undefined) continue
      if (now - entry.copiedAt > this.ttlMs) this.entries.splice(index, 1)
    }
  }
}
