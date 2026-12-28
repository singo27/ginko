/**
 * 页面探针核心引擎（纯逻辑 + 可注入 DOM 环境，零 Electron / Node 依赖）。
 *
 * 职责（decisions/0058、docs/design/02-control/mcp-protocol.md §3.3 / §6）：
 * - 管理同文档稳定引用与代次校验（`ProbeRefStore`），支持同文档唯一 `(role, name, nth)` 失效自愈；
 * - 产出结构化快照（支持 `mode: 'interactive' | 'full'`、同名 `nth` 消歧与准确截断统计，未发出节点不进 `refMap`）；
 * - 产出隔离世界正文/标题大纲阅读通道（`read`，S1/I20 原地脱敏）；
 * - 处理 `resolve` / `read` / `verify-value` / `select-option` / `sensitive-rects` / `find-text` / `wait-check` / `set-controlled` / `ping`。
 */
import {
  PAGE_SNAPSHOT_MAX_CHARS,
  PAGE_SNAPSHOT_MAX_NODES,
  SNAPSHOT_RING_CACHE_SIZE,
  computeIncrementalSnapshotDiff,
  countCaseInsensitiveMatches,
  estimateSnapshotNodeChars,
  parseSnapshotIdDocGen,
  type ProbeDiscardCheckResult,
  type ProbeErrorCode,
  type ProbeFindTextResult,
  type ProbeFocusResult,
  type ProbeFrameLocateResult,
  type ProbeFrameMetaResult,
  type ProbeReadResult,
  type ProbeRequest,
  type ProbeResolveResult,
  type ProbeResponse,
  type ProbeSensitiveRects,
  type ProbeSnapshot,
  type ProbeSnapshotDiff,
  type ProbeSnapshotDiffFallbackReason,
  type ProbeSnapshotNode,
  type ProbeWaitCheckResult,
} from '@ginko/desktop-contracts'
import {
  accessibleName,
  applyFocusMode,
  collectSensitiveRects,
  collectSnapshotCandidates,
  collectVisibleTextDeep,
  isElementContentEditable,
  isElementVisible,
  normalizeText,
  querySelectorVisibleDeep,
  resolveElementActionability,
  roleOf,
  sensitivityOf,
  valueOf,
  withProbePassCache,
  type FocusMode,
  type SnapshotMode,
} from './probe-dom'
import { getSelfChildIndex, locateChildFrame, type FrameLocateQuery } from './probe-frame'
import { collectPageRead, type ReadOptions } from './probe-read'
import { ProbeRefStore, type RefMeta } from './probe-refs'
import {
  safeAddEventListener,
  safeDocumentBody,
  safeDocumentElement,
  safeDocumentTitle,
  safeGetAttribute,
  safeGetRootNode,
  safeHasAttribute,
  safeIsConnected,
  safeRemoveEventListener,
  safeShadowRoot,
  safeStyleSheets,
  safeTagName,
  safeTextContent,
} from './probe-safe-dom'

export type ProbeEnvironment = {
  document: Document
  window: Window
  location?: { href: string; origin: string }
  docGen?: string
}

export type SnapshotOptions = {
  maxNodes?: number
  maxChars?: number
  mode?: SnapshotMode
  rootRef?: string
  maxDepth?: number
  sinceSnapshotId?: string
  sinceDocGen?: string
  sinceEpoch?: number
  includeDiff?: boolean
}

export class ProbeRequestError extends Error {
  readonly code: ProbeErrorCode

  constructor(code: ProbeErrorCode, message: string) {
    super(message)
    this.name = 'ProbeRequestError'
    this.code = code
  }
}

export type ResolveOptions = {
  focus?: boolean
  focusMode?: FocusMode
  allowHeal?: boolean
}

const FIRST_NTH_FIELD_CHARS = ',"nth":0'.length

function buildSnapshotNode(
  element: Element,
  ref: string,
  win: Window,
  forcedRole?: string,
  nth?: number,
  truncatedChildren?: number,
): ProbeSnapshotNode {
  const sensitivity = sensitivityOf(element)
  const tag = safeTagName(element).toLowerCase()
  const node: ProbeSnapshotNode = {
    ref,
    tag,
    role: roleOf(element, forcedRole),
    name: accessibleName(element, win),
    sensitivity,
  }
  const value = valueOf(element, sensitivity)
  if (value !== undefined) node.value = value
  if (tag === 'a' && sensitivity === 'none') {
    const rawHref = (element as HTMLAnchorElement).href
    const href =
      typeof rawHref === 'string'
        ? rawHref
        : typeof (rawHref as { baseVal?: unknown } | undefined)?.baseVal === 'string'
          ? (rawHref as { baseVal: string }).baseVal
          : (safeGetAttribute(element, 'href') ?? safeGetAttribute(element, 'xlink:href') ?? '')
    if (href !== '') node.href = href.slice(0, 2000)
  }
  if (tag === 'input' || tag === 'button' || tag === 'select' || tag === 'textarea') {
    const control = element as HTMLInputElement | HTMLButtonElement | HTMLSelectElement | HTMLTextAreaElement
    if (Boolean(control.disabled) || safeHasAttribute(element, 'disabled')) node.disabled = true
  }
  if (safeGetAttribute(element, 'aria-disabled') === 'true') {
    node.disabled = true
  }
  if (tag === 'input') {
    const input = element as HTMLInputElement
    const type = (safeGetAttribute(element, 'type') ?? 'text').toLowerCase()
    if (type === 'checkbox' || type === 'radio') node.checked = Boolean(input.checked)
  } else if (node.role === 'checkbox' || node.role === 'radio' || node.role === 'switch') {
    const ariaChecked = safeGetAttribute(element, 'aria-checked')
    if (ariaChecked === 'true') node.checked = true
    else if (ariaChecked === 'false') node.checked = false
  }
  if (nth !== undefined) node.nth = nth
  if (truncatedChildren !== undefined && truncatedChildren > 0) {
    node.truncatedChildren = truncatedChildren
  }
  return node
}

function normalizeResolveOptions(options: ResolveOptions | boolean | undefined): {
  focusMode: FocusMode
  allowHeal: boolean
} {
  if (typeof options === 'boolean') {
    return { focusMode: options ? 'select-all' : 'none', allowHeal: false }
  }
  const focusMode: FocusMode = options?.focusMode ?? (options?.focus === true ? 'select-all' : 'none')
  return {
    focusMode,
    allowHeal: options?.allowHeal === true,
  }
}

function blockDragDrop(event: Event): void {
  event.preventDefault()
  event.stopPropagation()
}

const NON_EDITABLE_ACTIVE_INPUT_TYPES = new Set(['hidden', 'button', 'submit', 'reset'])
const DIRTY_INPUT_EVENTS = ['input', 'change', 'paste'] as const

const docActiveElementGetter =
  typeof Document !== 'undefined'
    ? (() => {
        try {
          const desc =
            Object.getOwnPropertyDescriptor(Document.prototype, 'activeElement') ??
            Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Document.prototype) ?? {}, 'activeElement')
          return typeof desc?.get === 'function' ? (desc.get as (this: Document) => Element | null) : null
        } catch {
          return null
        }
      })()
    : null

const shadowActiveElementGetter =
  typeof ShadowRoot !== 'undefined'
    ? (() => {
        try {
          const desc =
            Object.getOwnPropertyDescriptor(ShadowRoot.prototype, 'activeElement') ??
            Object.getOwnPropertyDescriptor(Object.getPrototypeOf(ShadowRoot.prototype) ?? {}, 'activeElement')
          return typeof desc?.get === 'function' ? (desc.get as (this: ShadowRoot) => Element | null) : null
        } catch {
          return null
        }
      })()
    : null

function readRootActiveElement(root: Document | ShadowRoot): Element | null {
  if (typeof Document !== 'undefined' && root instanceof Document && docActiveElementGetter !== null) {
    return docActiveElementGetter.call(root)
  }
  if (typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot && shadowActiveElementGetter !== null) {
    return shadowActiveElementGetter.call(root)
  }
  const raw = (root as { activeElement?: unknown }).activeElement
  if (raw === null || raw === undefined || typeof raw !== 'object') return null
  return safeTagName(raw as Element) !== '' ? (raw as Element) : null
}

function isActiveEditableControl(element: Element): boolean {
  const tag = safeTagName(element).toLowerCase()
  if (tag === '') return false
  if (tag === 'textarea' || tag === 'select') return true
  if (tag === 'input') {
    const type = (safeGetAttribute(element, 'type') ?? 'text').toLowerCase()
    return !NON_EDITABLE_ACTIVE_INPUT_TYPES.has(type)
  }
  return isElementContentEditable(element)
}

function hasActiveEditableElement(doc: Document): boolean {
  let current = readRootActiveElement(doc)
  const visited = new Set<Element>()
  while (current !== null && !visited.has(current)) {
    visited.add(current)
    if (isActiveEditableControl(current)) return true
    const shadow = safeShadowRoot(current)
    if (shadow === null) break
    const inner = readRootActiveElement(shadow)
    if (inner === null || inner === current) break
    current = inner
  }
  return false
}

type TrackedControlState = {
  element: Element
  sensitivity: ProbeSnapshotNode['sensitivity']
  checkable: boolean
  value: string | undefined
  checked: boolean | undefined
  disabled: boolean | undefined
}

type CachedSnapshotEntry = {
  key: string
  domRevision: number
  epoch: number
  url: string
  title: string
  styleFingerprint: string
  snapshot: ProbeSnapshot
  nodesByRef: Map<string, ProbeSnapshotNode>
  trackedControls: TrackedControlState[]
}

function fnv1aUpdate(hash: number, str: string): number {
  let h = hash
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/**
 * 轻量 CSSOM 样式表指纹（BR-PRB3）：检测 `insertRule` / `deleteRule` / `sheet.disabled` /
 * `adoptedStyleSheets` / 规则原地修改等不触发 `MutationObserver` 的可见性变化。
 */
function computeStyleSheetsFingerprint(doc: Document): string {
  const sheets: CSSStyleSheet[] = [...safeStyleSheets(doc)]
  const adopted = (doc as { adoptedStyleSheets?: unknown }).adoptedStyleSheets
  if (Array.isArray(adopted)) {
    for (const s of adopted) {
      if (s !== null && typeof s === 'object') sheets.push(s as CSSStyleSheet)
    }
  }
  if (sheets.length === 0) return '0'
  const parts: string[] = [String(sheets.length)]
  for (let i = 0; i < sheets.length; i += 1) {
    const sheet = sheets[i]
    if (sheet === undefined || sheet === null) continue
    const disabled = sheet.disabled === true ? '1' : '0'
    let ruleSig = 'x'
    try {
      const rules = sheet.cssRules
      if (rules !== null && rules !== undefined) {
        const len = rules.length
        let h = 0x811c9dc5
        if (len <= 256) {
          for (let j = 0; j < len; j += 1) {
            const cssText = rules[j]?.cssText
            if (typeof cssText === 'string') h = fnv1aUpdate(h, cssText)
          }
        } else {
          const sampleIndices = [0, len >> 2, len >> 1, (len * 3) >> 2, len - 1]
          for (const idx of sampleIndices) {
            const cssText = rules[idx]?.cssText
            if (typeof cssText === 'string') h = fnv1aUpdate(h, cssText)
          }
        }
        ruleSig = `${len}:${h.toString(16)}`
      }
    } catch {
      // 跨源样式表访问 cssRules 抛 SecurityError，保留 disabled 标记
      ruleSig = 'xo'
    }
    parts.push(`${i}:${disabled}:${ruleSig}`)
  }
  return parts.join('|')
}

type SnapshotRingEntry = {
  snapshotId: string
  nodesByRef: Map<string, ProbeSnapshotNode>
}

export class ProbeEngine {
  readonly refStore: ProbeRefStore
  private readonly doc: Document
  private readonly win: Window
  private readonly loc: { href: string; origin: string }
  private controlledMode = false
  private dirtyUserInput = false
  private dirtyListenersInstalled = false
  private domRevision = 1
  private snapshotEpoch = 0
  private snapshotSeq = 0
  private readonly snapshotRing: SnapshotRingEntry[] = []
  private domObserverActive = false
  private domObserverAttempted = false
  private domObserver: MutationObserver | null = null
  private domWindowCleanup: (() => void) | null = null
  private cachedSnapshot: CachedSnapshotEntry | null = null

  constructor(env: ProbeEnvironment) {
    this.doc = env.document
    this.win = env.window
    this.loc = env.location ?? env.window.location ?? { href: '', origin: '' }
    this.refStore = new ProbeRefStore(env.docGen)
    this.installDirtyInputListeners()
  }

  /**
   * 懒挂载被动 DOM 变更追踪器（见 `docs/design/02-control/mcp-protocol.md` §3.3）：
   * 仅在首次 `collectSnapshot` 且运行环境提供原生 `MutationObserver` 时启用快照缓存，
   * 既避免纯人工浏览标签页挂载冗余 Observer，也避免无 Observer 的精简测试桩出现假命中；
   * 任一 DOM / 输入 / 视口 / 路由变化即递增 `domRevision`。
   */
  private ensureDomRevisionTracker(): void {
    if (this.domObserverAttempted) return
    this.domObserverAttempted = true
    const winWithObserver = this.win as unknown as { MutationObserver?: typeof MutationObserver }
    const ObserverCtor =
      typeof winWithObserver.MutationObserver === 'function'
        ? winWithObserver.MutationObserver
        : typeof MutationObserver === 'function'
          ? MutationObserver
          : null
    const root = safeDocumentElement(this.doc) ?? safeDocumentBody(this.doc) ?? this.doc
    if (ObserverCtor === null || root === null || root === undefined) return
    try {
      const observer = new ObserverCtor(() => {
        this.domRevision += 1
      })
      observer.observe(root, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true,
      })
      this.domObserver = observer
      this.domObserverActive = true
    } catch {
      this.domObserverActive = false
      return
    }
    const addListener = (this.win as { addEventListener?: Window['addEventListener'] }).addEventListener
    const removeListener = (this.win as { removeEventListener?: Window['removeEventListener'] }).removeEventListener
    if (typeof addListener === 'function') {
      const bump = (): void => {
        this.domRevision += 1
      }
      const events = ['input', 'change', 'resize', 'hashchange', 'popstate'] as const
      for (const eventName of events) {
        addListener.call(this.win, eventName, bump, { capture: true, passive: true })
      }
      this.domWindowCleanup =
        typeof removeListener === 'function'
          ? () => {
              for (const eventName of events) {
                removeListener.call(this.win, eventName, bump, true)
              }
            }
          : null
    }
  }

  private trackedControlsUnchanged(tracked: readonly TrackedControlState[]): boolean {
    for (const item of tracked) {
      const el = item.element
      if (!safeIsConnected(el)) return false
      if (valueOf(el, item.sensitivity) !== item.value) return false
      const control = el as HTMLInputElement | HTMLButtonElement | HTMLSelectElement | HTMLTextAreaElement
      const propDisabled = Boolean(control.disabled)
      if (propDisabled && item.disabled !== true) return false
      if (
        !propDisabled &&
        item.disabled === true &&
        !safeHasAttribute(el, 'disabled') &&
        safeGetAttribute(el, 'aria-disabled') !== 'true'
      ) {
        return false
      }
      if (item.checkable && Boolean((el as HTMLInputElement).checked) !== item.checked) return false
    }
    return true
  }

  /** 主动标记 DOM 已变化（供内部动作与测试调用）。 */
  markDomDirty(): void {
    this.domRevision += 1
  }

  /** 释放 DOM 变更观察器与窗口事件监听。 */
  disposeObserver(): void {
    this.domObserver?.disconnect()
    this.domObserver = null
    this.domWindowCleanup?.()
    this.domWindowCleanup = null
    this.domObserverActive = false
    this.domObserverAttempted = false
  }

  /** 在隔离世界 `window` 上幂等挂载被动受信任输入监听（零 Main World 污染，S5 / I22）。 */
  installDirtyInputListeners(target: { addEventListener?: Window['addEventListener'] } = this.win): void {
    if (this.dirtyListenersInstalled) return
    const addListener = target.addEventListener
    if (typeof addListener !== 'function') return
    this.dirtyListenersInstalled = true
    const onTrustedEdit = (event: Event): void => {
      if (event.isTrusted) {
        this.markUserInputDirty()
      }
    }
    for (const eventName of DIRTY_INPUT_EVENTS) {
      addListener.call(target, eventName, onTrustedEdit, { capture: true, passive: true })
    }
  }

  /** 记录当前文档实例曾发生过受信任用户输入（`input` / `change` / `paste`），供闲置丢弃安全检查使用。 */
  markUserInputDirty(): void {
    this.dirtyUserInput = true
  }

  /** 隔离世界闲置丢弃安全检查：是否存在脏用户输入或当前聚焦可编辑控件。 */
  checkDiscardState(): ProbeDiscardCheckResult {
    return {
      dirtyUserInput: this.dirtyUserInput,
      activeEditable: hasActiveEditableElement(this.doc),
    }
  }

  get docGen(): string {
    return this.refStore.docGen
  }

  /** 受控标签：阻断拖放 / 外部文件落入页面（人未借出的标签保持原生行为；收回时恢复）。 */
  setControlledMode(controlled: boolean): void {
    if (this.controlledMode === controlled) return
    this.controlledMode = controlled
    if (controlled) {
      safeAddEventListener(this.doc, 'dragover', blockDragDrop, true)
      safeAddEventListener(this.doc, 'drop', blockDragDrop, true)
    } else {
      safeRemoveEventListener(this.doc, 'dragover', blockDragDrop, true)
      safeRemoveEventListener(this.doc, 'drop', blockDragDrop, true)
    }
  }

  private findRingSnapshot(snapshotId: string): SnapshotRingEntry | undefined {
    const target = snapshotId.trim()
    if (target === '') return undefined
    for (let i = this.snapshotRing.length - 1; i >= 0; i -= 1) {
      const entry = this.snapshotRing[i]!
      if (entry.snapshotId === target) return entry
    }
    return undefined
  }

  private recordRingSnapshot(nodes: readonly ProbeSnapshotNode[]): string {
    this.snapshotSeq += 1
    const snapshotId = `${this.docGen}:s${this.snapshotSeq}`
    const nodesByRef = new Map<string, ProbeSnapshotNode>()
    for (const node of nodes) {
      nodesByRef.set(node.ref, node)
    }
    this.snapshotRing.push({ snapshotId, nodesByRef })
    while (this.snapshotRing.length > SNAPSHOT_RING_CACHE_SIZE) {
      this.snapshotRing.shift()
    }
    return snapshotId
  }

  private finalizeIncrementalSnapshot(
    baseSnapshot: ProbeSnapshot,
    fullNodes: readonly ProbeSnapshotNode[],
    sinceSnapshotId: string | undefined,
  ): ProbeSnapshot {
    const matchedBase = sinceSnapshotId !== undefined ? this.findRingSnapshot(sinceSnapshotId) : undefined
    const snapshotId = this.recordRingSnapshot(fullNodes)
    if (sinceSnapshotId === undefined) {
      return { ...baseSnapshot, snapshotId }
    }
    if (matchedBase !== undefined) {
      return {
        ...baseSnapshot,
        snapshotId,
        nodes: [],
        diff: computeIncrementalSnapshotDiff(matchedBase.snapshotId, matchedBase.nodesByRef, fullNodes),
      }
    }
    const baseDocGen = parseSnapshotIdDocGen(sinceSnapshotId)
    const diffFallbackReason: ProbeSnapshotDiffFallbackReason =
      baseDocGen !== null && baseDocGen !== this.docGen ? 'navigated' : 'base_not_found'
    return {
      ...baseSnapshot,
      snapshotId,
      diffFallbackReason,
    }
  }

  collectSnapshot(
    options: SnapshotOptions & { includeDiff: true },
  ): ProbeSnapshot & { diff?: ProbeSnapshotDiff & { updated: ProbeSnapshotNode[] } }
  collectSnapshot(options?: SnapshotOptions): ProbeSnapshot
  collectSnapshot(options?: SnapshotOptions): ProbeSnapshot {
    if (options?.maxDepth !== undefined) {
      if (!Number.isInteger(options.maxDepth) || options.maxDepth < 1) {
        throw new ProbeRequestError('INVALID_INPUT', 'maxDepth 必须为大于等于 1 的正整数')
      }
    }
    let rootElement: Element | undefined
    let rootLocalRef = ''
    if (options?.rootRef !== undefined) {
      const resolvedRoot = this.refStore.resolveRef(options.rootRef)
      if (resolvedRoot.status === 'docgen_mismatch' || resolvedRoot.status === 'disconnected') {
        throw new ProbeRequestError('STALE_REF', `子树根引用已失效：${options.rootRef}`)
      }
      if (resolvedRoot.status !== 'ok') {
        throw new ProbeRequestError('NOT_FOUND', `子树根引用不存在：${options.rootRef}`)
      }
      rootElement = resolvedRoot.element
      rootLocalRef = resolvedRoot.localRef
    }

    this.ensureDomRevisionTracker()
    // 排空尚未进入微任务回调的同步 DOM 变更，杜绝同帧突变后的假命中。
    if (typeof this.domObserver?.takeRecords === 'function') {
      try {
        if (this.domObserver.takeRecords().length > 0) this.domRevision += 1
      } catch {
        // 精简测试桩不支持时忽略
      }
    }
    const rawMaxNodes = options?.maxNodes
    const maxNodes =
      rawMaxNodes !== undefined && Number.isFinite(rawMaxNodes)
        ? Math.min(PAGE_SNAPSHOT_MAX_NODES, Math.max(1, Math.floor(rawMaxNodes)))
        : PAGE_SNAPSHOT_MAX_NODES
    const rawMaxChars = options?.maxChars
    const maxChars =
      rawMaxChars !== undefined && Number.isFinite(rawMaxChars)
        ? Math.min(PAGE_SNAPSHOT_MAX_CHARS, Math.max(256, Math.floor(rawMaxChars)))
        : PAGE_SNAPSHOT_MAX_CHARS
    const mode: SnapshotMode = options?.mode === 'full' ? 'full' : 'interactive'
    const maxDepth = options?.maxDepth
    const cacheKey = `${mode}|${maxNodes}|${maxChars}|${maxDepth ?? ''}|${rootLocalRef}`
    const currentUrl = this.loc.href
    const currentTitle = safeDocumentTitle(this.doc)
    const currentStyleFingerprint = computeStyleSheetsFingerprint(this.doc)

    const cached = this.cachedSnapshot
    if (
      this.domObserverActive &&
      cached !== null &&
      cached.key === cacheKey &&
      cached.domRevision === this.domRevision &&
      cached.url === currentUrl &&
      cached.title === currentTitle &&
      cached.styleFingerprint === currentStyleFingerprint &&
      this.trackedControlsUnchanged(cached.trackedControls)
    ) {
      if (
        options?.sinceSnapshotId === undefined &&
        options?.sinceDocGen === this.docGen &&
        options?.sinceEpoch === cached.epoch
      ) {
        return {
          ...cached.snapshot,
          nodes: [],
          snapshotEpoch: cached.epoch,
          unchanged: true,
        }
      }
      return this.finalizeIncrementalSnapshot(cached.snapshot, cached.snapshot.nodes, options?.sinceSnapshotId)
    }

    const prevForDiff =
      options?.sinceSnapshotId === undefined &&
      options?.includeDiff === true &&
      cached !== null &&
      cached.key === cacheKey &&
      options.sinceDocGen === this.docGen &&
      options.sinceEpoch === cached.epoch
        ? cached
        : null

    const revBefore = this.domRevision
    const fresh = withProbePassCache(() =>
      this.collectSnapshotUncached(mode, maxNodes, maxChars, rootElement, maxDepth),
    )
    const nextEpoch = (this.snapshotEpoch += 1)
    const baseWithEpoch: ProbeSnapshot = {
      ...fresh.snapshot,
      snapshotEpoch: nextEpoch,
    }

    if (this.domObserverActive && !fresh.sawOpenShadowRoot && revBefore === this.domRevision) {
      const nodesByRef = new Map<string, ProbeSnapshotNode>()
      for (const node of fresh.snapshot.nodes) nodesByRef.set(node.ref, node)
      this.cachedSnapshot = {
        key: cacheKey,
        domRevision: revBefore,
        epoch: nextEpoch,
        url: fresh.snapshot.url,
        title: fresh.snapshot.title,
        styleFingerprint: currentStyleFingerprint,
        snapshot: baseWithEpoch,
        nodesByRef,
        trackedControls: fresh.trackedControls,
      }
    } else {
      this.cachedSnapshot = null
    }

    const finalized = this.finalizeIncrementalSnapshot(baseWithEpoch, fresh.snapshot.nodes, options?.sinceSnapshotId)
    if (prevForDiff !== null) {
      const legacyDiff = computeIncrementalSnapshotDiff(
        prevForDiff.snapshot.snapshotId ?? `${this.docGen}:s${prevForDiff.epoch}`,
        prevForDiff.nodesByRef,
        fresh.snapshot.nodes,
      )
      return {
        ...finalized,
        diff: Object.assign(legacyDiff, { updated: legacyDiff.changed }),
      }
    }
    return finalized
  }

  private collectSnapshotUncached(
    mode: SnapshotMode,
    maxNodes: number,
    maxChars: number,
    rootElement?: Element,
    maxDepth?: number,
  ): {
    snapshot: ProbeSnapshot
    sawOpenShadowRoot: boolean
    trackedControls: TrackedControlState[]
  } {
    // 只清理已脱离 DOM 的条目，绝不清空 WeakMap 映射与单调递增序号
    this.refStore.pruneDisconnected()
    const isScoped = rootElement !== undefined || maxDepth !== undefined

    const walkMeta: { sawOpenShadowRoot: boolean; truncatedChildren?: number } = { sawOpenShadowRoot: false }
    const candidates = collectSnapshotCandidates(this.doc, this.win, mode, walkMeta, {
      ...(rootElement !== undefined ? { rootElement } : {}),
      ...(maxDepth !== undefined ? { maxDepth } : {}),
    })
    const nodes: ProbeSnapshotNode[] = []
    const trackedControls: TrackedControlState[] = []
    let sawOpenShadowRoot = walkMeta.sawOpenShadowRoot
    const roleNameCounts = new Map<string, number>()
    const firstEmittedByKey = new Map<string, { node: ProbeSnapshotNode; localRef: string }>()

    let chars = 0
    let truncated = (walkMeta.truncatedChildren ?? 0) > 0
    let omittedNodes = 0
    let omittedChars = 0

    for (const candidate of candidates) {
      if (!sawOpenShadowRoot) {
        if (safeShadowRoot(candidate.element) !== null) {
          sawOpenShadowRoot = true
        } else {
          const rootNode = safeGetRootNode(candidate.element)
          if (rootNode !== null && rootNode !== this.doc) sawOpenShadowRoot = true
        }
      }
      const preview = this.refStore.peekCandidateRef(candidate.element)
      const role = roleOf(candidate.element, candidate.forcedRole)
      const name = accessibleName(candidate.element, this.win)
      const key = `${role}\u0000${name}`
      const nextNth = roleNameCounts.get(key) ?? 0
      // 仅当同名冲突（>= 2 个已发出节点共享 (role, name)）时才把 nth 写入 node；
      // 第 2 个同名节点同时计入补写首节点 `,"nth":0` 所需的字节预算，保证总字节不超 maxChars。
      const node = buildSnapshotNode(
        candidate.element,
        preview.qualifiedRef,
        this.win,
        candidate.forcedRole,
        nextNth > 0 ? nextNth : undefined,
        candidate.truncatedChildren,
      )
      const estimated = estimateSnapshotNodeChars(node)
      const extraFirstNthChars = nextNth === 1 ? FIRST_NTH_FIELD_CHARS : 0

      if (nodes.length >= maxNodes || chars + estimated + extraFirstNthChars > maxChars) {
        truncated = true
        omittedNodes += 1
        omittedChars += estimated
        continue
      }

      roleNameCounts.set(key, nextNth + 1)

      const committed = this.refStore.commitRef(
        candidate.element,
        {
          role: node.role,
          name: node.name,
          nth: nextNth,
        },
        { preserveAmbiguous: isScoped },
      )
      node.ref = committed.qualifiedRef

      if (nextNth === 0) {
        firstEmittedByKey.set(key, { node, localRef: committed.localRef })
      } else if (nextNth === 1) {
        const firstEntry = firstEmittedByKey.get(key)
        if (firstEntry !== undefined) {
          firstEntry.node.nth = 0
          this.refStore.markAmbiguous(firstEntry.localRef)
        }
      }

      if (node.tag === 'input' || node.tag === 'textarea' || node.tag === 'select' || node.tag === 'button') {
        const inputType =
          node.tag === 'input' ? (safeGetAttribute(candidate.element, 'type') ?? 'text').toLowerCase() : ''
        trackedControls.push({
          element: candidate.element,
          sensitivity: node.sensitivity,
          checkable: inputType === 'checkbox' || inputType === 'radio',
          value: node.value,
          checked: node.checked,
          disabled: node.disabled,
        })
      }

      chars += estimated + extraFirstNthChars
      nodes.push(node)
    }

    const depthTruncatedCount = walkMeta.truncatedChildren ?? 0

    return {
      snapshot: {
        docGen: this.docGen,
        url: this.loc.href,
        origin: this.loc.origin,
        title: safeDocumentTitle(this.doc),
        nodes,
        truncated,
        omitted: { nodes: omittedNodes, chars: omittedChars },
        ...(depthTruncatedCount > 0 ? { truncatedChildren: depthTruncatedCount } : {}),
      },
      sawOpenShadowRoot,
      trackedControls,
    }
  }

  /** 隔离世界只读正文与标题大纲提取（`page_read`，敏感元素原地脱敏）。 */
  read(options?: ReadOptions): ProbeReadResult {
    return withProbePassCache(() =>
      collectPageRead(this.doc, this.win, options, {
        docGen: this.docGen,
        url: this.loc.href,
        origin: this.loc.origin,
        title: safeDocumentTitle(this.doc),
      }),
    )
  }

  /** 子帧元信息：返回自身在父帧 `window.parent` 中的 `childIndex` 与文档身份（决策 `0059`）。 */
  getFrameMeta(): ProbeFrameMetaResult {
    return {
      docGen: this.docGen,
      childIndex: getSelfChildIndex(this.win),
      origin: this.loc.origin,
      url: this.loc.href,
      title: safeDocumentTitle(this.doc),
    }
  }

  /** 父帧定位子 `<iframe>` 的内容盒、缩放与可选父级遮挡（决策 `0059`）。 */
  locateFrame(query: FrameLocateQuery): ProbeFrameLocateResult {
    return withProbePassCache(() => locateChildFrame(this.doc, this.win, query))
  }

  /** 多帧延迟聚焦：确认整条祖先链可动作后再对子帧目标执行聚焦/选区（决策 `0059`）。 */
  focusRef(rawRef: string, focusMode: 'focus' | 'select-all'): ProbeFocusResult {
    const entry = this.refStore.resolveRef(rawRef)
    if (entry.status !== 'ok') return { focused: false }
    applyFocusMode(entry.element, this.doc, this.win, focusMode)
    return { focused: true }
  }

  collectLiveSensitiveRects(): ProbeSensitiveRects {
    return withProbePassCache(() => ({ rects: collectSensitiveRects(this.doc, this.win) }))
  }

  /**
   * 同文档唯一 `(role, name, nth)` 失效自愈重查：
   * - 仅当 `meta.nth === 0`、该引用未发生过同名冲突（非 ambiguous）、且当前文档中唯一可见匹配未归属其他 `ref` 时命中；
   * - 否则一律返回 `null`（宁停不猜，杜绝删除第 1 行后误点第 2 行）。
   */
  private tryHealDisconnectedRef(localRef: string, meta: RefMeta): Element | null {
    if (meta.nth !== 0 || this.refStore.isAmbiguous(localRef)) return null
    const candidates = collectSnapshotCandidates(this.doc, this.win, 'full')
    const matches: Element[] = []
    for (const candidate of candidates) {
      if (!isElementVisible(candidate.element, this.win)) continue
      if (roleOf(candidate.element, candidate.forcedRole) !== meta.role) continue
      if (accessibleName(candidate.element, this.win) !== meta.name) continue
      matches.push(candidate.element)
      if (matches.length > 1) return null
    }
    if (matches.length !== 1) return null
    const healed = matches[0]!
    if (this.refStore.isElementBoundToOtherRef(healed, localRef)) return null
    this.refStore.rebindRef(localRef, healed, { role: meta.role, name: meta.name, nth: 0 })
    return healed
  }

  resolve(rawRef: string, options?: ResolveOptions | boolean): ProbeResolveResult {
    const { focusMode, allowHeal } = normalizeResolveOptions(options)
    const entry = this.refStore.resolveRef(rawRef)
    if (entry.status === 'ok') {
      return resolveElementActionability(entry.element, this.doc, this.win, focusMode)
    }
    if (entry.status === 'disconnected' && allowHeal && entry.meta !== undefined) {
      const healedElement = this.tryHealDisconnectedRef(entry.localRef, entry.meta)
      if (healedElement !== null) {
        const resolved = resolveElementActionability(healedElement, this.doc, this.win, focusMode)
        return { ...resolved, healed: true }
      }
    }
    return { found: false }
  }

  /** 兼容测试/内部直接按 `focusMode` 求解（等价于 `resolve(rawRef, { focusMode })`）。 */
  resolveDetailed(rawRef: string, focusMode: FocusMode = 'none', allowHeal = false): ProbeResolveResult {
    return this.resolve(rawRef, { focusMode, allowHeal })
  }

  verifyValue(rawRef: string, expected: string): ProbeWaitCheckResult {
    const entry = this.refStore.resolveRef(rawRef)
    if (entry.status !== 'ok') {
      return { found: false, matched: false }
    }
    const element = entry.element
    const tag = safeTagName(element).toLowerCase()
    const actual =
      tag === 'input' || tag === 'textarea' || tag === 'select'
        ? ((element as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement).value ?? '')
        : isElementContentEditable(element)
          ? safeTextContent(element)
          : ''
    return { found: true, matched: actual === expected }
  }

  selectOption(rawRef: string, target: string): ProbeWaitCheckResult {
    const entry = this.refStore.resolveRef(rawRef)
    if (entry.status !== 'ok') {
      return { found: false, matched: false }
    }
    const element = entry.element
    if (safeTagName(element).toLowerCase() !== 'select') {
      return { found: false, matched: false }
    }
    const selectEl = element as HTMLSelectElement
    if (Boolean(selectEl.disabled) || safeHasAttribute(element, 'disabled')) {
      return { found: true, matched: false }
    }
    const options = Array.from(selectEl.options ?? [])
    const option = options.find((opt) => opt.value === target || opt.textContent?.trim() === target)
    if (option === undefined || Boolean(option.disabled) || safeHasAttribute(option, 'disabled')) {
      return { found: true, matched: false }
    }
    selectEl.value = option.value
    this.markDomDirty()
    selectEl.dispatchEvent(new Event('input', { bubbles: true }))
    selectEl.dispatchEvent(new Event('change', { bubbles: true }))
    return { found: true, matched: true }
  }

  /** 遍历可见文本节点（穿透开放 Shadow DOM、排除祖先 display:none 与粘连），大小写不敏感统计匹配数。 */
  countVisibleTextMatches(query: string): ProbeFindTextResult {
    const needle = normalizeText(query)
    if (needle === '') return { matches: 0 }
    const text = withProbePassCache(() => collectVisibleTextDeep(this.doc, this.win))
    return { matches: countCaseInsensitiveMatches(text, needle) }
  }

  /** 隔离世界只读检查 `page_wait` 的出现/消失/开放 Shadow DOM/`refGone` 条件（决策 `0060`，不进 Main World）。 */
  checkWaitCondition(input: {
    text?: string
    textGone?: string
    selector?: string
    selectorGone?: string
    refGone?: string
  }): ProbeWaitCheckResult {
    return withProbePassCache(() => this.checkWaitConditionUncached(input))
  }

  private checkWaitConditionUncached(input: {
    text?: string
    textGone?: string
    selector?: string
    selectorGone?: string
    refGone?: string
  }): ProbeWaitCheckResult {
    const hasText = input.text !== undefined && input.text !== ''
    const hasTextGone = input.textGone !== undefined && input.textGone !== ''
    const hasSelector = input.selector !== undefined && input.selector !== ''
    const hasSelectorGone = input.selectorGone !== undefined && input.selectorGone !== ''
    const hasRefGone = input.refGone !== undefined && input.refGone !== ''

    const visibleText = hasText || hasTextGone ? collectVisibleTextDeep(this.doc, this.win) : ''
    const textNeedle = hasText ? normalizeText(input.text!) : ''
    const textGoneNeedle = hasTextGone ? normalizeText(input.textGone!) : ''
    const textFound = hasText ? (textNeedle === '' ? true : visibleText.includes(textNeedle)) : undefined
    const textGoneOk = hasTextGone ? (textGoneNeedle === '' ? true : !visibleText.includes(textGoneNeedle)) : undefined
    const selectorStatus = hasSelector ? querySelectorVisibleDeep(this.doc, this.win, input.selector!) : undefined
    const selectorFound = selectorStatus !== undefined ? selectorStatus === 'matched' : undefined
    const selectorGoneStatus = hasSelectorGone
      ? querySelectorVisibleDeep(this.doc, this.win, input.selectorGone!)
      : undefined
    // 非法 CSS 选择器严禁在 selectorGone 下误判为已消失（仅严格 `not_matched` 才算满足）
    const selectorGoneOk = selectorGoneStatus !== undefined ? selectorGoneStatus === 'not_matched' : undefined

    let refGoneOk: boolean | undefined
    if (hasRefGone) {
      const entry = this.refStore.resolveRef(input.refGone!)
      refGoneOk = entry.status !== 'ok' || !isElementVisible(entry.element, this.win)
    }

    const matched =
      (textFound ?? true) &&
      (textGoneOk ?? true) &&
      (selectorFound ?? true) &&
      (selectorGoneOk ?? true) &&
      (refGoneOk ?? true)

    return {
      matched,
      ...(textFound !== undefined ? { textFound } : {}),
      ...(textGoneOk !== undefined ? { textGoneOk } : {}),
      ...(selectorFound !== undefined ? { selectorFound } : {}),
      ...(selectorGoneOk !== undefined ? { selectorGoneOk } : {}),
      ...(refGoneOk !== undefined ? { refGoneOk } : {}),
    }
  }

  /**
   * 事件驱动等待观察器（0019 §2.4）：
   * 首检命中立即返回；未命中且环境提供 `MutationObserver` 时挂载有界（≤240ms）DOM 观察并做 12ms 微批合并，
   * 一旦 DOM 变更使条件达成即毫秒级返回，避免主进程 80ms 周期全页轮询。
   */
  observeWaitCondition(
    input: {
      text?: string
      textGone?: string
      selector?: string
      selectorGone?: string
      refGone?: string
    },
    observeMs: number,
  ): Promise<ProbeWaitCheckResult> {
    const initial = this.checkWaitCondition(input)
    const ObserverCtor = (
      this.win as unknown as {
        MutationObserver?: typeof MutationObserver
      }
    ).MutationObserver
    const targetRoot = safeDocumentElement(this.doc) ?? safeDocumentBody(this.doc)
    const budget = Math.min(240, Math.max(0, Math.floor(observeMs)))
    if (
      initial.matched ||
      budget <= 0 ||
      typeof ObserverCtor !== 'function' ||
      targetRoot === null ||
      targetRoot === undefined
    ) {
      return Promise.resolve(initial)
    }
    return new Promise<ProbeWaitCheckResult>((resolve) => {
      let latest = initial
      let settled = false
      let debounceTimer: ReturnType<typeof setTimeout> | null = null
      let observer: MutationObserver | null = null

      const finish = (result: ProbeWaitCheckResult): void => {
        if (settled) return
        settled = true
        clearTimeout(budgetTimer)
        if (debounceTimer !== null) clearTimeout(debounceTimer)
        observer?.disconnect()
        resolve(result)
      }

      const evaluate = (): void => {
        debounceTimer = null
        if (settled) return
        try {
          latest = this.checkWaitCondition(input)
          if (latest.matched) finish(latest)
        } catch {
          finish(latest)
        }
      }

      const budgetTimer = setTimeout(() => {
        if (debounceTimer !== null) {
          clearTimeout(debounceTimer)
          debounceTimer = null
          try {
            latest = this.checkWaitCondition(input)
          } catch {
            // keep latest
          }
        }
        finish(latest)
      }, budget)

      try {
        observer = new ObserverCtor(() => {
          if (settled || debounceTimer !== null) return
          debounceTimer = setTimeout(evaluate, 12)
        })
        observer.observe(targetRoot, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true,
        })
      } catch {
        finish(initial)
      }
    })
  }

  handleRequest(rawRequest: ProbeRequest): ProbeResponse {
    const requestId = rawRequest.requestId
    try {
      if (rawRequest.kind === 'ping') {
        return { requestId, ok: true, result: { docGen: this.docGen } }
      }
      if (rawRequest.kind === 'snapshot') {
        return { requestId, ok: true, result: this.collectSnapshot(rawRequest.options) }
      }
      if (rawRequest.kind === 'read') {
        return { requestId, ok: true, result: this.read(rawRequest.options) }
      }
      if (rawRequest.kind === 'set-controlled') {
        this.setControlledMode(rawRequest.controlled)
        return { requestId, ok: true, result: { docGen: this.docGen } }
      }
      if (rawRequest.kind === 'sensitive-rects') {
        return { requestId, ok: true, result: this.collectLiveSensitiveRects() }
      }
      if (rawRequest.kind === 'find-text') {
        return { requestId, ok: true, result: this.countVisibleTextMatches(rawRequest.query) }
      }
      if (rawRequest.kind === 'wait-check') {
        return {
          requestId,
          ok: true,
          result: this.checkWaitCondition({
            ...(rawRequest.text !== undefined ? { text: rawRequest.text } : {}),
            ...(rawRequest.textGone !== undefined ? { textGone: rawRequest.textGone } : {}),
            ...(rawRequest.selector !== undefined ? { selector: rawRequest.selector } : {}),
            ...(rawRequest.selectorGone !== undefined ? { selectorGone: rawRequest.selectorGone } : {}),
            ...(rawRequest.refGone !== undefined ? { refGone: rawRequest.refGone } : {}),
          }),
        }
      }
      if (rawRequest.kind === 'verify-value') {
        return { requestId, ok: true, result: this.verifyValue(rawRequest.ref, rawRequest.expected) }
      }
      if (rawRequest.kind === 'select-option') {
        return { requestId, ok: true, result: this.selectOption(rawRequest.ref, rawRequest.value) }
      }
      if (rawRequest.kind === 'frame-meta') {
        return { requestId, ok: true, result: this.getFrameMeta() }
      }
      if (rawRequest.kind === 'frame-locate') {
        return {
          requestId,
          ok: true,
          result: this.locateFrame({
            childIndex: rawRequest.childIndex,
            ...(rawRequest.frameName !== undefined ? { frameName: rawRequest.frameName } : {}),
            ...(rawRequest.frameUrl !== undefined ? { frameUrl: rawRequest.frameUrl } : {}),
            ...(rawRequest.scrollIntoView !== undefined ? { scrollIntoView: rawRequest.scrollIntoView } : {}),
            ...(rawRequest.testPoint !== undefined ? { testPoint: rawRequest.testPoint } : {}),
          }),
        }
      }
      if (rawRequest.kind === 'focus-ref') {
        return { requestId, ok: true, result: this.focusRef(rawRequest.ref, rawRequest.focusMode) }
      }
      if (rawRequest.kind === 'discard-check') {
        return { requestId, ok: true, result: this.checkDiscardState() }
      }
      if (rawRequest.kind === 'resolve') {
        return {
          requestId,
          ok: true,
          result: this.resolve(rawRequest.ref, {
            ...(rawRequest.focus !== undefined ? { focus: rawRequest.focus } : {}),
            ...(rawRequest.focusMode !== undefined ? { focusMode: rawRequest.focusMode } : {}),
            ...(rawRequest.allowHeal !== undefined ? { allowHeal: rawRequest.allowHeal } : {}),
          }),
        }
      }
      return { requestId, ok: false, error: 'unknown probe request' }
    } catch (error) {
      if (error instanceof ProbeRequestError) {
        return {
          requestId,
          ok: false,
          error: error.message,
          errorCode: error.code,
        }
      }
      return {
        requestId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  async handleRequestAsync(rawRequest: ProbeRequest): Promise<ProbeResponse> {
    if (rawRequest.kind === 'wait-check' && typeof rawRequest.observeMs === 'number' && rawRequest.observeMs > 0) {
      const requestId = rawRequest.requestId
      try {
        const result = await this.observeWaitCondition(
          {
            ...(rawRequest.text !== undefined ? { text: rawRequest.text } : {}),
            ...(rawRequest.textGone !== undefined ? { textGone: rawRequest.textGone } : {}),
            ...(rawRequest.selector !== undefined ? { selector: rawRequest.selector } : {}),
            ...(rawRequest.selectorGone !== undefined ? { selectorGone: rawRequest.selectorGone } : {}),
            ...(rawRequest.refGone !== undefined ? { refGone: rawRequest.refGone } : {}),
          },
          rawRequest.observeMs,
        )
        return { requestId, ok: true, result }
      } catch (error) {
        return {
          requestId,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    }
    return this.handleRequest(rawRequest)
  }
}

export function createProbeEngine(env: ProbeEnvironment): ProbeEngine {
  return new ProbeEngine(env)
}
