/**
 * 探针 `wait-check` 单测（决策 `0060` / 规格 `0018` §2.2）：
 * - 开放 Shadow DOM 穿透：`text` / `textGone` / `selector` / `selectorGone`；
 * - 隐藏 / 脱离 / `inert` / `aria-hidden="true"` 元素不误判可见；
 * - `refGone`（脱离、隐藏、未注册/跨代次）；
 * - 非法 CSS 选择器安全返回 `false` 不抛错。
 */
import { describe, expect, it } from 'vitest'
import { createProbeEngine } from '../../src/probe/probe-engine'
import { createFakeDom } from './dom-harness'

describe('ProbeEngine.checkWaitCondition（0060 / 0018 §2.2）', () => {
  it('穿透开放 Shadow DOM 检测 text / textGone / selector / selectorGone，并排除隐藏节点', () => {
    const { document, window } = createFakeDom()
    const host = document.el('div', { attrs: { id: 'modal-host' } })
    document.body.appendChild(host)
    const shadow = host.attachShadow({ mode: 'open' })
    const spinner = document.el('div', {
      attrs: { class: 'spinner', 'data-state': 'loading' },
      text: '正在提交订单...',
    })
    const hiddenScript = document.el('script', { text: 'SECRET_SCRIPT_TEXT' })
    const hiddenTip = document.el('span', { style: { display: 'none' }, text: '已隐藏提示' })
    const inertTip = document.el('span', { inert: true, text: '惰性文本' })
    shadow.appendChild(spinner)
    shadow.appendChild(hiddenScript)
    shadow.appendChild(hiddenTip)
    shadow.appendChild(inertTip)

    const engine = createProbeEngine({
      document: document as unknown as Document,
      window: window as unknown as Window,
      docGen: 'g1',
    })

    // Shadow DOM 内可见文本与选择器命中；script / display:none / inert 均不可见
    expect(engine.checkWaitCondition({ text: '正在提交订单', selector: '.spinner' })).toEqual({
      matched: true,
      textFound: true,
      selectorFound: true,
    })
    expect(engine.checkWaitCondition({ text: 'SECRET_SCRIPT_TEXT' })).toEqual({
      matched: false,
      textFound: false,
    })
    expect(engine.checkWaitCondition({ text: '已隐藏提示' })).toEqual({
      matched: false,
      textFound: false,
    })
    expect(engine.checkWaitCondition({ text: '惰性文本' })).toEqual({
      matched: false,
      textFound: false,
    })
    expect(engine.checkWaitCondition({ textGone: '正在提交订单', selectorGone: '.spinner' })).toEqual({
      matched: false,
      textGoneOk: false,
      selectorGoneOk: false,
    })

    // 将 Shadow DOM 内 spinner 隐藏（display:none）后，textGone 与 selectorGone 同时满足
    spinner.style.display = 'none'
    expect(engine.checkWaitCondition({ textGone: '正在提交订单', selectorGone: '.spinner' })).toEqual({
      matched: true,
      textGoneOk: true,
      selectorGoneOk: true,
    })

    // 恢复可见后再移除出 DOM，同样满足消失语义
    spinner.style.display = 'block'
    expect(engine.checkWaitCondition({ selectorGone: '.spinner' }).matched).toBe(false)
    spinner.remove()
    expect(engine.checkWaitCondition({ textGone: '正在提交订单', selectorGone: '.spinner' }).matched).toBe(true)
  })

  it('refGone 支持元素隐藏、从 DOM 脱离与旧 docGen 引用判定为消失', () => {
    const { document, window } = createFakeDom()
    const toast = document.el('button', { text: '加载中弹窗' })
    document.body.appendChild(toast)

    const engine = createProbeEngine({
      document: document as unknown as Document,
      window: window as unknown as Window,
      docGen: 'g2',
    })
    const snap = engine.collectSnapshot()
    const toastRef = snap.nodes.find((n) => n.name === '加载中弹窗')?.ref
    expect(toastRef).toBeDefined()

    // 仍连接且可见 -> refGoneOk = false
    expect(engine.checkWaitCondition({ refGone: toastRef! })).toEqual({
      matched: false,
      refGoneOk: false,
    })

    // visibility: hidden -> refGoneOk = true
    toast.style.visibility = 'hidden'
    expect(engine.checkWaitCondition({ refGone: toastRef! })).toEqual({
      matched: true,
      refGoneOk: true,
    })

    // 恢复可见后再脱离 DOM -> refGoneOk = true
    toast.style.visibility = 'visible'
    expect(engine.checkWaitCondition({ refGone: toastRef! }).matched).toBe(false)
    toast.remove()
    expect(engine.checkWaitCondition({ refGone: toastRef! })).toEqual({
      matched: true,
      refGoneOk: true,
    })

    // 过期代次 / 不存在的 ref 直接判为已消失
    expect(engine.checkWaitCondition({ refGone: 'gOLD:e99' })).toEqual({
      matched: true,
      refGoneOk: true,
    })
  })

  it('handleRequest 透传 wait-check 全量字段，且非法选择器异常时安全返回 false', () => {
    const { document, window } = createFakeDom()
    const origQueryAll = document.querySelectorAll.bind(document)
    document.querySelectorAll = (selector: string) => {
      if (selector.includes('[')) throw new SyntaxError('invalid selector')
      return origQueryAll(selector)
    }

    const engine = createProbeEngine({
      document: document as unknown as Document,
      window: window as unknown as Window,
      docGen: 'g3',
    })
    const res = engine.handleRequest({
      requestId: 'req_bad_sel',
      kind: 'wait-check',
      selector: 'div[broken',
    })
    expect(res).toEqual({
      requestId: 'req_bad_sel',
      ok: true,
      result: { matched: false, selectorFound: false },
    })

    // 非法选择器在 selectorGone 下绝不能误判为已消失
    const resGone = engine.handleRequest({
      requestId: 'req_bad_sel_gone',
      kind: 'wait-check',
      selectorGone: 'div[broken',
    })
    expect(resGone).toEqual({
      requestId: 'req_bad_sel_gone',
      ok: true,
      result: { matched: false, selectorGoneOk: false },
    })
  })

  it('行内标签与多行空白按归一化口径匹配，防 text 漏命中与 textGone 误成功', () => {
    const { document, window } = createFakeDom()
    const p = document.el('p', { text: 'Hello ' })
    p.appendChild(document.el('b', { text: 'World' }))
    p.appendChild(document.el('span', { text: '!' }))
    const loading = document.el('div', { text: 'Loading ' })
    loading.appendChild(document.el('span', { text: 'data...' }))
    document.body.appendChild(p)
    document.body.appendChild(loading)

    const engine = createProbeEngine({
      document: document as unknown as Document,
      window: window as unknown as Window,
      docGen: 'g4',
    })

    expect(engine.checkWaitCondition({ text: 'Hello World!' }).matched).toBe(true)
    expect(engine.checkWaitCondition({ text: 'Hello   World!' }).matched).toBe(true)
    expect(engine.checkWaitCondition({ textGone: 'Loading data...' })).toEqual({
      matched: false,
      textGoneOk: false,
    })
  })
})
