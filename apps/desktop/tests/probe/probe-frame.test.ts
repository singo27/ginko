/**
 * 多帧 / iframe 探针定位与延迟聚焦单测（决策 0059 / 规格 0017 §2.2）。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createProbeEngine } from '../../src/probe/probe-engine'
import { getSelfChildIndex } from '../../src/probe/probe-frame'
import { createFakeDom } from './dom-harness'

describe('probe-frame 多帧定位与延迟聚焦（0059 / 0017 §2.2）', () => {
  it('getSelfChildIndex：顶层帧返回 null；跨源子帧通过 window.parent[i] === window 精确求得 childIndex', () => {
    const topWin = {} as unknown as Window
    ;(topWin as unknown as { parent: unknown }).parent = topWin
    expect(getSelfChildIndex(topWin)).toBeNull()

    const child0 = {} as unknown as Window
    const child1 = {} as unknown as Window
    const parentProxy = { 0: child0, 1: child1, length: 2 }
    ;(child0 as unknown as { parent: unknown }).parent = parentProxy
    ;(child1 as unknown as { parent: unknown }).parent = parentProxy

    expect(getSelfChildIndex(child0)).toBe(0)
    expect(getSelfChildIndex(child1)).toBe(1)

    // 模拟 COOP / sandbox 抛 SecurityError 时的安全降级
    const throwingWin = {
      get parent(): unknown {
        throw new Error('SecurityError')
      },
    } as unknown as Window
    expect(getSelfChildIndex(throwingWin)).toBeNull()
  })

  it('同 src 双跨源 iframe 通过 childIndex 精确区分，并正确扣除 border/padding 与计算 CSS 缩放', () => {
    const dom = createFakeDom({ href: 'https://shop.example/dashboard', origin: 'https://shop.example' })
    const childWin0 = { id: 'cw0' }
    const childWin1 = { id: 'cw1' }
    dom.window.frames = { 0: childWin0, 1: childWin1, length: 2 }
    dom.window.innerWidth = 1280
    dom.window.innerHeight = 800

    const iframe0 = dom.document.el('iframe', {
      attrs: { src: 'https://widget.other/card' },
      rect: { x: 20, y: 30, width: 200, height: 100 },
    })
    iframe0.contentWindow = childWin0

    const iframe1 = dom.document.el('iframe', {
      attrs: { src: 'https://widget.other/card' },
      // 布局宽 = clientWidth(220) + border(4) = 224，scale(2) 后视觉宽 = 448；
      // 布局高 = clientHeight(116) + border(8) = 124，scale(2) 后视觉高 = 248。
      rect: { x: 300, y: 120, width: 448, height: 248 },
      style: {
        borderLeftWidth: '2px',
        borderTopWidth: '4px',
        borderRightWidth: '2px',
        borderBottomWidth: '4px',
        paddingLeft: '10px',
        paddingTop: '8px',
        paddingRight: '10px',
        paddingBottom: '8px',
      },
    })
    iframe1.contentWindow = childWin1
    // 布局内宽 = 220 - 20 = 200，视觉内容宽 = 200 * 2 = 400 -> scaleX = 2，contentX = 300 + (2 + 10) * 2 = 324
    // 布局内高 = 116 - 16 = 100，视觉内容高 = 100 * 2 = 200 -> scaleY = 2，contentY = 120 + (4 + 8) * 2 = 144
    iframe1.clientWidth = 220
    iframe1.clientHeight = 116
    dom.document.body.appendChild(iframe0)
    dom.document.body.appendChild(iframe1)

    const engine = createProbeEngine({
      document: dom.document as unknown as Document,
      window: dom.window as unknown as Window,
      docGen: 'gmain',
    })

    const located = engine.locateFrame({
      childIndex: 1,
      frameUrl: 'https://widget.other/card',
      scrollIntoView: true,
      testPoint: { x: 50, y: 25 },
    })
    expect(located.found).toBe(true)
    expect(iframe1.scrolledIntoView).toBe(true)
    expect(iframe0.scrolledIntoView).toBe(false)
    expect(located.zeroSize).toBe(false)
    expect(located.occluded).toBe(false)
    expect(located.contentRect).toEqual({ x: 324, y: 144, width: 400, height: 200 })
    expect(located.scaleX).toBe(2)
    expect(located.scaleY).toBe(2)
  })

  it('穿透开放 Shadow DOM 定位子 iframe，并抓出父级弹窗遮挡与 S1/I20 敏感后代脱敏', () => {
    const dom = createFakeDom({ href: 'https://shop.example/orders', origin: 'https://shop.example' })
    const childWin = { id: 'shadow-cw' }
    dom.window.frames = { 0: childWin, length: 1 }
    dom.window.innerWidth = 1280
    dom.window.innerHeight = 800

    const host = dom.document.el('div', { rect: { x: 0, y: 0, width: 600, height: 400 } })
    const shadow = host.attachShadow({ mode: 'open' })
    const iframe = dom.document.el('iframe', {
      attrs: { name: 'embedded-pay', src: 'https://pay.other/form' },
      rect: { x: 40, y: 50, width: 300, height: 200 },
    })
    iframe.contentWindow = childWin
    shadow.appendChild(iframe)
    dom.document.body.appendChild(host)

    // 父级弹窗盖住 iframe，且弹窗内部含敏感 OTP 文本
    const modal = dom.document.el('div', {
      attrs: { role: 'dialog' },
      rect: { x: 0, y: 0, width: 800, height: 600 },
    })
    const otpSpan = dom.document.el('span', {
      attrs: { id: 'otp-code' },
      text: 'CANARY_OTP_88421',
    })
    modal.appendChild(otpSpan)
    dom.document.body.appendChild(modal)

    const engine = createProbeEngine({
      document: dom.document as unknown as Document,
      window: dom.window as unknown as Window,
      docGen: 'gmain',
    })

    const located = engine.locateFrame({
      childIndex: 0,
      testPoint: { x: 20, y: 20 },
    })
    expect(located.found).toBe(true)
    expect(located.occluded).toBe(true)
    expect(located.occludedBy?.role).toBe('dialog')
    expect(located.occludedBy?.name).not.toContain('CANARY_OTP_88421')
    expect(located.occludedBy?.name).toContain('[REDACTED]')
  })

  it('子帧点落出 iframe 裁剪区判 zeroSize: true；childIndex 缺失时可按唯一 name/url 兜底，重名歧义拒收', () => {
    const dom = createFakeDom({ href: 'https://shop.example/', origin: 'https://shop.example' })
    dom.window.innerWidth = 1280
    dom.window.innerHeight = 800

    const iframeA = dom.document.el('iframe', {
      attrs: { name: 'unique-panel', src: '/panel-a' },
      rect: { x: 10, y: 10, width: 100, height: 80 },
    })
    const dup1 = dom.document.el('iframe', {
      attrs: { src: 'https://other.example/dup' },
      rect: { x: 120, y: 10, width: 100, height: 80 },
    })
    const dup2 = dom.document.el('iframe', {
      attrs: { src: 'https://other.example/dup' },
      rect: { x: 240, y: 10, width: 100, height: 80 },
    })
    dom.document.body.appendChild(iframeA)
    dom.document.body.appendChild(dup1)
    dom.document.body.appendChild(dup2)

    const engine = createProbeEngine({
      document: dom.document as unknown as Document,
      window: dom.window as unknown as Window,
      docGen: 'gmain',
    })

    // 唯一 name 兜底命中，但测试点 x=150 超出 iframeA 宽 100 -> 裁剪不可见
    const clipped = engine.locateFrame({
      childIndex: null,
      frameName: 'unique-panel',
      testPoint: { x: 150, y: 20 },
    })
    expect(clipped.found).toBe(true)
    expect(clipped.zeroSize).toBe(true)

    // 两个同 URL 且无 childIndex / name -> 歧义拒收
    const ambiguous = engine.locateFrame({
      childIndex: null,
      frameUrl: 'https://other.example/dup',
    })
    expect(ambiguous.found).toBe(false)
  })

  it('focus-ref 校验文档代次且正确区分 focus（末尾落光标）与 select-all', () => {
    const dom = createFakeDom()
    const input = dom.document.el('input', {
      attrs: { type: 'text', placeholder: '备注' },
      rect: { x: 10, y: 10, width: 160, height: 32 },
    })
    input.value = 'abc'
    dom.document.body.appendChild(input)

    const engine = createProbeEngine({
      document: dom.document as unknown as Document,
      window: dom.window as unknown as Window,
      docGen: 'gsub1',
    })
    const snap = engine.collectSnapshot({ mode: 'interactive' })
    const ref = snap.nodes[0]!.ref

    // 错误代次拒收
    const wrongDoc = engine.handleRequest({
      requestId: 'f1',
      kind: 'focus-ref',
      ref: 'gold:e1',
      focusMode: 'focus',
    })
    expect(wrongDoc.ok && 'focused' in wrongDoc.result ? wrongDoc.result.focused : null).toBe(false)
    expect(input.focused).toBe(false)

    // focusMode: 'focus' 落光标至末尾且不触发全选
    const focused = engine.handleRequest({
      requestId: 'f2',
      kind: 'focus-ref',
      ref,
      focusMode: 'focus',
    })
    expect(focused.ok && 'focused' in focused.result ? focused.result.focused : null).toBe(true)
    expect(input.focused).toBe(true)
    expect(input.selected).toBe(false)
    expect(input.selectionStart).toBe(3)
    expect(input.selectionEnd).toBe(3)

    // focusMode: 'select-all' 全选
    const selected = engine.handleRequest({
      requestId: 'f3',
      kind: 'focus-ref',
      ref,
      focusMode: 'select-all',
    })
    expect(selected.ok && 'focused' in selected.result ? selected.result.focused : null).toBe(true)
    expect(input.selected).toBe(true)
  })

  it('S5 / I22 静态约束：probe-frame.ts 零 exposeInMainWorld、零 postMessage、零 eval', () => {
    const src = readFileSync(resolve(import.meta.dirname, '../../src/probe/probe-frame.ts'), 'utf8')
    expect(src).not.toMatch(/exposeInMainWorld\s*\(/)
    expect(src).not.toMatch(/\.postMessage\s*\(/)
    expect(src).not.toMatch(/\beval\s*\(/)
    expect(src).not.toMatch(/new\s+Function\s*\(/)
  })
})
