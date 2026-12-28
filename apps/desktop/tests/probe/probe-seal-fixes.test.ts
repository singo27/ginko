/**
 * Cut 6 探针与等待闭环收口单测（`probe-seal-fixes.test.ts`）：
 * 1. S1/I20 可编辑控件 `card` 子串（`card_input` / `bindCard` / `vip_card` / `card1` / 关联 `<label>`）100% fail-closed 脱敏，
 *    同时保持非编辑布局容器 `<div id="pointer-card" style="cursor:pointer">` 零误判；
 * 2. `probe-read.ts` 与 `probe-frame.ts` 接入 `getComputedStyleCached`，单次 `read()` / `locateFrame()` 内每元素最多计算 1 次样式；
 * 3. `ProbeBridge.waitCheck` 在 `refGone` 快路径、多帧存在类与多帧全称消失类路径全面透传 `observeMs`，
 *    且 `ControlledTabGuard.waitUntil` 在真实事件驱动等待后消除 80ms 盲睡窗口；
 * 4. 隔离世界 `discard-check` 被动追踪受信任用户输入与聚焦可编辑控件，`ProbeBridge.checkDiscardSafe` 跨全活帧 fail-safe 聚合。
 */
import type { WebContents } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ManualClock } from '@ginko/browser-core'
import { PROBE_RESPONSE_CHANNEL, type ProbeRequest, type ProbeResponse } from '@ginko/desktop-contracts'
import { createProbeEngine } from '../../src/probe/probe-engine'
import { createFakeDom, type FakeElement } from './dom-harness'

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

import { ProbeBridge } from '../../src/adapters/electron/probe-bridge'
import { ControlledTabGuard } from '../../src/main/session-runtime/controlled-tab-guard'

function emitProbeResponse(senderId: number, payload: ProbeResponse, frameTreeNodeId?: number): void {
  for (const listener of [...(listeners.get(PROBE_RESPONSE_CHANNEL) ?? [])]) {
    listener(
      {
        sender: { id: senderId },
        ...(frameTreeNodeId !== undefined ? { senderFrame: { frameTreeNodeId } } : {}),
      },
      payload,
    )
  }
}

type FakeFrame = {
  frameTreeNodeId: number
  url: string
  origin: string
  name: string
  detached: boolean
  parent: FakeFrame | null
  frames: FakeFrame[]
  readonly framesInSubtree: FakeFrame[]
  isDestroyed: () => boolean
  send: (channel: string, payload: ProbeRequest) => void
  sent: ProbeRequest[]
}

function createMultiFrameStub(
  wcId: number,
  children: Array<{
    id: number
    url?: string
    origin?: string
    name?: string
    onSend?: (payload: ProbeRequest, frame: FakeFrame) => void
  }>,
  opts?: {
    onMainSend?: (payload: ProbeRequest, frame: FakeFrame) => void
    destroyed?: boolean
  },
) {
  let destroyed = opts?.destroyed ?? false
  const makeFrame = (
    id: number,
    url: string,
    origin: string,
    name = '',
    onSend?: (payload: ProbeRequest, frame: FakeFrame) => void,
  ): FakeFrame => {
    const sent: ProbeRequest[] = []
    const frame: FakeFrame = {
      frameTreeNodeId: id,
      url,
      origin,
      name,
      detached: false,
      parent: null,
      frames: [],
      get framesInSubtree() {
        const all: FakeFrame[] = [frame]
        const walk = (f: FakeFrame): void => {
          for (const c of f.frames) {
            all.push(c)
            walk(c)
          }
        }
        walk(frame)
        return all
      },
      isDestroyed: () => destroyed,
      send: (_channel, payload) => {
        sent.push(payload)
        onSend?.(payload, frame)
      },
      sent,
    }
    return frame
  }

  const mainFrame = makeFrame(1, 'https://main.example/', 'https://main.example', '', opts?.onMainSend)
  const childFrames = children.map((c) => {
    const child = makeFrame(
      c.id,
      c.url ?? `https://sub-${c.id}.example/`,
      c.origin ?? `https://sub-${c.id}.example`,
      c.name ?? '',
      c.onSend,
    )
    child.parent = mainFrame
    mainFrame.frames.push(child)
    return child
  })

  const wc = {
    id: wcId,
    isDestroyed: () => destroyed,
    isLoading: () => false,
    getURL: () => 'https://main.example/',
    mainFrame,
    send: () => {
      throw new Error('多帧场景必须经 WebFrameMain.send 定向发送')
    },
  } as unknown as WebContents

  return {
    wc,
    mainFrame,
    childFrames,
    destroy: () => {
      destroyed = true
    },
  }
}

describe('1. S1/I20 可编辑控件 card 脱敏回归修复（probe-dom.ts）', () => {
  it('表单与 contenteditable 控件命中下划线 / 驼峰 / 数字拼接 card 时 100% 判为 payment 并脱敏，纯布局 pointer-card 保持 none', () => {
    const { document, window } = createFakeDom()

    const cardInput = document.el('input', {
      attrs: { name: 'card_input' },
      value: 'CANARY_CARD_INPUT_6222',
    })
    const bindCard = document.el('input', {
      attrs: { id: 'bindCard' },
      value: 'CANARY_BIND_CARD_4111',
    })
    const vipCard = document.el('input', {
      attrs: { name: 'vip_card' },
      value: 'CANARY_VIP_CARD_8888',
    })
    const card1 = document.el('input', {
      attrs: { id: 'card1' },
      value: 'CANARY_CARD1_5500',
    })
    const labeledInput = document.el('input', {
      attrs: { id: 'acct_field' },
      value: 'CANARY_LABEL_CARD_9999',
    })
    const labelForAcct = document.el('label', {
      attrs: { for: 'acct_field' },
      text: 'bindCard_no',
    })
    const editableDiv = document.el('div', {
      attrs: { id: 'userCardEditor' },
      contentEditable: true,
      text: 'CANARY_CE_CARD_7777',
    })
    const layoutPointerCard = document.el('div', {
      attrs: { id: 'pointer-card' },
      style: { cursor: 'pointer' },
      text: '卡片按钮',
    })
    const creditCardButton = document.el('div', {
      attrs: { id: 'credit-card-num', role: 'button' },
      text: 'CANARY_CREDIT_BTN_3333',
    })

    for (const el of [
      cardInput,
      bindCard,
      vipCard,
      card1,
      labelForAcct,
      labeledInput,
      editableDiv,
      layoutPointerCard,
      creditCardButton,
    ]) {
      document.body.appendChild(el)
    }

    const engine = createProbeEngine({
      document: document as unknown as Document,
      window: window as unknown as Window,
      docGen: 'gcard',
    })

    const snap = engine.collectSnapshot({ mode: 'interactive' })
    const readRes = engine.read({ mode: 'text' })
    const serialized = JSON.stringify({ snap, readRes })

    for (const canary of [
      'CANARY_CARD_INPUT_6222',
      'CANARY_BIND_CARD_4111',
      'CANARY_VIP_CARD_8888',
      'CANARY_CARD1_5500',
      'CANARY_LABEL_CARD_9999',
      'CANARY_CE_CARD_7777',
      'CANARY_CREDIT_BTN_3333',
    ]) {
      expect(serialized).not.toContain(canary)
    }

    const paymentInputs = snap.nodes.filter((n) => n.tag === 'input')
    expect(paymentInputs).toHaveLength(5)
    for (const node of paymentInputs) {
      expect(node.sensitivity).toBe('payment')
      expect(node.value).toBe('[REDACTED]')
    }

    const ceNode = snap.nodes.find((n) => n.tag === 'div' && n.name === '[REDACTED]' && n.role === 'generic')
    expect(ceNode?.sensitivity).toBe('payment')

    const pointerCardNode = snap.nodes.find((n) => n.name === '卡片按钮')
    expect(pointerCardNode).toBeDefined()
    expect(pointerCardNode?.sensitivity).toBe('none')

    const creditBtnNodes = snap.nodes.filter((n) => n.role === 'button' && n.name === '[REDACTED]')
    expect(creditBtnNodes).toHaveLength(1)
    expect(creditBtnNodes[0]?.sensitivity).toBe('payment')
  })
})

describe('2. getComputedStyleCached 单遍样式缓存接入（probe-read.ts & probe-frame.ts）', () => {
  it('ProbeEngine.read() 在含嵌套 landmark 与标题正文的深层 DOM 上对每个元素至多调用 1 次 getComputedStyle', () => {
    const { document, window } = createFakeDom()
    const wrapper = document.el('div')
    const main = document.el('main')
    const section = document.el('section')
    const h1 = document.el('h1', { text: '单遍样式缓存验证' })
    const p1 = document.el('p', { text: '第一段可见正文。' })
    const innerBox = document.el('div')
    const p2 = document.el('p', { text: '第二段嵌套正文。' })
    innerBox.appendChild(p2)
    section.appendChild(h1)
    section.appendChild(p1)
    section.appendChild(innerBox)
    main.appendChild(section)
    wrapper.appendChild(main)
    document.body.appendChild(wrapper)

    const engine = createProbeEngine({
      document: document as unknown as Document,
      window: window as unknown as Window,
      docGen: 'gcache1',
    })

    window.computedStyleCalls.length = 0
    const res = engine.read({ mode: 'text' })
    expect(res.content).toContain('单遍样式缓存验证')
    expect(res.content).toContain('第二段嵌套正文。')

    const counts = new Map<FakeElement, number>()
    for (const el of window.computedStyleCalls) {
      counts.set(el, (counts.get(el) ?? 0) + 1)
    }
    for (const [, count] of counts) {
      expect(count).toBe(1)
    }
  })

  it('ProbeEngine.locateFrame() 对目标 iframe 与父级遮挡元素至多各调用 1 次 getComputedStyle', () => {
    const { document, window } = createFakeDom()
    const childWin = {}
    window.frames = { 0: childWin, length: 1 }

    const iframe = document.el('iframe', {
      attrs: { name: 'pay-frame' },
      rect: { x: 40, y: 50, width: 300, height: 200 },
      style: { borderLeftWidth: '2px', borderTopWidth: '2px', paddingLeft: '4px', paddingTop: '4px' },
    })
    iframe.contentWindow = childWin
    iframe.clientWidth = 296
    iframe.clientHeight = 196

    const modal = document.el('div', {
      attrs: { role: 'dialog' },
      rect: { x: 0, y: 0, width: 500, height: 500 },
      text: '父级确认遮罩',
    })
    document.body.appendChild(iframe)
    document.body.appendChild(modal)
    document.setHitResolver(() => modal)

    const engine = createProbeEngine({
      document: document as unknown as Document,
      window: window as unknown as Window,
      docGen: 'gcache2',
    })

    window.computedStyleCalls.length = 0
    const located = engine.locateFrame({
      childIndex: 0,
      testPoint: { x: 20, y: 20 },
    })
    expect(located.found).toBe(true)
    expect(located.occluded).toBe(true)
    expect(located.occludedBy?.name).toBe('父级确认遮罩')

    const counts = new Map<FakeElement, number>()
    for (const el of window.computedStyleCalls) {
      counts.set(el, (counts.get(el) ?? 0) + 1)
    }
    expect(counts.get(iframe)).toBe(1)
    for (const [, count] of counts) {
      expect(count).toBe(1)
    }
  })
})

describe('3. 多帧 & refGone 事件驱动 observeMs 与消除 80ms 盲睡（probe-bridge.ts & controlled-tab-guard.ts）', () => {
  let bridge: ProbeBridge

  beforeEach(() => {
    listeners.clear()
    bridge = new ProbeBridge({ clock: new ManualClock(1_700_000_000_000), timeoutMs: 500, subframeTimeoutMs: 60 })
  })

  afterEach(() => {
    bridge.dispose()
    listeners.clear()
  })

  it('refGone-only 快路径向主帧或目标子帧透传钳位后的 observeMs（<= 240ms）', async () => {
    const { wc, mainFrame, childFrames } = createMultiFrameStub(
      71,
      [
        {
          id: 7,
          onSend: (payload) => {
            queueMicrotask(() => {
              emitProbeResponse(
                71,
                { requestId: payload.requestId, ok: true, result: { matched: true, refGoneOk: true } },
                7,
              )
            })
          },
        },
      ],
      {
        onMainSend: (payload) => {
          queueMicrotask(() => {
            emitProbeResponse(
              71,
              { requestId: payload.requestId, ok: true, result: { matched: true, refGoneOk: true } },
              1,
            )
          })
        },
      },
    )

    const mainRes = await bridge.waitCheck(wc, { refGone: 'gm:e9' }, { observeMs: 300 })
    expect(mainRes).toEqual({ matched: true, refGoneOk: true })
    expect(mainFrame.sent).toHaveLength(1)
    expect(mainFrame.sent[0]).toMatchObject({ kind: 'wait-check', refGone: 'gm:e9', observeMs: 240 })
    expect(childFrames[0]!.sent).toHaveLength(0)

    mainFrame.sent.length = 0
    const subRes = await bridge.waitCheck(wc, { refGone: 'f7:gs7:e4' }, { observeMs: 180 })
    expect(subRes).toEqual({ matched: true, refGoneOk: true })
    expect(mainFrame.sent).toHaveLength(0)
    expect(childFrames[0]!.sent).toHaveLength(1)
    expect(childFrames[0]!.sent[0]).toMatchObject({ kind: 'wait-check', refGone: 'gs7:e4', observeMs: 180 })
  })

  it('多帧存在类 waitCheck：首检未命中后并发挂 observeMs，任一子帧命中立即返回而不等待其他帧 240ms 超时', async () => {
    const timers: NodeJS.Timeout[] = []
    try {
      const { wc, mainFrame, childFrames } = createMultiFrameStub(
        72,
        [
          {
            id: 7,
            onSend: (payload) => {
              if (payload.kind !== 'wait-check') return
              if (payload.observeMs === undefined) {
                queueMicrotask(() => {
                  emitProbeResponse(
                    72,
                    { requestId: payload.requestId, ok: true, result: { matched: false, textFound: false } },
                    7,
                  )
                })
                return
              }
              // 子帧 7 在 15ms 时由 MutationObserver 触发命中
              timers.push(
                setTimeout(() => {
                  emitProbeResponse(
                    72,
                    { requestId: payload.requestId, ok: true, result: { matched: true, textFound: true } },
                    7,
                  )
                }, 15),
              )
            },
          },
          {
            id: 8,
            onSend: (payload) => {
              if (payload.kind !== 'wait-check') return
              if (payload.observeMs === undefined) {
                queueMicrotask(() => {
                  emitProbeResponse(
                    72,
                    { requestId: payload.requestId, ok: true, result: { matched: false, textFound: false } },
                    8,
                  )
                })
                return
              }
              // 子帧 8 一直等到完整 observeMs 才结束
              timers.push(
                setTimeout(() => {
                  emitProbeResponse(
                    72,
                    { requestId: payload.requestId, ok: true, result: { matched: false, textFound: false } },
                    8,
                  )
                }, payload.observeMs),
              )
            },
          },
        ],
        {
          onMainSend: (payload) => {
            if (payload.kind !== 'wait-check') return
            if (payload.observeMs === undefined) {
              queueMicrotask(() => {
                emitProbeResponse(
                  72,
                  { requestId: payload.requestId, ok: true, result: { matched: false, textFound: false } },
                  1,
                )
              })
              return
            }
            // 主帧同样一直等到完整 observeMs
            timers.push(
              setTimeout(() => {
                emitProbeResponse(
                  72,
                  { requestId: payload.requestId, ok: true, result: { matched: false, textFound: false } },
                  1,
                )
              }, payload.observeMs),
            )
          },
        },
      )

      const startedAt = Date.now()
      const res = await bridge.waitCheck(wc, { text: '支付成功' }, { observeMs: 220 })
      const elapsed = Date.now() - startedAt

      expect(res).toEqual({ matched: true, textFound: true })
      // 必须在子帧 7 命中后即刻返回，远小于 220ms 观察窗口
      expect(elapsed).toBeLessThan(120)
      expect(mainFrame.sent[0]?.kind === 'wait-check' && mainFrame.sent[0].observeMs).toBeUndefined()
      expect(mainFrame.sent[1]).toMatchObject({ kind: 'wait-check', text: '支付成功', observeMs: 220 })
      expect(childFrames[0]!.sent[1]).toMatchObject({ kind: 'wait-check', text: '支付成功', observeMs: 220 })
    } finally {
      for (const t of timers) clearTimeout(t)
    }
  })

  it('多帧全称消失类 waitCheck：仅对尚未消失的帧挂 observeMs，并在消失后跨全部活帧复核', async () => {
    let subGone = false
    let mainRegressedDuringObserve = false

    const { wc, mainFrame, childFrames } = createMultiFrameStub(
      73,
      [
        {
          id: 7,
          onSend: (payload) => {
            if (payload.kind !== 'wait-check') return
            if (payload.observeMs !== undefined) {
              setTimeout(() => {
                subGone = true
                emitProbeResponse(
                  73,
                  { requestId: payload.requestId, ok: true, result: { matched: true, textGoneOk: true } },
                  7,
                )
              }, 12)
              return
            }
            queueMicrotask(() => {
              emitProbeResponse(
                73,
                { requestId: payload.requestId, ok: true, result: { matched: subGone, textGoneOk: subGone } },
                7,
              )
            })
          },
        },
      ],
      {
        onMainSend: (payload) => {
          if (payload.kind !== 'wait-check') return
          queueMicrotask(() => {
            const ok = !mainRegressedDuringObserve
            emitProbeResponse(
              73,
              { requestId: payload.requestId, ok: true, result: { matched: ok, textGoneOk: ok } },
              1,
            )
          })
        },
      },
    )

    // 场景 A：主帧已无 spinner，子帧 7 观察期消失，但观察期间主帧新弹出了 spinner -> 复核拦截返回 false
    setTimeout(() => {
      mainRegressedDuringObserve = true
    }, 5)
    const regressed = await bridge.waitCheck(wc, { textGone: '加载中' }, { observeMs: 180 })
    expect(regressed).toEqual({ matched: false, textGoneOk: false })
    // 主帧首检 textGoneOk=true，故不会收到带 observeMs 的请求，仅收到首检 + 复核两次快检
    expect(mainFrame.sent.every((req) => req.kind === 'wait-check' && req.observeMs === undefined)).toBe(true)
    expect(childFrames[0]!.sent.some((req) => req.kind === 'wait-check' && req.observeMs === 180)).toBe(true)

    // 场景 B：子帧观察期消失且复核时全帧均无残留 -> 返回 matched: true
    subGone = false
    mainRegressedDuringObserve = false
    const clean = await bridge.waitCheck(wc, { textGone: '加载中' }, { observeMs: 180 })
    expect(clean).toEqual({ matched: true, textGoneOk: true })
  })

  it('ControlledTabGuard.waitUntil 真实时钟下在 observeMs 窗口衔接处零 80ms 盲睡', async () => {
    const clock = new ManualClock(1_000)
    // 不注入 deps.sleep，走生产真实事件驱动路径
    const guard = new ControlledTabGuard({
      clock,
      onDetach: () => {},
      onAudit: () => {},
      onFileChooser: () => {},
      onGatedRequest: async () => 'continue',
      pollIntervalMs: 80,
    })

    const requestTimestamps: number[] = []
    let callCount = 0
    const sendWaitCheck = (_channel: string, payload: ProbeRequest): void => {
      if (payload.kind !== 'wait-check') return
      callCount += 1
      requestTimestamps.push(Date.now())
      if (callCount === 1) {
        // 第 1 个观察窗口耗时 20ms 未命中结束
        setTimeout(() => {
          emitProbeResponse(
            74,
            {
              requestId: payload.requestId,
              ok: true,
              result: { matched: false, selectorFound: false },
            },
            1,
          )
        }, 20)
      } else {
        // 第 2 个观察窗口刚挂上 10ms 即命中
        setTimeout(() => {
          emitProbeResponse(
            74,
            {
              requestId: payload.requestId,
              ok: true,
              result: { matched: true, selectorFound: true },
            },
            1,
          )
        }, 10)
      }
    }
    const mainFrame = {
      frameTreeNodeId: 1,
      url: 'https://app.example/live',
      origin: 'https://app.example',
      name: '',
      detached: false,
      isDestroyed: () => false,
      parent: null,
      frames: [] as unknown[],
      framesInSubtree: [] as unknown[],
      send: sendWaitCheck,
    }
    mainFrame.framesInSubtree = [mainFrame]
    const wc = {
      id: 74,
      isDestroyed: () => false,
      isLoading: () => false,
      getURL: () => 'https://app.example/live',
      mainFrame,
      send: sendWaitCheck,
    } as unknown as WebContents

    try {
      const started = Date.now()
      const out = await guard.waitUntil(wc, { selector: '.toast-ready' }, 500)
      const totalElapsed = Date.now() - started

      expect(out).toEqual({ ok: true })
      expect(callCount).toBe(2)
      // 第 1 次 20ms 返回后应立即发起第 2 次观察（间隔远小于 80ms 轮询休眠）
      const gapAfterFirstReturn = requestTimestamps[1]! - (requestTimestamps[0]! + 20)
      expect(gapAfterFirstReturn).toBeLessThan(35)
      expect(totalElapsed).toBeLessThan(95)
    } finally {
      guard.dispose()
    }
  })
})

describe('4. 隔离世界脏输入追踪与安全 Tab Discard 检查（discard-check & ProbeBridge.checkDiscardSafe）', () => {
  afterEach(() => {
    listeners.clear()
  })

  it('ProbeEngine 被动识别受信任 input/change/paste（忽略合成事件）与聚焦可编辑控件（穿透开放 ShadowRoot）', () => {
    const { document, window } = createFakeDom()
    const winListeners = new Map<string, Array<{ fn: EventListener; opts: unknown }>>()
    const winWithEvents = Object.assign(window, {
      addEventListener(type: string, fn: EventListener, opts?: unknown) {
        let list = winListeners.get(type)
        if (list === undefined) {
          list = []
          winListeners.set(type, list)
        }
        list.push({ fn, opts })
      },
    })
    const docWithActive = document as unknown as Document & { activeElement: Element | null }
    docWithActive.activeElement = document.body as unknown as Element

    const keysBefore = Object.keys(winWithEvents)
    const engine = createProbeEngine({
      document: docWithActive,
      window: winWithEvents as unknown as Window,
      docGen: 'gdiscard',
    })
    // S5 / I22：window 上不新增任何全局属性，且全部使用 capture + passive
    expect(Object.keys(winWithEvents)).toEqual(keysBefore)
    for (const evName of ['input', 'change', 'paste']) {
      const registered = winListeners.get(evName)
      expect(registered).toHaveLength(1)
      expect(registered?.[0]?.opts).toEqual({ capture: true, passive: true })
    }

    const queryDiscard = () => {
      const resp = engine.handleRequest({ requestId: 'dc-1', kind: 'discard-check' })
      expect(resp.ok).toBe(true)
      if (!resp.ok || !('dirtyUserInput' in resp.result)) throw new Error('unexpected response')
      return resp.result
    }

    expect(queryDiscard()).toEqual({ dirtyUserInput: false, activeEditable: false })

    // 非可编辑类型的聚焦元素（submit / button / reset / hidden / 普通按钮）不应标记 activeEditable
    for (const nonEditable of [
      document.el('input', { attrs: { type: 'submit' } }),
      document.el('input', { attrs: { type: 'button' } }),
      document.el('input', { attrs: { type: 'reset' } }),
      document.el('input', { attrs: { type: 'hidden' } }),
      document.el('button', { text: '确定' }),
    ]) {
      docWithActive.activeElement = nonEditable as unknown as Element
      expect(queryDiscard().activeEditable).toBe(false)
    }

    // 表单可编辑控件与 contenteditable 聚焦时 activeEditable = true
    for (const editable of [
      document.el('input', { attrs: { type: 'text' } }),
      document.el('input', { attrs: { type: 'checkbox' } }),
      document.el('textarea'),
      document.el('select'),
      document.el('div', { contentEditable: true }),
    ]) {
      docWithActive.activeElement = editable as unknown as Element
      expect(queryDiscard().activeEditable).toBe(true)
    }

    // 开放 ShadowRoot 内部聚焦 <input> 同样识别为 activeEditable = true
    const host = document.el('x-editor')
    const sr = host.attachShadow({ mode: 'open' }) as unknown as ShadowRoot & { activeElement: Element | null }
    const shadowInput = document.el('input', { attrs: { type: 'search' } })
    sr.appendChild(shadowInput as unknown as Node)
    sr.activeElement = shadowInput as unknown as Element
    docWithActive.activeElement = host as unknown as Element
    expect(queryDiscard().activeEditable).toBe(true)

    docWithActive.activeElement = document.body as unknown as Element
    expect(queryDiscard()).toEqual({ dirtyUserInput: false, activeEditable: false })

    // 页面脚本派发的非受信任事件（isTrusted: false）不得误标 dirtyUserInput
    for (const evName of ['input', 'change', 'paste']) {
      for (const entry of winListeners.get(evName) ?? []) {
        entry.fn({ type: evName, isTrusted: false } as Event)
      }
    }
    expect(queryDiscard().dirtyUserInput).toBe(false)

    // 真实用户受信任 paste / input 事件置位 dirtyUserInput = true
    winListeners.get('paste')?.[0]?.fn({ type: 'paste', isTrusted: true } as Event)
    expect(queryDiscard()).toEqual({ dirtyUserInput: true, activeEditable: false })
  })

  it('ProbeBridge.checkDiscardSafe fail-safe：全活帧干净才返 true；任一子帧脏输入/聚焦/超时或标签销毁一律返 false', async () => {
    const bridge = new ProbeBridge({ clock: new ManualClock(1_700_000_000_000), timeoutMs: 120, subframeTimeoutMs: 40 })
    try {
      let subState = { dirtyUserInput: false, activeEditable: false }
      let subHang = false

      const { wc, destroy } = createMultiFrameStub(
        81,
        [
          {
            id: 7,
            onSend: (payload) => {
              if (payload.kind !== 'discard-check' || subHang) return
              queueMicrotask(() => {
                emitProbeResponse(81, { requestId: payload.requestId, ok: true, result: { ...subState } }, 7)
              })
            },
          },
        ],
        {
          onMainSend: (payload) => {
            if (payload.kind !== 'discard-check') return
            queueMicrotask(() => {
              emitProbeResponse(
                81,
                { requestId: payload.requestId, ok: true, result: { dirtyUserInput: false, activeEditable: false } },
                1,
              )
            })
          },
        },
      )

      // 1) 主帧 + 子帧全部干净 -> true
      await expect(bridge.checkDiscardSafe(wc)).resolves.toBe(true)

      // 2) 子帧存在 activeEditable -> false
      subState = { dirtyUserInput: false, activeEditable: true }
      await expect(bridge.checkDiscardSafe(wc)).resolves.toBe(false)

      // 3) 子帧存在 dirtyUserInput -> false
      subState = { dirtyUserInput: true, activeEditable: false }
      await expect(bridge.checkDiscardSafe(wc)).resolves.toBe(false)

      // 4) 子帧超时无响应 -> fail-safe 返回 false（不抛错）
      subState = { dirtyUserInput: false, activeEditable: false }
      subHang = true
      await expect(bridge.checkDiscardSafe(wc)).resolves.toBe(false)

      // 5) 标签已销毁 -> fail-safe 返回 false
      destroy()
      await expect(bridge.checkDiscardSafe(wc)).resolves.toBe(false)
    } finally {
      bridge.dispose()
    }
  })
})
