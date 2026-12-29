/**
 * 探针桥单测（`probe-bridge.ts`）：`snapshot(mode)`、`read`、`resolve(focusMode/allowHeal)`、防串标签与超时。
 */
import type { WebContents } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GinkoError, ManualClock } from '@ginko/browser-core'
import {
  PROBE_REQUEST_CHANNEL,
  PROBE_RESPONSE_CHANNEL,
  type ProbeReadResult,
  type ProbeRequest,
  type ProbeResolveResult,
  type ProbeResponse,
  type ProbeSnapshot,
} from '@ginko/desktop-contracts'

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

function emitProbeResponse(senderId: number, payload: ProbeResponse, frameTreeNodeId: number | null = 1): void {
  for (const listener of [...(listeners.get(PROBE_RESPONSE_CHANNEL) ?? [])]) {
    listener(
      {
        sender: { id: senderId },
        ...(frameTreeNodeId !== null ? { senderFrame: { frameTreeNodeId } } : {}),
      },
      payload,
    )
  }
}

function createFakeWebContents(id: number, destroyed = false) {
  const sent: Array<{ channel: string; payload: ProbeRequest }> = []
  const mainFrame = {
    frameTreeNodeId: 1,
    url: 'https://example.com',
    origin: 'https://example.com',
    name: '',
    detached: destroyed,
    isDestroyed: () => destroyed,
    parent: null,
    frames: [] as unknown[],
    framesInSubtree: [] as unknown[],
    send: (channel: string, payload: ProbeRequest) => {
      sent.push({ channel, payload })
    },
  }
  mainFrame.framesInSubtree = [mainFrame]
  const wc = {
    id,
    isDestroyed: () => destroyed,
    mainFrame,
    send: (channel: string, payload: ProbeRequest) => {
      sent.push({ channel, payload })
    },
  } as unknown as WebContents
  return { wc, sent, mainFrame }
}

describe('ProbeBridge', () => {
  let bridge: ProbeBridge

  beforeEach(() => {
    listeners.clear()
    bridge = new ProbeBridge({ clock: new ManualClock(1_700_000_000_000), timeoutMs: 100 })
  })

  afterEach(() => {
    bridge.dispose()
  })

  it('snapshot 透传 mode / maxNodes / maxChars 并校验 sender.id 防串标签', async () => {
    const { wc, sent } = createFakeWebContents(10)
    const promise = bridge.snapshot(wc, { mode: 'full', maxNodes: 50, maxChars: 4096 })

    expect(sent).toHaveLength(1)
    expect(sent[0]?.channel).toBe(PROBE_REQUEST_CHANNEL)
    expect(sent[0]?.payload).toMatchObject({
      kind: 'snapshot',
      options: { mode: 'full', maxNodes: 50, maxChars: 4096 },
    })

    const requestId = sent[0]!.payload.requestId
    const expected: ProbeSnapshot = {
      docGen: 'g1',
      url: 'https://example.com',
      origin: 'https://example.com',
      title: '示例',
      nodes: [{ ref: 'g1:e1', tag: 'button', role: 'button', name: '提交', sensitivity: 'none' }],
      truncated: false,
      omitted: { nodes: 0, chars: 0 },
    }
    // 其他标签伪造响应应被忽略
    emitProbeResponse(999, { requestId, ok: true, result: { ...expected, title: '错误标签' } })
    emitProbeResponse(10, { requestId, ok: true, result: expected })

    await expect(promise).resolves.toEqual({ ...expected, snapshotId: 'g1:s1' })
  })

  it('read 透传 mode / maxChars、支持防串标签，并在销毁或超时时抛 STAGE_UNAVAILABLE', async () => {
    const { wc, sent } = createFakeWebContents(21)
    const promise = bridge.read(wc, { mode: 'outline', maxChars: 8192 })

    expect(sent).toHaveLength(1)
    expect(sent[0]?.payload).toMatchObject({
      kind: 'read',
      options: { mode: 'outline', maxChars: 8192 },
    })
    const requestId = sent[0]!.payload.requestId
    const readResult: ProbeReadResult = {
      docGen: 'g2',
      url: 'https://example.com/article',
      origin: 'https://example.com',
      title: '文章',
      mode: 'outline',
      content: '# 主标题\n## 子标题',
      headings: [
        { level: 1, text: '主标题' },
        { level: 2, text: '子标题' },
      ],
      truncated: false,
      omittedChars: 0,
    }
    emitProbeResponse(99, { requestId, ok: true, result: { ...readResult, content: '串标签' } })
    emitProbeResponse(21, { requestId, ok: true, result: readResult })
    await expect(promise).resolves.toEqual(readResult)

    // 已销毁标签立即拒绝
    const destroyed = createFakeWebContents(22, true)
    await expect(bridge.read(destroyed.wc)).rejects.toMatchObject({ code: 'STAGE_UNAVAILABLE' })

    // 超时拒绝
    const slow = createFakeWebContents(23)
    const slowBridge = new ProbeBridge({ clock: new ManualClock(1_700_000_000_000), timeoutMs: 25 })
    try {
      await expect(slowBridge.read(slow.wc)).rejects.toMatchObject({ code: 'STAGE_UNAVAILABLE' })
    } finally {
      slowBridge.dispose()
    }
  })

  it('resolve 支持对象选项（focusMode + allowHeal）与旧布尔重载兼容', async () => {
    const { wc, sent } = createFakeWebContents(31)

    const cases: Array<{
      arg: boolean | { focusMode?: 'none' | 'focus' | 'select-all'; allowHeal?: boolean } | undefined
      expectedPayload: Record<string, unknown>
    }> = [
      { arg: undefined, expectedPayload: { kind: 'resolve', ref: 'g1:e1', focusMode: 'none' } },
      { arg: false, expectedPayload: { kind: 'resolve', ref: 'g1:e1', focusMode: 'none' } },
      { arg: true, expectedPayload: { kind: 'resolve', ref: 'g1:e1', focusMode: 'select-all' } },
      {
        arg: { focusMode: 'focus', allowHeal: false },
        expectedPayload: { kind: 'resolve', ref: 'g1:e1', focusMode: 'focus', allowHeal: false },
      },
      {
        arg: { focusMode: 'none', allowHeal: true },
        expectedPayload: { kind: 'resolve', ref: 'g1:e1', focusMode: 'none', allowHeal: true },
      },
    ]

    for (const [index, testCase] of cases.entries()) {
      const promise = bridge.resolve(wc, 'g1:e1', testCase.arg)
      const payload = sent[index]!.payload
      expect(payload).toMatchObject(testCase.expectedPayload)
      const result: ProbeResolveResult = {
        found: true,
        rect: { x: 10, y: 20, width: 80, height: 30 },
        occluded: true,
        occludedBy: { tag: 'div', role: 'dialog', name: '确认弹窗' },
        healed: index === 4,
      }
      emitProbeResponse(31, { requestId: payload.requestId, ok: true, result })
      await expect(promise).resolves.toEqual(result)
    }
  })

  it('ping 拒绝把 ProbeReadResult 误判为 ping 响应', async () => {
    const { wc, sent } = createFakeWebContents(41)
    const promise = bridge.ping(wc)
    const requestId = sent[0]!.payload.requestId
    emitProbeResponse(41, {
      requestId,
      ok: true,
      result: {
        docGen: 'g9',
        url: 'https://example.com',
        origin: 'https://example.com',
        title: 't',
        mode: 'text',
        content: 'body',
        truncated: false,
        omittedChars: 0,
      },
    })
    await expect(promise).rejects.toBeInstanceOf(GinkoError)
    await expect(promise).rejects.toMatchObject({ code: 'STAGE_UNAVAILABLE' })
  })
})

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

function createFakeMultiFrameWebContents(
  wcId: number,
  spec: {
    mainId: number
    children: Array<{ id: number; url: string; origin: string; name?: string }>
  },
) {
  const makeNode = (id: number, url: string, origin: string, name = ''): FakeFrame => {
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
      isDestroyed: () => false,
      send: (_channel, payload) => {
        sent.push(payload)
      },
      sent,
    }
    return frame
  }

  const mainFrame = makeNode(spec.mainId, 'https://main.example/', 'https://main.example')
  const childFrames = spec.children.map((c) => {
    const node = makeNode(c.id, c.url, c.origin, c.name ?? '')
    node.parent = mainFrame
    mainFrame.frames.push(node)
    return node
  })
  const wc = {
    id: wcId,
    isDestroyed: () => false,
    mainFrame,
    send: () => {
      throw new Error('多帧模式不得退回 webContents.send')
    },
  } as unknown as WebContents
  return { wc, mainFrame, childFrames }
}

describe('ProbeBridge 多帧聚合与防伪造路由（0059 / 0017 §2.3）', () => {
  let bridge: ProbeBridge

  beforeEach(() => {
    listeners.clear()
    bridge = new ProbeBridge({ clock: new ManualClock(1_700_000_000_000), timeoutMs: 200, subframeTimeoutMs: 40 })
  })

  afterEach(() => {
    bridge.dispose()
  })

  it('防子帧伪造：定向到主帧的请求拒绝子帧 senderFrame.frameTreeNodeId 冒充响应', async () => {
    const { wc, mainFrame } = createFakeMultiFrameWebContents(50, {
      mainId: 1,
      children: [{ id: 7, url: 'https://evil.other/', origin: 'https://evil.other' }],
    })
    const promise = bridge.ping(wc)
    expect(mainFrame.sent).toHaveLength(1)
    const requestId = mainFrame.sent[0]!.requestId

    // 同 webContents 但来自子帧 7 的伪造响应必须被忽略
    emitProbeResponse(50, { requestId, ok: true, result: { docGen: 'gEVIL' } }, 7)
    // 来自主帧 1 的真实响应才放行
    emitProbeResponse(50, { requestId, ok: true, result: { docGen: 'gMAIN' } }, 1)

    await expect(promise).resolves.toBe('gMAIN')
  })

  it('snapshot 聚合主帧与健康子帧、重写 f<id>:<docGen>:e<N>，且慢子帧超时不拖垮整页', async () => {
    const { wc, mainFrame, childFrames } = createFakeMultiFrameWebContents(51, {
      mainId: 1,
      children: [
        { id: 7, url: 'https://widget.other/ok', origin: 'https://widget.other', name: 'ok-frame' },
        { id: 8, url: 'https://slow.other/hang', origin: 'https://slow.other', name: 'slow-frame' },
      ],
    })
    const promise = bridge.snapshot(wc, { mode: 'interactive' })
    expect(mainFrame.sent).toHaveLength(1)

    // 主帧先响应
    emitProbeResponse(
      51,
      {
        requestId: mainFrame.sent[0]!.requestId,
        ok: true,
        result: {
          docGen: 'gm1',
          url: 'https://main.example/',
          origin: 'https://main.example',
          title: 'Main',
          nodes: [{ ref: 'gm1:e1', tag: 'button', role: 'button', name: '主按钮', sensitivity: 'none' }],
          truncated: false,
          omitted: { nodes: 0, chars: 0 },
        },
      },
      1,
    )

    // 等微任务发往子帧
    await new Promise((r) => setTimeout(r, 5))
    expect(childFrames[0]!.sent).toHaveLength(1)
    expect(childFrames[1]!.sent).toHaveLength(1)

    // 子帧 7 正常响应，子帧 8 不响应（触发 40ms 子帧超时）
    emitProbeResponse(
      51,
      {
        requestId: childFrames[0]!.sent[0]!.requestId,
        ok: true,
        result: {
          docGen: 'gs7',
          url: 'https://widget.other/ok',
          origin: 'https://widget.other',
          title: 'Widget',
          nodes: [{ ref: 'gs7:e2', tag: 'button', role: 'button', name: '子按钮', sensitivity: 'none' }],
          truncated: false,
          omitted: { nodes: 0, chars: 0 },
        },
      },
      7,
    )

    const result = await promise
    expect(result.nodes).toEqual([
      { ref: 'gm1:e1', tag: 'button', role: 'button', name: '主按钮', sensitivity: 'none' },
      { ref: 'f7:gs7:e2', frameId: 'f7', tag: 'button', role: 'button', name: '子按钮', sensitivity: 'none' },
    ])
    expect(result.frames).toEqual([
      { frameId: 'main', origin: 'https://main.example', url: 'https://main.example/', title: 'Main' },
      {
        frameId: 'f7',
        parentFrameId: 'main',
        origin: 'https://widget.other',
        url: 'https://widget.other/ok',
        title: 'Widget',
      },
      {
        frameId: 'f8',
        parentFrameId: 'main',
        origin: 'https://slow.other',
        url: 'https://slow.other/hang',
        title: '',
        skippedReason: 'timeout',
      },
    ])
  })

  it('多帧 resolve：父弹窗遮挡跨源子帧时返回 occludedBy 且绝不触发 focus-ref；无遮挡时换算坐标再延迟聚焦', async () => {
    const { wc, mainFrame, childFrames } = createFakeMultiFrameWebContents(52, {
      mainId: 1,
      children: [{ id: 7, url: 'https://pay.other/form', origin: 'https://pay.other', name: 'pay' }],
    })
    const child = childFrames[0]!

    // 场景 A：父级弹窗遮挡 -> 绝不发送 focus-ref
    const occludedPromise = bridge.resolve(wc, 'f7:gs7:e1', { focusMode: 'select-all', allowHeal: false })
    await new Promise((r) => setTimeout(r, 2))
    emitProbeResponse(
      52,
      {
        requestId: child.sent.shift()!.requestId,
        ok: true,
        result: {
          docGen: 'gs7',
          childIndex: 0,
          origin: 'https://pay.other',
          url: 'https://pay.other/form',
          title: 'Pay',
        },
      },
      7,
    )
    await new Promise((r) => setTimeout(r, 2))
    // top-down scroll locate
    emitProbeResponse(
      52,
      {
        requestId: mainFrame.sent.shift()!.requestId,
        ok: true,
        result: {
          found: true,
          contentRect: { x: 100, y: 80, width: 300, height: 200 },
          scaleX: 1,
          scaleY: 1,
          zeroSize: false,
          occluded: false,
        },
      },
      1,
    )
    await new Promise((r) => setTimeout(r, 2))
    // child resolve 必须收到 focusMode: 'none'
    const childResolveReq = child.sent.shift()!
    expect(childResolveReq).toMatchObject({ kind: 'resolve', ref: 'gs7:e1', focusMode: 'none' })
    emitProbeResponse(
      52,
      {
        requestId: childResolveReq.requestId,
        ok: true,
        result: {
          found: true,
          rect: { x: 20, y: 30, width: 100, height: 40 },
          tag: 'input',
          editable: true,
          zeroSize: false,
          occluded: false,
        },
      },
      7,
    )
    await new Promise((r) => setTimeout(r, 2))
    // bottom-up locate with testPoint -> 父弹窗遮挡
    const parentCheckReq = mainFrame.sent.shift()!
    expect(parentCheckReq).toMatchObject({ kind: 'frame-locate', testPoint: { x: 70, y: 50 } })
    emitProbeResponse(
      52,
      {
        requestId: parentCheckReq.requestId,
        ok: true,
        result: {
          found: true,
          contentRect: { x: 100, y: 80, width: 300, height: 200 },
          scaleX: 1,
          scaleY: 1,
          zeroSize: false,
          occluded: true,
          occludedBy: { tag: 'div', role: 'dialog', name: '确认弹窗' },
        },
      },
      1,
    )
    const occludedRes = await occludedPromise
    expect(occludedRes).toMatchObject({
      found: true,
      occluded: true,
      occludedBy: { tag: 'div', role: 'dialog', name: '确认弹窗' },
    })
    // 关键断言：被父级遮挡时绝不向子帧发送 focus-ref
    expect(child.sent).toHaveLength(0)

    // 场景 B：无遮挡 -> 换算坐标并下发 focus-ref
    const okPromise = bridge.resolve(wc, 'f7:gs7:e1', { focusMode: 'focus', allowHeal: false })
    await new Promise((r) => setTimeout(r, 2))
    emitProbeResponse(
      52,
      {
        requestId: child.sent.shift()!.requestId,
        ok: true,
        result: {
          docGen: 'gs7',
          childIndex: 0,
          origin: 'https://pay.other',
          url: 'https://pay.other/form',
          title: 'Pay',
        },
      },
      7,
    )
    await new Promise((r) => setTimeout(r, 2))
    emitProbeResponse(
      52,
      {
        requestId: mainFrame.sent.shift()!.requestId,
        ok: true,
        result: {
          found: true,
          contentRect: { x: 100, y: 80, width: 300, height: 200 },
          scaleX: 1,
          scaleY: 1,
          zeroSize: false,
          occluded: false,
        },
      },
      1,
    )
    await new Promise((r) => setTimeout(r, 2))
    emitProbeResponse(
      52,
      {
        requestId: child.sent.shift()!.requestId,
        ok: true,
        result: {
          found: true,
          rect: { x: 20, y: 30, width: 100, height: 40 },
          tag: 'input',
          editable: true,
          zeroSize: false,
          occluded: false,
        },
      },
      7,
    )
    await new Promise((r) => setTimeout(r, 2))
    emitProbeResponse(
      52,
      {
        requestId: mainFrame.sent.shift()!.requestId,
        ok: true,
        result: {
          found: true,
          contentRect: { x: 100, y: 80, width: 300, height: 200 },
          scaleX: 1,
          scaleY: 1,
          zeroSize: false,
          occluded: false,
        },
      },
      1,
    )
    await new Promise((r) => setTimeout(r, 2))
    const focusReq = child.sent.shift()!
    expect(focusReq).toMatchObject({ kind: 'focus-ref', ref: 'gs7:e1', focusMode: 'focus' })
    emitProbeResponse(52, { requestId: focusReq.requestId, ok: true, result: { focused: true } }, 7)

    const okRes = await okPromise
    expect(okRes).toMatchObject({
      found: true,
      occluded: false,
      zeroSize: false,
      rect: { x: 120, y: 110, width: 100, height: 40 },
    })
  })

  it('sensitiveRects fail-closed：健康子帧矩形经换算合并，无响应可见子帧整块遮罩其 iframe 内容盒', async () => {
    const { wc, mainFrame, childFrames } = createFakeMultiFrameWebContents(53, {
      mainId: 1,
      children: [
        { id: 7, url: 'https://sub-ok.other/', origin: 'https://sub-ok.other', name: 'ok' },
        { id: 8, url: 'https://sub-hang.other/', origin: 'https://sub-hang.other', name: 'hang' },
      ],
    })
    const okChild = childFrames[0]!
    const hangChild = childFrames[1]!

    const waitSent = async (sent: unknown[], min = 1): Promise<void> => {
      const deadline = Date.now() + 500
      while (sent.length < min && Date.now() < deadline) {
        await new Promise((r) => setImmediate(r))
      }
    }

    const promise = bridge.sensitiveRects(wc)
    // 1) 主帧 sensitive-rects
    await waitSent(mainFrame.sent)
    emitProbeResponse(
      53,
      {
        requestId: mainFrame.sent.shift()!.requestId,
        ok: true,
        result: { rects: [{ x: 1, y: 2, width: 30, height: 10 }] },
      },
      1,
    )

    // 2) 子帧 7：meta -> parent locate -> child sensitive-rects
    await waitSent(okChild.sent)
    emitProbeResponse(
      53,
      {
        requestId: okChild.sent.shift()!.requestId,
        ok: true,
        result: {
          docGen: 'g7',
          childIndex: 0,
          origin: 'https://sub-ok.other',
          url: 'https://sub-ok.other/',
          title: '',
        },
      },
      7,
    )
    await waitSent(mainFrame.sent)
    emitProbeResponse(
      53,
      {
        requestId: mainFrame.sent.shift()!.requestId,
        ok: true,
        result: {
          found: true,
          contentRect: { x: 50, y: 60, width: 200, height: 100 },
          scaleX: 2,
          scaleY: 1,
          zeroSize: false,
          occluded: false,
        },
      },
      1,
    )
    await waitSent(okChild.sent)
    emitProbeResponse(
      53,
      {
        requestId: okChild.sent.shift()!.requestId,
        ok: true,
        result: { rects: [{ x: 10, y: 20, width: 40, height: 15 }] },
      },
      7,
    )

    // 3) 子帧 8：meta 超时，但父帧能定位其可见 iframe 盒 -> sensitive-rects 亦超时 -> fail-closed 整框遮罩
    await waitSent(mainFrame.sent)
    expect(hangChild.sent.length).toBeGreaterThanOrEqual(1)
    expect(mainFrame.sent).toHaveLength(1)
    emitProbeResponse(
      53,
      {
        requestId: mainFrame.sent.shift()!.requestId,
        ok: true,
        result: {
          found: true,
          contentRect: { x: 300, y: 40, width: 150, height: 90 },
          scaleX: 1,
          scaleY: 1,
          zeroSize: false,
          occluded: false,
        },
      },
      1,
    )

    const result = await promise
    expect(result.rects).toEqual([
      { x: 1, y: 2, width: 30, height: 10 },
      { x: 70, y: 80, width: 80, height: 15 },
      { x: 300, y: 40, width: 150, height: 90 },
    ])
  })

  it('waitCheck 多帧聚合：存在语义（text/selector）与全称语义（textGone/selectorGone）组合正确', async () => {
    const { wc, mainFrame, childFrames } = createFakeMultiFrameWebContents(54, {
      mainId: 1,
      children: [
        { id: 7, url: 'https://panel.other/', origin: 'https://panel.other', name: 'panel' },
        { id: 8, url: 'https://slow.other/', origin: 'https://slow.other', name: 'slow' },
      ],
    })
    const panel = childFrames[0]!

    // 场景 A：主帧命中 text 且主帧无 Loading，但子帧 7 尚有 Loading -> 全称 textGoneOk=false -> matched=false
    const p1 = bridge.waitCheck(wc, { text: '已就绪', textGone: '加载中' })
    await new Promise((r) => setTimeout(r, 2))
    emitProbeResponse(
      54,
      {
        requestId: mainFrame.sent.shift()!.requestId,
        ok: true,
        result: { matched: true, textFound: true, textGoneOk: true },
      },
      1,
    )
    emitProbeResponse(
      54,
      {
        requestId: panel.sent.shift()!.requestId,
        ok: true,
        result: { matched: false, textFound: false, textGoneOk: false },
      },
      7,
    )
    // 子帧 8 不响应（40ms 超时容错，不影响判定）
    const r1 = await p1
    expect(r1).toEqual({ matched: false, textFound: true, textGoneOk: false })

    // 场景 B：子帧 7 命中 text 且主帧与子帧 7 均无 Loading -> 存在 + 全称同时满足 -> matched=true
    childFrames[1]!.sent.length = 0
    const p2 = bridge.waitCheck(wc, { text: '已就绪', textGone: '加载中', selector: '.done', selectorGone: '.spin' })
    await new Promise((r) => setTimeout(r, 2))
    emitProbeResponse(
      54,
      {
        requestId: mainFrame.sent.shift()!.requestId,
        ok: true,
        result: { matched: false, textFound: false, textGoneOk: true, selectorFound: true, selectorGoneOk: true },
      },
      1,
    )
    emitProbeResponse(
      54,
      {
        requestId: panel.sent.shift()!.requestId,
        ok: true,
        result: { matched: false, textFound: true, textGoneOk: true, selectorFound: false, selectorGoneOk: true },
      },
      7,
    )
    const r2 = await p2
    expect(r2).toEqual({
      matched: true,
      textFound: true,
      textGoneOk: true,
      selectorFound: true,
      selectorGoneOk: true,
    })
  })

  it('waitCheck 的 refGone 按帧路由：活子帧定向查询，已脱离/不存在子帧直接判消失', async () => {
    const { wc, mainFrame, childFrames } = createFakeMultiFrameWebContents(55, {
      mainId: 1,
      children: [{ id: 7, url: 'https://panel.other/', origin: 'https://panel.other', name: 'panel' }],
    })
    const panel = childFrames[0]!

    // 活子帧定向查询，不打扰主帧
    const pLive = bridge.waitCheck(wc, { refGone: 'f7:gs7:e3' })
    await new Promise((r) => setTimeout(r, 2))
    expect(mainFrame.sent).toHaveLength(0)
    expect(panel.sent).toHaveLength(1)
    expect(panel.sent[0]).toMatchObject({ kind: 'wait-check', refGone: 'gs7:e3' })
    emitProbeResponse(
      55,
      { requestId: panel.sent.shift()!.requestId, ok: true, result: { matched: false, refGoneOk: false } },
      7,
    )
    await expect(pLive).resolves.toEqual({ matched: false, refGoneOk: false })

    // 目标子帧不存在 / 已脱离 -> 直接返回 matched: true, refGoneOk: true
    panel.detached = true
    await expect(bridge.waitCheck(wc, { refGone: 'f7:gs7:e3' })).resolves.toEqual({ matched: true, refGoneOk: true })
    await expect(bridge.waitCheck(wc, { refGone: 'f99:gs99:e1' })).resolves.toEqual({ matched: true, refGoneOk: true })
  })

  it('多帧 snapshot：任一子帧自身截断时仍保留该子帧已返回节点与后续子帧节点（仅受总预算限制）', async () => {
    const { wc, mainFrame, childFrames } = createFakeMultiFrameWebContents(56, {
      mainId: 1,
      children: [
        { id: 2, url: 'https://sub1.test/', origin: 'https://sub1.test', name: 'sub1' },
        { id: 3, url: 'https://sub2.test/', origin: 'https://sub2.test', name: 'sub2' },
      ],
    })
    const sub1 = childFrames[0]!
    const sub2 = childFrames[1]!

    const promise = bridge.snapshot(wc, { maxNodes: 10 })
    await new Promise((r) => setTimeout(r, 2))
    emitProbeResponse(
      56,
      {
        requestId: mainFrame.sent.shift()!.requestId,
        ok: true,
        result: {
          docGen: 'gm',
          url: 'https://top.test/',
          origin: 'https://top.test',
          title: 'Top',
          nodes: [{ ref: 'gm:e1', tag: 'button', role: 'button', name: '主帧按钮', sensitivity: 'none' }],
          truncated: false,
          omitted: { nodes: 0, chars: 0 },
        },
      },
      1,
    )
    await new Promise((r) => setTimeout(r, 2))
    emitProbeResponse(
      56,
      {
        requestId: sub1.sent.shift()!.requestId,
        ok: true,
        result: {
          docGen: 'gs1',
          url: 'https://sub1.test/',
          origin: 'https://sub1.test',
          title: 'Sub1',
          nodes: [{ ref: 'gs1:e1', tag: 'button', role: 'button', name: '子帧1按钮', sensitivity: 'none' }],
          truncated: true,
          omitted: { nodes: 5, chars: 200 },
        },
      },
      2,
    )
    emitProbeResponse(
      56,
      {
        requestId: sub2.sent.shift()!.requestId,
        ok: true,
        result: {
          docGen: 'gs2',
          url: 'https://sub2.test/',
          origin: 'https://sub2.test',
          title: 'Sub2',
          nodes: [{ ref: 'gs2:e1', tag: 'button', role: 'button', name: '子帧2按钮', sensitivity: 'none' }],
          truncated: false,
          omitted: { nodes: 0, chars: 0 },
        },
      },
      3,
    )

    const snap = await promise
    expect(snap.nodes.map((n) => n.name)).toEqual(['主帧按钮', '子帧1按钮', '子帧2按钮'])
    expect(snap.truncated).toBe(true)
    expect(snap.omitted.nodes).toBe(5)
  })

  it('I20 回归：多帧 sensitiveRects 严禁跨截图缓存旧几何，iframe 位移或由隐藏变可见后必须实时重算遮罩', async () => {
    const clock = new ManualClock(1_700_000_000_000)
    const liveBridge = new ProbeBridge({ clock, timeoutMs: 200, subframeTimeoutMs: 100 })
    try {
      const { wc, mainFrame, childFrames } = createFakeMultiFrameWebContents(58, {
        mainId: 1,
        children: [{ id: 9, url: 'https://pay.test/', origin: 'https://pay.test', name: 'pay' }],
      })
      const child = childFrames[0]!

      // 第 1 次：iframe 处于隐藏 zeroSize 状态 -> 0 个遮罩
      const p1 = liveBridge.sensitiveRects(wc)
      emitProbeResponse(58, { requestId: mainFrame.sent.shift()!.requestId, ok: true, result: { rects: [] } }, 1)
      await new Promise((r) => setTimeout(r, 2))
      emitProbeResponse(
        58,
        {
          requestId: child.sent.shift()!.requestId,
          ok: true,
          result: { docGen: 'g9', childIndex: 0, origin: 'https://pay.test', url: 'https://pay.test/', title: '' },
        },
        9,
      )
      await new Promise((r) => setTimeout(r, 2))
      emitProbeResponse(
        58,
        {
          requestId: mainFrame.sent.shift()!.requestId,
          ok: true,
          result: {
            found: true,
            contentRect: { x: 0, y: 0, width: 0, height: 0 },
            scaleX: 1,
            scaleY: 1,
            zeroSize: true,
            occluded: false,
          },
        },
        1,
      )
      const r1 = await p1
      expect(r1.rects).toEqual([])

      // 第 2 次（仅隔 50ms）：iframe 弹出到 (100, 200)，必须重新查询父帧定位并实时遮罩，绝不复用 zeroSize 缓存
      clock.advance(50)
      const p2 = liveBridge.sensitiveRects(wc)
      emitProbeResponse(58, { requestId: mainFrame.sent.shift()!.requestId, ok: true, result: { rects: [] } }, 1)
      await new Promise((r) => setTimeout(r, 2))
      emitProbeResponse(
        58,
        {
          requestId: child.sent.shift()!.requestId,
          ok: true,
          result: { docGen: 'g9', childIndex: 0, origin: 'https://pay.test', url: 'https://pay.test/', title: '' },
        },
        9,
      )
      await new Promise((r) => setTimeout(r, 2))
      emitProbeResponse(
        58,
        {
          requestId: mainFrame.sent.shift()!.requestId,
          ok: true,
          result: {
            found: true,
            contentRect: { x: 100, y: 200, width: 300, height: 150 },
            scaleX: 1,
            scaleY: 1,
            zeroSize: false,
            occluded: false,
          },
        },
        1,
      )
      await new Promise((r) => setTimeout(r, 2))
      emitProbeResponse(
        58,
        {
          requestId: child.sent.shift()!.requestId,
          ok: true,
          result: { rects: [{ x: 10, y: 12, width: 40, height: 20 }] },
        },
        9,
      )
      const r2 = await p2
      expect(r2.rects).toEqual([{ x: 110, y: 212, width: 40, height: 20 }])
    } finally {
      liveBridge.dispose()
    }
  })

  it('0023 P1-2：snapshot 自动透传 sinceDocGen + sinceEpoch 并在 unchanged 时主进程无感水合', async () => {
    const { wc, sent } = createFakeWebContents(59)
    const p1 = bridge.snapshot(wc)
    const req1 = sent.shift()!
    const snap1: ProbeSnapshot = {
      docGen: 'g59',
      snapshotEpoch: 1,
      url: 'https://cache.test/',
      origin: 'https://cache.test',
      title: 'Cache',
      nodes: [{ ref: 'g59:e1', tag: 'button', role: 'button', name: '确定', sensitivity: 'none' }],
      truncated: false,
      omitted: { nodes: 0, chars: 0 },
    }
    emitProbeResponse(59, { requestId: req1.payload.requestId, ok: true, result: snap1 })
    expect(await p1).toEqual({ ...snap1, snapshotId: 'g59:s1' })

    const p2 = bridge.snapshot(wc)
    const req2 = sent.shift()!
    expect(req2.payload).toMatchObject({
      kind: 'snapshot',
      options: { sinceDocGen: 'g59', sinceEpoch: 1 },
    })
    emitProbeResponse(59, {
      requestId: req2.payload.requestId,
      ok: true,
      result: { ...snap1, nodes: [], unchanged: true },
    })
    const hydrated = await p2
    expect(hydrated.nodes).toEqual(snap1.nodes)
  })

  it('探针返回 unchanged 但 docGen/snapshotEpoch 失配时禁止缓存空节点，自动回退全量重取', async () => {
    const { wc, sent } = createFakeWebContents(60)
    const p1 = bridge.snapshot(wc)
    const req1 = sent.shift()!
    const snap1: ProbeSnapshot = {
      docGen: 'g60',
      snapshotEpoch: 1,
      url: 'https://cache.test/',
      origin: 'https://cache.test',
      title: 'v1',
      nodes: [{ ref: 'g60:e1', tag: 'button', role: 'button', name: '旧按钮', sensitivity: 'none' }],
      truncated: false,
      omitted: { nodes: 0, chars: 0 },
    }
    emitProbeResponse(60, { requestId: req1.payload.requestId, ok: true, result: snap1 })
    expect(await p1).toEqual({ ...snap1, snapshotId: 'g60:s1' })

    // 第二次请求携带 sinceDocGen/sinceEpoch，但探针返回了代次失配的 unchanged 空节点响应
    const p2 = bridge.snapshot(wc)
    const req2 = sent.shift()!
    expect(req2.payload).toMatchObject({
      kind: 'snapshot',
      options: { sinceDocGen: 'g60', sinceEpoch: 1 },
    })
    emitProbeResponse(60, {
      requestId: req2.payload.requestId,
      ok: true,
      result: { ...snap1, snapshotEpoch: 99, nodes: [], unchanged: true },
    })

    // 主进程必须自动发起不含 sinceDocGen/sinceEpoch 的全量回退请求
    await Promise.resolve()
    const reqFallback = sent.shift()
    expect(reqFallback).toBeDefined()
    expect(reqFallback!.payload).toMatchObject({ kind: 'snapshot' })
    expect((reqFallback!.payload as { options?: Record<string, unknown> }).options?.sinceEpoch).toBeUndefined()

    const snapFresh: ProbeSnapshot = {
      ...snap1,
      snapshotEpoch: 2,
      title: 'v2',
      nodes: [{ ref: 'g60:e2', tag: 'button', role: 'button', name: '新按钮', sensitivity: 'none' }],
    }
    emitProbeResponse(60, { requestId: reqFallback!.payload.requestId, ok: true, result: snapFresh })
    expect(await p2).toEqual({ ...snapFresh, snapshotId: 'g60:s2' })
  })

  it('sinceSnapshotId 多帧增量 diff：聚合主帧与跨源 OOPIF 节点差异、保持敏感值 [REDACTED]，并在淘汰与导航时优雅回退', async () => {
    const navListeners = new Set<() => void>()
    const { wc, mainFrame, childFrames } = createFakeMultiFrameWebContents(61, {
      mainId: 1,
      children: [{ id: 7, url: 'https://pay.other/form', origin: 'https://pay.other', name: 'pay' }],
    })
    Object.assign(wc as unknown as Record<string, unknown>, {
      on: (ev: string, fn: () => void) => {
        if (ev === 'did-navigate') navListeners.add(fn)
      },
      once: () => {},
      removeListener: (ev: string, fn: () => void) => {
        if (ev === 'did-navigate') navListeners.delete(fn)
      },
    })
    const sub = childFrames[0]!

    const respondMultiFrame = async (
      p: Promise<ProbeSnapshot>,
      mainDocGen: string,
      mainNodes: ProbeSnapshot['nodes'],
      subDocGen: string,
      subNodes: ProbeSnapshot['nodes'],
      epoch: number,
    ): Promise<ProbeSnapshot> => {
      await new Promise((r) => setTimeout(r, 2))
      emitProbeResponse(
        61,
        {
          requestId: mainFrame.sent.shift()!.requestId,
          ok: true,
          result: {
            docGen: mainDocGen,
            snapshotEpoch: epoch,
            url: 'https://main.example/',
            origin: 'https://main.example',
            title: 'Main',
            nodes: mainNodes,
            truncated: false,
            omitted: { nodes: 0, chars: 0 },
          },
        },
        1,
      )
      emitProbeResponse(
        61,
        {
          requestId: sub.sent.shift()!.requestId,
          ok: true,
          result: {
            docGen: subDocGen,
            snapshotEpoch: epoch,
            url: 'https://pay.other/form',
            origin: 'https://pay.other',
            title: 'Pay',
            nodes: subNodes,
            truncated: false,
            omitted: { nodes: 0, chars: 0 },
          },
        },
        7,
      )
      return p
    }

    // 1) 首帧全量快照
    const s1 = await respondMultiFrame(
      bridge.snapshot(wc),
      'gm1',
      [
        { ref: 'gm1:e1', tag: 'button', role: 'button', name: '下一步', sensitivity: 'none' },
        { ref: 'gm1:e2', tag: 'button', role: 'button', name: '取消', sensitivity: 'none' },
      ],
      'gs7',
      [
        {
          ref: 'gs7:e1',
          tag: 'input',
          role: 'textbox',
          name: '支付密码',
          value: '[REDACTED]',
          sensitivity: 'password',
        },
      ],
      1,
    )
    expect(s1.snapshotId).toBe('gm1:s1')
    expect(s1.nodes).toHaveLength(3)

    // 2) 携带 sinceSnapshotId 命中：主帧 gm1:e2 移除，子帧密码框禁用态变化（保持 [REDACTED]）且新增确认按钮
    const s2 = await respondMultiFrame(
      bridge.snapshot(wc, { sinceSnapshotId: s1.snapshotId }),
      'gm1',
      [{ ref: 'gm1:e1', tag: 'button', role: 'button', name: '下一步', sensitivity: 'none' }],
      'gs7',
      [
        {
          ref: 'gs7:e1',
          tag: 'input',
          role: 'textbox',
          name: '支付密码',
          value: '[REDACTED]',
          disabled: true,
          sensitivity: 'password',
        },
        { ref: 'gs7:e2', tag: 'button', role: 'button', name: '确认支付', sensitivity: 'none' },
      ],
      2,
    )
    expect(s2.snapshotId).toBe('gm1:s2')
    expect(s2.nodes).toEqual([])
    expect(s2.diff).toEqual({
      baseSnapshotId: 'gm1:s1',
      added: [
        { ref: 'f7:gs7:e2', frameId: 'f7', tag: 'button', role: 'button', name: '确认支付', sensitivity: 'none' },
      ],
      removed: ['gm1:e2'],
      changed: [
        {
          ref: 'f7:gs7:e1',
          frameId: 'f7',
          tag: 'input',
          role: 'textbox',
          name: '支付密码',
          value: '[REDACTED]',
          disabled: true,
          sensitivity: 'password',
        },
      ],
      unchangedCount: 1,
    })

    // 3) 连续再拍 s3 / s4 / s5 淘汰 s1（环形缓存容量 4）
    for (let ep = 3; ep <= 5; ep += 1) {
      await respondMultiFrame(
        bridge.snapshot(wc),
        'gm1',
        [{ ref: 'gm1:e1', tag: 'button', role: 'button', name: `下一步_${ep}`, sensitivity: 'none' }],
        'gs7',
        [],
        ep,
      )
    }
    const evicted = await respondMultiFrame(
      bridge.snapshot(wc, { sinceSnapshotId: s1.snapshotId }),
      'gm1',
      [{ ref: 'gm1:e1', tag: 'button', role: 'button', name: '下一步_6', sensitivity: 'none' }],
      'gs7',
      [],
      6,
    )
    expect(evicted.diff).toBeUndefined()
    expect(evicted.diffFallbackReason).toBe('base_not_found')
    expect(evicted.nodes).toHaveLength(1)

    // 4) 跨文档导航（触发 did-navigate 且 docGen 切换为 gm2）：清空环存并返回 diffFallbackReason: 'navigated'
    for (const fn of navListeners) fn()
    const afterNav = await respondMultiFrame(
      bridge.snapshot(wc, { sinceSnapshotId: evicted.snapshotId }),
      'gm2',
      [{ ref: 'gm2:e1', tag: 'button', role: 'button', name: '新页面按钮', sensitivity: 'none' }],
      'gs8',
      [],
      1,
    )
    expect(afterNav.diff).toBeUndefined()
    expect(afterNav.diffFallbackReason).toBe('navigated')
    expect(afterNav.nodes.map((n) => n.ref)).toEqual(['gm2:e1'])
  })

  it('rootRef 与 maxDepth 跨帧协同：支持 f<id>:<docGen>:e<N> 定向 OOPIF 子树采集、重写引用前缀，并传播 STALE_REF / NOT_FOUND', async () => {
    const { wc, mainFrame, childFrames } = createFakeMultiFrameWebContents(62, {
      mainId: 1,
      children: [
        { id: 7, url: 'https://oopif.other/dialog', origin: 'https://oopif.other', name: 'oopif' },
        { id: 8, url: 'https://sibling.other/', origin: 'https://sibling.other', name: 'sibling' },
      ],
    })
    const oopif = childFrames[0]!
    const sibling = childFrames[1]!

    // 1) 定向 OOPIF 子帧 rootRef='f7:gs7:e3' + maxDepth=2：不向主帧或兄弟子帧 8 发请求
    const pScoped = bridge.snapshot(wc, { rootRef: 'f7:gs7:e3', maxDepth: 2, mode: 'full' })
    await new Promise((r) => setTimeout(r, 2))
    expect(mainFrame.sent).toHaveLength(0)
    expect(sibling.sent).toHaveLength(0)
    expect(oopif.sent).toHaveLength(1)
    expect(oopif.sent[0]).toMatchObject({
      kind: 'snapshot',
      options: { rootRef: 'gs7:e3', maxDepth: 2, mode: 'full' },
    })
    emitProbeResponse(
      62,
      {
        requestId: oopif.sent.shift()!.requestId,
        ok: true,
        result: {
          docGen: 'gs7',
          url: 'https://oopif.other/dialog',
          origin: 'https://oopif.other',
          title: 'Dialog',
          nodes: [
            {
              ref: 'gs7:e4',
              tag: 'ul',
              role: 'list',
              name: '选项列表',
              sensitivity: 'none',
              truncatedChildren: 3,
            },
          ],
          truncated: true,
          truncatedChildren: 3,
          omitted: { nodes: 0, chars: 0 },
        },
      },
      7,
    )
    const scopedSnap = await pScoped
    expect(scopedSnap.snapshotId).toBe('gs7:s1')
    expect(scopedSnap.truncated).toBe(true)
    expect(scopedSnap.truncatedChildren).toBe(3)
    expect(scopedSnap.nodes).toEqual([
      {
        ref: 'f7:gs7:e4',
        frameId: 'f7',
        tag: 'ul',
        role: 'list',
        name: '选项列表',
        sensitivity: 'none',
        truncatedChildren: 3,
      },
    ])

    // 2) 子帧探针返回 errorCode: 'STALE_REF' 时，ProbeBridge 原样抛出 GinkoError('STALE_REF')
    const pStaleInner = bridge.snapshot(wc, { rootRef: 'f7:gold:e1' })
    await new Promise((r) => setTimeout(r, 2))
    emitProbeResponse(
      62,
      {
        requestId: oopif.sent.shift()!.requestId,
        ok: false,
        error: '子树根引用已失效：gold:e1',
        errorCode: 'STALE_REF',
      },
      7,
    )
    await expect(pStaleInner).rejects.toMatchObject({ code: 'STALE_REF' })

    // 3) 目标子帧已脱离 -> STALE_REF；未知子帧 f999 -> NOT_FOUND；非法 maxDepth -> INVALID_INPUT
    oopif.detached = true
    await expect(bridge.snapshot(wc, { rootRef: 'f7:gs7:e3' })).rejects.toMatchObject({ code: 'STALE_REF' })
    await expect(bridge.snapshot(wc, { rootRef: 'f999:gs9:e1' })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(bridge.snapshot(wc, { maxDepth: 0 })).rejects.toMatchObject({ code: 'INVALID_INPUT' })

    // 4) 主帧 rootRef='gm1:e2' 在多帧页面上仅向主帧发请求（不广播任何子帧）
    const pMainScoped = bridge.snapshot(wc, { rootRef: 'gm1:e2', maxDepth: 1 })
    await new Promise((r) => setTimeout(r, 2))
    expect(sibling.sent).toHaveLength(0)
    expect(mainFrame.sent).toHaveLength(1)
    expect(mainFrame.sent[0]).toMatchObject({
      kind: 'snapshot',
      options: { rootRef: 'gm1:e2', maxDepth: 1 },
    })
    emitProbeResponse(
      62,
      {
        requestId: mainFrame.sent.shift()!.requestId,
        ok: true,
        result: {
          docGen: 'gm1',
          url: 'https://main.example/',
          origin: 'https://main.example',
          title: 'Main',
          nodes: [{ ref: 'gm1:e5', tag: 'button', role: 'button', name: '主帧局部按钮', sensitivity: 'none' }],
          truncated: false,
          omitted: { nodes: 0, chars: 0 },
        },
      },
      1,
    )
    const mainScoped = await pMainScoped
    expect(mainScoped.nodes.map((n) => n.ref)).toEqual(['gm1:e5'])
  })

  it('无 rootRef 的多帧 maxDepth：向主帧与全部活子帧同步透传 maxDepth 并累加 truncatedChildren', async () => {
    const { wc, mainFrame, childFrames } = createFakeMultiFrameWebContents(63, {
      mainId: 1,
      children: [{ id: 7, url: 'https://sub.other/', origin: 'https://sub.other', name: 'sub' }],
    })
    const sub = childFrames[0]!

    const p = bridge.snapshot(wc, { maxDepth: 2 })
    await new Promise((r) => setTimeout(r, 2))
    expect(mainFrame.sent[0]).toMatchObject({ kind: 'snapshot', options: { maxDepth: 2 } })
    expect(sub.sent[0]).toMatchObject({ kind: 'snapshot', options: { maxDepth: 2 } })

    emitProbeResponse(
      63,
      {
        requestId: mainFrame.sent.shift()!.requestId,
        ok: true,
        result: {
          docGen: 'gm63',
          url: 'https://main.example/',
          origin: 'https://main.example',
          title: 'Main',
          nodes: [{ ref: 'gm63:e1', tag: 'button', role: 'button', name: '主帧', sensitivity: 'none' }],
          truncated: true,
          truncatedChildren: 4,
          omitted: { nodes: 0, chars: 0 },
        },
      },
      1,
    )
    emitProbeResponse(
      63,
      {
        requestId: sub.sent.shift()!.requestId,
        ok: true,
        result: {
          docGen: 'gs63',
          url: 'https://sub.other/',
          origin: 'https://sub.other',
          title: 'Sub',
          nodes: [
            {
              ref: 'gs63:e1',
              tag: 'div',
              role: 'button',
              name: '子帧容器',
              sensitivity: 'none',
              truncatedChildren: 2,
            },
          ],
          truncated: true,
          truncatedChildren: 2,
          omitted: { nodes: 0, chars: 0 },
        },
      },
      7,
    )

    const res = await p
    expect(res.truncated).toBe(true)
    expect(res.truncatedChildren).toBe(6)
    expect(res.nodes[1]).toMatchObject({
      ref: 'f7:gs63:e1',
      frameId: 'f7',
      truncatedChildren: 2,
    })
  })
})
