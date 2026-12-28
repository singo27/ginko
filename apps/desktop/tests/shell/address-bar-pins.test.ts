/**
 * 地址栏 Agent/授权双图标角标与常驻工具配置回归单测：
 * - 验证 `normalizeAddressBarPins` / `isAddressBarPinKey` 的默认值、局部合并与脏数据容错；
 * - 验证 AddressBar / InboxCapsule / AppearanceSection / ToolbarItemMenuDialog / styles.css 的结构与安全兜底。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  ADDRESS_BAR_PIN_KEYS,
  DEFAULT_ADDRESS_BAR_PINS,
  isAddressBarPinKey,
  normalizeAddressBarPins,
} from '@ginko/desktop-contracts'

const shellDir = join(dirname(fileURLToPath(import.meta.url)), '../../src/shell')

function readShell(relativePath: string): string {
  return readFileSync(join(shellDir, relativePath), 'utf8')
}

function readShellCss(): string {
  return readShell('styles.css').replace(/@import\s+['"](\.\/styles\/[^'"]+)['"]\s*;/g, (_match, rel: string) =>
    readShell(rel),
  )
}

describe('地址栏图标化角标与常驻工具配置', () => {
  it('normalizeAddressBarPins 缺省回退默认配置并过滤非法值', () => {
    expect(normalizeAddressBarPins(undefined)).toEqual(DEFAULT_ADDRESS_BAR_PINS)
    expect(normalizeAddressBarPins(null)).toEqual(DEFAULT_ADDRESS_BAR_PINS)
    expect(normalizeAddressBarPins({ agent: true, inbox: true, bookmarks: false, history: 'yes' })).toEqual({
      ...DEFAULT_ADDRESS_BAR_PINS,
      agent: true,
      inbox: true,
      bookmarks: false,
    })
    expect(isAddressBarPinKey('agent')).toBe(true)
    expect(isAddressBarPinKey('inbox')).toBe(true)
    expect(isAddressBarPinKey('unknown')).toBe(false)
  })

  it('AddressBar 与 InboxCapsule 升级为统一 28×28 图标 + 状态角标，不再渲染旧文字胶囊', () => {
    const addressBar = readShell('components/browser/AddressBar.vue')
    const inbox = readShell('components/layout/InboxCapsule.vue')
    const styles = readShellCss()

    expect(addressBar).not.toContain('shell-capsule-agent')
    expect(inbox).not.toContain('shell-capsule-inbox')
    expect(styles).not.toContain('.shell-capsule-agent')
    expect(styles).not.toContain('.shell-capsule-inbox')
    expect(styles).not.toContain('animate-pulse')

    expect(addressBar).toContain('data-testid="agent-tabs-button"')
    expect(addressBar).toContain('data-testid="agent-tabs-badge"')
    expect(addressBar).toContain('data-testid="address-scheme-button"')
    expect(addressBar).toContain(
      'showAgentButton = computed(() => agentTabs.value.length > 0 || addressBarPins.value.agent)',
    )
    expect(addressBar).toContain('showInboxButton = computed(() => inboxCount.value > 0 || addressBarPins.value.inbox)')
    expect(addressBar).toContain(
      'showDownloadsButton = computed(() => downloads.value.length > 0 || addressBarPins.value.downloads)',
    )

    expect(inbox).toContain('data-testid="inbox-button"')
    expect(inbox).toContain('data-testid="inbox-badge"')
    expect(inbox).toContain('shell-icon-badge-breath')
    expect(inbox).toContain('hasPending.value || props.alwaysShow')

    expect(styles).toContain('@keyframes shell-badge-breath')
    expect(styles).toContain('.shell-icon-badge-breath::after')
  })

  it('AppearanceSection 暴露全部地址栏常驻开关，ToolbarItemMenuDialog 挂入 overlay 注册表', () => {
    const appearance = readShell('components/settings/sections/AppearanceSection.vue')
    const registry = readShell('overlay-registry.ts')
    const menu = readShell('components/dialogs/ToolbarItemMenuDialog.vue')

    expect(appearance).toContain('data-testid="address-bar-pins-card"')
    expect(appearance).toContain('data-testid="reset-address-bar-pins"')
    for (const key of ADDRESS_BAR_PIN_KEYS) {
      expect(appearance).toContain(`key: '${key}'`)
    }

    expect(registry).toContain("'popover:toolbar-item-menu': ToolbarItemMenuDialog")
    expect(menu).toContain('data-testid="toolbar-item-menu-popover"')
    expect(menu).toContain('data-testid="toolbar-menu-toggle-pin"')
    expect(menu).toContain('data-testid="toolbar-menu-customize"')
  })
})
