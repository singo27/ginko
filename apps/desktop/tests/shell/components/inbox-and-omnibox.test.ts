// @vitest-environment happy-dom
/**
 * `InboxDialog.vue` 与 `OmniboxDropdownDialog.vue` 无头组件挂载测试：
 * 覆盖收件箱借用申请 / 六要素确认卡（`platform.write` 强制展开）渲染，以及
 * 地址栏下拉浮层的跨身份纵深过滤与 `@pointerdown.prevent` 非夺焦交互。
 */
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConfirmationSummary, OmniboxSuggestionItem } from '@ginko/desktop-contracts'
import PageViewport from '../../../src/shell/components/browser/PageViewport.vue'
import InboxDialog from '../../../src/shell/components/dialogs/InboxDialog.vue'
import OmniboxDropdownDialog from '../../../src/shell/components/dialogs/OmniboxDropdownDialog.vue'
import PairingOnboardingCard from '../../../src/shell/components/settings/sections/PairingOnboardingCard.vue'
import { useShellStore } from '../../../src/shell/store'
import { installMockShellBridge, makeOverlayProjection, makeSession, makeSurface, type MockShellEnv } from './helpers'

describe('InboxDialog.vue 与 OmniboxDropdownDialog.vue 组件挂载行为', () => {
  let env: MockShellEnv

  beforeEach(() => {
    env = installMockShellBridge('overlay')
  })

  afterEach(() => {
    env.cleanup()
    document.body.innerHTML = ''
  })

  it('InboxDialog 渲染借用申请写保护提示与 platform.write 强制展开六要素确认卡', async () => {
    const store = useShellStore()
    const writeCard: ConfirmationSummary = {
      confirmationId: 'conf_1',
      capability: 'platform_submitOrder',
      tier: 'platform.write',
      clientId: 'cli_1',
      clientDisplayName: 'Claude Code',
      sessionId: 'ses_1',
      sessionName: '主力身份',
      sessionColor: 'teal',
      origin: 'https://shop.example.com',
      createdAt: 1_700_000_000_000,
      expiresAt: 1_700_000_300_000,
      longTermAllowed: false,
      onceAllowed: true,
      writeGateStatus: 'entity_bound_no_endpoints',
      sixElements: {
        whatToDo: '提交营销投放预算修改',
        targetScope: '主力身份 · shop.example.com',
        tierAndSideEffect: '平台写操作（不可逆）',
        undoOrCompensate: '需手动回撤预算',
        paramsRedacted: '{"budget": 500}',
        triggeredBy: 'Claude Code',
      },
    }
    env.invokeSpy.mockImplementation(async (channel: string) => {
      if (channel === 'confirmation_list') {
        return { ok: true, data: { confirmations: [writeCard] } }
      }
      if (channel === 'lend_listRequests') {
        return {
          ok: true,
          data: {
            requests: [
              {
                tabId: 'tab_lend_1',
                sessionId: 'ses_1',
                clientId: 'cli_1',
                clientDisplayName: 'Codex',
                title: '店铺后台',
                url: 'https://shop.example.com/admin',
                reason: '检查订单',
                requestedAt: 1_700_000_000_000,
                writeGateStatus: 'entity_bound_no_endpoints',
              },
            ],
          },
        }
      }
      if (channel === 'needsHuman_list') {
        return { ok: true, data: { items: [] } }
      }
      if (channel === 'decision_listPending') {
        return { ok: true, data: { decisions: [] } }
      }
      return { ok: true, data: {} }
    })

    const surface = makeSurface({
      surfaceId: 'surf_inbox',
      band: 'float',
      content: { key: 'inbox' },
    })
    store.applyProjection(makeOverlayProjection({ surfaces: [surface], inboxCount: 2 }))

    const wrapper = mount(InboxDialog, {
      props: { surface },
      global: { plugins: [env.pinia] },
    })
    await nextTick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await nextTick()

    expect(wrapper.find('[data-testid="lend-request"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="lend-write-gate-warning"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="card-write-gate-warning"]').exists()).toBe(true)
    // platform.write 确认卡必须强制展开六要素且不展示长期授权按钮
    expect(wrapper.text()).toContain('提交营销投放预算修改')
    expect(wrapper.text()).toContain('{"budget": 500}')
    expect(wrapper.find('[data-testid="approve-once"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="approve-forever"]').exists()).toBe(false)

    await wrapper.find('[data-testid="approve-once"]').trigger('click')
    await vi.waitFor(() => {
      expect(env.invokeSpy).toHaveBeenCalledWith('confirmation_approve', {
        confirmationId: 'conf_1',
        mode: 'once',
      })
    })

    wrapper.unmount()
  })

  it('OmniboxDropdownDialog 纵深过滤跨身份候选，并在 pointerdown 上阻止夺焦后触发跳转', async () => {
    const store = useShellStore()
    const items: OmniboxSuggestionItem[] = [
      {
        id: 'tab:tab_a',
        kind: 'tab',
        tabId: 'tab_a',
        sessionId: 'ses_1',
        title: '本身份标签',
        subtitle: 'https://a.example.com',
      },
      {
        id: 'tab:tab_leak',
        kind: 'tab',
        tabId: 'tab_leak',
        sessionId: 'ses_other',
        title: '跨身份隐私标签',
        subtitle: 'https://secret.example.com',
      },
      {
        id: 'action-search:ginko',
        kind: 'action-search',
        rawInput: 'ginko',
        query: 'ginko',
        title: 'ginko',
        subtitle: 'Bing 搜索',
      },
    ]
    const surface = makeSurface({
      surfaceId: 'surf_omnibox',
      band: 'float',
      content: {
        key: 'omnibox',
        props: {
          sessionId: 'ses_1',
          activeIndex: 0,
          items,
        },
      },
    })
    store.applyProjection(
      makeOverlayProjection({
        activeSessionId: 'ses_1',
        sessions: [makeSession('ses_1', '身份 A'), makeSession('ses_other', '身份 B')],
        surfaces: [surface],
      }),
    )

    const wrapper = mount(OmniboxDropdownDialog, {
      props: { surface },
      attachTo: document.body,
      global: { plugins: [env.pinia] },
    })
    await nextTick()

    const rendered = wrapper.findAll('[data-testid="omnibox-suggestion"]')
    expect(rendered).toHaveLength(2)
    expect(wrapper.text()).not.toContain('跨身份隐私标签')

    // 验证根容器 pointerdown 阻止默认夺焦
    const rootEvent = new Event('pointerdown', { cancelable: true })
    wrapper.find('[data-testid="omnibox-dropdown"]').element.dispatchEvent(rootEvent)
    expect(rootEvent.defaultPrevented).toBe(true)

    // 点击本身份标签建议：先关闭浮层再调用 tab_activate
    await rendered[0]!.trigger('click')
    await vi.waitFor(() => {
      expect(env.invokeSpy).toHaveBeenCalledWith('ui_closeSurface', { surfaceId: 'surf_omnibox' })
      expect(env.invokeSpy).toHaveBeenCalledWith('tab_activate', { tabId: 'tab_a', sessionId: 'ses_1' })
    })

    wrapper.unmount()
  })

  it('InboxDialog 拖拽按 rAF 合批连续 pointermove 位移并在 pointerup 冲刷尾差', async () => {
    const rafQueue: FrameRequestCallback[] = []
    const origRaf = globalThis.requestAnimationFrame
    const origCancel = globalThis.cancelAnimationFrame
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    }) as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame
    try {
      const store = useShellStore()
      env.invokeSpy.mockResolvedValue({ ok: true, data: { confirmations: [], requests: [], items: [], decisions: [] } })
      const surface = makeSurface({
        surfaceId: 'surf_inbox_drag',
        band: 'float',
        content: { key: 'inbox' },
      })
      store.applyProjection(makeOverlayProjection({ surfaces: [surface] }))
      const wrapper = mount(InboxDialog, {
        props: { surface },
        attachTo: document.body,
        global: { plugins: [env.pinia] },
      })
      await nextTick()
      env.invokeSpy.mockClear()

      const header = wrapper.find('[title="按住拖动面板位置"]')
      const down = new MouseEvent('pointerdown', { button: 0, screenX: 100, screenY: 100, bubbles: true })
      header.element.dispatchEvent(down)

      // 同一帧内 3 次 pointermove 仅触发 1 次 rAF 排队，合并总位移 (30, 15)
      window.dispatchEvent(new MouseEvent('pointermove', { screenX: 110, screenY: 105 }))
      window.dispatchEvent(new MouseEvent('pointermove', { screenX: 120, screenY: 110 }))
      window.dispatchEvent(new MouseEvent('pointermove', { screenX: 130, screenY: 115 }))
      expect(rafQueue).toHaveLength(1)
      expect(env.invokeSpy).not.toHaveBeenCalledWith('ui_moveSurface', expect.anything())

      rafQueue.shift()!(16)
      expect(env.invokeSpy).toHaveBeenCalledTimes(1)
      expect(env.invokeSpy).toHaveBeenCalledWith('ui_moveSurface', {
        surfaceId: 'surf_inbox_drag',
        delta: { x: 30, y: 15 },
      })

      // 松手前的尾差在 pointerup 立即同步冲刷，不丢像素
      window.dispatchEvent(new MouseEvent('pointermove', { screenX: 135, screenY: 119 }))
      window.dispatchEvent(new MouseEvent('pointerup'))
      expect(env.invokeSpy).toHaveBeenCalledWith('ui_moveSurface', {
        surfaceId: 'surf_inbox_drag',
        delta: { x: 5, y: 4 },
      })
      wrapper.unmount()
    } finally {
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCancel
    }
  })

  it('PairingOnboardingCard 第 1 步暴露独立复制一次性令牌按钮，且提示词零明文令牌', async () => {
    const copied: string[] = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => copied.push(text) },
    })
    const store = useShellStore()
    store.applyProjection({
      ...makeOverlayProjection(),
      viewKind: 'chrome',
      app: {
        name: 'Ginko',
        version: '0.6.0',
        platform: 'linux',
        effectiveTheme: 'light',
        isDefaultBrowser: false,
        defaultBrowserPrompted: false,
        preferences: {
          bookmarkBarVisible: false,
          searchEngineTemplate: 'https://www.bing.com/search?q=%s',
          homeUrl: '',
          themePreference: 'system',
          uiScale: 1,
          closeBehavior: 'tray',
        },
        startedPackageIds: [],
        mcpSocketPath: '/tmp/ginko.sock',
        mcpBridgePath: '/tmp/ginko-mcp.cjs',
        mcpHttpUrl: 'http://127.0.0.1:47821/mcp',
        lastRunClean: true,
        trayAvailable: false,
      },
      window: {
        windowId: 'win_1',
        activeSessionId: 'ses_1',
        tabs: [],
        activeTabId: null,
        maxVisibleTabsPerSession: 50,
        activeTabBookmarked: false,
        viewMode: { kind: 'settings', section: 'pairing' },
        surfaces: [],
        loading: false,
        canGoBack: false,
        canGoForward: false,
        find: { open: false, query: '', matches: 0, activeMatchOrdinal: 0 },
        agentTabs: [],
        downloads: [],
        bookmarksRevision: 0,
        mirroringTabId: null,
        inboxCount: 0,
        runningCount: 0,
        decisions: [],
      },
      windows: [],
    } as never)

    const secretToken = 'ginko_pat_onboarding_copy_test_xyz'
    env.invokeSpy.mockImplementation(async (channel: string) => {
      if (channel === 'pairing_create') {
        return { ok: true, data: { clientId: 'cli_new', token: secretToken, tokenSha256: 'abc' } }
      }
      if (channel === 'pairing_list') {
        return { ok: true, data: { pairings: [] } }
      }
      return { ok: true, data: {} }
    })

    const wrapper = mount(PairingOnboardingCard, {
      props: { sessions: [makeSession('ses_1', '主力身份')], defaultSessionId: 'ses_1' },
      global: { plugins: [env.pinia] },
    })

    await wrapper.find('[data-testid="create-pairing"]').trigger('click')
    await vi.waitFor(() => {
      expect(wrapper.find('[data-testid="copy-onboarding-token"]').exists()).toBe(true)
    })
    const promptText = wrapper.find('[data-testid="ai-setup-prompt"]').text()
    expect(promptText).not.toContain(secretToken)
    expect(promptText).not.toContain('Authorization: Bearer')

    await wrapper.find('[data-testid="copy-onboarding-token"]').trigger('click')
    expect(copied).toContain(secretToken)
    wrapper.unmount()
  })

  it('PageViewport 的 scaleEpoch 仅取 window.__ginkoScaleEpoch 不被快照抢跑，且 DevTools 拖拽走 shellUi devtools_resize', async () => {
    const win = window as Window & { __ginkoScaleEpoch?: number }
    const prevEpoch = win.__ginkoScaleEpoch
    win.__ginkoScaleEpoch = 0
    try {
      const store = useShellStore()
      store.applyProjection({
        viewKind: 'chrome',
        revision: 2,
        app: {
          name: 'Ginko',
          version: '0.6.0',
          platform: 'linux',
          effectiveTheme: 'light',
          isDefaultBrowser: false,
          defaultBrowserPrompted: false,
          preferences: {
            bookmarkBarVisible: false,
            searchEngineTemplate: 'https://www.bing.com/search?q=%s',
            homeUrl: '',
            themePreference: 'system',
            uiScale: 1.25,
            closeBehavior: 'tray',
          },
          startedPackageIds: [],
          mcpSocketPath: '/tmp/ginko.sock',
          mcpBridgePath: '/tmp/ginko-mcp.cjs',
          lastRunClean: true,
          trayAvailable: false,
        },
        sessions: [makeSession('ses_1', '主力身份')],
        windows: [],
        window: {
          windowId: 'win_1',
          activeSessionId: 'ses_1',
          tabs: [],
          activeTabId: 'tab_1',
          maxVisibleTabsPerSession: 50,
          activeTabBookmarked: false,
          viewMode: { kind: 'browse' },
          surfaces: [],
          loading: false,
          canGoBack: false,
          canGoForward: false,
          find: { open: false, query: '', matches: 0, activeMatchOrdinal: 0 },
          agentTabs: [],
          downloads: [],
          bookmarksRevision: 0,
          mirroringTabId: null,
          inboxCount: 0,
          runningCount: 0,
          decisions: [],
          scaleEpoch: 5,
          devTools: { open: true, dock: 'right', sizePx: 420, appliedSizePx: 420, tabId: 'tab_1' },
        },
      } as never)

      const wrapper = mount(PageViewport, {
        attachTo: document.body,
        global: { plugins: [env.pinia] },
      })
      await nextTick()

      // 首帧上报必须携带 window.__ginkoScaleEpoch=0，绝不被 snapshot.window.scaleEpoch=5 抢跑覆盖
      expect(env.invokeSpy).toHaveBeenCalledWith('layout_reportViewport', expect.objectContaining({ scaleEpoch: 0 }))

      // 拖拽 DevTools 分隔条必须走 devtools_resize（shell-ipc），绝不走 ControlGate devtools_toggle
      env.invokeSpy.mockClear()
      const handle = wrapper.find('[data-testid="devtools-split-handle"]')
      expect(handle.exists()).toBe(true)
      handle.element.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 600, bubbles: true }))
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: 500 }))
      window.dispatchEvent(new MouseEvent('pointerup'))

      expect(env.invokeSpy).toHaveBeenCalledWith('devtools_resize', expect.objectContaining({ commit: true }))
      expect(env.invokeSpy).not.toHaveBeenCalledWith('devtools_toggle', expect.anything())
      wrapper.unmount()
    } finally {
      if (prevEpoch === undefined) delete win.__ginkoScaleEpoch
      else win.__ginkoScaleEpoch = prevEpoch
    }
  })
})
