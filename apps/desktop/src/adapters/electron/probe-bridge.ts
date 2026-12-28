/**
 * 探针桥：main ↔ 隔离世界页面探针的多帧结构化请求/响应（决策 0058 / 0059）。
 *
 * 纪律（security.md S5 / I12 / I20 / I22）：
 * - 探针零页面暴露、零 CDP 附着：main 经 `WebFrameMain.send` 按帧收发结构化数据；
 * - 防串标签且防子帧伪造：同时校验 `event.sender.id === webContentsId` 与 `event.senderFrame.frameTreeNodeId`；
 * - 慢子帧容错隔离：单子帧超时不影响主帧 `snapshot` / `read`；`sensitiveRects` 走 fail-closed（无响应可见子帧整框遮罩）。
 */
import { ipcMain, type WebContents } from 'electron'
import { GinkoError, newId, type Clock, type ErrorCode } from '@ginko/browser-core'
import {
  MAX_PROBE_FRAME_DEPTH,
  MAX_PROBE_FRAMES,
  PAGE_READ_MAX_CHARS,
  PAGE_SNAPSHOT_MAX_CHARS,
  PAGE_SNAPSHOT_MAX_NODES,
  PROBE_REQUEST_CHANNEL,
  PROBE_RESPONSE_CHANNEL,
  SNAPSHOT_RING_CACHE_SIZE,
  SUBFRAME_PROBE_TIMEOUT_MS,
  computeIncrementalSnapshotDiff,
  estimateSnapshotNodeChars,
  formatFrameRef,
  parseFrameRef,
  parseSnapshotIdDocGen,
  type ProbeDiscardCheckResult,
  type ProbeFindTextResult,
  type ProbeFocusResult,
  type ProbeFrameInfo,
  type ProbeFrameLocateResult,
  type ProbeFrameMetaResult,
  type ProbeReadResult,
  type ProbeRequest,
  type ProbeResolveResult,
  type ProbeResponse,
  type ProbeSensitiveRects,
  type ProbeSnapshot,
  type ProbeSnapshotDiffFallbackReason,
  type ProbeSnapshotNode,
  type ProbeSnapshotOptions,
  type ProbeWaitCheckResult,
} from '@ginko/desktop-contracts'
import {
  buildAncestorChain,
  buildFrameTreeOrder,
  findFrameInSubtree,
  isFrameAlive,
  transformRectThroughFrame,
  type FrameRect,
  type WebFrameLike,
} from './probe-frame-coord'

export type ProbeResolveOptions = {
  focusMode?: 'none' | 'focus' | 'select-all'
  allowHeal?: boolean
}

type ProbeResultPayload = Extract<ProbeResponse, { ok: true }>['result']

type PendingRequest = {
  webContentsId: number
  /** 目标帧 `frameTreeNodeId`；仅纯 Node 无 `mainFrame` 精简测试桩兼容为 `null`（且仍拒绝带 `senderFrame` 的伪造响应）。 */
  frameTreeNodeId: number | null
  resolve: (value: ProbeResultPayload) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
  cleanup?: () => void
}

export type ProbeBridgeOptions = {
  clock: Clock
  /** 主帧单次探针请求超时（页面可能卡死或崩溃）。 */
  timeoutMs?: number
  /** 单子帧最佳努力超时（默认 `SUBFRAME_PROBE_TIMEOUT_MS`）。 */
  subframeTimeoutMs?: number
}

const DEFAULT_PROBE_TIMEOUT_MS = 5_000
const DISCARD_CHECK_TIMEOUT_MS = 400
const MAX_SNAPSHOT_FRAME_CACHE_ENTRIES = 128
const MAX_TAB_SNAPSHOT_STATES = 64
const MAX_NAVIGATED_SNAPSHOT_IDS_PER_TAB = 16

type TabSnapshotRingEntry = {
  snapshotId: string
  docGen: string
  navEpoch: number
  nodesByRef: Map<string, ProbeSnapshotNode>
}

type TabSnapshotState = {
  mainDocGen: string | null
  navEpoch: number
  seq: number
  ring: TabSnapshotRingEntry[]
  navigatedIds: Set<string>
}

function recordNavigatedSnapshotId(state: TabSnapshotState, snapshotId: string): void {
  state.navigatedIds.add(snapshotId)
  while (state.navigatedIds.size > MAX_NAVIGATED_SNAPSHOT_IDS_PER_TAB) {
    const oldest = state.navigatedIds.values().next().value
    if (oldest === undefined) break
    state.navigatedIds.delete(oldest)
  }
}

function isElectronRuntime(): boolean {
  return (
    typeof process !== 'undefined' && typeof process.versions?.electron === 'string' && process.versions.electron !== ''
  )
}

/**
 * 解析并校验主帧（BR-PRB1）：
 * - Electron 运行期、或对象声明了 `mainFrame` 属性（含 `null` / `undefined` / 失活帧）时，缺失或失活一律 fail-closed 抛 `STAGE_UNAVAILABLE`；
 * - 仅在非 Electron 纯 Node 测试中未声明 `mainFrame` 属性的精简测试桩允许兼容回退（且入站仍严格比对 `senderFrameTreeNodeId === null`）。
 */
function resolveMainFrame(webContents: WebContents): WebFrameLike | null {
  const hasMainFrameProp = typeof webContents === 'object' && webContents !== null && 'mainFrame' in webContents
  const candidate = (webContents as unknown as { mainFrame?: WebFrameLike | null }).mainFrame
  if (!hasMainFrameProp && !isElectronRuntime()) {
    return null
  }
  if (candidate === undefined || candidate === null || !isFrameAlive(candidate)) {
    throw new GinkoError('STAGE_UNAVAILABLE', '主帧不可用、已脱离或销毁，探针请求中止')
  }
  return candidate
}

function senderFrameTreeNodeId(event: Electron.IpcMainEvent): number | null {
  const frame = (event as unknown as { senderFrame?: { frameTreeNodeId?: number } | null }).senderFrame
  return typeof frame?.frameTreeNodeId === 'number' ? frame.frameTreeNodeId : null
}

function isSnapshotResult(value: ProbeResultPayload): value is ProbeSnapshot {
  return 'nodes' in value
}

function isReadResult(value: ProbeResultPayload): value is ProbeReadResult {
  return 'content' in value && 'omittedChars' in value
}

function isSensitiveRectsResult(value: ProbeResultPayload): value is ProbeSensitiveRects {
  return 'rects' in value
}

function isResolveResult(value: ProbeResultPayload): value is ProbeResolveResult {
  return 'found' in value && !('matched' in value) && !('contentRect' in value)
}

function isFrameLocateResult(value: ProbeResultPayload): value is ProbeFrameLocateResult {
  return 'found' in value && !('matched' in value) && !('editable' in value)
}

function isFrameMetaResult(value: ProbeResultPayload): value is ProbeFrameMetaResult {
  return 'childIndex' in value && 'docGen' in value
}

function isFocusResult(value: ProbeResultPayload): value is ProbeFocusResult {
  return 'focused' in value
}

function isFindTextResult(value: ProbeResultPayload): value is ProbeFindTextResult {
  return 'matches' in value && !('nodes' in value)
}

function isWaitCheckResult(value: ProbeResultPayload): value is ProbeWaitCheckResult {
  return 'matched' in value
}

function isDiscardCheckResult(value: ProbeResultPayload): value is ProbeDiscardCheckResult {
  return (
    'dirtyUserInput' in value &&
    typeof value.dirtyUserInput === 'boolean' &&
    'activeEditable' in value &&
    typeof value.activeEditable === 'boolean'
  )
}

function isPingResult(value: ProbeResultPayload): value is { docGen: string } {
  return (
    'docGen' in value && !('nodes' in value) && !('found' in value) && !('content' in value) && !('childIndex' in value)
  )
}

export class ProbeBridge {
  private readonly clock: Clock
  private readonly timeoutMs: number
  private readonly subframeTimeoutMs: number
  private readonly pending = new Map<string, PendingRequest>()
  /** 增量快照按帧缓存（见 `docs/design/02-control/mcp-protocol.md` §3.3）：配合 `docGen + snapshotEpoch` 还原 `unchanged` 帧。 */
  private readonly snapshotFrameCache = new Map<string, ProbeSnapshot>()
  /** 按标签（`webContents.id`）有界环形快照缓存（容量 `SNAPSHOT_RING_CACHE_SIZE`，跨文档导航即清空）。 */
  private readonly tabSnapshots = new Map<number, TabSnapshotState>()
  private readonly watchedLifecycleCleanups = new Map<number, () => void>()
  private readonly listener = (event: Electron.IpcMainEvent, payload: ProbeResponse): void => {
    if (payload === null || payload === undefined || typeof payload !== 'object') return
    if (typeof payload.requestId !== 'string') return
    const request = this.pending.get(payload.requestId)
    if (request === undefined) return
    // 防串标签：响应必须来自发起请求的那个 webContents
    if (event.sender.id !== request.webContentsId) return
    // 防子帧伪造：严格校验 senderFrame.frameTreeNodeId === request.frameTreeNodeId（BR-PRB1）
    if (senderFrameTreeNodeId(event) !== request.frameTreeNodeId) return
    this.pending.delete(payload.requestId)
    clearTimeout(request.timer)
    request.cleanup?.()
    if (payload.ok) {
      request.resolve(payload.result)
    } else {
      const errMsg = typeof payload.error === 'string' ? payload.error : '未知探针错误'
      const errCode: ErrorCode =
        payload.errorCode === 'NOT_FOUND' || payload.errorCode === 'STALE_REF' || payload.errorCode === 'INVALID_INPUT'
          ? payload.errorCode
          : 'STAGE_UNAVAILABLE'
      const prefix = errCode === 'STAGE_UNAVAILABLE' ? '页面探针失败：' : ''
      request.reject(new GinkoError(errCode, `${prefix}${errMsg}`))
    }
  }

  constructor(options: ProbeBridgeOptions) {
    this.clock = options.clock
    this.timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
    this.subframeTimeoutMs = Math.min(options.subframeTimeoutMs ?? SUBFRAME_PROBE_TIMEOUT_MS, this.timeoutMs)
    ipcMain.on(PROBE_RESPONSE_CHANNEL, this.listener)
  }

  private sendRequest<T extends ProbeResultPayload>(
    webContents: WebContents,
    frame: WebFrameLike | null,
    buildPayload: (requestId: string) => ProbeRequest,
    guard: (value: ProbeResultPayload) => value is T,
    opts: {
      timeoutMs?: number
      timeoutCode?: ErrorCode
      timeoutMessage: string
      mismatchMessage: string
      mismatchCode?: ErrorCode
    },
  ): Promise<T> {
    if (webContents.isDestroyed()) {
      return Promise.reject(new GinkoError(opts.timeoutCode ?? 'STAGE_UNAVAILABLE', '标签已销毁，探针请求中止'))
    }
    if (frame !== null && !isFrameAlive(frame)) {
      return Promise.reject(new GinkoError(opts.timeoutCode ?? 'STAGE_UNAVAILABLE', '目标帧不可用、已脱离或销毁'))
    }
    if (frame === null && (isElectronRuntime() || 'mainFrame' in webContents)) {
      return Promise.reject(new GinkoError(opts.timeoutCode ?? 'STAGE_UNAVAILABLE', '目标帧不可用、已脱离或销毁'))
    }
    const requestId = newId('req', this.clock.now())
    const timeoutMs = Math.max(1, opts.timeoutMs ?? this.timeoutMs)
    return new Promise<T>((resolve, reject) => {
      const wcEvents = webContents as unknown as {
        once?: (ev: string, fn: () => void) => void
        removeListener?: (ev: string, fn: () => void) => void
      }
      const abortOnDestroyed = (): void => {
        const entry = this.pending.get(requestId)
        if (entry === undefined) return
        this.pending.delete(requestId)
        clearTimeout(entry.timer)
        entry.cleanup?.()
        reject(new GinkoError(opts.timeoutCode ?? 'STAGE_UNAVAILABLE', '标签已销毁或渲染进程崩溃，探针请求中止'))
      }
      const cleanup = (): void => {
        try {
          wcEvents.removeListener?.('destroyed', abortOnDestroyed)
          wcEvents.removeListener?.('render-process-gone', abortOnDestroyed)
        } catch {
          // webContents 已释放时忽略
        }
      }
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        cleanup()
        reject(new GinkoError(opts.timeoutCode ?? 'STAGE_UNAVAILABLE', opts.timeoutMessage, { requestId }))
      }, timeoutMs)
      timer.unref?.()
      try {
        wcEvents.once?.('destroyed', abortOnDestroyed)
        wcEvents.once?.('render-process-gone', abortOnDestroyed)
      } catch {
        // 精简测试桩无事件接口时忽略
      }
      this.pending.set(requestId, {
        webContentsId: webContents.id,
        frameTreeNodeId: frame !== null ? frame.frameTreeNodeId : null,
        resolve: (value) => {
          let matched = false
          try {
            matched = value !== null && typeof value === 'object' && guard(value)
          } catch {
            matched = false
          }
          if (matched) resolve(value as T)
          else
            reject(new GinkoError(opts.mismatchCode ?? opts.timeoutCode ?? 'STAGE_UNAVAILABLE', opts.mismatchMessage))
        },
        reject,
        timer,
        cleanup,
      })
      const payload = buildPayload(requestId)
      try {
        if (frame !== null) {
          frame.send(PROBE_REQUEST_CHANNEL, payload)
        } else {
          webContents.send(PROBE_REQUEST_CHANNEL, payload)
        }
      } catch (error) {
        this.pending.delete(requestId)
        clearTimeout(timer)
        cleanup()
        reject(
          new GinkoError(
            opts.timeoutCode ?? 'STAGE_UNAVAILABLE',
            `探针发送失败：${error instanceof Error ? error.message : String(error)}`,
          ),
        )
      }
    })
  }

  private clearFrameCacheForWebContents(webContentsId: number): void {
    const prefix = `${webContentsId}:`
    for (const key of this.snapshotFrameCache.keys()) {
      if (key.startsWith(prefix)) this.snapshotFrameCache.delete(key)
    }
  }

  private handleCrossDocumentNavigation(webContentsId: number): void {
    this.clearFrameCacheForWebContents(webContentsId)
    const state = this.tabSnapshots.get(webContentsId)
    if (state === undefined) return
    for (const entry of state.ring) {
      recordNavigatedSnapshotId(state, entry.snapshotId)
    }
    state.ring.length = 0
    state.navEpoch += 1
    state.mainDocGen = null
  }

  private clearCachesForWebContents(webContentsId: number): void {
    this.clearFrameCacheForWebContents(webContentsId)
    this.tabSnapshots.delete(webContentsId)
    const detach = this.watchedLifecycleCleanups.get(webContentsId)
    this.watchedLifecycleCleanups.delete(webContentsId)
    detach?.()
  }

  private watchWebContentsLifecycle(webContents: WebContents): void {
    const id = webContents.id
    if (this.watchedLifecycleCleanups.has(id)) return
    const wcEvents = webContents as unknown as {
      once?: (ev: string, fn: () => void) => void
      on?: (ev: string, fn: () => void) => void
      removeListener?: (ev: string, fn: () => void) => void
    }
    if (typeof wcEvents.once !== 'function' && typeof wcEvents.on !== 'function') return
    const onNavigate = (): void => {
      this.handleCrossDocumentNavigation(id)
    }
    const onDestroyed = (): void => {
      this.clearCachesForWebContents(id)
    }
    if (typeof wcEvents.on === 'function') {
      wcEvents.on('did-navigate', onNavigate)
    }
    if (typeof wcEvents.once === 'function') {
      wcEvents.once('destroyed', onDestroyed)
    }
    this.watchedLifecycleCleanups.set(id, () => {
      try {
        wcEvents.removeListener?.('did-navigate', onNavigate)
        wcEvents.removeListener?.('destroyed', onDestroyed)
      } catch {
        // webContents 已释放时忽略
      }
    })
  }

  private getOrCreateTabSnapshotState(webContentsId: number): TabSnapshotState {
    let state = this.tabSnapshots.get(webContentsId)
    if (state !== undefined) return state
    if (this.tabSnapshots.size >= MAX_TAB_SNAPSHOT_STATES) {
      const oldestTabId = this.tabSnapshots.keys().next().value
      if (oldestTabId !== undefined) this.tabSnapshots.delete(oldestTabId)
    }
    state = {
      mainDocGen: null,
      navEpoch: 0,
      seq: 0,
      ring: [],
      navigatedIds: new Set(),
    }
    this.tabSnapshots.set(webContentsId, state)
    return state
  }

  private finalizeTabSnapshot(
    webContentsId: number,
    fullSnapshot: ProbeSnapshot,
    isMainDoc: boolean,
    sinceSnapshotId: string | undefined,
  ): ProbeSnapshot {
    const state = this.getOrCreateTabSnapshotState(webContentsId)
    if (isMainDoc) {
      if (state.mainDocGen !== null && state.mainDocGen !== fullSnapshot.docGen) {
        for (const old of state.ring) {
          recordNavigatedSnapshotId(state, old.snapshotId)
        }
        state.ring.length = 0
        state.navEpoch += 1
      }
      state.mainDocGen = fullSnapshot.docGen
    }

    const trimmedSince = sinceSnapshotId?.trim()
    let matchedBase: TabSnapshotRingEntry | undefined
    if (trimmedSince !== undefined && trimmedSince !== '') {
      for (let i = state.ring.length - 1; i >= 0; i -= 1) {
        const candidate = state.ring[i]!
        if (
          candidate.snapshotId === trimmedSince &&
          candidate.docGen === fullSnapshot.docGen &&
          candidate.navEpoch === state.navEpoch
        ) {
          matchedBase = candidate
          break
        }
      }
    }

    state.seq += 1
    const snapshotId = `${fullSnapshot.docGen}:s${state.seq}`
    const nodesByRef = new Map<string, ProbeSnapshotNode>()
    for (const node of fullSnapshot.nodes) {
      nodesByRef.set(node.ref, node)
    }
    state.ring.push({
      snapshotId,
      docGen: fullSnapshot.docGen,
      navEpoch: state.navEpoch,
      nodesByRef,
    })
    while (state.ring.length > SNAPSHOT_RING_CACHE_SIZE) {
      state.ring.shift()
    }

    const { diff: _rawDiff, diffFallbackReason: _rawReason, ...cleanSnapshot } = fullSnapshot
    if (sinceSnapshotId === undefined) {
      return { ...cleanSnapshot, snapshotId }
    }
    if (matchedBase !== undefined) {
      return {
        ...cleanSnapshot,
        snapshotId,
        nodes: [],
        diff: computeIncrementalSnapshotDiff(matchedBase.snapshotId, matchedBase.nodesByRef, cleanSnapshot.nodes),
      }
    }
    const baseDocGen = trimmedSince !== undefined ? parseSnapshotIdDocGen(trimmedSince) : null
    const diffFallbackReason: ProbeSnapshotDiffFallbackReason =
      (trimmedSince !== undefined && state.navigatedIds.has(trimmedSince)) ||
      (baseDocGen !== null && baseDocGen !== cleanSnapshot.docGen)
        ? 'navigated'
        : 'base_not_found'
    return {
      ...cleanSnapshot,
      snapshotId,
      diffFallbackReason,
    }
  }

  private async requestSnapshotOnFrame(
    webContents: WebContents,
    frame: WebFrameLike | null,
    options?: Omit<ProbeSnapshotOptions, 'sinceSnapshotId'>,
    timeoutMs?: number,
  ): Promise<ProbeSnapshot> {
    this.watchWebContentsLifecycle(webContents)
    const bypassFrameCache = options?.rootRef !== undefined
    const cacheKey = `${webContents.id}:${frame?.frameTreeNodeId ?? 'main'}:${options?.mode ?? 'interactive'}:${options?.maxNodes ?? PAGE_SNAPSHOT_MAX_NODES}:${options?.maxChars ?? PAGE_SNAPSHOT_MAX_CHARS}:${options?.maxDepth ?? ''}`
    const cached = bypassFrameCache ? undefined : this.snapshotFrameCache.get(cacheKey)
    const requestOptions =
      cached !== undefined && typeof cached.snapshotEpoch === 'number'
        ? {
            ...(options ?? {}),
            sinceDocGen: cached.docGen,
            sinceEpoch: cached.snapshotEpoch,
          }
        : options

    const result = await this.sendRequest(
      webContents,
      frame,
      (requestId) => ({
        requestId,
        kind: 'snapshot',
        ...(requestOptions !== undefined ? { options: requestOptions } : {}),
      }),
      isSnapshotResult,
      {
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        timeoutMessage: '页面探针超时（页面可能卡死）',
        mismatchMessage: '探针响应类型不符（期望 snapshot）',
      },
    )

    if (result.unchanged === true) {
      if (cached !== undefined && result.docGen === cached.docGen && result.snapshotEpoch === cached.snapshotEpoch) {
        return cached
      }
      // 探针返回 unchanged 但与主进程缓存代次失配：禁止缓存空节点快照，回退全量重取一次。
      this.snapshotFrameCache.delete(cacheKey)
      const fallback = await this.sendRequest(
        webContents,
        frame,
        (requestId) => ({
          requestId,
          kind: 'snapshot',
          ...(options !== undefined ? { options } : {}),
        }),
        isSnapshotResult,
        {
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          timeoutMessage: '页面探针超时（页面可能卡死）',
          mismatchMessage: '探针响应类型不符（期望 snapshot）',
        },
      )
      if (fallback.unchanged === true) {
        throw new GinkoError('STAGE_UNAVAILABLE', '页面探针增量快照代次失配，无法还原完整快照')
      }
      if (!bypassFrameCache && typeof fallback.snapshotEpoch === 'number') {
        if (this.snapshotFrameCache.size >= MAX_SNAPSHOT_FRAME_CACHE_ENTRIES) {
          this.snapshotFrameCache.clear()
        }
        const { unchanged: _unchanged, diff: _diff, diffFallbackReason: _reason, ...fullFallback } = fallback
        this.snapshotFrameCache.set(cacheKey, fullFallback)
        return fullFallback
      }
      return fallback
    }

    if (!bypassFrameCache && typeof result.snapshotEpoch === 'number') {
      if (this.snapshotFrameCache.size >= MAX_SNAPSHOT_FRAME_CACHE_ENTRIES) {
        this.snapshotFrameCache.clear()
      }
      const { unchanged: _unchanged, diff: _diff, diffFallbackReason: _reason, ...fullSnapshot } = result
      this.snapshotFrameCache.set(cacheKey, fullSnapshot)
      return fullSnapshot
    }
    return result
  }

  private requestReadOnFrame(
    webContents: WebContents,
    frame: WebFrameLike | null,
    options?: { mode?: 'text' | 'outline'; maxChars?: number },
    timeoutMs?: number,
  ): Promise<ProbeReadResult> {
    return this.sendRequest(
      webContents,
      frame,
      (requestId) => ({
        requestId,
        kind: 'read',
        ...(options !== undefined ? { options } : {}),
      }),
      isReadResult,
      {
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        timeoutMessage: '页面探针读取正文超时（页面可能卡死）',
        mismatchMessage: '探针响应类型不符（期望 read）',
      },
    )
  }

  private requestFrameMeta(webContents: WebContents, frame: WebFrameLike): Promise<ProbeFrameMetaResult> {
    return this.sendRequest(webContents, frame, (requestId) => ({ requestId, kind: 'frame-meta' }), isFrameMetaResult, {
      timeoutMs: this.subframeTimeoutMs,
      timeoutMessage: '子帧元信息请求超时',
      mismatchMessage: '探针响应类型不符（期望 frame-meta）',
    })
  }

  private requestFrameLocate(
    webContents: WebContents,
    parentFrame: WebFrameLike,
    params: {
      childIndex: number | null
      frameName?: string
      frameUrl?: string
      scrollIntoView?: boolean
      testPoint?: { x: number; y: number }
    },
  ): Promise<ProbeFrameLocateResult> {
    return this.sendRequest(
      webContents,
      parentFrame,
      (requestId) => ({
        requestId,
        kind: 'frame-locate',
        childIndex: params.childIndex,
        ...(params.frameName !== undefined ? { frameName: params.frameName } : {}),
        ...(params.frameUrl !== undefined ? { frameUrl: params.frameUrl } : {}),
        ...(params.scrollIntoView !== undefined ? { scrollIntoView: params.scrollIntoView } : {}),
        ...(params.testPoint !== undefined ? { testPoint: params.testPoint } : {}),
      }),
      isFrameLocateResult,
      {
        timeoutMs: this.subframeTimeoutMs,
        timeoutMessage: '父帧定位子 iframe 超时',
        mismatchMessage: '探针响应类型不符（期望 frame-locate）',
      },
    )
  }

  private requestFocusRef(
    webContents: WebContents,
    frame: WebFrameLike,
    ref: string,
    focusMode: 'focus' | 'select-all',
  ): Promise<ProbeFocusResult> {
    return this.sendRequest(
      webContents,
      frame,
      (requestId) => ({ requestId, kind: 'focus-ref', ref, focusMode }),
      isFocusResult,
      {
        timeoutMs: this.subframeTimeoutMs,
        timeoutMessage: '子帧延迟聚焦超时',
        mismatchMessage: '探针响应类型不符（期望 focus-ref）',
      },
    )
  }

  /** 请求页面快照（主帧 + 同源/跨源子帧聚合、子树限定 `rootRef`/`maxDepth` 与有界环存增量 `sinceSnapshotId`）。 */
  async snapshot(
    webContents: WebContents,
    options?: {
      maxNodes?: number
      maxChars?: number
      mode?: 'interactive' | 'full'
      rootRef?: string
      maxDepth?: number
      sinceSnapshotId?: string
    },
  ): Promise<ProbeSnapshot> {
    if (webContents.isDestroyed()) {
      throw new GinkoError('STAGE_UNAVAILABLE', '标签已销毁，无法读取页面快照')
    }
    if (options?.maxDepth !== undefined) {
      if (!Number.isInteger(options.maxDepth) || options.maxDepth < 1) {
        throw new GinkoError('INVALID_INPUT', 'maxDepth 必须为大于等于 1 的正整数')
      }
    }
    if (options?.rootRef !== undefined && options.rootRef.trim() === '') {
      throw new GinkoError('NOT_FOUND', '子树根引用不存在：rootRef 为空')
    }

    const mainFrame = resolveMainFrame(webContents)
    const maxNodes = Math.max(1, options?.maxNodes ?? PAGE_SNAPSHOT_MAX_NODES)
    const maxChars = Math.max(256, options?.maxChars ?? PAGE_SNAPSHOT_MAX_CHARS)

    // `rootRef` 子树限定：按 `parseFrameRef` 精准路由至主帧或目标 OOPIF/子帧，无需广播无关帧
    if (options?.rootRef !== undefined) {
      const { frameTreeNodeId, innerRef } = parseFrameRef(options.rootRef.trim())
      if (frameTreeNodeId !== null) {
        if (mainFrame === null) {
          throw new GinkoError('NOT_FOUND', `目标子帧不存在：f${frameTreeNodeId}`)
        }
        const targetFrame = findFrameInSubtree(mainFrame, frameTreeNodeId)
        if (targetFrame === null) {
          const seenDetached = (mainFrame.framesInSubtree ?? []).some((f) => f.frameTreeNodeId === frameTreeNodeId)
          throw new GinkoError(
            seenDetached ? 'STALE_REF' : 'NOT_FOUND',
            seenDetached ? `目标子帧已脱离或销毁：f${frameTreeNodeId}` : `目标子帧不存在：f${frameTreeNodeId}`,
          )
        }
        const subSnap = await this.requestSnapshotOnFrame(
          webContents,
          targetFrame,
          {
            ...(options.mode !== undefined ? { mode: options.mode } : {}),
            ...(options.maxNodes !== undefined ? { maxNodes: options.maxNodes } : {}),
            ...(options.maxChars !== undefined ? { maxChars: options.maxChars } : {}),
            ...(options.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {}),
            rootRef: innerRef,
          },
          this.subframeTimeoutMs,
        )
        const frameId = `f${targetFrame.frameTreeNodeId}`
        const parentFrame = targetFrame.parent
        const parentFrameId =
          parentFrame === null || parentFrame === mainFrame || parentFrame.frameTreeNodeId === mainFrame.frameTreeNodeId
            ? 'main'
            : `f${parentFrame.frameTreeNodeId}`
        const qualifiedNodes: ProbeSnapshotNode[] = []
        let chars = 0
        let anyTruncated = subSnap.truncated
        let budgetExhausted = false
        let omittedNodes = subSnap.omitted.nodes
        let omittedChars = subSnap.omitted.chars
        for (const rawNode of subSnap.nodes) {
          const qualifiedNode: ProbeSnapshotNode = {
            ...rawNode,
            ref: formatFrameRef(targetFrame.frameTreeNodeId, rawNode.ref),
            frameId,
          }
          const estimated = estimateSnapshotNodeChars(qualifiedNode)
          if (budgetExhausted || qualifiedNodes.length >= maxNodes || chars + estimated > maxChars) {
            budgetExhausted = true
            anyTruncated = true
            omittedNodes += 1
            omittedChars += estimated
            continue
          }
          chars += estimated
          qualifiedNodes.push(qualifiedNode)
        }
        const scopedSubSnapshot: ProbeSnapshot = {
          ...subSnap,
          nodes: qualifiedNodes,
          frames: [
            {
              frameId,
              parentFrameId,
              origin: subSnap.origin || targetFrame.origin || '',
              url: subSnap.url || targetFrame.url || '',
              title: subSnap.title,
            },
          ],
          truncated: anyTruncated,
          omitted: { nodes: omittedNodes, chars: omittedChars },
        }
        return this.finalizeTabSnapshot(webContents.id, scopedSubSnapshot, false, options.sinceSnapshotId)
      }

      const mainScopedSnap = await this.requestSnapshotOnFrame(webContents, mainFrame, {
        ...(options.mode !== undefined ? { mode: options.mode } : {}),
        ...(options.maxNodes !== undefined ? { maxNodes: options.maxNodes } : {}),
        ...(options.maxChars !== undefined ? { maxChars: options.maxChars } : {}),
        ...(options.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {}),
        rootRef: innerRef,
      })
      return this.finalizeTabSnapshot(webContents.id, mainScopedSnap, true, options.sinceSnapshotId)
    }

    const frameOptions: Omit<ProbeSnapshotOptions, 'sinceSnapshotId'> | undefined =
      options === undefined
        ? undefined
        : (() => {
            const { sinceSnapshotId: _since, ...rest } = options
            return Object.keys(rest).length > 0 ? rest : undefined
          })()

    if (mainFrame === null || mainFrame.frames.length === 0) {
      const singleSnap = await this.requestSnapshotOnFrame(webContents, mainFrame, frameOptions)
      return this.finalizeTabSnapshot(webContents.id, singleSnap, true, options?.sinceSnapshotId)
    }

    const { included, skipped } = buildFrameTreeOrder(mainFrame, MAX_PROBE_FRAMES, MAX_PROBE_FRAME_DEPTH)
    const childEntries = included.slice(1)
    const [mainSnap, childResults] = await Promise.all([
      this.requestSnapshotOnFrame(webContents, mainFrame, frameOptions),
      Promise.allSettled(
        childEntries.map((entry) =>
          this.requestSnapshotOnFrame(
            webContents,
            entry.frame,
            {
              ...(options?.mode !== undefined ? { mode: options.mode } : {}),
              ...(options?.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {}),
              maxNodes,
              maxChars,
            },
            this.subframeTimeoutMs,
          ),
        ),
      ),
    ])

    const nodes: ProbeSnapshotNode[] = [...mainSnap.nodes]
    let chars = nodes.reduce((sum, node) => sum + estimateSnapshotNodeChars(node), 0)
    let anyTruncated = mainSnap.truncated
    let budgetExhausted = nodes.length >= maxNodes || chars >= maxChars
    let omittedNodes = mainSnap.omitted.nodes
    let omittedChars = mainSnap.omitted.chars
    let totalTruncatedChildren = mainSnap.truncatedChildren ?? 0

    const frames: ProbeFrameInfo[] = [
      { frameId: 'main', origin: mainSnap.origin, url: mainSnap.url, title: mainSnap.title },
    ]

    for (let i = 0; i < childEntries.length; i += 1) {
      const entry = childEntries[i]!
      const settled = childResults[i]!
      if (settled.status !== 'fulfilled') {
        frames.push({
          frameId: entry.frameId,
          ...(entry.parentFrameId !== undefined ? { parentFrameId: entry.parentFrameId } : {}),
          origin: entry.frame.origin ?? '',
          url: entry.frame.url ?? '',
          title: '',
          skippedReason: isFrameAlive(entry.frame) ? 'timeout' : 'detached',
        })
        continue
      }
      const subSnap = settled.value
      frames.push({
        frameId: entry.frameId,
        ...(entry.parentFrameId !== undefined ? { parentFrameId: entry.parentFrameId } : {}),
        origin: subSnap.origin || entry.frame.origin || '',
        url: subSnap.url || entry.frame.url || '',
        title: subSnap.title,
      })
      if (subSnap.truncated) anyTruncated = true
      omittedNodes += subSnap.omitted.nodes
      omittedChars += subSnap.omitted.chars
      totalTruncatedChildren += subSnap.truncatedChildren ?? 0

      for (const rawNode of subSnap.nodes) {
        const qualifiedNode: ProbeSnapshotNode = {
          ...rawNode,
          ref: formatFrameRef(entry.frame.frameTreeNodeId, rawNode.ref),
          frameId: entry.frameId,
        }
        const estimated = estimateSnapshotNodeChars(qualifiedNode)
        if (budgetExhausted || nodes.length >= maxNodes || chars + estimated > maxChars) {
          budgetExhausted = true
          anyTruncated = true
          omittedNodes += 1
          omittedChars += estimated
          continue
        }
        chars += estimated
        nodes.push(qualifiedNode)
      }
    }

    frames.push(...skipped)

    const { truncatedChildren: _mainTruncChildren, ...mainSnapRest } = mainSnap
    const aggregatedSnapshot: ProbeSnapshot = {
      ...mainSnapRest,
      nodes,
      frames,
      truncated: anyTruncated,
      omitted: { nodes: omittedNodes, chars: omittedChars },
      ...(totalTruncatedChildren > 0 ? { truncatedChildren: totalTruncatedChildren } : {}),
    }
    return this.finalizeTabSnapshot(webContents.id, aggregatedSnapshot, true, options?.sinceSnapshotId)
  }

  /** 请求页面可见正文或标题大纲（主帧 + 活子帧聚合，敏感原地脱敏，不挂 CDP）。 */
  async read(
    webContents: WebContents,
    options?: { mode?: 'text' | 'outline'; maxChars?: number },
  ): Promise<ProbeReadResult> {
    if (webContents.isDestroyed()) {
      throw new GinkoError('STAGE_UNAVAILABLE', '标签已销毁，无法读取页面正文')
    }
    const mainFrame = resolveMainFrame(webContents)
    if (mainFrame === null || mainFrame.frames.length === 0) {
      return this.requestReadOnFrame(webContents, mainFrame, options)
    }

    const { included, skipped } = buildFrameTreeOrder(mainFrame, MAX_PROBE_FRAMES, MAX_PROBE_FRAME_DEPTH)
    const maxChars = Math.min(PAGE_READ_MAX_CHARS, Math.max(256, options?.maxChars ?? PAGE_READ_MAX_CHARS))
    const childEntries = included.slice(1)
    const [mainRead, childResults] = await Promise.all([
      this.requestReadOnFrame(webContents, mainFrame, {
        ...(options?.mode !== undefined ? { mode: options.mode } : {}),
        maxChars,
      }),
      Promise.allSettled(
        childEntries.map((entry) =>
          this.requestReadOnFrame(
            webContents,
            entry.frame,
            { ...(options?.mode !== undefined ? { mode: options.mode } : {}), maxChars },
            this.subframeTimeoutMs,
          ),
        ),
      ),
    ])

    let content = mainRead.content
    let truncated = mainRead.truncated
    let omittedChars = mainRead.omittedChars
    const headings: Array<{ level: number; text: string }> = [...(mainRead.headings ?? [])]
    const frames: ProbeFrameInfo[] = [
      { frameId: 'main', origin: mainRead.origin, url: mainRead.url, title: mainRead.title },
    ]

    for (let i = 0; i < childEntries.length; i += 1) {
      const entry = childEntries[i]!
      const settled = childResults[i]!
      if (settled.status !== 'fulfilled') {
        frames.push({
          frameId: entry.frameId,
          ...(entry.parentFrameId !== undefined ? { parentFrameId: entry.parentFrameId } : {}),
          origin: entry.frame.origin ?? '',
          url: entry.frame.url ?? '',
          title: '',
          skippedReason: isFrameAlive(entry.frame) ? 'timeout' : 'detached',
        })
        continue
      }
      const subRead = settled.value
      frames.push({
        frameId: entry.frameId,
        ...(entry.parentFrameId !== undefined ? { parentFrameId: entry.parentFrameId } : {}),
        origin: subRead.origin || entry.frame.origin || '',
        url: subRead.url || entry.frame.url || '',
        title: subRead.title,
      })
      if (subRead.truncated) truncated = true
      omittedChars += subRead.omittedChars
      if (subRead.headings !== undefined) {
        for (const h of subRead.headings) {
          if (headings.length < 200) headings.push(h)
        }
      }

      const subText = subRead.content.trim()
      if (subText === '') continue
      const headerLabel = subRead.title !== '' ? ` ${subRead.title}` : subRead.origin !== '' ? ` ${subRead.origin}` : ''
      const block = `${content !== '' ? '\n\n---\n' : ''}[frame ${entry.frameId}${headerLabel}]\n${subText}`
      const remaining = maxChars - content.length
      if (remaining <= 0) {
        truncated = true
        omittedChars += block.length
      } else if (block.length > remaining) {
        content += block.slice(0, remaining)
        truncated = true
        omittedChars += block.length - remaining
      } else {
        content += block
      }
    }

    frames.push(...skipped)

    return {
      ...mainRead,
      content,
      ...(headings.length > 0 || mainRead.headings !== undefined ? { headings } : {}),
      frames,
      truncated,
      omittedChars,
    }
  }

  /** 开启 / 关闭受控标签的拖放阻断（主帧必填 + 全部活子帧广播）。 */
  async setControlled(webContents: WebContents, controlled: boolean): Promise<void> {
    if (webContents.isDestroyed()) return
    const mainFrame = resolveMainFrame(webContents)
    await this.sendRequest(
      webContents,
      mainFrame,
      (requestId) => ({ requestId, kind: 'set-controlled', controlled }),
      isPingResult,
      {
        timeoutMessage: '页面探针未响应受控策略',
        mismatchMessage: '探针响应类型不符（期望 set-controlled）',
      },
    )
    if (mainFrame === null) return
    const liveSubframes = (mainFrame.framesInSubtree ?? []).filter((f) => f !== mainFrame && isFrameAlive(f))
    if (liveSubframes.length === 0) return
    await Promise.allSettled(
      liveSubframes.map((frame) =>
        this.sendRequest(
          webContents,
          frame,
          (requestId) => ({ requestId, kind: 'set-controlled', controlled }),
          isPingResult,
          {
            timeoutMs: this.subframeTimeoutMs,
            timeoutMessage: '子帧探针未响应受控策略',
            mismatchMessage: '子帧探针响应类型不符（期望 set-controlled）',
          },
        ),
      ),
    )
  }

  /**
   * 计算某子帧在顶层视口中的可见内容盒与换算链（不触发滚动，供 `sensitiveRects` 使用）。
   * 返回 `null` 表示子帧不可见或被裁剪；返回 `'unlocatable'` 表示无法定位（fail-closed 需报错）。
   */
  private async computeSubframeTransformChain(
    webContents: WebContents,
    mainFrame: WebFrameLike,
    targetFrame: WebFrameLike,
    edgeCache?: Map<
      number,
      Promise<{
        located: ProbeFrameLocateResult | null
        responsive: boolean
      }>
    >,
  ): Promise<
    | {
        kind: 'visible'
        steps: Array<{ contentRect: FrameRect; scaleX?: number; scaleY?: number }>
        topRect: FrameRect
        targetResponsive: boolean
      }
    | { kind: 'hidden' }
    | { kind: 'unlocatable' }
  > {
    const chain = buildAncestorChain(mainFrame, targetFrame)
    if (chain === null || chain.length < 2) return { kind: 'hidden' }

    const resolveEdge = (
      parent: WebFrameLike,
      child: WebFrameLike,
    ): Promise<{ located: ProbeFrameLocateResult | null; responsive: boolean }> => {
      // 严守 I20：仅在单次 `sensitiveRects` 调用内去重共享祖先边，绝不跨截图复用旧几何，
      // 避免页面滚动或隐藏 iframe 弹出导致敏感遮罩偏移或漏遮。
      const existing = edgeCache?.get(child.frameTreeNodeId)
      if (existing !== undefined) return existing
      const promise = (async () => {
        let childIndex: number | null = null
        let childUrl = child.url ?? ''
        let responsive = true
        try {
          const meta = await this.requestFrameMeta(webContents, child)
          childIndex = meta.childIndex
          if (meta.url !== '') childUrl = meta.url
        } catch {
          // 子帧无响应时仍尝试用 name/url 在父帧定位其 iframe 盒，便于 fail-closed 整框遮罩
          responsive = false
        }
        try {
          const located = await this.requestFrameLocate(webContents, parent, {
            childIndex,
            frameName: child.name,
            frameUrl: childUrl,
            scrollIntoView: false,
          })
          return { located, responsive }
        } catch {
          return { located: null, responsive }
        }
      })()
      edgeCache?.set(child.frameTreeNodeId, promise)
      return promise
    }

    const edgeResults = await Promise.all(
      Array.from({ length: chain.length - 1 }, (_unused, idx) => {
        const i = chain.length - 2 - idx
        return resolveEdge(chain[i]!, chain[i + 1]!)
      }),
    )

    const steps: Array<{ contentRect: FrameRect; scaleX?: number; scaleY?: number }> = []
    let targetResponsive = true
    for (let idx = 0; idx < edgeResults.length; idx += 1) {
      const { located, responsive } = edgeResults[idx]!
      if (idx === 0 && !responsive) targetResponsive = false
      if (located === null || !located.found || located.contentRect === undefined) return { kind: 'unlocatable' }
      if (located.zeroSize === true) return { kind: 'hidden' }
      steps.push({
        contentRect: located.contentRect,
        ...(located.scaleX !== undefined ? { scaleX: located.scaleX } : {}),
        ...(located.scaleY !== undefined ? { scaleY: located.scaleY } : {}),
      })
    }

    // 计算子帧自身可见区域映射到顶层视口后的包围盒（供无响应子帧 fail-closed 整框遮罩）
    // steps[0].contentRect 已在直接父帧视口坐标系中，只需沿 steps[1..] 逐级换算到主帧
    let topRect: FrameRect | null = { ...steps[0]!.contentRect }
    for (let i = 1; i < steps.length; i += 1) {
      if (topRect === null) break
      topRect = transformRectThroughFrame(topRect, steps[i]!)
    }
    if (topRect === null) return { kind: 'hidden' }
    return { kind: 'visible', steps, topRect, targetResponsive }
  }

  /** 上报敏感元素矩形（主帧 + 子帧聚合；无响应可见子帧 fail-closed 整框遮罩，S1/I20）。 */
  async sensitiveRects(webContents: WebContents): Promise<ProbeSensitiveRects> {
    if (webContents.isDestroyed()) {
      throw new GinkoError('STAGE_UNAVAILABLE', '标签已销毁，无法读取敏感元素矩形')
    }
    const mainFrame = resolveMainFrame(webContents)
    const mainReq = this.sendRequest(
      webContents,
      mainFrame,
      (requestId) => ({ requestId, kind: 'sensitive-rects' }),
      isSensitiveRectsResult,
      {
        timeoutCode: 'SCREENSHOT_UNAVAILABLE',
        timeoutMessage: '页面探针未返回敏感元素矩形',
        mismatchMessage: '探针响应类型不符（期望 sensitive-rects）',
      },
    )
    if (mainFrame === null || mainFrame.frames.length === 0) {
      return mainReq
    }

    const { included, skipped } = buildFrameTreeOrder(mainFrame, MAX_PROBE_FRAMES, MAX_PROBE_FRAME_DEPTH)
    const edgeCache = new Map<
      number,
      Promise<{
        located: ProbeFrameLocateResult | null
        responsive: boolean
      }>
    >()

    const childEntries = included.slice(1)
    const [mainRes, childRectLists, skippedRectLists] = await Promise.all([
      mainReq,
      Promise.all(
        childEntries.map(async (entry): Promise<FrameRect[]> => {
          if (!isFrameAlive(entry.frame)) return []
          const geom = await this.computeSubframeTransformChain(webContents, mainFrame, entry.frame, edgeCache)
          if (geom.kind === 'hidden') return []
          if (geom.kind === 'unlocatable') {
            throw new GinkoError('SCREENSHOT_UNAVAILABLE', '无法定位可见子帧敏感遮罩区域，拒绝返回未遮罩图像', {
              reason: 'subframe_mask_unlocatable',
              frameId: entry.frameId,
            })
          }
          if (!geom.targetResponsive) {
            return [geom.topRect]
          }
          try {
            const subRes = await this.sendRequest(
              webContents,
              entry.frame,
              (requestId) => ({ requestId, kind: 'sensitive-rects' }),
              isSensitiveRectsResult,
              {
                timeoutMs: this.subframeTimeoutMs,
                timeoutCode: 'SCREENSHOT_UNAVAILABLE',
                timeoutMessage: '子帧探针未返回敏感元素矩形',
                mismatchMessage: '子帧探针响应类型不符（期望 sensitive-rects）',
              },
            )
            const mappedRects: FrameRect[] = []
            for (const r of subRes.rects) {
              let mapped: FrameRect | null = r
              for (const step of geom.steps) {
                if (mapped === null) break
                mapped = transformRectThroughFrame(mapped, step)
              }
              if (mapped !== null) mappedRects.push(mapped)
            }
            return mappedRects
          } catch {
            return [geom.topRect]
          }
        }),
      ),
      Promise.all(
        skipped.map(async (sk): Promise<FrameRect[]> => {
          const id = Number(sk.frameId.slice(1))
          const frame = Number.isSafeInteger(id) ? findFrameInSubtree(mainFrame, id) : null
          if (frame === null) return []
          const geom = await this.computeSubframeTransformChain(webContents, mainFrame, frame, edgeCache)
          if (geom.kind === 'hidden') return []
          if (geom.kind === 'visible') return [geom.topRect]
          throw new GinkoError('SCREENSHOT_UNAVAILABLE', '超出多帧上限且无法确定子帧遮罩区域，拒绝返回未遮罩图像', {
            reason: 'subframe_limit_mask_failed',
            frameId: sk.frameId,
          })
        }),
      ),
    ])

    const rects: FrameRect[] = [...mainRes.rects]
    for (const list of childRectLists) rects.push(...list)
    for (const list of skippedRectLists) rects.push(...list)

    return { rects }
  }

  /** 解析快照元素引用：主帧走单跳快路径；子帧走多帧坐标/遮挡换算与延迟聚焦。 */
  async resolve(
    webContents: WebContents,
    ref: string,
    options?: boolean | ProbeResolveOptions,
  ): Promise<ProbeResolveResult> {
    if (webContents.isDestroyed()) {
      throw new GinkoError('STAGE_UNAVAILABLE', '标签已销毁，无法解析元素引用')
    }
    const focusMode: 'none' | 'focus' | 'select-all' =
      typeof options === 'boolean' ? (options ? 'select-all' : 'none') : (options?.focusMode ?? 'none')
    const allowHeal = typeof options === 'object' && options !== null ? options.allowHeal : undefined

    const { frameTreeNodeId, innerRef } = parseFrameRef(ref)
    const mainFrame = resolveMainFrame(webContents)

    // 主帧快路径（或无 mainFrame 测试桩兼容）
    if (frameTreeNodeId === null) {
      return this.sendRequest(
        webContents,
        mainFrame,
        (requestId) => ({
          requestId,
          kind: 'resolve',
          ref: innerRef,
          focusMode,
          ...(allowHeal !== undefined ? { allowHeal } : {}),
        }),
        isResolveResult,
        {
          timeoutMessage: '页面探针解析元素超时',
          mismatchMessage: '探针响应类型不符（期望 resolve）',
        },
      )
    }

    // 子帧多跳路径
    if (mainFrame === null) return { found: false }
    const targetFrame = findFrameInSubtree(mainFrame, frameTreeNodeId)
    if (targetFrame === null) return { found: false }
    const chain = buildAncestorChain(mainFrame, targetFrame)
    if (chain === null || chain.length < 2) return { found: false }

    // 1) 采集祖先链上每个子帧的 childIndex 与 URL（跨源安全）
    const childMetas: ProbeFrameMetaResult[] = []
    for (let i = 1; i < chain.length; i += 1) {
      try {
        childMetas.push(await this.requestFrameMeta(webContents, chain[i]!))
      } catch {
        return { found: false }
      }
    }

    // 2) 自顶向下把祖先 iframe 滚入视口
    for (let i = 0; i < chain.length - 1; i += 1) {
      const parent = chain[i]!
      const child = chain[i + 1]!
      const meta = childMetas[i]!
      let located: ProbeFrameLocateResult
      try {
        located = await this.requestFrameLocate(webContents, parent, {
          childIndex: meta.childIndex,
          frameName: child.name,
          frameUrl: meta.url || child.url,
          scrollIntoView: true,
        })
      } catch {
        return { found: false }
      }
      if (!located.found) return { found: false }
      if (located.zeroSize === true) {
        return {
          found: true,
          rect: located.contentRect ?? { x: 0, y: 0, width: 0, height: 0 },
          zeroSize: true,
          occluded: false,
        }
      }
    }

    // 3) 目标子帧内求解（先以 focusMode:'none' 校验，绝不在确认父级未遮挡前修改焦点）
    let childRes: ProbeResolveResult
    try {
      childRes = await this.sendRequest(
        webContents,
        targetFrame,
        (requestId) => ({
          requestId,
          kind: 'resolve',
          ref: innerRef,
          focusMode: 'none',
          ...(allowHeal !== undefined ? { allowHeal } : {}),
        }),
        isResolveResult,
        {
          timeoutMs: this.subframeTimeoutMs,
          timeoutMessage: '子帧探针解析元素超时',
          mismatchMessage: '子帧探针响应类型不符（期望 resolve）',
        },
      )
    } catch {
      return { found: false }
    }
    if (!childRes.found || childRes.rect === undefined || childRes.zeroSize === true || childRes.occluded === true) {
      return childRes
    }

    // 4) 自底向上逐层换算坐标、裁剪并检测父级弹窗遮挡（同时记录最深跨源 OOPIF 根坐标供 OSR CDP flattened session 投递）
    let oopifIndex = -1
    for (let k = chain.length - 1; k >= 1; k -= 1) {
      const childOrigin = childMetas[k - 1]!.origin || chain[k]!.origin || ''
      const parentOrigin = k === 1 ? chain[0]!.origin || '' : childMetas[k - 2]!.origin || chain[k - 1]!.origin || ''
      if (childOrigin !== '' && parentOrigin !== '' && childOrigin !== parentOrigin) {
        oopifIndex = k
        break
      }
    }
    let oopifLocalRect: FrameRect | null = null
    let oopifFrameRect: FrameRect | null = null

    let currentRect: FrameRect = childRes.rect
    for (let i = chain.length - 2; i >= 0; i -= 1) {
      const parent = chain[i]!
      const child = chain[i + 1]!
      const meta = childMetas[i]!
      if (i + 1 === oopifIndex) {
        oopifLocalRect = { ...currentRect }
      }
      const center = {
        x: currentRect.x + currentRect.width / 2,
        y: currentRect.y + currentRect.height / 2,
      }
      let located: ProbeFrameLocateResult
      try {
        located = await this.requestFrameLocate(webContents, parent, {
          childIndex: meta.childIndex,
          frameName: child.name,
          frameUrl: meta.url || child.url,
          scrollIntoView: false,
          testPoint: center,
        })
      } catch {
        return { found: false }
      }
      if (!located.found || located.contentRect === undefined) return { found: false }
      if (located.zeroSize === true) return { ...childRes, zeroSize: true, occluded: false }
      if (located.occluded === true) {
        return {
          ...childRes,
          zeroSize: false,
          occluded: true,
          ...(located.occludedBy !== undefined ? { occludedBy: located.occludedBy } : {}),
        }
      }
      const step = {
        contentRect: located.contentRect,
        ...(located.scaleX !== undefined ? { scaleX: located.scaleX } : {}),
        ...(located.scaleY !== undefined ? { scaleY: located.scaleY } : {}),
      }
      if (i + 1 === oopifIndex) {
        oopifFrameRect = { ...located.contentRect }
      } else if (oopifFrameRect !== null) {
        oopifFrameRect = transformRectThroughFrame(oopifFrameRect, step)
      }
      const mapped = transformRectThroughFrame(currentRect, step)
      if (mapped === null) return { ...childRes, zeroSize: true, occluded: false }
      currentRect = mapped
    }

    // 5) 整条祖先链确认可动作后才下发子帧延迟聚焦（防父弹窗遮挡时误改焦点）
    if (focusMode !== 'none') {
      try {
        const focused = await this.requestFocusRef(webContents, targetFrame, innerRef, focusMode)
        if (!focused.focused) return { found: false }
      } catch {
        return { found: false }
      }
    }

    const oopifMeta = oopifIndex >= 1 ? childMetas[oopifIndex - 1] : undefined
    const oopifFrame = oopifIndex >= 1 ? chain[oopifIndex] : undefined
    const frameTarget =
      oopifLocalRect !== null && oopifFrameRect !== null && oopifMeta !== undefined && oopifFrame !== undefined
        ? {
            url: oopifMeta.url || oopifFrame.url || '',
            origin: oopifMeta.origin || oopifFrame.origin || '',
            localRect: oopifLocalRect,
            frameRect: oopifFrameRect,
          }
        : undefined

    return {
      ...childRes,
      rect: currentRect,
      zeroSize: false,
      occluded: false,
      ...(frameTarget !== undefined ? { frameTarget } : {}),
    }
  }

  /** 只读统计可见文本匹配数（主帧 + 活子帧累加，不触碰原生查找条）。 */
  async findText(webContents: WebContents, query: string): Promise<ProbeFindTextResult> {
    if (webContents.isDestroyed()) {
      throw new GinkoError('STAGE_UNAVAILABLE', '标签已销毁，无法查找页面文本')
    }
    const mainFrame = resolveMainFrame(webContents)
    if (mainFrame === null || mainFrame.frames.length === 0) {
      return this.sendRequest(
        webContents,
        mainFrame,
        (requestId) => ({ requestId, kind: 'find-text', query }),
        isFindTextResult,
        {
          timeoutMessage: '页面探针查找超时（页面可能卡死）',
          mismatchMessage: '探针响应类型不符（期望 find-text）',
        },
      )
    }

    const { included } = buildFrameTreeOrder(mainFrame, MAX_PROBE_FRAMES, MAX_PROBE_FRAME_DEPTH)
    const [mainRes, childResults] = await Promise.all([
      this.sendRequest(
        webContents,
        mainFrame,
        (requestId) => ({ requestId, kind: 'find-text', query }),
        isFindTextResult,
        {
          timeoutMessage: '页面探针查找超时（页面可能卡死）',
          mismatchMessage: '探针响应类型不符（期望 find-text）',
        },
      ),
      Promise.allSettled(
        included.slice(1).map((entry) =>
          this.sendRequest(
            webContents,
            entry.frame,
            (requestId) => ({ requestId, kind: 'find-text', query }),
            isFindTextResult,
            {
              timeoutMs: this.subframeTimeoutMs,
              timeoutMessage: '子帧探针查找超时',
              mismatchMessage: '子帧探针响应类型不符（期望 find-text）',
            },
          ),
        ),
      ),
    ])
    let matches = mainRes.matches
    for (const settled of childResults) {
      if (settled.status === 'fulfilled') matches += settled.value.matches
    }
    return { matches }
  }

  private requestWaitCheckOnFrame(
    webContents: WebContents,
    frame: WebFrameLike | null,
    input: {
      text?: string
      textGone?: string
      selector?: string
      selectorGone?: string
      refGone?: string
      observeMs?: number
    },
    timeoutMs?: number,
  ): Promise<ProbeWaitCheckResult> {
    return this.sendRequest(
      webContents,
      frame,
      (requestId) => ({
        requestId,
        kind: 'wait-check',
        ...(input.text !== undefined ? { text: input.text } : {}),
        ...(input.textGone !== undefined ? { textGone: input.textGone } : {}),
        ...(input.selector !== undefined ? { selector: input.selector } : {}),
        ...(input.selectorGone !== undefined ? { selectorGone: input.selectorGone } : {}),
        ...(input.refGone !== undefined ? { refGone: input.refGone } : {}),
        ...(input.observeMs !== undefined && input.observeMs > 0 ? { observeMs: input.observeMs } : {}),
      }),
      isWaitCheckResult,
      {
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        timeoutMessage: timeoutMs !== undefined ? '子帧探针等待条件检测超时' : '页面探针等待条件检测超时',
        mismatchMessage:
          timeoutMs !== undefined ? '子帧探针响应类型不符（期望 wait-check）' : '探针响应类型不符（期望 wait-check）',
      },
    )
  }

  /**
   * 隔离世界只读条件检查（决策 `0060`）：
   * - `text`/`selector` 走跨帧存在语义（任一活帧命中即为真）；
   * - `textGone`/`selectorGone` 走跨帧全称语义（全部响应活帧消失即为真）；
   * - `refGone` 按 `parseFrameRef` 路由到目标帧（目标帧已脱离直接判为消失）。
   */
  async waitCheck(
    webContents: WebContents,
    input: {
      text?: string
      textGone?: string
      selector?: string
      selectorGone?: string
      refGone?: string
    },
    options?: { timeoutMs?: number; observeMs?: number },
  ): Promise<ProbeWaitCheckResult> {
    if (webContents.isDestroyed()) {
      throw new GinkoError('STAGE_UNAVAILABLE', '标签已销毁，无法检查等待条件')
    }
    const mainTimeoutMs =
      options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs)
        ? Math.max(1, Math.min(this.timeoutMs, Math.floor(options.timeoutMs)))
        : undefined
    const childTimeoutMs =
      mainTimeoutMs !== undefined ? Math.min(this.subframeTimeoutMs, mainTimeoutMs) : this.subframeTimeoutMs
    const hasText = input.text !== undefined && input.text !== ''
    const hasTextGone = input.textGone !== undefined && input.textGone !== ''
    const hasSelector = input.selector !== undefined && input.selector !== ''
    const hasSelectorGone = input.selectorGone !== undefined && input.selectorGone !== ''
    const hasRefGone = input.refGone !== undefined && input.refGone !== ''
    const hasDomConditions = hasText || hasTextGone || hasSelector || hasSelectorGone

    const observeMs =
      options?.observeMs !== undefined && Number.isFinite(options.observeMs) && options.observeMs > 0
        ? Math.min(240, Math.floor(options.observeMs))
        : undefined
    const childObserveTimeoutMs =
      observeMs !== undefined ? Math.min(mainTimeoutMs ?? this.timeoutMs, childTimeoutMs + observeMs) : childTimeoutMs

    const mainFrame = resolveMainFrame(webContents)
    const parsedRef = hasRefGone ? parseFrameRef(input.refGone!) : null
    const refOnMain = parsedRef !== null && parsedRef.frameTreeNodeId === null
    const refOnSubframe = parsedRef !== null && parsedRef.frameTreeNodeId !== null

    const checkSubframeRefGone = async (frameObserveMs?: number): Promise<boolean> => {
      if (!refOnSubframe || parsedRef === null || parsedRef.frameTreeNodeId === null) return true
      if (mainFrame === null) return true
      const targetFrame = findFrameInSubtree(mainFrame, parsedRef.frameTreeNodeId)
      if (targetFrame === null) return true
      try {
        const res = await this.requestWaitCheckOnFrame(
          webContents,
          targetFrame,
          frameObserveMs !== undefined
            ? { refGone: parsedRef.innerRef, observeMs: frameObserveMs }
            : { refGone: parsedRef.innerRef },
          frameObserveMs !== undefined ? childObserveTimeoutMs : childTimeoutMs,
        )
        return res.refGoneOk ?? res.matched
      } catch (error) {
        if (webContents.isDestroyed()) throw error
        return !isFrameAlive(targetFrame)
      }
    }

    // 仅检测 `refGone` 时的快路径（透传有界 `observeMs`）
    if (!hasDomConditions) {
      if (!hasRefGone) return { matched: true }
      if (refOnSubframe) {
        const refGoneOk = await checkSubframeRefGone(observeMs)
        return { matched: refGoneOk, refGoneOk }
      }
      const res = await this.requestWaitCheckOnFrame(
        webContents,
        mainFrame,
        observeMs !== undefined ? { refGone: parsedRef!.innerRef, observeMs } : { refGone: parsedRef!.innerRef },
        mainTimeoutMs,
      )
      const refGoneOk = res.refGoneOk ?? res.matched
      return { matched: refGoneOk, refGoneOk }
    }

    const domInput = {
      ...(hasText ? { text: input.text } : {}),
      ...(hasTextGone ? { textGone: input.textGone } : {}),
      ...(hasSelector ? { selector: input.selector } : {}),
      ...(hasSelectorGone ? { selectorGone: input.selectorGone } : {}),
    }
    const mainInput = {
      ...domInput,
      ...(refOnMain && parsedRef !== null ? { refGone: parsedRef.innerRef } : {}),
    }

    // 单帧快路径（或无 mainFrame 测试桩兼容）
    if (mainFrame === null || mainFrame.frames.length === 0) {
      const mainRes = await this.requestWaitCheckOnFrame(
        webContents,
        mainFrame,
        observeMs !== undefined ? { ...mainInput, observeMs } : mainInput,
        mainTimeoutMs,
      )
      if (refOnSubframe) {
        // 无子帧时子帧目标已脱离，直接判 refGoneOk = true
        return { ...mainRes, refGoneOk: true, matched: mainRes.matched }
      }
      return mainRes
    }

    const { included } = buildFrameTreeOrder(mainFrame, MAX_PROBE_FRAMES, MAX_PROBE_FRAME_DEPTH)
    const childEntries = included.slice(1)

    // 纯存在类条件（可选附加主帧 refGone）：并发快检命中即返；未命中且传入 observeMs 时多帧并发观察，任一帧达成即刻唤醒
    if (!hasTextGone && !hasSelectorGone && !refOnSubframe) {
      const existenceFlags = { hasText, hasSelector, hasRefGone: refOnMain }
      const fastCheck = await raceMultiFrameExistenceCheck(
        webContents,
        this.requestWaitCheckOnFrame(webContents, mainFrame, mainInput, mainTimeoutMs),
        childEntries.map((entry) => this.requestWaitCheckOnFrame(webContents, entry.frame, domInput, childTimeoutMs)),
        existenceFlags,
      )
      if (fastCheck.result.matched || observeMs === undefined) {
        return fastCheck.result
      }

      const responsiveChildren = childEntries.filter(
        (entry, idx) => fastCheck.childSettled[idx]?.status === 'fulfilled' && isFrameAlive(entry.frame),
      )
      const partialAlreadySatisfied =
        (hasText && fastCheck.result.textFound === true) ||
        (hasSelector && fastCheck.result.selectorFound === true) ||
        (refOnMain && fastCheck.result.refGoneOk === true)

      if (!partialAlreadySatisfied) {
        const observed = await raceMultiFrameExistenceCheck(
          webContents,
          this.requestWaitCheckOnFrame(webContents, mainFrame, { ...mainInput, observeMs }, mainTimeoutMs),
          responsiveChildren.map((entry) =>
            this.requestWaitCheckOnFrame(webContents, entry.frame, { ...domInput, observeMs }, childObserveTimeoutMs),
          ),
          existenceFlags,
        )
        return observed.result
      }

      const needText = hasText && fastCheck.result.textFound !== true
      const needSelector = hasSelector && fastCheck.result.selectorFound !== true
      const needMainRefGone = refOnMain && fastCheck.result.refGoneOk !== true
      const missingDom = {
        ...(needText ? { text: input.text } : {}),
        ...(needSelector ? { selector: input.selector } : {}),
      }
      const missingMain = {
        ...missingDom,
        ...(needMainRefGone && parsedRef !== null ? { refGone: parsedRef.innerRef } : {}),
      }
      const hasMissingDom = needText || needSelector
      const observedMissing = await raceMultiFrameExistenceCheck(
        webContents,
        this.requestWaitCheckOnFrame(webContents, mainFrame, { ...missingMain, observeMs }, mainTimeoutMs),
        hasMissingDom
          ? responsiveChildren.map((entry) =>
              this.requestWaitCheckOnFrame(
                webContents,
                entry.frame,
                { ...missingDom, observeMs },
                childObserveTimeoutMs,
              ),
            )
          : [],
        { hasText: needText, hasSelector: needSelector, hasRefGone: needMainRefGone },
      )
      if (!observedMissing.result.matched) {
        return fastCheck.result
      }
      const verified = await raceMultiFrameExistenceCheck(
        webContents,
        this.requestWaitCheckOnFrame(webContents, mainFrame, mainInput, mainTimeoutMs),
        childEntries
          .filter((entry) => isFrameAlive(entry.frame))
          .map((entry) => this.requestWaitCheckOnFrame(webContents, entry.frame, domInput, childTimeoutMs)),
        existenceFlags,
      )
      return verified.result
    }

    // 含全称消失类或跨帧 refGone：先并发快检，未命中时对尚未满足消失条件的帧挂 observeMs，达成后再跨全活帧复核
    const runUniversalFastCheck = async (): Promise<{
      agg: ProbeWaitCheckResult
      mainRes: ProbeWaitCheckResult
      childResults: PromiseSettledResult<ProbeWaitCheckResult>[]
      subframeRefGoneOk: boolean | undefined
    }> => {
      const [mainRes, childResults, subframeRefGoneOk] = await Promise.all([
        this.requestWaitCheckOnFrame(webContents, mainFrame, mainInput, mainTimeoutMs),
        Promise.allSettled(
          childEntries.map((entry) =>
            isFrameAlive(entry.frame)
              ? this.requestWaitCheckOnFrame(webContents, entry.frame, domInput, childTimeoutMs)
              : Promise.reject(new Error('frame detached')),
          ),
        ),
        refOnSubframe ? checkSubframeRefGone() : Promise.resolve(undefined),
      ])
      const refGoneOk = refOnMain
        ? (mainRes.refGoneOk ?? mainRes.matched)
        : refOnSubframe
          ? subframeRefGoneOk
          : undefined
      const agg = aggregateMultiFrameWaitCheck(
        mainRes,
        childResults,
        { hasText, hasTextGone, hasSelector, hasSelectorGone, hasRefGone },
        refGoneOk,
      )
      return { agg, mainRes, childResults, subframeRefGoneOk }
    }

    const first = await runUniversalFastCheck()
    if (first.agg.matched || observeMs === undefined) {
      return first.agg
    }

    const goneObservers: Array<Promise<boolean>> = []
    const mainNeedTextGone = hasTextGone && (first.mainRes.textGoneOk ?? first.mainRes.matched) !== true
    const mainNeedSelectorGone = hasSelectorGone && (first.mainRes.selectorGoneOk ?? first.mainRes.matched) !== true
    const mainNeedRefGone = refOnMain && (first.mainRes.refGoneOk ?? first.mainRes.matched) !== true
    if (mainNeedTextGone || mainNeedSelectorGone || mainNeedRefGone) {
      goneObservers.push(
        this.requestWaitCheckOnFrame(
          webContents,
          mainFrame,
          {
            ...(mainNeedTextGone ? { textGone: input.textGone } : {}),
            ...(mainNeedSelectorGone ? { selectorGone: input.selectorGone } : {}),
            ...(mainNeedRefGone && parsedRef !== null ? { refGone: parsedRef.innerRef } : {}),
            observeMs,
          },
          mainTimeoutMs,
        ).then((res) => res.matched),
      )
    }

    for (let i = 0; i < childEntries.length; i += 1) {
      const entry = childEntries[i]!
      const settled = first.childResults[i]
      if (settled?.status !== 'fulfilled' || !isFrameAlive(entry.frame)) continue
      const subRes = settled.value
      const subNeedTextGone = hasTextGone && (subRes.textGoneOk ?? subRes.matched) !== true
      const subNeedSelectorGone = hasSelectorGone && (subRes.selectorGoneOk ?? subRes.matched) !== true
      if (!subNeedTextGone && !subNeedSelectorGone) continue
      goneObservers.push(
        this.requestWaitCheckOnFrame(
          webContents,
          entry.frame,
          {
            ...(subNeedTextGone ? { textGone: input.textGone } : {}),
            ...(subNeedSelectorGone ? { selectorGone: input.selectorGone } : {}),
            observeMs,
          },
          childObserveTimeoutMs,
        ).then(
          (res) => res.matched,
          () => !isFrameAlive(entry.frame),
        ),
      )
    }

    if (refOnSubframe && first.subframeRefGoneOk !== true) {
      goneObservers.push(checkSubframeRefGone(observeMs))
    }

    if (goneObservers.length > 0) {
      const outcomes = await Promise.all(goneObservers)
      if (!outcomes.every(Boolean)) {
        return first.agg
      }
      const verified = await runUniversalFastCheck()
      return verified.agg
    }

    // 消失类条件在首检已全部满足，仅存在类条件（text / selector）待命中：并发观察存在类并在命中后全帧复核
    const needText = hasText && first.agg.textFound !== true
    const needSelector = hasSelector && first.agg.selectorFound !== true
    if (!needText && !needSelector) {
      return first.agg
    }
    const missingExistInput = {
      ...(needText ? { text: input.text } : {}),
      ...(needSelector ? { selector: input.selector } : {}),
      observeMs,
    }
    const responsiveChildren = childEntries.filter(
      (entry, idx) => first.childResults[idx]?.status === 'fulfilled' && isFrameAlive(entry.frame),
    )
    const existObserved = await raceMultiFrameExistenceCheck(
      webContents,
      this.requestWaitCheckOnFrame(webContents, mainFrame, missingExistInput, mainTimeoutMs),
      responsiveChildren.map((entry) =>
        this.requestWaitCheckOnFrame(webContents, entry.frame, missingExistInput, childObserveTimeoutMs),
      ),
      { hasText: needText, hasSelector: needSelector, hasRefGone: false },
    )
    if (!existObserved.result.matched) {
      return first.agg
    }
    const verified = await runUniversalFastCheck()
    return verified.agg
  }

  /** `fill` 回读校验（按 ref 路由至对应主帧或子帧；敏感明文不出探针）。 */
  async verifyValue(webContents: WebContents, ref: string, expected: string): Promise<ProbeWaitCheckResult> {
    if (webContents.isDestroyed()) throw new GinkoError('STAGE_UNAVAILABLE', '标签已销毁，无法校验输入结果')
    const { frameTreeNodeId, innerRef } = parseFrameRef(ref)
    const mainFrame = resolveMainFrame(webContents)
    let targetFrame: WebFrameLike | null = mainFrame
    if (frameTreeNodeId !== null) {
      if (mainFrame === null) return { found: false, matched: false }
      targetFrame = findFrameInSubtree(mainFrame, frameTreeNodeId)
      if (targetFrame === null) return { found: false, matched: false }
    }
    return this.sendRequest(
      webContents,
      targetFrame,
      (requestId) => ({ requestId, kind: 'verify-value', ref: innerRef, expected }),
      isWaitCheckResult,
      {
        timeoutMessage: '页面探针回读校验超时',
        mismatchMessage: '探针响应类型不符（期望 verify-value）',
      },
    )
  }

  /** `select` 下拉选择（按 ref 路由至对应主帧或子帧）。 */
  async selectOption(webContents: WebContents, ref: string, value: string): Promise<ProbeWaitCheckResult> {
    if (webContents.isDestroyed()) throw new GinkoError('STAGE_UNAVAILABLE', '标签已销毁，无法选择下拉选项')
    const { frameTreeNodeId, innerRef } = parseFrameRef(ref)
    const mainFrame = resolveMainFrame(webContents)
    let targetFrame: WebFrameLike | null = mainFrame
    if (frameTreeNodeId !== null) {
      if (mainFrame === null) return { found: false, matched: false }
      targetFrame = findFrameInSubtree(mainFrame, frameTreeNodeId)
      if (targetFrame === null) return { found: false, matched: false }
    }
    return this.sendRequest(
      webContents,
      targetFrame,
      (requestId) => ({ requestId, kind: 'select-option', ref: innerRef, value }),
      isWaitCheckResult,
      {
        timeoutMessage: '页面探针下拉选择超时',
        mismatchMessage: '探针响应类型不符（期望 select-option）',
      },
    )
  }

  /**
   * 闲置标签丢弃前安全检查（fail-safe）：
   * - 标签已销毁、主帧失活、存在超出多帧探测上限的活子帧或任一活帧超时/报错时一律返回 `false`；
   * - 仅当主帧与全部活子帧均确认 `{ dirtyUserInput: false, activeEditable: false }` 时返回 `true`。
   */
  async checkDiscardSafe(webContents: WebContents): Promise<boolean> {
    if (webContents.isDestroyed()) return false
    let mainFrame: WebFrameLike | null
    try {
      mainFrame = resolveMainFrame(webContents)
    } catch {
      return false
    }
    const mainCheckTimeoutMs = Math.max(1, Math.min(DISCARD_CHECK_TIMEOUT_MS, this.timeoutMs))
    const childCheckTimeoutMs = Math.max(1, Math.min(DISCARD_CHECK_TIMEOUT_MS, this.subframeTimeoutMs))
    const requestOnFrame = (frame: WebFrameLike | null, timeoutMs: number): Promise<ProbeDiscardCheckResult> =>
      this.sendRequest(
        webContents,
        frame,
        (requestId) => ({ requestId, kind: 'discard-check' }),
        isDiscardCheckResult,
        {
          timeoutMs,
          timeoutMessage: '页面探针丢弃安全检查超时',
          mismatchMessage: '探针响应类型不符（期望 discard-check）',
        },
      )

    try {
      if (mainFrame === null || mainFrame.frames.length === 0) {
        const res = await requestOnFrame(mainFrame, mainCheckTimeoutMs)
        return !webContents.isDestroyed() && !res.dirtyUserInput && !res.activeEditable
      }
      const { included, skipped } = buildFrameTreeOrder(mainFrame, MAX_PROBE_FRAMES, MAX_PROBE_FRAME_DEPTH)
      if (skipped.length > 0) return false
      const results = await Promise.all(
        included.map((entry, idx) => requestOnFrame(entry.frame, idx === 0 ? mainCheckTimeoutMs : childCheckTimeoutMs)),
      )
      if (webContents.isDestroyed()) return false
      return results.every((res) => !res.dirtyUserInput && !res.activeEditable)
    } catch {
      return false
    }
  }

  /** 探针是否已加载到该标签主帧（ping）。 */
  async ping(webContents: WebContents): Promise<string> {
    const mainFrame = resolveMainFrame(webContents)
    const res = await this.sendRequest(
      webContents,
      mainFrame,
      (requestId) => ({ requestId, kind: 'ping' }),
      isPingResult,
      {
        timeoutMessage: '页面探针未响应（可能尚未加载完成）',
        mismatchMessage: '探针响应类型不符（期望 ping）',
      },
    )
    return res.docGen
  }

  dispose(): void {
    ipcMain.removeListener(PROBE_RESPONSE_CHANNEL, this.listener)
    this.snapshotFrameCache.clear()
    this.tabSnapshots.clear()
    for (const cleanup of this.watchedLifecycleCleanups.values()) {
      cleanup()
    }
    this.watchedLifecycleCleanups.clear()
    for (const [id, request] of this.pending) {
      clearTimeout(request.timer)
      request.reject(new GinkoError('STAGE_UNAVAILABLE', '探针桥已关闭'))
      this.pending.delete(id)
    }
  }
}

function raceMultiFrameExistenceCheck(
  webContents: WebContents,
  mainReq: Promise<ProbeWaitCheckResult>,
  childReqs: ReadonlyArray<Promise<ProbeWaitCheckResult>>,
  flags: { hasText: boolean; hasSelector: boolean; hasRefGone: boolean },
): Promise<{
  result: ProbeWaitCheckResult
  childSettled: Array<PromiseSettledResult<ProbeWaitCheckResult> | undefined>
}> {
  return new Promise((resolve, reject) => {
    let mainRes: ProbeWaitCheckResult | null = null
    let mainErr: unknown = null
    const childSettled: Array<PromiseSettledResult<ProbeWaitCheckResult> | undefined> = new Array(childReqs.length)
    let remaining = 1 + childReqs.length
    let anyTextFound = false
    let anySelectorFound = false
    let mainRefGoneOk = false
    let settled = false

    const canResolveEarly = (): boolean =>
      (!flags.hasText || anyTextFound) &&
      (!flags.hasSelector || anySelectorFound) &&
      (!flags.hasRefGone || mainRefGoneOk)

    const tryFinishEarly = (): boolean => {
      if (settled || webContents.isDestroyed() || !canResolveEarly()) return false
      settled = true
      resolve({
        result: {
          matched: true,
          ...(flags.hasText ? { textFound: true } : {}),
          ...(flags.hasSelector ? { selectorFound: true } : {}),
          ...(flags.hasRefGone ? { refGoneOk: true } : {}),
        },
        childSettled,
      })
      return true
    }

    const finishWhenAllSettled = (): void => {
      if (settled || remaining > 0) return
      settled = true
      if (mainErr !== null || mainRes === null) {
        reject(
          mainErr instanceof Error
            ? mainErr
            : new GinkoError('STAGE_UNAVAILABLE', String(mainErr ?? '页面探针等待条件检测失败')),
        )
        return
      }
      const finalizedChildren = childSettled.map(
        (item) => item ?? ({ status: 'rejected', reason: new Error('unsettled') } as const),
      )
      resolve({
        result: aggregateMultiFrameWaitCheck(
          mainRes,
          finalizedChildren,
          {
            hasText: flags.hasText,
            hasTextGone: false,
            hasSelector: flags.hasSelector,
            hasSelectorGone: false,
            hasRefGone: flags.hasRefGone,
          },
          flags.hasRefGone ? (mainRes.refGoneOk ?? mainRes.matched) : undefined,
        ),
        childSettled,
      })
    }

    mainReq.then(
      (res) => {
        mainRes = res
        remaining -= 1
        if (flags.hasText && (res.textFound ?? res.matched) === true) anyTextFound = true
        if (flags.hasSelector && (res.selectorFound ?? res.matched) === true) anySelectorFound = true
        if (flags.hasRefGone && (res.refGoneOk ?? res.matched) === true) mainRefGoneOk = true
        if (!tryFinishEarly()) finishWhenAllSettled()
      },
      (err: unknown) => {
        mainErr = err
        remaining -= 1
        if (!settled && webContents.isDestroyed()) {
          settled = true
          reject(err instanceof Error ? err : new Error(String(err)))
          return
        }
        finishWhenAllSettled()
      },
    )

    childReqs.forEach((req, index) => {
      req.then(
        (res) => {
          childSettled[index] = { status: 'fulfilled', value: res }
          remaining -= 1
          if (flags.hasText && (res.textFound ?? res.matched) === true) anyTextFound = true
          if (flags.hasSelector && (res.selectorFound ?? res.matched) === true) anySelectorFound = true
          if (!tryFinishEarly()) finishWhenAllSettled()
        },
        (reason: unknown) => {
          childSettled[index] = { status: 'rejected', reason }
          remaining -= 1
          finishWhenAllSettled()
        },
      )
    })
  })
}

function aggregateMultiFrameWaitCheck(
  mainRes: ProbeWaitCheckResult,
  childResults: ReadonlyArray<PromiseSettledResult<ProbeWaitCheckResult>>,
  flags: {
    hasText: boolean
    hasTextGone: boolean
    hasSelector: boolean
    hasSelectorGone: boolean
    hasRefGone: boolean
  },
  refGoneOk: boolean | undefined,
): ProbeWaitCheckResult {
  const responses: ProbeWaitCheckResult[] = [mainRes]
  for (const settled of childResults) {
    if (settled.status === 'fulfilled') responses.push(settled.value)
  }
  const textFound = flags.hasText ? responses.some((r) => (r.textFound ?? r.matched) === true) : undefined
  const selectorFound = flags.hasSelector ? responses.some((r) => (r.selectorFound ?? r.matched) === true) : undefined
  const textGoneOk = flags.hasTextGone ? responses.every((r) => (r.textGoneOk ?? r.matched) === true) : undefined
  const selectorGoneOk = flags.hasSelectorGone
    ? responses.every((r) => (r.selectorGoneOk ?? r.matched) === true)
    : undefined
  const finalRefGoneOk = flags.hasRefGone ? (refGoneOk ?? false) : undefined
  const matched =
    (textFound ?? true) &&
    (textGoneOk ?? true) &&
    (selectorFound ?? true) &&
    (selectorGoneOk ?? true) &&
    (finalRefGoneOk ?? true)
  return {
    matched,
    ...(textFound !== undefined ? { textFound } : {}),
    ...(textGoneOk !== undefined ? { textGoneOk } : {}),
    ...(selectorFound !== undefined ? { selectorFound } : {}),
    ...(selectorGoneOk !== undefined ? { selectorGoneOk } : {}),
    ...(finalRefGoneOk !== undefined ? { refGoneOk: finalRefGoneOk } : {}),
  }
}
