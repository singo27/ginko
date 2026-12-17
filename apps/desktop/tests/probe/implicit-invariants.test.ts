/**
 * Section 3 探针隐式不变量回归测试：
 * BR-PRB2 (DOM-clobbering 免疫)、BR-PRB3 (CSSOM 变更增量缓存一致性)、BR-PRB4 (CSS 2D 变换多帧坐标与 I20 保守遮罩)。
 */
import { describe, expect, it, vi } from 'vitest'
import { createFakeDom, FakeElement } from './dom-harness'
import { createProbeEngine } from '../../src/probe/probe-engine'
import { roleOf, sensitivityOf } from '../../src/probe/probe-dom'
import { isNonAxisAlignedTransform, locateChildFrame } from '../../src/probe/probe-frame'
import { transformRectThroughFrame } from '../../src/adapters/electron/probe-frame-coord'

function makeEl(
  doc: ReturnType<typeof createFakeDom>['document'],
  tag: string,
  opts?: {
    attrs?: Record<string, string>
    rect?: { x: number; y: number; width: number; height: number }
    text?: string
  },
): FakeElement {
  return new FakeElement(doc, tag, opts)
}

describe('Section 3 探针隐式不变量回归（BR-PRB2 / BR-PRB3 / BR-PRB4）', () => {
  it('BR-PRB2：DOM Clobbering（getAttribute / hasAttribute / isConnected / addEventListener / documentElement / getRootNode）全面免疫', () => {
    const { document, window } = createFakeDom({
      href: 'https://clobber.test/form',
      origin: 'https://clobber.test',
      title: 'Clobber',
    })
    const form = makeEl(document, 'form', {
      attrs: { id: 'payment-form', role: 'button', 'aria-label': '支付密码表单' },
      rect: { x: 10, y: 10, width: 200, height: 80 },
    })
    const inputGetAttr = makeEl(document, 'input', {
      attrs: { name: 'getAttribute', type: 'password' },
      rect: { x: 20, y: 20, width: 120, height: 24 },
    })
    const inputHasAttr = makeEl(document, 'input', {
      attrs: { name: 'hasAttribute', type: 'text' },
      rect: { x: 20, y: 50, width: 120, height: 24 },
    })
    const inputIsConn = makeEl(document, 'input', {
      attrs: { name: 'isConnected', type: 'text' },
      rect: { x: 20, y: 80, width: 120, height: 24 },
    })
    const inputGetRoot = makeEl(document, 'input', {
      attrs: { name: 'getRootNode', type: 'text' },
      rect: { x: 20, y: 110, width: 120, height: 24 },
    })
    form.appendChild(inputGetAttr)
    form.appendChild(inputHasAttr)
    form.appendChild(inputIsConn)
    form.appendChild(inputGetRoot)
    document.body.appendChild(form)

    // 模拟 HTMLFormElement [LegacyOverrideBuiltIns] 命名属性覆盖实例属性
    Object.defineProperties(form, {
      getAttribute: { value: inputGetAttr, configurable: true },
      hasAttribute: { value: inputHasAttr, configurable: true },
      isConnected: { value: inputIsConn, configurable: true },
      getRootNode: { value: inputGetRoot, configurable: true },
    })

    // 模拟 HTMLDocument 命名属性覆盖 document.addEventListener / removeEventListener / documentElement
    const clobberForm = makeEl(document, 'form', { attrs: { name: 'documentElement' } })
    Object.defineProperties(document, {
      addEventListener: { value: clobberForm, configurable: true },
      removeEventListener: { value: clobberForm, configurable: true },
      documentElement: { value: clobberForm, configurable: true },
    })

    // 1) sensitivityOf / roleOf 不抛 TypeError 且正确识别敏感
    expect(() => sensitivityOf(form as unknown as Element)).not.toThrow()
    expect(sensitivityOf(form as unknown as Element)).toBe('password')
    expect(roleOf(form as unknown as Element)).toBe('button')

    // 2) MutationObserver 挂载到真实根节点而非被覆盖的 <form name="documentElement">
    let observedTarget: unknown = null
    class SpyMutationObserver {
      observe(target: unknown): void {
        observedTarget = target
      }
      disconnect(): void {}
      takeRecords(): unknown[] {
        return []
      }
    }
    ;(window as unknown as { MutationObserver: unknown }).MutationObserver = SpyMutationObserver

    const engine = createProbeEngine({
      document: document as unknown as Document,
      window: window as unknown as Window,
      docGen: 'gclob',
    })

    // 3) setControlledMode 通过原型安全 addEventListener/removeEventListener 正常阻断拖放不崩
    expect(() => engine.setControlledMode(true)).not.toThrow()
    expect(() => engine.setControlledMode(false)).not.toThrow()

    // 4) collectSnapshot 正常走完且不因 clobbered getRootNode / getAttribute / hasAttribute 崩溃
    const snap = engine.collectSnapshot({ mode: 'full' })
    expect(snap.nodes.length).toBeGreaterThan(0)
    expect(observedTarget).not.toBe(clobberForm)

    // 5) sensitiveRects 在移除前正常输出而不崩溃
    const rectsBeforeRemove = engine.collectLiveSensitiveRects()
    expect(rectsBeforeRemove.rects.length).toBeGreaterThan(0)

    // 6) read() 同样免疫 clobbered getAttribute
    const readRes = engine.read({ mode: 'text' })
    expect(readRes.docGen).toBe('gclob')

    // 7) 脱离 DOM 后即使 form.isConnected 被 <input name="isConnected"> 覆盖为真值对象，refStore 仍判 disconnected
    const formNode = snap.nodes.find((n) => n.tag === 'form')
    expect(formNode).toBeDefined()
    form.remove()
    const resolved = engine.refStore.resolveRef(formNode!.ref)
    expect(resolved.status).toBe('disconnected')
    expect(engine.collectLiveSensitiveRects().rects).toHaveLength(0)
  })

  it('BR-PRB3：CSSOM insertRule / deleteRule / sheet.disabled 变化零 DOM 突变时仍使 collectSnapshot 增量缓存失效', () => {
    const { document, window } = createFakeDom({
      href: 'https://cssom.test',
      origin: 'https://cssom.test',
      title: 'CSSOM',
    })
    const btn = makeEl(document, 'button', {
      text: '提交',
      rect: { x: 10, y: 10, width: 80, height: 30 },
    })
    document.body.appendChild(btn)

    class IdleMutationObserver {
      observe(): void {}
      disconnect(): void {}
      takeRecords(): unknown[] {
        return []
      }
    }
    ;(window as unknown as { MutationObserver: unknown }).MutationObserver = IdleMutationObserver

    const rules: Array<{ cssText: string }> = []
    const fakeSheet = {
      disabled: false,
      cssRules: rules,
    }
    ;(document as unknown as { styleSheets: unknown[] }).styleSheets = [fakeSheet]

    const engine = createProbeEngine({
      document: document as unknown as Document,
      window: window as unknown as Window,
      docGen: 'gcss',
    })

    const first = engine.collectSnapshot()
    expect(first.nodes).toHaveLength(1)
    expect(first.snapshotEpoch).toBe(1)

    // 无任何变更时命中增量缓存（unchanged: true）
    const hit = engine.collectSnapshot({ sinceDocGen: 'gcss', sinceEpoch: first.snapshotEpoch })
    expect(hit.unchanged).toBe(true)

    // 1) CSSOM insertRule 隐藏按钮（不触发 MutationObserver）→ 必须失效并重扫
    rules.push({ cssText: 'button { display: none; }' })
    btn.style.display = 'none'
    const afterInsert = engine.collectSnapshot({ sinceDocGen: 'gcss', sinceEpoch: first.snapshotEpoch })
    expect(afterInsert.unchanged).toBeUndefined()
    expect(afterInsert.nodes).toHaveLength(0)

    // 2) sheet.disabled = true 恢复按钮可见 → 必须再次失效并重扫
    fakeSheet.disabled = true
    btn.style.display = 'block'
    const afterDisable = engine.collectSnapshot({ sinceDocGen: 'gcss', sinceEpoch: afterInsert.snapshotEpoch })
    expect(afterDisable.unchanged).toBeUndefined()
    expect(afterDisable.nodes).toHaveLength(1)

    // 3) CSSOM deleteRule → 必须失效并重扫
    rules.pop()
    const afterDelete = engine.collectSnapshot({ sinceDocGen: 'gcss', sinceEpoch: afterDisable.snapshotEpoch })
    expect(afterDelete.unchanged).toBeUndefined()
    expect(afterDelete.snapshotEpoch).toBeGreaterThan(afterDisable.snapshotEpoch!)
  })

  it('BR-PRB4：rotate / skew / scaleX(-1) 非轴对齐 CSS 变换下，sensitiveRects 保守扩展至整框包围盒且 testPoint 拒绝错位点击', () => {
    expect(isNonAxisAlignedTransform('none')).toBe(false)
    expect(isNonAxisAlignedTransform('matrix(2, 0, 0, 2, 10, 20)')).toBe(false)
    expect(isNonAxisAlignedTransform('matrix(0.707, 0.707, -0.707, 0.707, 0, 0)')).toBe(true)
    expect(isNonAxisAlignedTransform('matrix(-1, 0, 0, 1, 0, 0)')).toBe(true)
    expect(isNonAxisAlignedTransform('matrix(1, 0.3, 0, 1, 0, 0)')).toBe(true)
    expect(isNonAxisAlignedTransform('rotate(45deg)')).toBe(true)
    expect(isNonAxisAlignedTransform('scaleX(-1)')).toBe(true)

    const { document, window } = createFakeDom({
      href: 'https://parent.test',
      origin: 'https://parent.test',
    })
    const iframe = makeEl(document, 'iframe', {
      attrs: { name: 'rotated-pay', src: 'https://pay.test/card' },
      rect: { x: 100, y: 120, width: 280, height: 280 },
    })
    document.body.appendChild(iframe)

    // 注入非轴对齐旋转变换（45deg）
    const origGetComputedStyle = window.getComputedStyle.bind(window)
    ;(window as unknown as { getComputedStyle: (el: unknown) => Record<string, string> }).getComputedStyle = vi.fn(
      (el: unknown) => {
        const base = origGetComputedStyle(el as never)
        if (el === iframe) {
          return { ...base, transform: 'matrix(0.707107, 0.707107, -0.707107, 0.707107, 0, 0)' }
        }
        return { ...base, transform: 'none' }
      },
    )

    // 1) sensitiveRects 定位（无 testPoint）：返回完整视觉包围盒并标记 scaleX=0, scaleY=0
    const locatedForMask = locateChildFrame(document as unknown as Document, window as unknown as Window, {
      childIndex: null,
      frameName: 'rotated-pay',
    })
    expect(locatedForMask).toEqual({
      found: true,
      contentRect: { x: 100, y: 120, width: 280, height: 280 },
      scaleX: 0,
      scaleY: 0,
      zeroSize: false,
      occluded: false,
    })

    // transformRectThroughFrame 见到非轴对齐（scaleX=0 / scaleX=-1）时保守扩展至整个 iframe 视觉包围盒，守 I20 永不漏遮
    const maskedRect = transformRectThroughFrame(
      { x: 20, y: 30, width: 100, height: 24 },
      { contentRect: locatedForMask.contentRect!, scaleX: locatedForMask.scaleX!, scaleY: locatedForMask.scaleY! },
    )
    expect(maskedRect).toEqual({ x: 100, y: 120, width: 280, height: 280 })
    expect(
      transformRectThroughFrame(
        { x: 20, y: 30, width: 100, height: 24 },
        { contentRect: { x: 100, y: 120, width: 280, height: 280 }, scaleX: -1, scaleY: 1 },
      ),
    ).toEqual({ x: 100, y: 120, width: 280, height: 280 })

    // 2) resolve 点击定位（带 testPoint）：fail-closed 判 occluded: true，阻止错位 CDP 点击
    const locatedForClick = locateChildFrame(document as unknown as Document, window as unknown as Window, {
      childIndex: null,
      frameName: 'rotated-pay',
      testPoint: { x: 50, y: 50 },
    })
    expect(locatedForClick.found).toBe(true)
    expect(locatedForClick.occluded).toBe(true)
  })
})
