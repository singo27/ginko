/**
 * `ControlledTabGuard.waitUntil` 单测（决策 `0060` / 规格 `0018` §2.3）：
 * - 空条件拒返 `INVALID_INPUT`；
 * - 真实 `networkidle` 等待在途 XHR 结束并静默 500ms；
 * - `url` 子串/通配 + 探针条件组合等待；
 * - 标签销毁立即中止并抛 `STAGE_UNAVAILABLE`；
 * - 超时抛 `WAIT_TIMEOUT`（`retryable: true`），且 `details` 严禁泄漏原始等待文本/URL（S1/I20）。
 */
import type { WebContents } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GinkoError, ManualClock, NETWORK_IDLE_QUIET_MS } from '@ginko/browser-core'
import { PROBE_RESPONSE_CHANNEL, type ProbeRequest, type ProbeResponse } from '@ginko/desktop-contracts'
import type {
  WebRequestEndDetails,
  WebRequestSessionLike,
  WebRequestStartDetails,
} from '../../src/main/session-runtime/network-activity-tracker'

type IpcListener = (
  event: { sender: { id: number }; senderFrame?: { frameTreeNodeId: number } | null },
  payload: ProbeResponse,
) => void

const listeners = new Map<string, Set<IpcListener>>()

vi.mock('electron', () => ({
  ipcMain: {
    on: (channel: string, listener: IpcListener) => {
      let set = listeners.get(channel)
      if (set === undefined) {
        set = new Set()
        listeners.set(channel, set)
      }
      set.add(listener)
    },
    removeListener: (channel: string, listener: IpcListener) => {
      listeners.get(channel)?.delete(listener)
    },
  },
}))

import { ControlledTabGuard } from '../../src/main/session-runtime/controlled-tab-guard'

function emitProbe(senderId: number, payload: ProbeResponse): void {
  for (const listener of [...(listeners.get(PROBE_RESPONSE_CHANNEL) ?? [])]) {
    listener({ sender: { id: senderId } }, payload)
  }
}

function createFakeTab(opts?: {
  id?: number
  url?: string
  loading?: boolean
  destroyed?: boolean
  onProbe?: (payload: ProbeRequest) => void
}) {
  let url = opts?.url ?? 'https://app.example/start'
  let loading = opts?.loading ?? false
  let destroyed = opts?.destroyed ?? false
  let onStart: ((d: WebRequestStartDetails) => void) | null = null
  let onEnd: ((d: WebRequestEndDetails) => void) | null = null
  let onErr: ((d: WebRequestEndDetails) => void) | null = null

  const session: WebRequestSessionLike = {
    webRequest: {
      onSendHeaders: (cb) => {
        onStart = cb
      },
      onCompleted: (cb) => {
        onEnd = cb
      },
      onErrorOccurred: (cb) => {
        onErr = cb
      },
    },
  }

  const wcId = opts?.id ?? 101
  const webContents = {
    id: wcId,
    session,
    isDestroyed: () => destroyed,
    isLoading: () => loading,
    getURL: () => url,
    send: (_channel: string, payload: ProbeRequest) => {
      opts?.onProbe?.(payload)
    },
  } as unknown as WebContents

  return {
    webContents,
    session,
    setUrl: (next: string) => {
      url = next
    },
    setLoading: (next: boolean) => {
      loading = next
    },
    destroy: () => {
      destroyed = true
    },
    emitStart: (id: number, resourceType = 'xhr') => onStart?.({ id, webContentsId: wcId, resourceType }),
    emitComplete: (id: number) => onEnd?.({ id, webContentsId: wcId }),
    emitError: (id: number) => onErr?.({ id, webContentsId: wcId }),
  }
}

function createGuard(clock: ManualClock, onSleep?: (ms: number) => void): ControlledTabGuard {
  return new ControlledTabGuard({
    clock,
    onDetach: () => {},
    onAudit: () => {},
    onFileChooser: () => {},
    onGatedRequest: async () => 'continue',
    pollIntervalMs: 50,
    sleep: async (ms) => {
      clock.advance(ms)
      onSleep?.(ms)
    },
  })
}

describe('ControlledTabGuard.waitUntil（0060 / 0018 §2.3）', () => {
  const guards: ControlledTabGuard[] = []

  afterEach(() => {
    for (const g of guards.splice(0)) g.dispose()
    listeners.clear()
  })

  it('未传任何条件时立即抛 INVALID_INPUT', async () => {
    const clock = new ManualClock(1_000)
    const guard = createGuard(clock)
    guards.push(guard)
    const tab = createFakeTab()

    await expect(guard.waitUntil(tab.webContents, {})).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(guard.waitUntil(tab.webContents, { text: '', url: '' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
  })

  it('真实 networkidle：提前挂载分区监听后，在途 XHR 阻塞等待直至完成 + 500ms 静默才返回', async () => {
    const clock = new ManualClock(10_000)
    const tab = createFakeTab({ id: 201 })
    let completed = false
    const guard = createGuard(clock, () => {
      // 在 t=10_200 完成在途 XHR
      if (!completed && clock.now() >= 10_200) {
        completed = true
        tab.emitComplete(77)
      }
    })
    guards.push(guard)

    // 模拟 ensurePartitionOf 提前挂载监听，在 page_wait 前即记录到在途 fetch
    guard.trackSession(tab.session)
    tab.emitStart(77, 'xhr')

    const res = await guard.waitUntil(tab.webContents, { load: 'networkidle' }, 2_000)
    expect(res).toEqual({ ok: true })
    // 必须至少等到 10_200 + NETWORK_IDLE_QUIET_MS (500ms) = 10_700
    expect(clock.now()).toBeGreaterThanOrEqual(10_200 + NETWORK_IDLE_QUIET_MS)
  })

  it('url 匹配 + 探针 textGone 组合条件：两者全部满足才返回', async () => {
    const clock = new ManualClock(20_000)
    let probeCalls = 0
    const tab = createFakeTab({
      id: 202,
      url: 'https://app.example/checkout',
      onProbe: (payload) => {
        probeCalls += 1
        // 第 1 次尚有 Loading，第 2 次起消失
        const gone = probeCalls >= 2
        queueMicrotask(() => {
          emitProbe(202, {
            requestId: payload.requestId,
            ok: true,
            result: { matched: gone, textGoneOk: gone },
          })
        })
      },
    })
    const guard = createGuard(clock, () => {
      if (clock.now() >= 20_100) tab.setUrl('https://app.example/orders/999')
    })
    guards.push(guard)

    const res = await guard.waitUntil(tab.webContents, { url: '*/orders/*', textGone: '加载中' }, 1_000)
    expect(res).toEqual({ ok: true })
    expect(probeCalls).toBe(2)
  })

  it('标签销毁时立即中止并抛 STAGE_UNAVAILABLE（不空等到 timeout）', async () => {
    const clock = new ManualClock(30_000)
    const tab = createFakeTab({ id: 203, url: 'https://app.example/step-1' })
    const guard = createGuard(clock, () => {
      if (clock.now() >= 30_100) tab.destroy()
    })
    guards.push(guard)

    await expect(guard.waitUntil(tab.webContents, { url: '/step-2' }, 5_000)).rejects.toMatchObject({
      code: 'STAGE_UNAVAILABLE',
    })
    expect(clock.now()).toBeLessThan(30_500)
  })

  it('条件未满足超时抛 WAIT_TIMEOUT（retryable: true），且 details 不泄漏任何文本/URL 明文（S1/I20）', async () => {
    const clock = new ManualClock(40_000)
    const secretNeedle = 'SECRET_ORDER_TOKEN_98765'
    const secretUrl = 'https://secret.example/token=xyz'
    const tab = createFakeTab({
      id: 204,
      url: 'https://app.example/home',
      onProbe: (payload) => {
        queueMicrotask(() => {
          emitProbe(204, {
            requestId: payload.requestId,
            ok: true,
            result: { matched: false, textFound: false, textGoneOk: false },
          })
        })
      },
    })
    const guard = createGuard(clock)
    guards.push(guard)

    let caught: unknown
    try {
      await guard.waitUntil(tab.webContents, { text: secretNeedle, textGone: 'STILL_HERE', url: secretUrl }, 200)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(GinkoError)
    const err = caught as GinkoError
    expect(err.code).toBe('WAIT_TIMEOUT')
    expect(err.retryable).toBe(true)
    expect(err.details).toEqual({
      timeoutMs: 200,
      conditions: ['text', 'textGone', 'url'],
    })
    const serialized = JSON.stringify({ message: err.message, details: err.details, nextAction: err.nextAction })
    expect(serialized).not.toContain(secretNeedle)
    expect(serialized).not.toContain(secretUrl)
    expect(serialized).not.toContain('STILL_HERE')
  })

  it('guard.dispose() 或 AbortSignal 取消时立即中止等待，不进入僵尸轮询', async () => {
    const clock = new ManualClock(50_000)
    const tab = createFakeTab({ id: 205, url: 'https://app.example/wait' })
    const controller = new AbortController()
    const guard = createGuard(clock, () => {
      if (clock.now() >= 50_080) controller.abort()
    })
    guards.push(guard)

    await expect(
      guard.waitUntil(tab.webContents, { url: '/never' }, 5_000, { signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'STAGE_UNAVAILABLE' })
    expect(clock.now()).toBeLessThan(50_500)

    // dispose 后立即拒绝
    guard.dispose()
    await expect(guard.waitUntil(tab.webContents, { url: '/never' }, 5_000)).rejects.toMatchObject({
      code: 'STAGE_UNAVAILABLE',
    })
  })
})
