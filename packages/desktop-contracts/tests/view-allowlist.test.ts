/** overlay / notice 能力白名单：身份编辑器只读代理池，不得从浮层建改删配置。 */
import { describe, expect, it } from 'vitest'
import { isCapabilityAllowedForViewKind } from '../src/view-allowlist'

describe('viewKind 能力白名单', () => {
  it('chrome 放行全部人侧能力', () => {
    expect(isCapabilityAllowedForViewKind('chrome', 'proxy_profile_list')).toBe(true)
    expect(isCapabilityAllowedForViewKind('chrome', 'proxy_profile_create')).toBe(true)
    expect(isCapabilityAllowedForViewKind('chrome', 'tab_close')).toBe(true)
  })

  it('overlay 可列出代理配置、操作 Agent 气泡与悬浮查找，不可建改删配置池或重排标签', () => {
    expect(isCapabilityAllowedForViewKind('overlay', 'proxy_profile_list')).toBe(true)
    expect(isCapabilityAllowedForViewKind('overlay', 'session_create')).toBe(true)
    expect(isCapabilityAllowedForViewKind('overlay', 'session_update')).toBe(true)
    expect(isCapabilityAllowedForViewKind('overlay', 'session_inspectExposure')).toBe(true)
    expect(isCapabilityAllowedForViewKind('overlay', 'tab_close')).toBe(true)
    expect(isCapabilityAllowedForViewKind('overlay', 'find_update')).toBe(true)
    expect(isCapabilityAllowedForViewKind('overlay', 'proxy_profile_create')).toBe(false)
    expect(isCapabilityAllowedForViewKind('overlay', 'proxy_profile_update')).toBe(false)
    expect(isCapabilityAllowedForViewKind('overlay', 'proxy_profile_delete')).toBe(false)
    expect(isCapabilityAllowedForViewKind('overlay', 'tab_reorder')).toBe(false)
    expect(isCapabilityAllowedForViewKind('overlay', 'password_resolvePrompt')).toBe(true)
    expect(isCapabilityAllowedForViewKind('overlay', 'password_applyAutofill')).toBe(true)
    expect(isCapabilityAllowedForViewKind('overlay', 'password_remove')).toBe(false)
    expect(isCapabilityAllowedForViewKind('overlay', 'password_reveal')).toBe(false)
    expect(isCapabilityAllowedForViewKind('overlay', 'password_save')).toBe(false)
    expect(isCapabilityAllowedForViewKind('overlay', 'pkg_store_preview')).toBe(true)
    expect(isCapabilityAllowedForViewKind('overlay', 'pkg_install')).toBe(true)
    expect(isCapabilityAllowedForViewKind('overlay', 'pkg_upgrade')).toBe(true)
    expect(isCapabilityAllowedForViewKind('overlay', 'pkg_start')).toBe(false)
    expect(isCapabilityAllowedForViewKind('overlay', 'pkg_uninstall')).toBe(false)
  })

  it('notice 只允许关闭/展开提示与报错', () => {
    expect(isCapabilityAllowedForViewKind('notice', 'notice_dismiss')).toBe(true)
    expect(isCapabilityAllowedForViewKind('notice', 'notice_setExpanded')).toBe(true)
    expect(isCapabilityAllowedForViewKind('notice', 'shell_reportError')).toBe(true)
    expect(isCapabilityAllowedForViewKind('notice', 'proxy_profile_list')).toBe(false)
    expect(isCapabilityAllowedForViewKind('notice', 'tab_close')).toBe(false)
  })
})
