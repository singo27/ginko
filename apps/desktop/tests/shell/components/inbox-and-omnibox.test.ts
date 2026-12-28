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
import InboxDialog from '../../../src/shell/components/dialogs/InboxDialog.vue'
import OmniboxDropdownDialog from '../../../src/shell/components/dialogs/OmniboxDropdownDialog.vue'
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
})
