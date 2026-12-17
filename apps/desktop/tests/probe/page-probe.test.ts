/**
 * 隔离世界页面探针引擎全覆盖单测（规格 0016 §2.1）：
 * - 同文档稳定引用 + `<docGen>:eN` 代次前缀 + 跨文档拒收 + 裸 `eN` 兼容 + `(role, name, nth)` 元数据；
 * - 可见性过滤（`display:none` / `visibility:hidden` / `inert` / `aria-hidden` / 零尺寸）与 `<input type="file">` / 敏感隐藏域例外；
 * - 开放 Shadow DOM 递归遍历、跨 ShadowRoot `elementFromPoint` 穿透与组合树上溯；
 * - `cursor:pointer` 补扫（继承去重、包裹交互节点排除、跳过 script/style/SVG 叶子性能守卫）；
 * - 重复交互包装层去重；
 * - `maxNodes` / `maxChars` 截断准确统计 `omitted.nodes` 与 `omitted.chars` 且未发出节点不进 `refMap`；
 * - 原生 `checkbox`/`radio` `<label>` 兜底与遮挡拦截；
 * - S5 / I22 安全不变量（零 `exposeInMainWorld` / 零 eval / 敏感值恒 `[REDACTED]`）。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createProbeEngine } from '../../src/probe/probe-engine'
import { createFakeDom, type FakeDocument, type FakeWindow } from './dom-harness'

function buildEngine(doc: FakeDocument, win: FakeWindow, docGen = 'gdoc0001') {
  return createProbeEngine({
    document: doc as unknown as Document,
    window: win as unknown as Window,
    location: win.location,
    docGen,
  })
}

describe('ProbeEngine: 同文档稳定引用与代次校验', () => {
  it('页面头部插入新节点后，原有按钮保持完全相同的 <docGen>:eN 引用且记录 (role, name, nth)', () => {
    const { document, window } = createFakeDom()
    const btn1 = document.el('button', { text: '删除' })
    const btn2 = document.el('button', { text: '删除' })
    document.body.appendChild(btn1)
    document.body.appendChild(btn2)

    const engine = buildEngine(document, window, 'gtest0001')
    const snap1 = engine.collectSnapshot(undefined)

    expect(snap1.docGen).toBe('gtest0001')
    expect(snap1.nodes.map((n) => n.ref)).toEqual(['gtest0001:e1', 'gtest0001:e2'])
    expect(engine.refStore.getMeta('e1')).toEqual({ role: 'button', name: '删除', nth: 0 })
    expect(engine.refStore.getMeta('e2')).toEqual({ role: 'button', name: '删除', nth: 1 })

    // 在文档头部动态插入新按钮后再次快照
    const prepended = document.el('button', { text: '删除' })
    document.body.prependChild(prepended)
    const snap2 = engine.collectSnapshot(undefined)

    // 原有 btn1 / btn2 严格复用 e1 / e2；新插入按钮拿到递增的 e3，且 nth 按新快照文档序刷新
    expect(snap2.nodes.map((n) => n.ref)).toEqual(['gtest0001:e3', 'gtest0001:e1', 'gtest0001:e2'])
    expect(engine.refStore.getMeta('e3')).toEqual({ role: 'button', name: '删除', nth: 0 })
    expect(engine.refStore.getMeta('e1')).toEqual({ role: 'button', name: '删除', nth: 1 })
    expect(engine.refStore.getMeta('e2')).toEqual({ role: 'button', name: '删除', nth: 2 })
  })

  it('resolve / verify-value / select-option 强校验 docGen 前缀，同时兼容同文档裸 eN', () => {
    const { document, window } = createFakeDom()
    const input = document.el('input', { attrs: { type: 'text', placeholder: '用户名' }, value: 'alice' })
    const select = document.el('select', { attrs: { 'aria-label': '城市' }, value: 'bj' })
    select.options.push({ value: 'bj', textContent: '北京' }, { value: 'sh', textContent: '上海' })
    document.body.appendChild(input)
    document.body.appendChild(select)

    const engine = buildEngine(document, window, 'gcur1234')
    const snap = engine.collectSnapshot(undefined)
    const inputRef = snap.nodes.find((n) => n.tag === 'input')!.ref
    const selectRef = snap.nodes.find((n) => n.tag === 'select')!.ref

    expect(inputRef).toBe('gcur1234:e1')
    expect(selectRef).toBe('gcur1234:e2')

    // 跨文档代次失配：立即返回 found: false，绝不命中同文档 e1 / e2
    expect(engine.resolve('gold9999:e1')).toEqual({ found: false })
    expect(engine.verifyValue('gold9999:e1', 'alice')).toEqual({ found: false, matched: false })
    expect(engine.selectOption('gold9999:e2', '上海')).toEqual({ found: false, matched: false })
    expect(select.value).toBe('bj')

    // 当前文档带前缀命中
    expect(engine.resolve(inputRef).found).toBe(true)
    expect(engine.verifyValue(inputRef, 'alice')).toEqual({ found: true, matched: true })
    expect(engine.selectOption(selectRef, '上海')).toEqual({ found: true, matched: true })
    expect(select.value).toBe('sh')
    expect(select.dispatchedEvents).toEqual(['input', 'change'])

    // 同文档裸 eN 向后兼容
    expect(engine.resolve('e1').found).toBe(true)
    expect(engine.verifyValue('e1', 'alice')).toEqual({ found: true, matched: true })
    expect(engine.selectOption('e2', 'bj')).toEqual({ found: true, matched: true })
    expect(select.value).toBe('bj')
  })
})

describe('ProbeEngine: 可见性过滤、敏感隐藏域与 <input type="file"> 例外', () => {
  it('排除 display:none / visibility:hidden / inert / aria-hidden / 零尺寸，保留 file 输入与敏感隐藏域遮罩', () => {
    const { document, window } = createFakeDom()

    // 1. 可见按钮
    const visibleBtn = document.el('button', { text: '可见按钮' })
    document.body.appendChild(visibleBtn)

    // 2. display:none 容器及其内部按钮
    const hiddenBox = document.el('div', { style: { display: 'none' } })
    hiddenBox.appendChild(document.el('button', { text: '隐藏按钮' }))
    document.body.appendChild(hiddenBox)

    // 3. visibility:hidden 容器 + 内部 visibility:visible 子按钮
    const visHiddenBox = document.el('div', { style: { visibility: 'hidden' } })
    visHiddenBox.appendChild(document.el('button', { text: '不可见子按钮' }))
    visHiddenBox.appendChild(document.el('button', { text: '显式可见子按钮', style: { visibility: 'visible' } }))
    document.body.appendChild(visHiddenBox)

    // 4. inert 与 aria-hidden="true" 容器
    const inertBox = document.el('div', { inert: true })
    inertBox.appendChild(document.el('button', { text: '惰性按钮' }))
    document.body.appendChild(inertBox)

    const ariaHiddenBox = document.el('div', { attrs: { 'aria-hidden': 'true' } })
    ariaHiddenBox.appendChild(document.el('button', { text: '读屏隐藏按钮' }))
    document.body.appendChild(ariaHiddenBox)

    // 5. 零尺寸按钮（排除） vs 零尺寸包裹层内有尺寸的按钮（保留）
    document.body.appendChild(document.el('button', { text: '零尺寸按钮', rect: { x: 0, y: 0, width: 0, height: 0 } }))
    const zeroWrap = document.el('div', { rect: { x: 0, y: 0, width: 0, height: 0 } })
    zeroWrap.appendChild(document.el('button', { text: '溢出定位按钮', rect: { x: 20, y: 20, width: 80, height: 30 } }))
    document.body.appendChild(zeroWrap)

    // 6. 隐藏的 <input type="file"> 必须保留（包括 display:none / aria-hidden="true" / 零尺寸）
    const hiddenFile = document.el('input', {
      attrs: { type: 'file', 'aria-label': '上传附件', 'aria-hidden': 'true' },
      style: { display: 'none' },
      rect: { x: 0, y: 0, width: 0, height: 0 },
    })
    document.body.appendChild(hiddenFile)

    const nestedHiddenFileWrap = document.el('div', { style: { display: 'none' } })
    nestedHiddenFileWrap.appendChild(
      document.el('input', {
        attrs: { type: 'file', 'aria-label': '容器内隐藏上传' },
        rect: { x: 0, y: 0, width: 0, height: 0 },
      }),
    )
    document.body.appendChild(nestedHiddenFileWrap)

    // 7. 敏感隐藏域与密码框：hidden 不挤占交互快照但进 liveSensitiveRects；password 进快照且值脱敏
    const csrfHidden = document.el('input', {
      attrs: { type: 'hidden', name: 'csrf_token' },
      value: 'CANARY_CSRF_999',
      style: { display: 'none' },
      rect: { x: 0, y: 0, width: 0, height: 0 },
    })
    const passwordInput = document.el('input', {
      attrs: { type: 'password', placeholder: '登录密码' },
      value: 'CANARY_PASS_777',
      rect: { x: 10, y: 60, width: 180, height: 32 },
    })
    document.body.appendChild(csrfHidden)
    document.body.appendChild(passwordInput)

    const engine = buildEngine(document, window)
    const snap = engine.collectSnapshot(undefined)
    const names = snap.nodes.map((n) => n.name)

    expect(names).toEqual(['可见按钮', '显式可见子按钮', '溢出定位按钮', '上传附件', '容器内隐藏上传', '登录密码'])

    // 敏感值绝不出现在快照中
    const serialized = JSON.stringify(snap)
    expect(serialized).not.toContain('CANARY_CSRF_999')
    expect(serialized).not.toContain('CANARY_PASS_777')
    const pwdNode = snap.nodes.find((n) => n.name === '登录密码')
    expect(pwdNode?.sensitivity).toBe('password')
    expect(pwdNode?.value).toBe('[REDACTED]')

    // 敏感隐藏域与密码框均进入 collectLiveSensitiveRects()
    const sensitive = engine.collectLiveSensitiveRects()
    expect(sensitive.rects).toHaveLength(2)
  })
})

describe('ProbeEngine: cursor:pointer 补扫、重复包装去重与 Shadow DOM', () => {
  it('补扫 cursor:pointer 容器并排除包裹交互元素的容器、继承子元素与 SVG 叶子', () => {
    const { document, window } = createFakeDom()

    // 1. 纯 div + cursor:pointer（含子 span 继承 cursor:pointer 与 svg/path）-> 只收外层 div，role 兜底 button
    const cardBtn = document.el('div', { style: { cursor: 'pointer' } })
    const svg = document.el('svg')
    const svgPath = document.el('path')
    svg.appendChild(svgPath)
    const innerSpan = document.el('span', { text: '立即购买' })
    cardBtn.appendChild(svg)
    cardBtn.appendChild(innerSpan)
    document.body.appendChild(cardBtn)

    // 2. 包裹原生 button 的 cursor:pointer 容器 -> 不收外层 div，只收内层 button
    const wrappingDiv = document.el('div', { style: { cursor: 'pointer' } })
    wrappingDiv.appendChild(document.el('button', { text: '保存' }))
    document.body.appendChild(wrappingDiv)

    // 3. 包裹隐藏 button 的 cursor:pointer 容器 -> 可见交互后代为 0，应收录外层容器
    const wrapWithHiddenBtn = document.el('div', { style: { cursor: 'pointer' } })
    wrapWithHiddenBtn.appendChild(document.el('button', { text: '不可见', style: { display: 'none' } }))
    wrapWithHiddenBtn.appendChild(document.el('span', { text: '展开详情' }))
    document.body.appendChild(wrapWithHiddenBtn)

    // 4. 跳过 script / style / SVG 叶子与已交互子树内的无关节点（不浪费 getComputedStyle）
    const script = document.el('script', { text: 'console.log(1)' })
    const style = document.el('style', { text: '.a { color: red; }' })
    document.body.appendChild(script)
    document.body.appendChild(style)

    const engine = buildEngine(document, window)
    const snap = engine.collectSnapshot(undefined)

    expect(snap.nodes.map((n) => ({ tag: n.tag, role: n.role, name: n.name }))).toEqual([
      { tag: 'div', role: 'button', name: '立即购买' },
      { tag: 'button', role: 'button', name: '保存' },
      { tag: 'div', role: 'button', name: '展开详情' },
    ])

    // 性能守卫：script / style / SVG path 未触发 getComputedStyle
    expect(window.computedStyleCalls).not.toContain(script)
    expect(window.computedStyleCalls).not.toContain(style)
    expect(window.computedStyleCalls).not.toContain(svgPath)
  })

  it('可点遮罩内的 cursor:default 区域会重置 pointer 继承，不吞掉内部独立 cursor:pointer 按钮与文本', () => {
    const { document, window } = createFakeDom()

    const backdrop = document.el('div', { style: { cursor: 'pointer' } })
    const modalBody = document.el('div', { style: { cursor: 'default' } })
    const promptText = document.el('p', { text: '确认执行操作？' })
    const closeBtn = document.el('div', { style: { cursor: 'pointer' }, text: '关闭' })
    const okBtn = document.el('button', { text: '确定' })
    modalBody.appendChild(promptText)
    modalBody.appendChild(closeBtn)
    modalBody.appendChild(okBtn)
    backdrop.appendChild(modalBody)
    document.body.appendChild(backdrop)

    const engine = buildEngine(document, window)
    const interactiveSnap = engine.collectSnapshot(undefined)
    expect(interactiveSnap.nodes.map((n) => ({ tag: n.tag, role: n.role, name: n.name }))).toEqual([
      { tag: 'div', role: 'button', name: '关闭' },
      { tag: 'button', role: 'button', name: '确定' },
    ])

    const fullSnap = engine.collectSnapshot({ mode: 'full' })
    expect(fullSnap.nodes.map((n) => ({ tag: n.tag, role: n.role, name: n.name }))).toEqual([
      { tag: 'div', role: 'button', name: '关闭' },
      { tag: 'button', role: 'button', name: '确定' },
      { tag: 'p', role: 'generic', name: '确认执行操作？' },
    ])
  })

  it('snapshot 支持 mode: interactive（默认）与 full，且仅在同名冲突时填充 0-based nth', () => {
    const { document, window } = createFakeDom()
    document.body.appendChild(document.el('h1', { text: '订单管理' }))
    document.body.appendChild(document.el('p', { text: '这是一段说明文字' }))
    document.body.appendChild(document.el('li', { text: '列表行 1' }))
    document.body.appendChild(document.el('td', { text: '单元格 A' }))
    document.body.appendChild(document.el('button', { text: '保存' }))
    document.body.appendChild(document.el('button', { text: '删除' }))
    document.body.appendChild(document.el('button', { text: '删除' }))
    document.body.appendChild(
      document.el('input', {
        attrs: { type: 'file', 'aria-label': '上传凭证' },
        style: { display: 'none' },
        rect: { x: 0, y: 0, width: 0, height: 0 },
      }),
    )

    const engine = buildEngine(document, window, 'gmode001')

    // 默认 interactive：包含交互元素 + 隐藏 file 输入 + 标题上下文，不被 p/li/td 淹没
    const interactive = engine.collectSnapshot(undefined)
    expect(interactive.nodes.map((n) => ({ tag: n.tag, name: n.name, nth: n.nth }))).toEqual([
      { tag: 'button', name: '保存', nth: undefined },
      { tag: 'button', name: '删除', nth: 0 },
      { tag: 'button', name: '删除', nth: 1 },
      { tag: 'input', name: '上传凭证', nth: undefined },
      { tag: 'h1', name: '订单管理', nth: undefined },
    ])
    // 唯一节点不带 nth 字段键
    expect('nth' in interactive.nodes[0]!).toBe(false)

    // full 模式额外包含 p / li / td 文本块
    const full = engine.collectSnapshot({ mode: 'full' })
    expect(full.nodes.map((n) => n.tag)).toEqual(['button', 'button', 'button', 'input', 'h1', 'p', 'li', 'td'])
  })

  it('去重单子同名交互包装层，保留不同名或多子交互元素', () => {
    const { document, window } = createFakeDom()

    // 1. 多层同名包装：div[role=button] > div[onclick] > span > button -> 只留 button
    const outer1 = document.el('div', { attrs: { role: 'button' } })
    const mid1 = document.el('div', { attrs: { onclick: 'submit()' } })
    const span1 = document.el('span')
    span1.appendChild(document.el('button', { text: '提交' }))
    mid1.appendChild(span1)
    outer1.appendChild(mid1)
    document.body.appendChild(outer1)

    // 2. 原生 button 包裹同名 span[role=button] -> 保留原生 button
    const nativeBtn = document.el('button')
    nativeBtn.appendChild(document.el('span', { attrs: { role: 'button' }, text: '确认' }))
    document.body.appendChild(nativeBtn)

    // 3. 不同名包装 -> 两者均保留
    const diffOuter = document.el('div', { attrs: { role: 'button', 'aria-label': '卡片操作' } })
    diffOuter.appendChild(document.el('button', { text: '编辑' }))
    document.body.appendChild(diffOuter)

    // 4. 多子交互元素 -> 不误折叠
    const multiOuter = document.el('div', { attrs: { role: 'button' } })
    multiOuter.appendChild(document.el('button', { text: '甲' }))
    multiOuter.appendChild(document.el('button', { text: '乙' }))
    document.body.appendChild(multiOuter)

    const engine = buildEngine(document, window)
    const snap = engine.collectSnapshot(undefined)

    expect(snap.nodes.map((n) => ({ tag: n.tag, name: n.name }))).toEqual([
      { tag: 'button', name: '提交' },
      { tag: 'button', name: '确认' },
      { tag: 'div', name: '卡片操作' },
      { tag: 'button', name: '编辑' },
      { tag: 'div', name: '甲乙' },
      { tag: 'button', name: '甲' },
      { tag: 'button', name: '乙' },
    ])
  })

  it('递归遍历嵌套开放 Shadow DOM，跳过 shadow 内 <style> 文本并收集敏感矩形', () => {
    const { document, window } = createFakeDom()
    const host = document.el('my-dialog')
    const shadow = host.attachShadow({ mode: 'open' })
    shadow.appendChild(document.el('style', { text: '.secret-css { color: blue; }' }))

    const innerHost = document.el('my-form')
    const innerShadow = innerHost.attachShadow({ mode: 'open' })
    const otpLabel = document.el('label', { attrs: { for: 'otp-in' }, text: '验证码' })
    const otpInput = document.el('input', {
      attrs: { id: 'otp-in', type: 'text' },
      value: 'CANARY_OTP_123456',
      rect: { x: 20, y: 20, width: 120, height: 30 },
    })
    const shadowBtn = document.el('div', { style: { cursor: 'pointer' }, text: 'Shadow 确认' })
    innerShadow.appendChild(otpLabel)
    innerShadow.appendChild(otpInput)
    innerShadow.appendChild(shadowBtn)
    shadow.appendChild(innerHost)
    document.body.appendChild(host)

    const engine = buildEngine(document, window)
    const snap = engine.collectSnapshot(undefined)

    const otpNode = snap.nodes.find((n) => n.tag === 'input')
    expect(otpNode).toMatchObject({
      tag: 'input',
      role: 'textbox',
      name: '验证码',
      sensitivity: 'otp',
      value: '[REDACTED]',
    })
    const btnNode = snap.nodes.find((n) => n.name === 'Shadow 确认')
    expect(btnNode).toMatchObject({ tag: 'div', role: 'button', name: 'Shadow 确认' })
    expect(JSON.stringify(snap)).not.toContain('CANARY_OTP_123456')
    expect(JSON.stringify(snap)).not.toContain('secret-css')

    expect(engine.collectLiveSensitiveRects().rects).toEqual([{ x: 20, y: 20, width: 120, height: 30 }])
  })
})

describe('ProbeEngine: 截断与 omitted 准确计数', () => {
  it('命中 maxNodes 时准确统计全部剩余 omitted.nodes / omitted.chars，且未发出节点绝不进 refMap', () => {
    const { document, window } = createFakeDom()
    for (let i = 1; i <= 5; i += 1) {
      document.body.appendChild(document.el('button', { text: `按钮 ${i}` }))
    }
    for (let i = 1; i <= 3; i += 1) {
      document.body.appendChild(document.el('p', { text: `段落 ${i}` }))
    }

    const engine = buildEngine(document, window, 'gtrunc01')
    const snap = engine.collectSnapshot({ maxNodes: 2, mode: 'full' })

    expect(snap.nodes).toHaveLength(2)
    expect(snap.truncated).toBe(true)
    expect(snap.omitted.nodes).toBe(6) // 剩余 3 个按钮 + 3 个段落
    expect(snap.omitted.chars).toBeGreaterThan(0)

    // 未发出的节点绝不进入 refMap，也不消耗递增序号
    expect(engine.refStore.activeRefCount()).toBe(2)
    expect(engine.refStore.currentSeq()).toBe(2)
    expect(engine.resolve('gtrunc01:e3')).toEqual({ found: false })
  })

  it('命中 maxChars 时未发出节点不写 refMap 且 omitted.chars 精确累加全部剩余节点长度', () => {
    const { document, window } = createFakeDom()
    for (let i = 1; i <= 6; i += 1) {
      document.body.appendChild(document.el('button', { text: `较长的按钮标签文本_${i}_${'x'.repeat(30)}` }))
    }

    const engine = buildEngine(document, window, 'gchar001')
    const full = engine.collectSnapshot(undefined)
    const firstTwoLen = JSON.stringify(full.nodes[0]).length + JSON.stringify(full.nodes[1]).length

    // 使用新引擎以精确边界 maxChars = max(256, firstTwoLen + 5) 截断
    const freshEngine = buildEngine(document, window, 'gchar002')
    const budget = Math.max(256, firstTwoLen + 5)
    const truncated = freshEngine.collectSnapshot({ maxChars: budget })

    expect(truncated.truncated).toBe(true)
    expect(truncated.nodes.length).toBeGreaterThanOrEqual(2)
    expect(truncated.nodes.length).toBeLessThan(6)
    expect(truncated.omitted.nodes).toBe(6 - truncated.nodes.length)
    expect(truncated.omitted.chars).toBeGreaterThan(0)
    expect(freshEngine.refStore.activeRefCount()).toBe(truncated.nodes.length)
    expect(freshEngine.refStore.currentSeq()).toBe(truncated.nodes.length)
  })
})

describe('ProbeEngine: resolve 可动作性（Shadow DOM 穿透与 checkbox/radio <label> 兜底）', () => {
  it('elementFromPoint 穿透嵌套开放 ShadowRoot 命中目标，不被误判遮挡', () => {
    const { document, window } = createFakeDom()
    const outerHost = document.el('outer-card', { rect: { x: 0, y: 0, width: 300, height: 200 } })
    const outerShadow = outerHost.attachShadow({ mode: 'open' })
    const innerHost = document.el('inner-panel', { rect: { x: 10, y: 10, width: 200, height: 100 } })
    const innerShadow = innerHost.attachShadow({ mode: 'open' })
    const shadowBtn = document.el('button', { rect: { x: 20, y: 20, width: 100, height: 32 } })
    const innerLabel = document.el('span', { text: '深层按钮', rect: { x: 20, y: 20, width: 100, height: 32 } })
    shadowBtn.appendChild(innerLabel)
    innerShadow.appendChild(shadowBtn)
    outerShadow.appendChild(innerHost)
    document.body.appendChild(outerHost)

    // 模拟真实 Chromium：document.elementFromPoint 先返回外层 host，再逐层下钻 shadowRoot
    document.setHitResolver(() => outerHost)
    outerShadow.setHitResolver(() => innerHost)
    innerShadow.setHitResolver(() => innerLabel)

    const engine = buildEngine(document, window)
    const snap = engine.collectSnapshot(undefined)
    const btnRef = snap.nodes.find((n) => n.name === '深层按钮')!.ref

    const resolved = engine.resolve(btnRef)
    expect(resolved).toMatchObject({
      found: true,
      zeroSize: false,
      occluded: false,
      rect: { x: 20, y: 20, width: 100, height: 32 },
    })
  })

  it('命中位于目标 ShadowRoot 内部的子节点时，沿 ShadowRoot.host 上溯判定命中目标', () => {
    const { document, window } = createFakeDom()
    const customBtn = document.el('my-button', {
      attrs: { role: 'button', 'aria-label': '自定义按钮' },
      rect: { x: 30, y: 40, width: 120, height: 36 },
    })
    const sr = customBtn.attachShadow({ mode: 'open' })
    const innerIcon = document.el('span', { text: '★', rect: { x: 30, y: 40, width: 120, height: 36 } })
    sr.appendChild(innerIcon)
    document.body.appendChild(customBtn)

    document.setHitResolver(() => customBtn)
    sr.setHitResolver(() => innerIcon)

    const engine = buildEngine(document, window)
    const snap = engine.collectSnapshot(undefined)
    const ref = snap.nodes[0]!.ref

    expect(engine.resolve(ref)).toMatchObject({ found: true, zeroSize: false, occluded: false })
  })

  it('原生 checkbox/radio 零尺寸或被样式化替身遮挡时回退关联 <label>，但 <label> 也被弹窗遮挡时拒绝回退', () => {
    const { document, window } = createFakeDom()

    // 1. 零尺寸 checkbox + label[for]
    const cbZero = document.el('input', {
      attrs: { id: 'agree', type: 'checkbox' },
      rect: { x: 0, y: 0, width: 0, height: 0 },
    })
    const labelFor = document.el('label', {
      attrs: { for: 'agree' },
      text: '我已阅读协议',
      rect: { x: 20, y: 100, width: 140, height: 24 },
    })
    document.body.appendChild(cbZero)
    document.body.appendChild(labelFor)

    // 2. 被样式化 proxy span 遮挡的包裹式 radio
    const wrapLabel = document.el('label', { rect: { x: 20, y: 150, width: 160, height: 28 } })
    const radioOccluded = document.el('input', {
      attrs: { type: 'radio', name: 'plan' },
      rect: { x: 22, y: 154, width: 16, height: 16 },
    })
    const styledProxy = document.el('span', {
      text: '专业版',
      rect: { x: 20, y: 150, width: 160, height: 28 },
    })
    wrapLabel.appendChild(radioOccluded)
    wrapLabel.appendChild(styledProxy)
    document.body.appendChild(wrapLabel)

    // 3. 被敏感弹窗遮挡的 checkbox（连同 label 都被 modal 盖住）
    const modal = document.el('div', {
      attrs: { role: 'dialog', 'aria-label': '输入支付密码' },
      rect: { x: 0, y: 200, width: 400, height: 100 },
    })
    const blockedCb = document.el('input', {
      attrs: { id: 'blocked', type: 'checkbox' },
      rect: { x: 20, y: 220, width: 16, height: 16 },
    })
    const blockedLabel = document.el('label', {
      attrs: { for: 'blocked' },
      text: '被遮挡选项',
      rect: { x: 40, y: 220, width: 100, height: 20 },
    })
    document.body.appendChild(blockedCb)
    document.body.appendChild(blockedLabel)
    document.body.appendChild(modal)

    document.setHitResolver((x, y) => {
      if (y >= 200) return modal
      if (y >= 150) return styledProxy
      if (y >= 100 && x >= 20) return labelFor
      return null
    })

    const engine = buildEngine(document, window)
    const snap = engine.collectSnapshot(undefined)
    const agreeRef = snap.nodes.find((n) => n.name === '我已阅读协议' && n.role === 'checkbox')!.ref
    const planRef = snap.nodes.find((n) => n.name === '专业版' && n.role === 'radio')!.ref
    const blockedRef = snap.nodes.find((n) => n.name === '被遮挡选项' && n.role === 'checkbox')!.ref

    // 1. 零尺寸 checkbox 经 label[for] 兜底成功
    const r1 = engine.resolveDetailed(agreeRef)
    expect(r1).toMatchObject({
      found: true,
      zeroSize: false,
      occluded: false,
      viaLabel: true,
      rect: { x: 20, y: 100, width: 140, height: 24 },
    })

    // 2. 被样式化 proxy 遮挡的 radio 经包裹 <label> 兜底成功
    const r2 = engine.resolveDetailed(planRef)
    expect(r2).toMatchObject({
      found: true,
      zeroSize: false,
      occluded: false,
      viaLabel: true,
      rect: { x: 20, y: 150, width: 160, height: 28 },
    })

    // 3. 连同 <label> 都被弹窗遮挡 -> 拒绝兜底，保持 occluded: true，且遮挡摘要对敏感弹窗脱敏
    const r3 = engine.resolveDetailed(blockedRef)
    expect(r3.found).toBe(true)
    expect(r3.occluded).toBe(true)
    expect(r3.viaLabel).toBeUndefined()
    expect(r3.occludedBy).toEqual({ tag: 'div', role: 'dialog', name: '[REDACTED]' })
  })

  it('resolve 聚焦模式区分 select-all 与仅聚焦置尾（为 Wave 2 type 追加铺路）', () => {
    const { document, window } = createFakeDom()
    const input = document.el('input', { attrs: { type: 'text', placeholder: '备注' }, value: 'hello' })
    document.body.appendChild(input)

    const engine = buildEngine(document, window)
    const ref = engine.collectSnapshot(undefined).nodes[0]!.ref

    engine.resolveDetailed(ref, 'select-all')
    expect(input.focused).toBe(true)
    expect(input.selected).toBe(true)
    expect(input.selectionStart).toBe(0)
    expect(input.selectionEnd).toBe(5)

    input.focused = false
    input.selected = false
    engine.resolveDetailed(ref, 'focus')
    expect(input.focused).toBe(true)
    expect(input.selected).toBe(false)
    expect(input.selectionStart).toBe(5)
    expect(input.selectionEnd).toBe(5)

    // contenteditable 在 focus 模式下折叠选区至末尾，select-all 模式全选
    const editableDiv = document.el('div', {
      contentEditable: true,
      text: '草稿内容',
      rect: { x: 10, y: 80, width: 200, height: 40 },
    })
    document.body.appendChild(editableDiv)
    const editableRef = engine.collectSnapshot(undefined).nodes.find((n) => n.tag === 'div')!.ref

    engine.handleRequest({ requestId: 'f1', kind: 'resolve', ref: editableRef, focusMode: 'focus' })
    expect(editableDiv.focused).toBe(true)
    expect(window.lastSelectionRange).toMatchObject({ collapsedToEnd: true, selectedNode: editableDiv })

    engine.handleRequest({ requestId: 'f2', kind: 'resolve', ref: editableRef, focusMode: 'select-all' })
    expect(window.lastSelectionRange).toMatchObject({ collapsedToEnd: false, selectedNode: editableDiv })
  })

  it('allowHeal 仅在同文档脱离且唯一命中 (role, name, nth=0) 时自愈，多同名 / 禁自愈 / 跨文档一律返 found:false', () => {
    const { document, window } = createFakeDom()
    const saveBtn = document.el('button', {
      text: '保存修改',
      rect: { x: 10, y: 10, width: 100, height: 32 },
    })
    const delBtn1 = document.el('button', {
      text: '删除项',
      rect: { x: 10, y: 60, width: 100, height: 32 },
    })
    const delBtn2 = document.el('button', {
      text: '删除项',
      rect: { x: 10, y: 110, width: 100, height: 32 },
    })
    document.body.appendChild(saveBtn)
    document.body.appendChild(delBtn1)
    document.body.appendChild(delBtn2)

    const engine = buildEngine(document, window, 'gheal001')
    const snap = engine.collectSnapshot(undefined)
    const saveRef = snap.nodes.find((n) => n.name === '保存修改')!.ref
    const delRef1 = snap.nodes.find((n) => n.name === '删除项' && n.nth === 0)!.ref
    const delRef2 = snap.nodes.find((n) => n.name === '删除项' && n.nth === 1)!.ref

    // 模拟同文档重渲染：移除原按钮并插入新 DOM 实例
    saveBtn.remove()
    const rerenderedSave = document.el('button', {
      text: '保存修改',
      rect: { x: 20, y: 15, width: 110, height: 34 },
    })
    document.body.appendChild(rerenderedSave)

    // 1) allowHeal 未开启（写动作 fill/type/select 语义）：绝不自愈
    expect(engine.resolve(saveRef, { focusMode: 'none', allowHeal: false })).toEqual({ found: false })

    // 2) 跨文档 docGen 失配：即使 allowHeal: true 也绝不自愈
    expect(engine.resolve('gother99:e1', { focusMode: 'none', allowHeal: true })).toEqual({ found: false })

    // 3) 同文档 + allowHeal: true + 唯一可见匹配 -> 自愈成功并置 healed: true，重绑 refMap
    const healedResp = engine.handleRequest({
      requestId: 'h1',
      kind: 'resolve',
      ref: saveRef,
      focusMode: 'none',
      allowHeal: true,
    })
    expect(healedResp.ok).toBe(true)
    if (healedResp.ok && 'found' in healedResp.result) {
      expect(healedResp.result).toMatchObject({
        found: true,
        healed: true,
        zeroSize: false,
        occluded: false,
        rect: { x: 20, y: 15, width: 110, height: 34 },
      })
    }
    // 重绑后再次解析直接命中，不再标记 healed
    const afterHeal = engine.resolve(saveRef, { focusMode: 'none', allowHeal: true })
    expect(afterHeal.found).toBe(true)
    expect(afterHeal.healed).toBeUndefined()

    // 4) 多个同名按钮重渲染 -> 存在歧义，即使 allowHeal: true 也严格返 found: false
    delBtn1.remove()
    delBtn2.remove()
    document.body.appendChild(document.el('button', { text: '删除项', rect: { x: 10, y: 60, width: 100, height: 32 } }))
    document.body.appendChild(
      document.el('button', { text: '删除项', rect: { x: 10, y: 110, width: 100, height: 32 } }),
    )
    expect(engine.resolve(delRef1, { allowHeal: true })).toEqual({ found: false })
    expect(engine.resolve(delRef2, { allowHeal: true })).toEqual({ found: false })

    // 5) 原 nth=1 按钮：即使页面只剩 1 个同名按钮，也不猜测它是原第 2 个按钮
    const remainingDel = document.body.children.filter((el) => el.textContent === '删除项')
    remainingDel[1]?.remove()
    expect(engine.resolve(delRef2, { allowHeal: true })).toEqual({ found: false })
  })

  it('不可见或被遮挡目标绝不窃取焦点/变更选区，且遮挡容器内敏感后代与 aria-labelledby 目标必须脱敏', () => {
    const { document, window } = createFakeDom()

    const hiddenTarget = document.el('input', {
      attrs: { type: 'text', placeholder: '隐藏输入' },
      value: 'keep-me',
      rect: { x: 10, y: 10, width: 120, height: 30 },
    })
    const occludedTarget = document.el('input', {
      attrs: { type: 'text', placeholder: '被遮挡输入' },
      value: 'untouched',
      rect: { x: 10, y: 100, width: 120, height: 30 },
    })
    const labelledTarget = document.el('input', {
      attrs: { type: 'text', placeholder: '被命名弹窗遮挡输入' },
      value: 'untouched-2',
      rect: { x: 10, y: 200, width: 120, height: 30 },
    })

    // 1) 无 aria-label 的 dialog，包含敏感后代 <span id="otp"> 与 <p id="password-hint">
    const dialogWithSensitiveChild = document.el('div', {
      attrs: { role: 'dialog' },
      rect: { x: 0, y: 80, width: 300, height: 80 },
    })
    dialogWithSensitiveChild.appendChild(document.el('h2', { text: '二次校验' }))
    dialogWithSensitiveChild.appendChild(document.el('span', { attrs: { id: 'otp' }, text: 'CANARY_OTP_482910' }))
    dialogWithSensitiveChild.appendChild(
      document.el('p', { attrs: { id: 'password-hint' }, text: 'CANARY_PWD_HINT_99' }),
    )

    // 2) aria-labelledby 指向敏感节点的 dialog
    const sensitiveTitle = document.el('h2', {
      attrs: { id: 'otp-dialog-title' },
      text: 'CANARY_LABELLED_OTP_777',
    })
    const dialogLabelledSensitive = document.el('div', {
      attrs: { role: 'dialog', 'aria-labelledby': 'otp-dialog-title' },
      rect: { x: 0, y: 180, width: 300, height: 80 },
    })
    dialogLabelledSensitive.appendChild(sensitiveTitle)

    document.body.appendChild(hiddenTarget)
    document.body.appendChild(occludedTarget)
    document.body.appendChild(labelledTarget)
    document.body.appendChild(dialogWithSensitiveChild)
    document.body.appendChild(dialogLabelledSensitive)

    const engine = buildEngine(document, window)
    const snap = engine.collectSnapshot(undefined)
    const hiddenRef = snap.nodes.find((n) => n.name === '隐藏输入')!.ref
    const occludedRef = snap.nodes.find((n) => n.name === '被遮挡输入')!.ref
    const labelledRef = snap.nodes.find((n) => n.name === '被命名弹窗遮挡输入')!.ref

    // 快照后隐藏第一个输入框，并让弹窗遮挡后两个输入框
    hiddenTarget.style.display = 'none'
    document.setHitResolver((_x, y) => {
      if (y >= 180) return dialogLabelledSensitive
      if (y >= 80) return dialogWithSensitiveChild
      return null
    })

    // 不可见目标：即使请求 focus: true (select-all)，也不应调用 focus() 或 select()
    const resHidden = engine.resolveDetailed(hiddenRef, 'select-all')
    expect(resHidden.found).toBe(true)
    expect(resHidden.zeroSize).toBe(true)
    expect(hiddenTarget.focused).toBe(false)
    expect(hiddenTarget.selected).toBe(false)

    // 被含敏感后代的弹窗遮挡：不聚焦/不选区，且 occludedBy.name 绝不泄漏敏感后代明文
    const resOccluded = engine.resolveDetailed(occludedRef, 'select-all')
    expect(resOccluded.found).toBe(true)
    expect(resOccluded.occluded).toBe(true)
    expect(occludedTarget.focused).toBe(false)
    expect(occludedTarget.selected).toBe(false)
    expect(resOccluded.occludedBy?.tag).toBe('div')
    expect(resOccluded.occludedBy?.role).toBe('dialog')
    expect(resOccluded.occludedBy?.name).toContain('[REDACTED]')
    expect(resOccluded.occludedBy?.name).not.toContain('CANARY_OTP_482910')
    expect(resOccluded.occludedBy?.name).not.toContain('CANARY_PWD_HINT_99')

    // 被 aria-labelledby 指向敏感标题的弹窗遮挡：同样绝不泄漏
    const resLabelled = engine.resolveDetailed(labelledRef, 'focus')
    expect(resLabelled.found).toBe(true)
    expect(resLabelled.occluded).toBe(true)
    expect(labelledTarget.focused).toBe(false)
    expect(resLabelled.occludedBy).toEqual({ tag: 'div', role: 'dialog', name: '[REDACTED]' })
    expect(JSON.stringify(resLabelled)).not.toContain('CANARY_LABELLED_OTP_777')
  })

  it('handleRequest 完整分发 ping / snapshot / resolve / verify-value / select-option / find-text / wait-check / set-controlled', () => {
    const { document, window } = createFakeDom()
    const input = document.el('input', {
      attrs: { id: 'q', type: 'text', placeholder: '关键词' },
      value: 'ginko',
      rect: { x: 10, y: 10, width: 140, height: 30 },
    })
    const p = document.el('p', {
      text: 'Hello Ginko world, hello!',
      rect: { x: 10, y: 60, width: 240, height: 24 },
    })
    const hiddenP = document.el('p', { text: 'hello hidden', style: { display: 'none' } })
    document.body.appendChild(input)
    document.body.appendChild(p)
    document.body.appendChild(hiddenP)

    const engine = buildEngine(document, window, 'gipc0001')

    expect(engine.handleRequest({ requestId: 'r1', kind: 'ping' })).toEqual({
      requestId: 'r1',
      ok: true,
      result: { docGen: 'gipc0001' },
    })

    const snapResp = engine.handleRequest({ requestId: 'r2', kind: 'snapshot' })
    expect(snapResp.ok).toBe(true)
    if (snapResp.ok && 'nodes' in snapResp.result) {
      expect(snapResp.result.nodes[0]?.ref).toBe('gipc0001:e1')
    }

    const resolveResp = engine.handleRequest({ requestId: 'r3', kind: 'resolve', ref: 'gipc0001:e1', focus: true })
    expect(resolveResp.ok).toBe(true)
    if (resolveResp.ok && 'found' in resolveResp.result) {
      expect(resolveResp.result.found).toBe(true)
      expect(input.focused).toBe(true)
      expect(input.selected).toBe(true)
    }

    expect(engine.handleRequest({ requestId: 'r4', kind: 'find-text', query: 'hello' })).toEqual({
      requestId: 'r4',
      ok: true,
      result: { matches: 2 },
    })

    expect(engine.handleRequest({ requestId: 'r5', kind: 'wait-check', text: 'Ginko', selector: '#q' })).toEqual({
      requestId: 'r5',
      ok: true,
      result: { matched: true, textFound: true, selectorFound: true },
    })

    expect(engine.handleRequest({ requestId: 'r6', kind: 'set-controlled', controlled: true })).toEqual({
      requestId: 'r6',
      ok: true,
      result: { docGen: 'gipc0001' },
    })
    expect(document.listeners.get('drop')?.size).toBe(1)

    engine.handleRequest({ requestId: 'r7', kind: 'set-controlled', controlled: false })
    expect(document.listeners.get('drop')?.size).toBe(0)

    // 移除节点后再 resolve 应返 found: false 且清理 refMap
    input.remove()
    expect(engine.handleRequest({ requestId: 'r8', kind: 'resolve', ref: 'gipc0001:e1' })).toEqual({
      requestId: 'r8',
      ok: true,
      result: { found: false },
    })
    expect(engine.refStore.hasLocalRef('e1')).toBe(false)
    expect(engine.refStore.getMeta('e1')).toEqual({ role: 'textbox', name: '关键词', nth: 0 })
  })
})

describe('Probe 安全红线（S1 / I20 / S5 / I22 / DOM Clobbering）', () => {
  it('page.snapshot 严禁经 node.name 或 node.href 泄漏敏感明文，且 collectLiveSensitiveRects 覆盖 span/div 敏感容器', () => {
    const { document, window } = createFakeDom()

    const cardEditable = document.el('div', {
      attrs: { contenteditable: 'true', id: 'credit-card-input' },
      text: 'CANARY_CARD_4111',
      rect: { x: 10, y: 10, width: 200, height: 30 },
    })
    const headingWithOtp = document.el('h2', {
      text: '安全确认 ',
      rect: { x: 10, y: 50, width: 200, height: 24 },
    })
    const otpSpan = document.el('span', {
      attrs: { id: 'otp-inline' },
      text: 'CANARY_OTP_884210',
      rect: { x: 80, y: 50, width: 80, height: 24 },
    })
    headingWithOtp.appendChild(otpSpan)

    const tokenLink = document.el('a', {
      attrs: { id: 'reset-token', href: 'https://site.test/reset?token=CANARY_SECRET_LINK' },
      text: '重置链接',
      rect: { x: 10, y: 90, width: 120, height: 24 },
    })

    const hiddenOtpDiv = document.el('div', {
      attrs: { id: 'otp-hidden-panel' },
      text: 'CANARY_HIDDEN_OTP',
      style: { display: 'none' },
      rect: { x: 0, y: 0, width: 0, height: 0 },
    })

    document.body.appendChild(cardEditable)
    document.body.appendChild(headingWithOtp)
    document.body.appendChild(tokenLink)
    document.body.appendChild(hiddenOtpDiv)

    const engine = buildEngine(document, window)
    const snap = engine.collectSnapshot(undefined)
    const serialized = JSON.stringify(snap)

    expect(serialized).not.toContain('CANARY_CARD_4111')
    expect(serialized).not.toContain('CANARY_OTP_884210')
    expect(serialized).not.toContain('CANARY_SECRET_LINK')
    expect(serialized).not.toContain('CANARY_HIDDEN_OTP')

    const cardNode = snap.nodes.find((n) => n.tag === 'div')
    expect(cardNode?.name).toBe('[REDACTED]')
    const h2Node = snap.nodes.find((n) => n.tag === 'h2')
    expect(h2Node?.name).toContain('[REDACTED]')
    const linkNode = snap.nodes.find((n) => n.tag === 'a')
    expect(linkNode?.href).toBeUndefined()

    // collectLiveSensitiveRects 必须覆盖 span#otp-inline、div#credit-card-input 与 a#reset-token（跳过 display:none）
    const sensitive = engine.collectLiveSensitiveRects()
    expect(sensitive.rects).toHaveLength(3)
  })

  it('DOM Clobbering（parentNode 环 / children 覆盖 / 非字符串 title）不死循环、不崩溃且不漏敏感矩形', () => {
    const { document, window } = createFakeDom()
    const form = document.el('form')
    const clobberInput = document.el('input', {
      attrs: { name: 'parentNode' },
      rect: { x: 0, y: 0, width: 100, height: 24 },
    })
    const pwd = document.el('input', {
      attrs: { type: 'password', placeholder: '登录密码' },
      rect: { x: 0, y: 30, width: 160, height: 28 },
    })
    form.appendChild(clobberInput)
    form.appendChild(pwd)
    document.body.appendChild(form)

    // 模拟 HTMLFormElement [LegacyOverrideBuiltIns]：form.parentNode 指向子 input 形成环，form.children 被覆盖
    ;(form as unknown as { parentNode: unknown }).parentNode = clobberInput
    Object.defineProperty(form, 'children', { value: clobberInput, configurable: true })
    ;(document as unknown as { title: unknown }).title = { fakeElement: true }

    const engine = buildEngine(document, window)
    const snap = engine.collectSnapshot(undefined)
    expect(snap.title).toBe('')
    expect(snap.nodes.some((n) => n.sensitivity === 'password')).toBe(true)
    expect(engine.collectLiveSensitiveRects().rects).toHaveLength(1)
  })

  it('同名冲突（两行删除按钮）删除首行后严禁自愈重绑到第二行，且命中父容器/视口外判不可动作', () => {
    const { document, window } = createFakeDom()
    window.innerWidth = 1000
    window.innerHeight = 800

    const row1Del = document.el('button', { text: '删除', rect: { x: 10, y: 10, width: 60, height: 28 } })
    const row2Del = document.el('button', { text: '删除', rect: { x: 10, y: 50, width: 60, height: 28 } })
    const offscreenBtn = document.el('button', {
      text: '视口外按钮',
      rect: { x: -500, y: 10, width: 80, height: 28 },
    })
    document.body.appendChild(row1Del)
    document.body.appendChild(row2Del)
    document.body.appendChild(offscreenBtn)

    const engine = buildEngine(document, window)
    const snap = engine.collectSnapshot(undefined)
    const delRefs = snap.nodes.filter((n) => n.name === '删除').map((n) => n.ref)
    expect(delRefs).toHaveLength(2)

    // 删除第一行按钮后，允许自愈也绝不能重绑到第二行（宁停不猜）
    row1Del.remove()
    const healRes = engine.resolve(delRefs[0]!, { focusMode: 'none', allowHeal: true })
    expect(healRes.found).toBe(false)

    // 视口外元素判 zeroSize: true 且绝不聚焦
    const offscreenRef = snap.nodes.find((n) => n.name === '视口外按钮')!.ref
    const offscreenRes = engine.resolve(offscreenRef, { focusMode: 'focus' })
    expect(offscreenRes.zeroSize).toBe(true)
    expect(offscreenBtn.focused).toBe(false)

    // elementFromPoint 命中父容器（body）说明目标 pointer-events:none 或被父层遮挡 -> occluded: true
    document.setHitResolver(() => document.body)
    const parentHitRes = engine.resolve(delRefs[1]!, { focusMode: 'focus' })
    expect(parentHitRes.occluded).toBe(true)
    expect(row2Del.focused).toBe(false)
  })

  it('src/probe/** 源码零 exposeInMainWorld、零 eval、零 new Function', () => {
    const probeDir = join(process.cwd(), 'src', 'probe')
    for (const file of [
      'page-probe.ts',
      'probe-engine.ts',
      'probe-dom.ts',
      'probe-read.ts',
      'probe-refs.ts',
      'probe-frame.ts',
      'probe-safe-dom.ts',
    ]) {
      const source = readFileSync(join(probeDir, file), 'utf8')
      const withoutComments = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
      expect(withoutComments).not.toMatch(/\bexposeInMainWorld\b/)
      expect(withoutComments).not.toMatch(/\bcontextBridge\b/)
      expect(withoutComments).not.toMatch(/\beval\s*\(/)
      expect(withoutComments).not.toMatch(/\bnew\s+Function\b/)
    }
  })
})
