/**
 * 透明平面底板防回归测试（Layer 4 `overlayView` / Layer 5 `noticeView`）与样式/CSP 守卫：
 * - 锁定 `html.shell-overlay-document .shell-root` 必须保持透明，且主壳层底色与 macOS
 *   原生毛玻璃薄纱仅作用于 `html:not(.shell-overlay-document) .shell-root`；
 * - 锁定高对比度模式（`forced-colors: active`）命中真实浮层类名，且零死样式残留；
 * - 锁定 `index.html` 默认严格 `connect-src 'self'`，`vite.shell.config.ts` 仅在开发 `serve` 注入 HMR。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { transformShellCsp } from '../../vite.shell.config'

const shellDir = join(dirname(fileURLToPath(import.meta.url)), '../../src/shell')

function readShell(relativePath: string): string {
  return readFileSync(join(shellDir, relativePath), 'utf8')
}

function readShellCss(): string {
  const entry = readShell('styles.css')
  return entry.replace(/@import\s+['"](\.\/styles\/[^'"]+)['"]\s*;/g, (_match, rel: string) => readShell(rel))
}

describe('Layer 4 / Layer 5 透明视图底板隔离', () => {
  it('styles.css 对 html.shell-overlay-document .shell-root 强制透明，且裸 .shell-root 不画背景', () => {
    const css = readShellCss()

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

  it('OverlayApp 根节点不挂 bg-canvas，且 overlay.html 自带透明背景与独立入口', () => {
    const overlayHtml = readShell('overlay.html')
    expect(overlayHtml).toContain('shell-overlay-document')
    expect(overlayHtml).toContain('background: transparent')
    expect(overlayHtml).toContain('./overlay-main.ts')
    expect(readShell('OverlayApp.vue')).not.toContain('bg-canvas')
    expect(readShell('OverlayApp.vue')).toContain('ToastStack')
  })

  it('macOS 毛玻璃默认采用低透纱层，并支持四档透明度切换与设置项入口', () => {
    const css = readShellCss()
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

  it('高对比度模式命中真实浮层类名且已清理无引用死样式', () => {
    const css = readShellCss()
    const forcedMatch = css.match(/@media\s*\(forced-colors:\s*active\)\s*\{([\s\S]*?)\n\s*\}/)
    expect(forcedMatch).not.toBeNull()
    expect(forcedMatch?.[1]).toContain('.shell-popover-card')
    expect(forcedMatch?.[1]).toContain('.shell-floating-panel')
    expect(forcedMatch?.[1]).not.toMatch(/\.shell-popover\s*,/)
    expect(forcedMatch?.[1]).not.toContain('.shell-floating-inbox')

    expect(css).not.toContain('.shell-data-')
    expect(css).not.toContain('.shell-lend-banner')
    expect(css).not.toContain('.shell-popover-backdrop')
  })

  it('index.html 默认严格 connect-src 并在生产构建收紧、开发 serve 放行本地 HMR', () => {
    const html = readShell('index.html')
    expect(html).toContain("connect-src 'self'")
    expect(html).not.toContain('127.0.0.1:5173')

    const devHtml = transformShellCsp(html, 'serve')
    expect(devHtml).toContain("connect-src 'self' ws: http://127.0.0.1:5173")

    const prodHtml = transformShellCsp(devHtml, 'build')
    expect(prodHtml).toContain("connect-src 'self'")
    expect(prodHtml).not.toContain('ws:')
    expect(prodHtml).not.toContain('127.0.0.1:5173')
  })

  it('App 与 OverlayApp 均挂载局部 onErrorCaptured 错误边界与兜底组件', () => {
    const appVue = readShell('App.vue')
    const overlayVue = readShell('OverlayApp.vue')
    expect(appVue).toContain('onErrorCaptured')
    expect(appVue).toContain('ErrorBoundaryFallback')
    expect(appVue).toContain('shell_reportError')
    expect(overlayVue).toContain('onErrorCaptured')
    expect(overlayVue).toContain('ErrorBoundaryFallback')
    expect(overlayVue).toContain('shell_reportError')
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
