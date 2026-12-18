/** overlay / notice 能力白名单：身份编辑器只读代理池，不得从浮层建改删配置。 */
import { describe, expect, it } from 'vitest'
import { isCapabilityAllowedForViewKind } from '../src/view-allowlist'

describe('viewKind 能力白名单', () => {
  it('chrome 放行全部人侧能力', () => {
    expect(isCapabilityAllowedForViewKind('chrome', 'proxy.profile.list')).toBe(true)
    expect(isCapabilityAllowedForViewKind('chrome', 'proxy.profile.create')).toBe(true)
    expect(isCapabilityAllowedForViewKind('chrome', 'tab.close')).toBe(true)
  })

  it('overlay 可列出代理配置、操作 Agent 气泡与悬浮查找，不可建改删配置池或重排标签', () => {
    expect(isCapabilityAllowedForViewKind('overlay', 'proxy.profile.list')).toBe(true)
    expect(isCapabilityAllowedForViewKind('overlay', 'session.create')).toBe(true)
    expect(isCapabilityAllowedForViewKind('overlay', 'session.update')).toBe(true)
    expect(isCapabilityAllowedForViewKind('overlay', 'session.inspectExposure')).toBe(true)
    expect(isCapabilityAllowedForViewKind('overlay', 'tab.close')).toBe(true)
    expect(isCapabilityAllowedForViewKind('overlay', 'find.update')).toBe(true)
    expect(isCapabilityAllowedForViewKind('overlay', 'proxy.profile.create')).toBe(false)
    expect(isCapabilityAllowedForViewKind('overlay', 'proxy.profile.update')).toBe(false)
    expect(isCapabilityAllowedForViewKind('overlay', 'proxy.profile.delete')).toBe(false)
    expect(isCapabilityAllowedForViewKind('overlay', 'tab.reorder')).toBe(false)
    expect(isCapabilityAllowedForViewKind('overlay', 'password.resolvePrompt')).toBe(true)
    expect(isCapabilityAllowedForViewKind('overlay', 'password.applyAutofill')).toBe(true)
    expect(isCapabilityAllowedForViewKind('overlay', 'password.remove')).toBe(false)
    expect(isCapabilityAllowedForViewKind('overlay', 'password.reveal')).toBe(false)
    expect(isCapabilityAllowedForViewKind('overlay', 'password.save')).toBe(false)
  })

  it('notice 只允许关闭/展开提示与报错', () => {
    expect(isCapabilityAllowedForViewKind('notice', 'notice.dismiss')).toBe(true)
    expect(isCapabilityAllowedForViewKind('notice', 'notice.setExpanded')).toBe(true)
    expect(isCapabilityAllowedForViewKind('notice', 'shell.reportError')).toBe(true)
    expect(isCapabilityAllowedForViewKind('notice', 'proxy.profile.list')).toBe(false)
    expect(isCapabilityAllowedForViewKind('notice', 'tab.close')).toBe(false)
  })
})
