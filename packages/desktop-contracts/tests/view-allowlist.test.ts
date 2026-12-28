/** chrome / overlay 双渲染器能力与 shell-ipc 白名单。 */
import { describe, expect, it } from 'vitest'
import { isShellUiAllowedForViewKind } from '../src/shell-ui'
import { isCapabilityAllowedForViewKind } from '../src/view-allowlist'

describe('viewKind 能力白名单', () => {
  it('chrome 放行全部人侧能力与 shell-ui 操作', () => {
    expect(isCapabilityAllowedForViewKind('chrome', 'proxy_profile_list')).toBe(true)
    expect(isCapabilityAllowedForViewKind('chrome', 'proxy_profile_create')).toBe(true)
    expect(isCapabilityAllowedForViewKind('chrome', 'tab_close')).toBe(true)
    expect(isShellUiAllowedForViewKind('chrome', 'layout_reportViewport')).toBe(true)
    expect(isShellUiAllowedForViewKind('chrome', 'omnibox_sync')).toBe(true)
  })

  it('overlay 合并浮层与通知交互，不可建改删配置池、重排标签或上报主视口', () => {
    expect(isCapabilityAllowedForViewKind('overlay', 'proxy_profile_list')).toBe(true)
    expect(isCapabilityAllowedForViewKind('overlay', 'session_create')).toBe(true)
    expect(isCapabilityAllowedForViewKind('overlay', 'session_update')).toBe(true)
    expect(isCapabilityAllowedForViewKind('overlay', 'session_inspectExposure')).toBe(true)
    expect(isCapabilityAllowedForViewKind('overlay', 'tab_close')).toBe(true)
    expect(isCapabilityAllowedForViewKind('overlay', 'find_update')).toBe(true)
    expect(isCapabilityAllowedForViewKind('overlay', 'notice_dismiss')).toBe(true)
    expect(isCapabilityAllowedForViewKind('overlay', 'notice_setExpanded')).toBe(true)
    expect(isCapabilityAllowedForViewKind('overlay', 'shell_reportError')).toBe(true)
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

    // shell-ui 白名单：overlay 仅允许浮层拖拽/尺寸/点外/气泡右键，禁止上报主视口或驱动 omnibox
    expect(isShellUiAllowedForViewKind('overlay', 'ui_moveSurface')).toBe(true)
    expect(isShellUiAllowedForViewKind('overlay', 'ui_pointerDown')).toBe(true)
    expect(isShellUiAllowedForViewKind('overlay', 'ui_reportSurfaceMetrics')).toBe(true)
    expect(isShellUiAllowedForViewKind('overlay', 'bookmark_showMenu')).toBe(true)
    expect(isShellUiAllowedForViewKind('overlay', 'layout_reportViewport')).toBe(false)
    expect(isShellUiAllowedForViewKind('overlay', 'omnibox_sync')).toBe(false)
    expect(isShellUiAllowedForViewKind('overlay', 'password_showMenu')).toBe(false)
  })
})
