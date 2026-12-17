/**
 * 探针协议与页面读写控契约测试（Spec 0016 §2.2 / Decision 0058）。
 */
import { describe, expect, it } from 'vitest'
import {
  formatFrameRef,
  MAX_PROBE_FRAME_DEPTH,
  MAX_PROBE_FRAMES,
  PAGE_READ_MAX_CHARS,
  PAGE_SNAPSHOT_MAX_CHARS,
  PAGE_SNAPSHOT_MAX_NODES,
  parseFrameRef,
  SUBFRAME_PROBE_TIMEOUT_MS,
  type CommandInput,
  type CommandOutput,
  type ProbeFocusResult,
  type ProbeFrameInfo,
  type ProbeFrameLocateResult,
  type ProbeFrameMetaResult,
  type ProbeReadResult,
  type ProbeRequest,
  type ProbeResolveResult,
  type ProbeResponse,
  type ProbeSnapshotNode,
  type ProbeWaitCheckResult,
} from '../src'

describe('probe-protocol 与 page.* 共享契约（0058 / 0016 §2.2）', () => {
  it('PAGE_READ_MAX_CHARS 为 128 KiB（131_072），与 snapshot 上限同源导出', () => {
    expect(PAGE_READ_MAX_CHARS).toBe(131_072)
    expect(PAGE_SNAPSHOT_MAX_NODES).toBe(2_000)
    expect(PAGE_SNAPSHOT_MAX_CHARS).toBe(262_144)
  })

  it('ProbeRequest / ProbeResolveResult / ProbeReadResult / ProbeResponse 形状完整', () => {
    const snapshotReq: ProbeRequest = {
      requestId: 'req_1',
      kind: 'snapshot',
      options: { maxNodes: 500, maxChars: 65_536, mode: 'interactive' },
    }
    const resolveReq: ProbeRequest = {
      requestId: 'req_2',
      kind: 'resolve',
      ref: 'g1:e3',
      focus: false,
      focusMode: 'select-all',
      allowHeal: true,
    }
    const readReq: ProbeRequest = {
      requestId: 'req_3',
      kind: 'read',
      options: { mode: 'outline', maxChars: PAGE_READ_MAX_CHARS },
    }
    const node: ProbeSnapshotNode = {
      ref: 'g1:e3',
      tag: 'button',
      role: 'button',
      name: '提交',
      sensitivity: 'none',
      nth: 1,
    }
    const resolveRes: ProbeResolveResult = {
      found: true,
      rect: { x: 10, y: 20, width: 80, height: 32 },
      occluded: true,
      occludedBy: { tag: 'div', role: 'dialog', name: '确认框' },
      viaLabel: false,
      healed: true,
    }
    const readRes: ProbeReadResult = {
      docGen: 'g1',
      url: 'https://example.com/article',
      origin: 'https://example.com',
      title: '示例文章',
      mode: 'outline',
      content: '# 标题\n正文',
      headings: [{ level: 1, text: '标题' }],
      truncated: false,
      omittedChars: 0,
    }
    const response: ProbeResponse = { requestId: 'req_3', ok: true, result: readRes }

    expect(snapshotReq.kind).toBe('snapshot')
    expect(resolveReq.focusMode).toBe('select-all')
    expect(readReq.options?.mode).toBe('outline')
    expect(node.nth).toBe(1)
    expect(resolveRes.occludedBy?.role).toBe('dialog')
    expect(resolveRes.healed).toBe(true)
    expect(response.ok && 'content' in response.result ? response.result.omittedChars : -1).toBe(0)
  })

  it('CommandMap 覆盖 page.snapshot.mode、page.act(hover/clickCount) 与 page.read', () => {
    const snapIn: CommandInput<'page.snapshot'> = { tabId: 'tab_1', mode: 'full' }
    const hoverIn: CommandInput<'page.act'> = { tabId: 'tab_1', kind: 'hover', ref: 'g1:e1' }
    const dblClickIn: CommandInput<'page.act'> = { tabId: 'tab_1', kind: 'click', ref: 'g1:e2', clickCount: 2 }
    const readIn: CommandInput<'page.read'> = { tabId: 'tab_1', mode: 'text', maxChars: 4096 }
    const readOut: CommandOutput<'page.read'> = {
      untrusted: true,
      origin: 'https://example.com',
      url: 'https://example.com/doc',
      title: 'Doc',
      mode: 'text',
      content: 'hello',
      truncated: false,
      omittedChars: 0,
    }

    expect(snapIn.mode).toBe('full')
    expect(hoverIn.kind).toBe('hover')
    expect(dblClickIn.clickCount).toBe(2)
    expect(readIn.mode).toBe('text')
    expect(readOut.untrusted).toBe(true)
  })

  it('多帧常量、parseFrameRef / formatFrameRef 与多帧契约类型完备（0059 / 0017 §2.1）', () => {
    expect(MAX_PROBE_FRAMES).toBe(16)
    expect(MAX_PROBE_FRAME_DEPTH).toBe(4)
    expect(SUBFRAME_PROBE_TIMEOUT_MS).toBe(1_500)

    expect(formatFrameRef(7, 'g1a2:e3')).toBe('f7:g1a2:e3')
    expect(parseFrameRef('f7:g1a2:e3')).toEqual({ frameTreeNodeId: 7, innerRef: 'g1a2:e3' })
    expect(parseFrameRef('f42:e9')).toEqual({ frameTreeNodeId: 42, innerRef: 'e9' })
    expect(parseFrameRef('g1a2:e3')).toEqual({ frameTreeNodeId: null, innerRef: 'g1a2:e3' })
    expect(parseFrameRef('e3')).toEqual({ frameTreeNodeId: null, innerRef: 'e3' })
    // 非法帧号（0 / 负数 / 空串 / 缺内层引用）一律回退主帧解析（最终 STALE_REF）
    expect(parseFrameRef('f0:g1:e1')).toEqual({ frameTreeNodeId: null, innerRef: 'f0:g1:e1' })
    expect(parseFrameRef('f-3:g1:e1')).toEqual({ frameTreeNodeId: null, innerRef: 'f-3:g1:e1' })
    expect(parseFrameRef('f7:')).toEqual({ frameTreeNodeId: null, innerRef: 'f7:' })
    expect(parseFrameRef('')).toEqual({ frameTreeNodeId: null, innerRef: '' })

    const metaReq: ProbeRequest = { requestId: 'r1', kind: 'frame-meta' }
    const locateReq: ProbeRequest = {
      requestId: 'r2',
      kind: 'frame-locate',
      childIndex: 1,
      frameName: 'sub',
      frameUrl: 'https://other.example/panel',
      scrollIntoView: true,
      testPoint: { x: 20, y: 12 },
    }
    const focusReq: ProbeRequest = { requestId: 'r3', kind: 'focus-ref', ref: 'g2:e1', focusMode: 'focus' }
    const metaRes: ProbeFrameMetaResult = {
      docGen: 'g2',
      childIndex: 1,
      origin: 'https://other.example',
      url: 'https://other.example/panel',
      title: 'Sub',
    }
    const locateRes: ProbeFrameLocateResult = {
      found: true,
      contentRect: { x: 100, y: 80, width: 400, height: 300 },
      scaleX: 1,
      scaleY: 1,
      zeroSize: false,
      occluded: false,
    }
    const focusRes: ProbeFocusResult = { focused: true }
    const frameInfo: ProbeFrameInfo = {
      frameId: 'f7',
      parentFrameId: 'main',
      origin: 'https://other.example',
      url: 'https://other.example/panel',
      title: 'Sub',
    }
    const snapOut: CommandOutput<'page.snapshot'> = {
      untrusted: true,
      origin: 'https://main.example',
      url: 'https://main.example/',
      docGen: 'g1',
      title: 'Main',
      nodes: [{ ref: 'f7:g2:e1', frameId: 'f7', tag: 'button', role: 'button', name: '确认', sensitivity: 'none' }],
      frames: [frameInfo],
      truncated: false,
      omitted: { nodes: 0, chars: 0 },
    }

    expect(metaReq.kind).toBe('frame-meta')
    expect(locateReq.kind).toBe('frame-locate')
    expect(focusReq.focusMode).toBe('focus')
    expect(metaRes.childIndex).toBe(1)
    expect(locateRes.contentRect?.width).toBe(400)
    expect(focusRes.focused).toBe(true)
    expect(snapOut.frames?.[0]?.frameId).toBe('f7')
  })

  it('page.wait 契约支持 7 项动态 SPA 条件与 ProbeWaitCheckResult 分项标志（0060 / 0018 §2.1）', () => {
    const waitIn: CommandInput<'page.wait'> = {
      tabId: 'tab_1',
      until: {
        text: '加载完成',
        textGone: '加载中',
        selector: '.ready',
        selectorGone: '.spinner',
        refGone: 'f7:g2:e1',
        url: '*/orders/*',
        load: 'networkidle',
      },
      timeoutMs: 3_000,
    }
    const waitReq: ProbeRequest = {
      requestId: 'r_wait',
      kind: 'wait-check',
      text: '加载完成',
      textGone: '加载中',
      selector: '.ready',
      selectorGone: '.spinner',
      refGone: 'g2:e1',
    }
    const waitRes: ProbeWaitCheckResult = {
      matched: true,
      textFound: true,
      textGoneOk: true,
      selectorFound: true,
      selectorGoneOk: true,
      refGoneOk: true,
    }
    expect(waitIn.until.load).toBe('networkidle')
    expect(waitIn.until.refGone).toBe('f7:g2:e1')
    expect(waitReq.kind).toBe('wait-check')
    expect(waitRes.textGoneOk).toBe(true)
    expect(waitRes.refGoneOk).toBe(true)
  })
})
