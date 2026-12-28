// @vitest-environment happy-dom
/**
 * `DecisionDialog.vue` 无头组件挂载测试：
 * 覆盖 Enter 默认动作（IME 组合态拦截 + `requiresReason` 必填拦截不误退到取消）、
 * `cancelable: false` 隐藏关闭钮与阻断背景点击、以及 `trust: 'untrusted'` 网页警示条。
 */
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { DecisionView } from '@ginko/desktop-contracts'
import DecisionDialog from '../../../src/shell/components/dialogs/DecisionDialog.vue'
import { useShellStore } from '../../../src/shell/store'
import { installMockShellBridge, makeOverlayProjection, makeSurface, type MockShellEnv } from './helpers'

describe('DecisionDialog.vue 组件挂载行为', () => {
  let env: MockShellEnv

  beforeEach(() => {
    env = installMockShellBridge('overlay')
  })

  afterEach(() => {
    env.cleanup()
    document.body.innerHTML = ''
  })

  it('Enter 触发默认动作，但在 IME 组合期间与缺少必填理由时严格阻断', async () => {
    const store = useShellStore()
    const decision: DecisionView = {
      decisionId: 'dec_reason',
      kind: 'security',
      title: '高危动作确认',
      message: '即将执行写操作',
      actions: [
        { id: 'cancel', label: '取消' },
        { id: 'approve', label: '确认执行', tone: 'danger', isDefault: true, requiresReason: true },
      ],
      expiresAt: 0,
      cancelable: true,
      state: 'pending',
    }
    const surface = makeSurface({
      surfaceId: 'surf_dec',
      band: 'modal',
      trust: 'untrusted',
      content: { key: 'decision' },
      decisionId: 'dec_reason',
    })
    store.applyProjection(makeOverlayProjection({ surfaces: [surface], decisions: [decision] }))

    const wrapper = mount(DecisionDialog, {
      props: { surface },
      attachTo: document.body,
      global: { plugins: [env.pinia] },
    })
    await nextTick()

    expect(wrapper.find('[data-testid="decision-untrusted"]').exists()).toBe(true)
    const approveBtn = wrapper.find('[data-testid="decision-action-approve"]')
    expect(approveBtn.attributes('disabled')).toBeDefined()

    // 理由为空时按 Enter：绝不能回退触发「取消」动作
    const card = wrapper.find('[role="dialog"]')
    await card.trigger('keydown', { key: 'Enter', isComposing: false })
    expect(env.invokeSpy).not.toHaveBeenCalledWith('ui_resolveDecision', expect.anything())

    // 填写理由后，IME 组合中的 Enter 仍不触发
    const reasonInput = wrapper.find('[data-testid="decision-reason"]')
    await reasonInput.setValue('审批通过：对账核验')
    expect(approveBtn.attributes('disabled')).toBeUndefined()

    await card.trigger('keydown', { key: 'Enter', isComposing: true })
    expect(env.invokeSpy).not.toHaveBeenCalledWith('ui_resolveDecision', expect.anything())

    // 非 IME 组合下在卡片（非 textarea）按 Enter 触发默认动作并附带理由
    await card.trigger('keydown', { key: 'Enter', isComposing: false })
    expect(env.invokeSpy).toHaveBeenCalledWith('ui_resolveDecision', {
      decisionId: 'dec_reason',
      actionId: 'approve',
      reason: '审批通过：对账核验',
    })

    wrapper.unmount()
  })

  it('cancelable=false 时隐藏关闭按钮且点外不关闭', async () => {
    const store = useShellStore()
    const decision: DecisionView = {
      decisionId: 'dec_strict',
      kind: 'security',
      title: '强制安全确认',
      actions: [{ id: 'deny', label: '拒绝', tone: 'danger' }],
      expiresAt: 0,
      cancelable: false,
      state: 'pending',
    }
    const surface = makeSurface({
      surfaceId: 'surf_strict',
      band: 'critical',
      dismissal: { esc: false, outside: 'close', closeButton: false },
      content: { key: 'decision' },
      decisionId: 'dec_strict',
    })
    store.applyProjection(makeOverlayProjection({ surfaces: [surface], decisions: [decision] }))

    const wrapper = mount(DecisionDialog, {
      props: { surface },
      global: { plugins: [env.pinia] },
    })
    await nextTick()

    expect(wrapper.find('[data-testid="decision-close"]').exists()).toBe(false)
    await wrapper.find('[data-testid="decision-dialog"]').trigger('mousedown')
    expect(env.invokeSpy).not.toHaveBeenCalledWith('ui_closeSurface', expect.anything())

    wrapper.unmount()
  })
})
