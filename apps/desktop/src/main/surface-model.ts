/**
 * 窗口浮层栈（main 权威，纯 TS，可单测）。
 *
 * 权威出处：`docs/design/01-browser/window-and-surface.md` §4–§7。
 *
 * 职责：栈 / 槽位 / 父子 / 几何字段。决定生命周期由 `DecisionService` 承担。
 */
import { GinkoError, newId, type Clock } from '@ginko/browser-core'
import {
  SURFACE_DEFAULT_FLOAT_SIZE,
  isSettingsSectionView,
  isSurfaceContentKey,
  type DipDelta,
  type OmniboxDropdownProps,
  type PackageInstallProps,
  type Size,
  type SurfaceContent,
  type SurfaceGeometry,
  type SurfaceRequest,
  type SurfaceSpec,
  type ViewportRect,
} from '@ginko/desktop-contracts'
import { noticeRegionBounds, overlayPlaneBounds } from './window-runtime/plan'

export { noticeRegionBounds, overlayPlaneBounds }

export const SURFACE_PLANE_ORDER = { chrome: 0, float: 1, modal: 2, notice: 3, os: 4 } as const

/** @deprecated 使用 `SURFACE_DEFAULT_FLOAT_SIZE`；保留默认矩形供测试对照。 */
export const DEFAULT_FLOAT_RECT: ViewportRect = {
  x: 0,
  y: 0,
  width: SURFACE_DEFAULT_FLOAT_SIZE.width,
  height: SURFACE_DEFAULT_FLOAT_SIZE.height,
}

export type SurfaceManagerOptions = {
  clock: Clock
  onChanged: (windowId: string) => void
  newId?: (prefix: 'surf') => string
}

function defaultDismissal(band: SurfaceRequest['band'], geometry: SurfaceGeometry): SurfaceSpec['dismissal'] {
  const anchored = geometry.kind === 'anchored'
  return {
    esc: true,
    outside: anchored ? 'close' : 'none',
    closeButton: band === 'modal' || band === 'critical',
  }
}

function normalizeSurfaceContent(raw: SurfaceRequest['content']): SurfaceContent {
  const key = raw?.key
  if (typeof key !== 'string' || !isSurfaceContentKey(key)) {
    throw new GinkoError('INVALID_INPUT', `未知浮层内容键：${String(key)}`)
  }
  const props = (raw as { props?: unknown }).props
  const asRecord = (): Record<string, unknown> => {
    if (typeof props !== 'object' || props === null || Array.isArray(props)) {
      throw new GinkoError('INVALID_INPUT', `浮层 ${key} 缺少合法 props 对象`)
    }
    return props as Record<string, unknown>
  }
  if (key === 'settings') {
    const obj = asRecord()
    if (!isSettingsSectionView(obj['section'])) {
      throw new GinkoError('INVALID_INPUT', `settings 缺少合法 props.section：${String(obj['section'])}`)
    }
    return { key, props: { section: obj['section'] } }
  }
  if (key === 'identity-editor') {
    const obj = asRecord()
    if (obj['mode'] !== 'create' && obj['mode'] !== 'edit') {
      throw new GinkoError('INVALID_INPUT', 'identity-editor 的 props.mode 必须为 create 或 edit')
    }
    return {
      key,
      props: {
        mode: obj['mode'],
        ...(typeof obj['sessionId'] === 'string' ? { sessionId: obj['sessionId'] } : {}),
      },
    }
  }
  if (key === 'identity-exposure') {
    const obj = asRecord()
    if (typeof obj['sessionId'] !== 'string' || obj['sessionId'].trim() === '') {
      throw new GinkoError('INVALID_INPUT', 'identity-exposure 缺少非空 props.sessionId')
    }
    return { key, props: { sessionId: obj['sessionId'] } }
  }
  if (key === 'package-install') {
    const obj = asRecord()
    const rawPreview = obj['preview']
    const preview =
      typeof rawPreview === 'object' && rawPreview !== null && !Array.isArray(rawPreview)
        ? (rawPreview as PackageInstallProps['preview'])
        : undefined
    const packageId =
      typeof obj['packageId'] === 'string' && obj['packageId'].trim() !== ''
        ? obj['packageId'].trim()
        : typeof preview?.packageId === 'string' && preview.packageId.trim() !== ''
          ? preview.packageId.trim()
          : ''
    if (packageId === '') {
      throw new GinkoError('INVALID_INPUT', 'package-install 缺少非空 props.packageId')
    }
    const version =
      typeof obj['version'] === 'string' && obj['version'].trim() !== '' ? obj['version'].trim() : undefined
    return {
      key,
      props: {
        packageId,
        ...(version !== undefined ? { version } : {}),
        ...(preview !== undefined ? { preview } : {}),
      },
    }
  }
  if (key === 'popover:toolbar-item-menu') {
    const obj = asRecord()
    if (typeof obj['itemKey'] !== 'string' || obj['itemKey'].trim() === '') {
      throw new GinkoError('INVALID_INPUT', 'popover:toolbar-item-menu 缺少非空 props.itemKey')
    }
    return { key, props: { itemKey: obj['itemKey'] } }
  }
  if (key === 'popover:bookmark-editor') {
    const obj = asRecord()
    const mode = obj['mode']
    if (mode === 'edit') {
      if (typeof obj['bookmarkId'] !== 'string' || obj['bookmarkId'].trim() === '') {
        throw new GinkoError('INVALID_INPUT', 'popover:bookmark-editor(edit) 缺少非空 props.bookmarkId')
      }
      return { key, props: { mode: 'edit', bookmarkId: obj['bookmarkId'] } }
    }
    if (mode === 'create-url' || mode === 'create-folder') {
      const scope = obj['scope'] === 'session' ? 'session' : obj['scope'] === 'global' ? 'global' : null
      const root = obj['root'] === 'other' ? 'other' : obj['root'] === 'toolbar' ? 'toolbar' : null
      if (scope === null || root === null || typeof obj['parentId'] !== 'string') {
        throw new GinkoError('INVALID_INPUT', 'popover:bookmark-editor(create) 缺少合法 scope / root / parentId')
      }
      return {
        key,
        props: {
          mode,
          scope,
          root,
          parentId: obj['parentId'],
          ...(typeof obj['initialTitle'] === 'string' ? { initialTitle: obj['initialTitle'] } : {}),
          ...(typeof obj['initialUrl'] === 'string' ? { initialUrl: obj['initialUrl'] } : {}),
          ...(typeof obj['position'] === 'number' && Number.isFinite(obj['position'])
            ? { position: Math.trunc(obj['position']) }
            : {}),
        },
      }
    }
    throw new GinkoError(
      'INVALID_INPUT',
      'popover:bookmark-editor 的 props.mode 必须为 edit / create-url / create-folder',
    )
  }
  if (key === 'http-auth') {
    const obj = asRecord()
    if (typeof obj['challengeId'] !== 'string' || obj['challengeId'].trim() === '') {
      throw new GinkoError('INVALID_INPUT', 'http-auth 缺少非空 props.challengeId')
    }
    return { key, props: raw.props } as SurfaceContent
  }
  if (key === 'password-save') {
    const obj = asRecord()
    if (typeof obj['promptId'] !== 'string' || obj['promptId'].trim() === '') {
      throw new GinkoError('INVALID_INPUT', 'password-save 缺少非空 props.promptId')
    }
    return { key, props: raw.props } as SurfaceContent
  }
  if (key === 'password-autofill') {
    const obj = asRecord()
    if (typeof obj['requestId'] !== 'string' || obj['requestId'].trim() === '') {
      throw new GinkoError('INVALID_INPUT', 'password-autofill 缺少非空 props.requestId')
    }
    return { key, props: raw.props } as SurfaceContent
  }
  if (key === 'omnibox') {
    const obj = asRecord()
    if (!Array.isArray(obj['items'])) {
      throw new GinkoError('INVALID_INPUT', 'omnibox 缺少合法 props.items 数组')
    }
    const activeIndex =
      typeof obj['activeIndex'] === 'number' && Number.isFinite(obj['activeIndex']) ? Math.trunc(obj['activeIndex']) : 0
    const sessionId = typeof obj['sessionId'] === 'string' && obj['sessionId'].trim() !== '' ? obj['sessionId'] : null
    return {
      key,
      props: {
        sessionId,
        activeIndex,
        items: obj['items'] as OmniboxDropdownProps['items'],
      },
    }
  }
  return { key } as SurfaceContent
}

/** 归一化：slot / modality 由 band 推导；内容键与几何做运行期校验。 */
export function normalizeSurfaceRequest(
  request: SurfaceRequest,
): Omit<SurfaceSpec, 'surfaceId' | 'windowId' | 'openedAt'> {
  if (request === undefined || request.band === undefined) {
    throw new GinkoError('INVALID_INPUT', '浮层请求缺少 band')
  }
  if (request.band === 'inline') {
    throw new GinkoError('INVALID_INPUT', 'inline 浮层尚未实现（请使用 float / modal / critical）')
  }
  const content = normalizeSurfaceContent(request.content)
  const plane = request.band === 'float' ? 'float' : 'modal'
  const modality = request.band === 'modal' || request.band === 'critical' ? 'window' : 'none'
  const geometry = request.geometry ?? (plane === 'modal' ? { kind: 'full' as const } : { kind: 'floating' as const })
  if (geometry.kind === 'full' && plane === 'float') {
    throw new GinkoError('INVALID_INPUT', 'float 浮层不支持 full 几何')
  }
  const dismissal = {
    ...defaultDismissal(request.band, geometry),
    ...(request.dismissal ?? {}),
  }
  if (dismissal.outside !== 'none' && dismissal.outside !== 'close') {
    dismissal.outside = defaultDismissal(request.band, geometry).outside
  }
  return {
    slot: 'overlay',
    plane,
    band: request.band,
    modality,
    geometry,
    content,
    dismissal: {
      esc: dismissal.esc !== false,
      outside: dismissal.outside === 'close' ? 'close' : 'none',
      closeButton: dismissal.closeButton === true,
    },
    trust: request.trust ?? 'trusted',
    restore: request.restore ?? (request.band === 'float' ? 'drop' : 'reload'),
    ...(request.parentId !== undefined ? { parentId: request.parentId } : {}),
    ...(request.decisionId !== undefined ? { decisionId: request.decisionId } : {}),
  }
}

function hullDisjoint(a: SurfaceSpec, b: SurfaceSpec): boolean {
  if (a.parentId === b.surfaceId || b.parentId === a.surfaceId) return false
  if (a.parentId !== undefined && a.parentId === b.parentId) return false
  // 同一停靠区（如 top-right）的无 catcher 轻浮层共处一个紧凑 hull，由计划器按高度防重叠堆叠。
  if (
    a.geometry.kind === 'floating' &&
    b.geometry.kind === 'floating' &&
    a.geometry.dock !== undefined &&
    a.geometry.dock === b.geometry.dock &&
    a.dismissal.outside === 'none' &&
    b.dismissal.outside === 'none'
  ) {
    return false
  }
  return true
}

export type SurfaceCloseReason = 'close' | 'replace' | 'disjoint' | 'window_close' | 'overlay_crash' | 'dispose'

export class SurfaceManager {
  private readonly clock: Clock
  private readonly onChanged: (windowId: string) => void
  private readonly nextId: (prefix: 'surf') => string
  private readonly stacks = new Map<string, SurfaceSpec[]>()
  private readonly closeListeners = new Set<(surface: SurfaceSpec, reason: SurfaceCloseReason) => void>()

  constructor(options: SurfaceManagerOptions) {
    this.clock = options.clock
    this.onChanged = options.onChanged
    this.nextId = options.newId ?? (() => newId('surf'))
  }

  /** 订阅任意浮层被关闭/替换/清窗事件，供 main 侧挂起资源（如 HTTP 认证回调、决定记录）可靠释放。 */
  onDidClose(listener: (surface: SurfaceSpec, reason: SurfaceCloseReason) => void): () => void {
    this.closeListeners.add(listener)
    return () => {
      this.closeListeners.delete(listener)
    }
  }

  private emitClosed(surfaces: readonly SurfaceSpec[], reason: SurfaceCloseReason): void {
    if (surfaces.length === 0 || this.closeListeners.size === 0) return
    for (const surface of surfaces) {
      for (const listener of [...this.closeListeners]) {
        try {
          listener(surface, reason)
        } catch {
          // 单个关闭监听异常不得阻断其余清理
        }
      }
    }
  }

  /** 沿 parentId 传递闭包扩展待关闭集合，避免父浮层关闭后残留孤儿 child 浮层（BR-WM4）。 */
  private expandDescendants(
    stack: readonly SurfaceSpec[],
    initialRemoved: readonly SurfaceSpec[],
  ): { removed: SurfaceSpec[]; kept: SurfaceSpec[] } {
    if (initialRemoved.length === 0) return { removed: [], kept: [...stack] }
    const closingIds = new Set(initialRemoved.map((item) => item.surfaceId))
    let grew = true
    while (grew) {
      grew = false
      for (const item of stack) {
        if (item.parentId !== undefined && closingIds.has(item.parentId) && !closingIds.has(item.surfaceId)) {
          closingIds.add(item.surfaceId)
          grew = true
        }
      }
    }
    const removed: SurfaceSpec[] = []
    const kept: SurfaceSpec[] = []
    for (const item of stack) {
      if (closingIds.has(item.surfaceId)) removed.push(item)
      else kept.push(item)
    }
    return { removed, kept }
  }

  open(windowId: string, request: SurfaceRequest): SurfaceSpec {
    const normalized = normalizeSurfaceRequest(request)
    const now = this.clock.now()
    const surface: SurfaceSpec = {
      ...normalized,
      surfaceId: this.nextId('surf'),
      windowId,
      openedAt: now,
    }
    const stack = this.stacks.get(windowId) ?? []
    if (surface.band === 'modal' && surface.content.key === 'settings') {
      const existing = stack.find((item) => item.band === 'modal' && item.content.key === 'settings')
      if (existing !== undefined) {
        existing.content = surface.content
        existing.dismissal = surface.dismissal
        this.onChanged(windowId)
        return existing
      }
    }
    let kept = [...stack]
    let replaced: SurfaceSpec[] = []
    if ((surface.band === 'modal' || surface.band === 'critical') && surface.decisionId === undefined) {
      const duplicates = stack.filter((item) => item.band === surface.band && item.content.key === surface.content.key)
      const expanded = this.expandDescendants(stack, duplicates)
      replaced = expanded.removed
      kept = expanded.kept
    }
    if (surface.band === 'float') {
      const sameKey = stack.find((item) => item.band === 'float' && item.content.key === surface.content.key)
      if (sameKey !== undefined) {
        const expanded = this.expandDescendants(stack, [sameKey])
        replaced = expanded.removed
        kept = expanded.kept
      } else {
        const others = stack.filter((item) => item.band === 'float' && hullDisjoint(item, surface))
        if (others.length > 0 && surface.parentId === undefined) {
          throw new GinkoError('CAPACITY', '同一时刻只允许一个互不相交的浮层 hull；请先关闭现有轻浮层')
        }
      }
    }
    kept.push(surface)
    kept.sort((a, b) => SURFACE_PLANE_ORDER[a.plane] - SURFACE_PLANE_ORDER[b.plane] || a.openedAt - b.openedAt)
    this.stacks.set(windowId, kept)
    this.onChanged(windowId)
    this.emitClosed(replaced, 'replace')
    return surface
  }

  reportMetrics(windowId: string, surfaceId: string, intrinsicSize: Size): SurfaceSpec {
    const surface = this.reportMetricsQuiet(windowId, surfaceId, intrinsicSize)
    this.onChanged(windowId)
    return surface
  }

  /** 就地更新内在尺寸但不触发整窗广播（供 shell-ipc 走轻量 overlay-surfaces 增量推送）。 */
  reportMetricsQuiet(windowId: string, surfaceId: string, intrinsicSize: Size): SurfaceSpec {
    const surface = this.require(windowId, surfaceId)
    if (intrinsicSize.width <= 0 || intrinsicSize.height <= 0) {
      throw new GinkoError('INVALID_INPUT', '浮层内在尺寸必须大于 0')
    }
    surface.intrinsicSize = {
      width: Math.round(intrinsicSize.width),
      height: Math.round(intrinsicSize.height),
    }
    return surface
  }

  /** 关闭与即将打开的 float 浮层互不相交（hullDisjoint）的既有轻浮层，避免切换气泡/收件箱撞 CAPACITY。 */
  closeDisjointFloats(windowId: string, request: SurfaceRequest): void {
    const normalized = normalizeSurfaceRequest(request)
    if (normalized.band !== 'float' || normalized.parentId !== undefined) return
    const stack = this.stacks.get(windowId)
    if (stack === undefined || stack.length === 0) return
    const candidate: SurfaceSpec = { ...normalized, surfaceId: '', windowId, openedAt: 0 }
    const directRemoved = stack.filter(
      (item) => item.band === 'float' && item.content.key !== candidate.content.key && hullDisjoint(item, candidate),
    )
    if (directRemoved.length === 0) return
    const { removed, kept } = this.expandDescendants(stack, directRemoved)
    if (kept.length === 0) this.stacks.delete(windowId)
    else this.stacks.set(windowId, kept)
    this.onChanged(windowId)
    this.emitClosed(removed, 'disjoint')
  }

  move(windowId: string, surfaceId: string, delta: DipDelta): SurfaceSpec {
    const surface = this.moveQuiet(windowId, surfaceId, delta)
    this.onChanged(windowId)
    return surface
  }

  /** 就地拖拽 floating 浮层但不触发整窗广播（供 shell-ipc 走轻量 overlay-surfaces 增量推送）。 */
  moveQuiet(windowId: string, surfaceId: string, delta: DipDelta): SurfaceSpec {
    const surface = this.require(windowId, surfaceId)
    if (surface.geometry.kind !== 'floating') {
      throw new GinkoError('INVALID_INPUT', '只有 floating 浮层可以拖拽')
    }
    const origin =
      surface.geometry.origin ??
      (surface.rect !== undefined ? { x: surface.rect.x, y: surface.rect.y } : { x: 0, y: 0 })
    surface.geometry = {
      kind: 'floating',
      ...(surface.geometry.dock !== undefined ? { dock: surface.geometry.dock } : {}),
      ...(surface.geometry.size !== undefined ? { size: surface.geometry.size } : {}),
      ...(surface.geometry.allowChromeOverlap === true ? { allowChromeOverlap: true } : {}),
      origin: { x: origin.x + delta.x, y: origin.y + delta.y },
    }
    return surface
  }

  /**
   * 就地创建或更新地址栏 `omnibox` 轻浮层，不触发整窗 `onChanged` 广播：
   * 彻底消除每次按键全量 `ShellSnapshot` 重建与 chrome IPC。
   */
  upsertOmniboxQuiet(
    windowId: string,
    input: {
      origin: { x: number; y: number }
      size: Size
      props: OmniboxDropdownProps
    },
  ): { surface: SurfaceSpec; closedDisjoint: boolean } {
    const content = normalizeSurfaceContent({ key: 'omnibox', props: input.props })
    const geometry: SurfaceGeometry = {
      kind: 'floating',
      origin: input.origin,
      size: input.size,
      allowChromeOverlap: true,
    }
    const stack = this.stacks.get(windowId) ?? []
    const existing = stack.find((item) => item.band === 'float' && item.content.key === 'omnibox')
    if (existing !== undefined) {
      existing.geometry = geometry
      existing.content = content
      return { surface: existing, closedDisjoint: false }
    }
    const now = this.clock.now()
    const surface: SurfaceSpec = {
      slot: 'overlay',
      plane: 'float',
      band: 'float',
      modality: 'none',
      geometry,
      content,
      dismissal: { esc: true, outside: 'none', closeButton: false },
      trust: 'trusted',
      restore: 'drop',
      surfaceId: this.nextId('surf'),
      windowId,
      openedAt: now,
    }
    const disjoint = stack.filter(
      (item) => item.band === 'float' && item.content.key !== 'omnibox' && hullDisjoint(item, surface),
    )
    const { removed, kept } = this.expandDescendants(stack, disjoint)
    kept.push(surface)
    kept.sort((a, b) => SURFACE_PLANE_ORDER[a.plane] - SURFACE_PLANE_ORDER[b.plane] || a.openedAt - b.openedAt)
    this.stacks.set(windowId, kept)
    if (removed.length > 0) this.emitClosed(removed, 'disjoint')
    return { surface, closedDisjoint: removed.length > 0 }
  }

  /** 静默关闭 `omnibox` 浮层（不触发 `onChanged` 整窗快照广播，也不反向派发 `omnibox-closed`）。 */
  closeOmniboxQuiet(windowId: string, surfaceId?: string): SurfaceSpec | null {
    const stack = this.stacks.get(windowId)
    if (stack === undefined || stack.length === 0) return null
    const target =
      surfaceId !== undefined
        ? stack.find((item) => item.surfaceId === surfaceId && item.content.key === 'omnibox')
        : stack.find((item) => item.content.key === 'omnibox')
    if (target === undefined) return null
    const { kept } = this.expandDescendants(stack, [target])
    if (kept.length === 0) this.stacks.delete(windowId)
    else this.stacks.set(windowId, kept)
    return target
  }

  updateContent(windowId: string, surfaceId: string, content: SurfaceContent): SurfaceSpec {
    const surface = this.require(windowId, surfaceId)
    if (surface.decisionId !== undefined) {
      throw new GinkoError('INVALID_INPUT', '决定浮层不允许替换内容')
    }
    const key = content.key
    if (typeof key !== 'string' || !isSurfaceContentKey(key)) {
      throw new GinkoError('INVALID_INPUT', `未知浮层内容键：${String(key)}`)
    }
    surface.content = content
    this.onChanged(windowId)
    return surface
  }

  close(windowId: string, surfaceId?: string, reason: SurfaceCloseReason = 'close'): SurfaceSpec | null {
    const stack = this.stacks.get(windowId)
    if (stack === undefined || stack.length === 0) return null
    const index = surfaceId === undefined ? stack.length - 1 : stack.findIndex((item) => item.surfaceId === surfaceId)
    if (index < 0) return null
    const target = stack[index]
    if (target === undefined) return null
    const { removed, kept } = this.expandDescendants(stack, [target])
    if (kept.length === 0) this.stacks.delete(windowId)
    else this.stacks.set(windowId, kept)
    this.onChanged(windowId)
    this.emitClosed(removed, reason)
    return target
  }

  list(windowId: string): SurfaceSpec[] {
    return [...(this.stacks.get(windowId) ?? [])]
  }

  closeWindow(windowId: string): SurfaceSpec[] {
    const stack = this.stacks.get(windowId) ?? []
    this.stacks.delete(windowId)
    if (stack.length > 0) this.onChanged(windowId)
    this.emitClosed(stack, 'window_close')
    return stack
  }

  applySolvedRects(windowId: string, rects: Record<string, ViewportRect>): void {
    const stack = this.stacks.get(windowId)
    if (stack === undefined) return
    for (const surface of stack) {
      const rect = rects[surface.surfaceId]
      if (rect !== undefined) surface.rect = rect
    }
  }

  dispose(): void {
    const all: SurfaceSpec[] = []
    for (const stack of this.stacks.values()) all.push(...stack)
    this.stacks.clear()
    this.emitClosed(all, 'dispose')
    this.closeListeners.clear()
  }

  private require(windowId: string, surfaceId: string): SurfaceSpec {
    const stack = this.stacks.get(windowId)
    const surface = stack?.find((item) => item.surfaceId === surfaceId)
    if (surface === undefined) throw new GinkoError('NOT_FOUND', `浮层不存在：${surfaceId}`)
    return surface
  }
}
