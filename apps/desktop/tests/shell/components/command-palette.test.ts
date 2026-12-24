// @vitest-environment happy-dom
/**
 * `CommandPalette.vue` 无头组件挂载测试：
 * 覆盖 macOS `⌘K` vs Windows/Linux `Ctrl+K` 快捷键徽章切换、键盘上下导航与 IME 组合态守卫。
 */
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import CommandPalette from '../../../src/shell/components/dialogs/CommandPalette.vue'
import { useShellStore } from '../../../src/shell/store'
import {
  installMockShellBridge,
  makeOverlayProjection,
  makeSession,
  makeSurface,
  makeTab,
  type MockShellEnv,
} from './helpers'

describe('CommandPalette.vue 组件挂载行为', () => {
  let env: MockShellEnv

  beforeEach(() => {
    env = installMockShellBridge('overlay')
  })

  afterEach(() => {
    env.cleanup()
    document.body.innerHTML = ''
  })

  it('按宿主平台渲染 ⌘K（macOS）与 Ctrl+K（Windows / Linux）快捷键徽章', async () => {
    const store = useShellStore()
    const surface = makeSurface({
      surfaceId: 'surf_palette',
      band: 'modal',
      content: { key: 'identity-switcher' },
    })
    store.applyProjection(
      makeOverlayProjection({
        revision: 1,
        platform: 'macos',
        surfaces: [surface],
      }),
    )

    const wrapper = mount(CommandPalette, {
      props: { surface },
      global: { plugins: [env.pinia] },
    })
    await nextTick()
    expect(wrapper.find('[data-testid="command-palette-shortcut"]').text()).toBe('⌘K')

    store.applyProjection(
      makeOverlayProjection({
        revision: 2,
        platform: 'windows',
        surfaces: [surface],
      }),
    )
    await nextTick()
    expect(wrapper.find('[data-testid="command-palette-shortcut"]').text()).toBe('Ctrl+K')

    store.applyProjection(
      makeOverlayProjection({
        revision: 3,
        platform: 'linux',
        surfaces: [surface],
      }),
    )
    await nextTick()
    expect(wrapper.find('[data-testid="command-palette-shortcut"]').text()).toBe('Ctrl+K')

    wrapper.unmount()
  })

  it('支持 ↑↓ 导航与 Enter 跳转，并在 IME 组合输入期间阻断误触发', async () => {
    const store = useShellStore()
    const surface = makeSurface({
      surfaceId: 'surf_palette',
      band: 'modal',
      content: { key: 'identity-switcher' },
    })
    const sessions = [makeSession('ses_1', '主力账号'), makeSession('ses_2', '财务隔离')]
    const tabs = [makeTab('tab_1', 'ses_1', 'https://docs.example.com', '设计文档', { active: true })]
    store.applyProjection(
      makeOverlayProjection({
        platform: 'linux',
        activeSessionId: 'ses_1',
        sessions,
        tabs,
        surfaces: [surface],
      }),
    )

    const wrapper = mount(CommandPalette, {
      props: { surface },
      attachTo: document.body,
      global: { plugins: [env.pinia] },
    })
    await nextTick()

    const input = wrapper.find('[data-testid="identity-switcher-filter"]')
    const items = wrapper.findAll('[data-testid="command-palette-item"]')
    expect(items.length).toBeGreaterThanOrEqual(3)
    expect(items[0]?.attributes('aria-selected')).toBe('true')

    // IME 组合期间 ArrowDown / Enter 不切换高亮也不触发命令
    await input.trigger('keydown', { key: 'ArrowDown', isComposing: true })
    expect(wrapper.findAll('[data-testid="command-palette-item"]')[0]?.attributes('aria-selected')).toBe('true')
    await input.trigger('keydown', { key: 'Enter', keyCode: 229 })
    expect(env.invokeSpy).not.toHaveBeenCalledWith('session_switch', expect.anything())

    // 正常 ArrowDown 选中「财务隔离」并 Enter 触发 session_switch
    await input.trigger('keydown', { key: 'ArrowDown' })
    expect(wrapper.findAll('[data-testid="command-palette-item"]')[1]?.attributes('aria-selected')).toBe('true')
    await input.trigger('keydown', { key: 'Enter' })

    await vi.waitFor(() => {
      expect(env.invokeSpy).toHaveBeenCalledWith('session_switch', { sessionId: 'ses_2' })
    })

    wrapper.unmount()
  })
})
