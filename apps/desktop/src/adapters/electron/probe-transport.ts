/**
 * 探针传输层：`WebFrameMain` 帧级 IPC 收发、串标签/伪造帧防护、生命周期中止与类型守卫。
 */
import { ipcMain, type WebContents } from 'electron'
import { GinkoError, newId, type Clock, type ErrorCode } from '@ginko/browser-core'
import {
  PROBE_REQUEST_CHANNEL,
  PROBE_RESPONSE_CHANNEL,
  SUBFRAME_PROBE_TIMEOUT_MS,
  type ProbeDiscardCheckResult,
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
  type ProbeWaitCheckResult,
} from '@ginko/desktop-contracts'
import { isFrameAlive, type WebFrameLike } from './probe-frame-coord'

export type ProbeResultPayload = Extract<ProbeResponse, { ok: true }>['result']

type PendingRequest = {
  webContentsId: number
  /** 目标帧 `frameTreeNodeId`；仅纯 Node 无 `mainFrame` 精简测试桩兼容为 `null`（且仍拒绝带 `senderFrame` 的伪造响应）。 */
  frameTreeNodeId: number | null
  resolve: (value: ProbeResultPayload) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
  cleanup?: () => void
}

export type ProbeTransportOptions = {
  clock: Clock
  timeoutMs?: number
  subframeTimeoutMs?: number
}

const DEFAULT_PROBE_TIMEOUT_MS = 5_000

export function isElectronRuntime(): boolean {
  return (
    typeof process !== 'undefined' && typeof process.versions?.electron === 'string' && process.versions.electron !== ''
  )
}

/**
 * 解析并校验主帧（BR-PRB1）：
 * - Electron 运行期、或对象声明了 `mainFrame` 属性（含 `null` / `undefined` / 失活帧）时，缺失或失活一律 fail-closed 抛 `STAGE_UNAVAILABLE`；
 * - 仅在非 Electron 纯 Node 测试中未声明 `mainFrame` 属性的精简测试桩允许兼容回退（且入站仍严格比对 `senderFrameTreeNodeId === null`）。
 */
export function resolveMainFrame(webContents: WebContents): WebFrameLike | null {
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

export function isSnapshotResult(value: ProbeResultPayload): value is ProbeSnapshot {
  return 'nodes' in value
}

export function isReadResult(value: ProbeResultPayload): value is ProbeReadResult {
  return 'content' in value && 'omittedChars' in value
}

export function isSensitiveRectsResult(value: ProbeResultPayload): value is ProbeSensitiveRects {
  return 'rects' in value
}

export function isResolveResult(value: ProbeResultPayload): value is ProbeResolveResult {
  return 'found' in value && !('matched' in value) && !('contentRect' in value)
}

export function isFrameLocateResult(value: ProbeResultPayload): value is ProbeFrameLocateResult {
  return 'found' in value && !('matched' in value) && !('editable' in value)
}

export function isFrameMetaResult(value: ProbeResultPayload): value is ProbeFrameMetaResult {
  return 'childIndex' in value && 'docGen' in value
}

export function isFocusResult(value: ProbeResultPayload): value is ProbeFocusResult {
  return 'focused' in value
}

export function isFindTextResult(value: ProbeResultPayload): value is ProbeFindTextResult {
  return 'matches' in value && !('nodes' in value)
}

export function isWaitCheckResult(value: ProbeResultPayload): value is ProbeWaitCheckResult {
  return 'matched' in value
}

export function isDiscardCheckResult(value: ProbeResultPayload): value is ProbeDiscardCheckResult {
  return (
    'dirtyUserInput' in value &&
    typeof value.dirtyUserInput === 'boolean' &&
    'activeEditable' in value &&
    typeof value.activeEditable === 'boolean'
  )
}

export function isPingResult(value: ProbeResultPayload): value is { docGen: string } {
  return (
    'docGen' in value && !('nodes' in value) && !('found' in value) && !('content' in value) && !('childIndex' in value)
  )
}

export class ProbeTransport {
  readonly clock: Clock
  readonly timeoutMs: number
  readonly subframeTimeoutMs: number
  private readonly pending = new Map<string, PendingRequest>()
  private readonly listener = (event: Electron.IpcMainEvent, payload: ProbeResponse): void => {
    if (payload === null || payload === undefined || typeof payload !== 'object') return
    if (typeof payload.requestId !== 'string') return
    const request = this.pending.get(payload.requestId)
    if (request === undefined) return
    if (event.sender.id !== request.webContentsId) return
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

  constructor(options: ProbeTransportOptions) {
    this.clock = options.clock
    this.timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
    this.subframeTimeoutMs = Math.min(options.subframeTimeoutMs ?? SUBFRAME_PROBE_TIMEOUT_MS, this.timeoutMs)
    ipcMain.on(PROBE_RESPONSE_CHANNEL, this.listener)
  }

  sendRequest<T extends ProbeResultPayload>(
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

  requestFrameMeta(webContents: WebContents, frame: WebFrameLike): Promise<ProbeFrameMetaResult> {
    return this.sendRequest(webContents, frame, (requestId) => ({ requestId, kind: 'frame-meta' }), isFrameMetaResult, {
      timeoutMs: this.subframeTimeoutMs,
      timeoutMessage: '子帧元信息请求超时',
      mismatchMessage: '探针响应类型不符（期望 frame-meta）',
    })
  }

  requestFrameLocate(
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

  requestFocusRef(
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
    for (const [id, request] of this.pending) {
      clearTimeout(request.timer)
      request.cleanup?.()
      request.reject(new GinkoError('STAGE_UNAVAILABLE', '探针桥已关闭'))
      this.pending.delete(id)
    }
  }
}
