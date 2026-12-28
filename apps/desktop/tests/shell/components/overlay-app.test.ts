// @vitest-environment happy-dom
/**
 * `OverlayApp.vue` 无头组件挂载测试：
 * 覆盖多浮层模态 `inert`/`aria-hidden` 冻结、`Escape` 逐层关闭（含不可取消决定守卫）、
 * `Tab`/`Shift+Tab` 栈顶模态焦点陷阱与未知键 `UnknownSurface` 显式占位。
 */
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { DecisionView, SurfaceSpec } from '@ginko/desktop-contracts'
import OverlayApp from '../../../src/shell/OverlayApp.vue'
import { useShellStore } from '../../../src/shell/store'
import { installMockShellBridge, makeOverlayProjection, makeSurface, type MockShellEnv } from './helpers'

describe('OverlayApp.vue 组件挂载行为', () => {
  let env: MockShellEnv

  beforeEach(() => {
    env = installMockShellBridge('overlay')
  })

  afterEach(() => {
    env.cleanup()
    document.body.innerHTML = ''
  })

  it('存在模态浮层时冻结下层浮层（inert + aria-hidden），栈顶保持可交互', async () => {
    const store = useShellStore()
    const findSurface = makeSurface({
      surfaceId: 'surf_find',
      band: 'float',
      content: { key: 'find' },
      rect: { x: 900, y: 12, width: 310, height: 40 },
    })
    const decisionSurface = makeSurface({
      surfaceId: 'surf_modal',
      band: 'modal',
      content: { key: 'decision' },
      decisionId: 'dec_1',
    })
    const decision: DecisionView = {
      decisionId: 'dec_1',
      kind: 'ui',
      title: '确认操作',
      actions: [{ id: 'ok', label: '确定', tone: 'primary', isDefault: true }],
      expiresAt: 0,
      cancelable: true,
      state: 'pending',
    }
    store.applyProjection(
      makeOverlayProjection({
        surfaces: [findSurface, decisionSurface],
        decisions: [decision],
      }),
    )

    const wrapper = mount(OverlayApp, {
      attachTo: document.body,
      global: { plugins: [env.pinia] },
    })
    await nextTick()

    const wrappers = wrapper.findAll('[data-surface-id]')
    expect(wrappers).toHaveLength(2)
    expect(wrappers[0]!.attributes('aria-hidden')).toBe('true')
    expect((wrappers[0]!.element as HTMLElement).hasAttribute('inert')).toBe(true)
    expect(wrappers[1]!.attributes('aria-hidden')).toBe('false')
    expect((wrappers[1]!.element as HTMLElement).hasAttribute('inert')).toBe(false)

    wrapper.unmount()
  })

  it('Escape 关闭可取消栈顶浮层，但对 cancelable=false 决定或 esc=false 浮层保持阻断', async () => {
    const store = useShellStore()
    const cancelableDecision: DecisionView = {
      decisionId: 'dec_cancelable',
      kind: 'ui',
      title: '可取消确认',
      actions: [{ id: 'ok', label: '确认', tone: 'primary' }],
      expiresAt: 0,
      cancelable: true,
      state: 'pending',
    }
    store.applyProjection(
      makeOverlayProjection({
        revision: 1,
        surfaces: [
          makeSurface({
            surfaceId: 'surf_1',
            band: 'modal',
            content: { key: 'decision' },
            decisionId: 'dec_cancelable',
          }),
        ],
        decisions: [cancelableDecision],
      }),
    )

    const wrapper = mount(OverlayApp, {
      attachTo: document.body,
      global: { plugins: [env.pinia] },
    })
    await nextTick()

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }))
    expect(env.invokeSpy).toHaveBeenCalledWith('ui_closeSurface', { surfaceId: 'surf_1' })

    // 切换为 cancelable: false 的安全决定，Escape 必须被拦截不关浮层
    env.invokeSpy.mockClear()
    const lockedDecision: DecisionView = {
      ...cancelableDecision,
      decisionId: 'dec_locked',
      cancelable: false,
    }
    store.applyProjection(
      makeOverlayProjection({
        revision: 2,
        surfaces: [
          makeSurface({
            surfaceId: 'surf_2',
            band: 'modal',
            content: { key: 'decision' },
            decisionId: 'dec_locked',
          }),
        ],
        decisions: [lockedDecision],
      }),
    )
    await nextTick()

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }))
    expect(env.invokeSpy).not.toHaveBeenCalledWith('ui_closeSurface', expect.anything())

    wrapper.unmount()
  })

  it('Tab / Shift+Tab 将焦点约束在栈顶模态浮层内部循环', async () => {
    const store = useShellStore()
    const decision: DecisionView = {
      decisionId: 'dec_trap',
      kind: 'ui',
      title: '焦点陷阱确认',
      actions: [
        { id: 'cancel', label: '取消' },
        { id: 'confirm', label: '确定', tone: 'primary', isDefault: true },
      ],
      expiresAt: 0,
      cancelable: true,
      state: 'pending',
    }
    store.applyProjection(
      makeOverlayProjection({
        surfaces: [
          makeSurface({
            surfaceId: 'surf_trap',
            band: 'modal',
            content: { key: 'decision' },
            decisionId: 'dec_trap',
          }),
        ],
        decisions: [decision],
      }),
    )

    const wrapper = mount(OverlayApp, {
      attachTo: document.body,
      global: { plugins: [env.pinia] },
    })
    await nextTick()

    // happy-dom 不计算布局宽高，模拟可见按钮的 clientRects 供焦点陷阱过滤通过
    const buttons = Array.from(wrapper.element.querySelectorAll<HTMLButtonElement>('[data-surface-id] button'))
    expect(buttons.length).toBeGreaterThanOrEqual(3)
    for (const btn of buttons) {
      btn.getClientRects = () => ({ length: 1 }) as DOMRectList
    }

    const first = buttons[0]!
    const last = buttons[buttons.length - 1]!

    // 末元素按 Tab 回到首元素
    last.focus()
    expect(document.activeElement).toBe(last)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', cancelable: true }))
    expect(document.activeElement).toBe(first)

    // 首元素按 Shift+Tab 回到末元素
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, cancelable: true }))
    expect(document.activeElement).toBe(last)

    wrapper.unmount()
  })

  it('未知浮层内容键渲染 UnknownSurface 显式失败占位而非空白遮罩', async () => {
    const store = useShellStore()
    const unknownSurface = makeSurface({
      surfaceId: 'surf_unknown',
      band: 'modal',
      content: { key: 'nonexistent-surface' } as unknown as SurfaceSpec['content'],
    })
    store.applyProjection(makeOverlayProjection({ surfaces: [unknownSurface] }))

    const wrapper = mount(OverlayApp, {
      attachTo: document.body,
      global: { plugins: [env.pinia] },
    })
    await nextTick()

    expect(wrapper.find('[data-testid="unknown-surface"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('无法打开此面板')

    wrapper.unmount()
  })
})
