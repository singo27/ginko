/**
 * 页面探针引用身份与文档代次管理（纯逻辑，零 Electron / Node 依赖）。
 *
 * 设计要点（decisions/0058、docs/design/02-control/mcp-protocol.md）：
 * - 以 `WeakMap<Element, string>` + 单调递增序号为同一文档内的 DOM 元素绑定稳定 `localRef`（`e1`, `e2`, ...）；
 * - 反复 `collectSnapshot` 绝不清空 `elementToRef`、绝不重置序号，只清理 `refMap` 中已脱离 DOM 的死条目；
 * - 同步维护 `refMetaMap`（`(role, name, nth)`）供第二波同文档失效自愈使用；
 * - 对外发射带紧凑代次前缀的引用 `${docGen}:${localRef}`；解析时强校代次前缀（不匹配立判 `docgen_mismatch`），
 *   同时兼容无前缀旧 `eN` 仅作同文档解析。
 */

import { safeIsConnected } from './probe-safe-dom'

export type RefMeta = {
  role: string
  name: string
  nth: number
}

export type ParsedRef =
  | { valid: true; docGenMatched: boolean; docGen: string | null; localRef: string }
  | { valid: false; docGenMatched: false; docGen: string | null; localRef: '' }

export type ResolvedRefEntry =
  | { status: 'ok'; localRef: string; element: Element; meta: RefMeta | undefined }
  | { status: 'disconnected'; localRef: string; meta: RefMeta | undefined }
  | { status: 'docgen_mismatch'; docGen: string; localRef: string }
  | { status: 'missing'; localRef: string }
  | { status: 'invalid' }

const RAND4_SPACE = 36 ** 4

/** 生成紧凑文档代次：`g<ts36><rand4>`（无冒号，纯 `[a-z0-9]`）。 */
export function generateDocGen(now: number = Date.now(), random: () => number = Math.random): string {
  const ts = Math.max(0, Math.floor(now)).toString(36)
  const clamped = Math.min(0.999999999, Math.max(0, random()))
  const rand = Math.floor(clamped * RAND4_SPACE)
    .toString(36)
    .padStart(4, '0')
  return `g${ts}${rand}`
}

/**
 * 解析元素引用：
 * - `<docGen>:<localRef>`：若前缀与 `currentDocGen` 不等，`docGenMatched` 为 `false`；
 * - 裸 `<localRef>`（如 `e12`）：保持同文档向后兼容，`docGen` 为 `null`、`docGenMatched` 为 `true`；
 * - 空串、空前缀、空本地引用或多余冒号一律判 `valid: false`。
 */
export function parseRef(rawRef: string, currentDocGen: string): ParsedRef {
  const trimmed = rawRef.trim()
  if (trimmed === '') {
    return { valid: false, docGenMatched: false, docGen: null, localRef: '' }
  }
  const colonIndex = trimmed.indexOf(':')
  if (colonIndex === -1) {
    return { valid: true, docGenMatched: true, docGen: null, localRef: trimmed }
  }
  const prefix = trimmed.slice(0, colonIndex)
  const localRef = trimmed.slice(colonIndex + 1)
  if (prefix === '' || localRef === '' || localRef.includes(':')) {
    return { valid: false, docGenMatched: false, docGen: prefix === '' ? null : prefix, localRef: '' }
  }
  return {
    valid: true,
    docGenMatched: prefix === currentDocGen,
    docGen: prefix,
    localRef,
  }
}

const MAX_DETACHED_REF_META = 4_000

export class ProbeRefStore {
  readonly docGen: string
  private readonly elementToRef = new WeakMap<Element, string>()
  private nextRefSeq = 0
  private readonly refMap = new Map<string, Element>()
  private readonly refMetaMap = new Map<string, RefMeta>()
  /** 记录在快照中出现过同名 `(role, name)` 冲突的 `localRef`，禁止跨行误自愈（宁停不猜）。 */
  private readonly ambiguousRefs = new Set<string>()

  constructor(docGen: string = generateDocGen()) {
    this.docGen = docGen
  }

  /** 仅移除已脱离 DOM（`!el.isConnected`）的条目；不清空 `elementToRef`，不重置递增序号，有界淘汰陈旧离线元数据。 */
  pruneDisconnected(): void {
    for (const [localRef, element] of this.refMap) {
      if (!safeIsConnected(element)) {
        this.refMap.delete(localRef)
      }
    }
    let detachedCount = this.refMetaMap.size - this.refMap.size
    if (detachedCount > MAX_DETACHED_REF_META) {
      for (const localRef of this.refMetaMap.keys()) {
        if (detachedCount <= MAX_DETACHED_REF_META) break
        if (!this.refMap.has(localRef)) {
          this.refMetaMap.delete(localRef)
          this.ambiguousRefs.delete(localRef)
          detachedCount -= 1
        }
      }
    }
  }

  /**
   * 预览候选引用（不产生任何副作用）：用于截断前估算序列化字节数，
   * 确保超限未被发出的节点不会写入 `refMap` 或消耗递增序号。
   */
  peekCandidateRef(element: Element): { localRef: string; qualifiedRef: string; isNew: boolean } {
    const existing = this.elementToRef.get(element)
    if (existing !== undefined) {
      return { localRef: existing, qualifiedRef: `${this.docGen}:${existing}`, isNew: false }
    }
    const localRef = `e${this.nextRefSeq + 1}`
    return { localRef, qualifiedRef: `${this.docGen}:${localRef}`, isNew: true }
  }

  /** 确认节点将被发出后提交映射与 `(role, name, nth)` 元数据。 */
  commitRef(
    element: Element,
    meta: RefMeta,
    options?: { preserveAmbiguous?: boolean },
  ): { localRef: string; qualifiedRef: string } {
    let localRef = this.elementToRef.get(element)
    if (localRef === undefined) {
      this.nextRefSeq += 1
      localRef = `e${this.nextRefSeq}`
      this.elementToRef.set(element, localRef)
    }
    this.refMap.set(localRef, element)
    this.refMetaMap.set(localRef, { role: meta.role, name: meta.name, nth: meta.nth })
    if (meta.nth > 0) {
      this.ambiguousRefs.add(localRef)
    } else if (options?.preserveAmbiguous !== true) {
      this.ambiguousRefs.delete(localRef)
    }
    return { localRef, qualifiedRef: `${this.docGen}:${localRef}` }
  }

  /** 标记该引用在快照中曾与其它节点同名冲突（含 `nth: 0` 首节点），自愈时严禁跨节点重绑。 */
  markAmbiguous(localRef: string): void {
    this.ambiguousRefs.add(localRef)
  }

  isAmbiguous(localRef: string): boolean {
    return this.ambiguousRefs.has(localRef)
  }

  /** 判断候选元素是否已归属另一个活跃或曾分配的 `localRef`（防删除行后把旧 ref 重绑到另一行）。 */
  isElementBoundToOtherRef(element: Element, selfLocalRef: string): boolean {
    const existing = this.elementToRef.get(element)
    return existing !== undefined && existing !== selfLocalRef
  }

  /** 同文档失效自愈成功后将原 `localRef` 重新绑定到唯一可见替代节点并刷新元数据。 */
  rebindRef(localRef: string, element: Element, meta: RefMeta): void {
    this.refMap.set(localRef, element)
    if (!this.elementToRef.has(element)) {
      this.elementToRef.set(element, localRef)
    }
    this.refMetaMap.set(localRef, { role: meta.role, name: meta.name, nth: meta.nth })
  }

  /** 按原始引用解析目标元素：代次失配立返 `docgen_mismatch`，脱离 DOM 时顺带清理并返 `disconnected`。 */
  resolveRef(rawRef: string): ResolvedRefEntry {
    const parsed = parseRef(rawRef, this.docGen)
    if (!parsed.valid) return { status: 'invalid' }
    if (!parsed.docGenMatched) {
      return { status: 'docgen_mismatch', docGen: parsed.docGen ?? '', localRef: parsed.localRef }
    }
    const element = this.refMap.get(parsed.localRef)
    const meta = this.refMetaMap.get(parsed.localRef)
    if (element === undefined) {
      return meta !== undefined
        ? { status: 'disconnected', localRef: parsed.localRef, meta }
        : { status: 'missing', localRef: parsed.localRef }
    }
    if (!safeIsConnected(element)) {
      this.refMap.delete(parsed.localRef)
      return { status: 'disconnected', localRef: parsed.localRef, meta }
    }
    return { status: 'ok', localRef: parsed.localRef, element, meta }
  }

  getMeta(localRef: string): RefMeta | undefined {
    return this.refMetaMap.get(localRef)
  }

  hasLocalRef(localRef: string): boolean {
    return this.refMap.has(localRef)
  }

  activeRefCount(): number {
    return this.refMap.size
  }

  /** 返回当前文档已分配的最大序号（仅测试/诊断用）。 */
  currentSeq(): number {
    return this.nextRefSeq
  }
}
