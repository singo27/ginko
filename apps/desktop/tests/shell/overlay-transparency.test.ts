/**
 * 透明平面底板防回归测试（Layer 4 `overlayView` / Layer 5 `noticeView`）：
 * 锁定 `html.shell-overlay-document .shell-root` 必须保持透明，且主壳层底色与 macOS
 * 原生毛玻璃薄纱仅作用于 `html:not(.shell-overlay-document) .shell-root`，防止通知/浮层出现不透明底板。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const shellDir = join(dirname(fileURLToPath(import.meta.url)), '../../src/shell')

function readShell(relativePath: string): string {
  return readFileSync(join(shellDir, relativePath), 'utf8')
}

describe('Layer 4 / Layer 5 透明视图底板隔离', () => {
  it('styles.css 对 html.shell-overlay-document .shell-root 强制透明，且裸 .shell-root 不画背景', () => {
    const css = readShell('styles.css')

    const overlayResetMatch = css.match(
      /html\.shell-overlay-document,\s*html\.shell-overlay-document body,\s*html\.shell-overlay-document #app,\s*html\.shell-overlay-document \.shell-root\s*\{([^}]*)\}/,
    )
    expect(overlayResetMatch).not.toBeNull()
    expect(overlayResetMatch?.[1]).toContain('background: transparent;')

    const bareRootMatch = css.match(/(?:^|\n)\s*\.shell-root\s*\{([^}]*)\}/)
    expect(bareRootMatch).not.toBeNull()
    expect(bareRootMatch?.[1]).toContain('--identity-color:')
    expect(bareRootMatch?.[1]).not.toMatch(/background(?:-color|-image)?\s*:/)

    const chromeCanvasMatch = css.match(/html:not\(\.shell-overlay-document\)\s+\.shell-root\s*\{([^}]*)\}/)
    expect(chromeCanvasMatch).not.toBeNull()
    expect(chromeCanvasMatch?.[1]).toContain('background-color: var(--color-canvas);')

    const vibrancyCanvasMatch = css.match(
      /html:not\(\.shell-overlay-document\)\s+\.shell-root\.shell-vibrancy\s*\{([^}]*)\}/,
    )
    expect(vibrancyCanvasMatch).not.toBeNull()
    expect(vibrancyCanvasMatch?.[1]).toContain('var(--vibrancy-veil)')
  })

  it('NoticeApp 与 OverlayApp 根节点不挂 bg-canvas', () => {
    expect(readShell('NoticeApp.vue')).not.toContain('bg-canvas')
    expect(readShell('OverlayApp.vue')).not.toContain('bg-canvas')
  })

  it('macOS 毛玻璃默认采用低透纱层，并支持四档透明度切换与设置项入口', () => {
    const css = readShell('styles.css')
    expect(css).toContain('--vibrancy-veil: 64%;')
    expect(css).toContain('--vibrancy-veil: 66%;')
    expect(css).toContain('.shell-root.shell-vibrancy.shell-vibrancy-medium')
    expect(css).toContain('.shell-root.shell-vibrancy.shell-vibrancy-high')
    expect(css).toContain('.shell-root.shell-vibrancy.theme-light.shell-vibrancy-medium')
    expect(css).toContain('.shell-root.shell-vibrancy.theme-light.shell-vibrancy-high')

    const appVue = readShell('App.vue')
    expect(appVue).toContain("shellTransparency.value !== 'opaque'")
    expect(appVue).toContain('shell-vibrancy-${shellTransparency.value}')

    const appearanceVue = readShell('components/settings/sections/AppearanceSection.vue')
    expect(appearanceVue).toContain('v-if="platform === \'macos\'"')
    expect(appearanceVue).toContain('data-testid="shell-transparency"')
  })

  it('密码自动填充、保存浮层与地址栏下拉浮层采用实色 bg-card 不透底，且列表卡片清零默认内边距防行高裁切', () => {
    const autofillVue = readShell('components/dialogs/PasswordAutofillDialog.vue')
    expect(autofillVue).toContain('!bg-card')
    expect(autofillVue).toContain('!p-0')

    const omniboxVue = readShell('components/dialogs/OmniboxDropdownDialog.vue')
    expect(omniboxVue).toContain('!bg-card')
    expect(omniboxVue).toContain('!p-0')

    const saveVue = readShell('components/dialogs/PasswordSaveDialog.vue')
    expect(saveVue).toContain('!bg-card')
  })
})
