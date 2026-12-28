// @vitest-environment happy-dom
/**
 * `apps/store-web/store.js` 详情弹窗无障碍交互测试：
 * 覆盖 `role="dialog"` / `aria-modal` / `aria-labelledby`、打开自动聚焦、
 * `Escape` 键关闭以及关闭后焦点准确恢复至触发按钮。
 */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

const storeWebDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../store-web')

describe('apps/store-web/store.js 详情弹窗无障碍与键盘行为', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    document.body.innerHTML = ''
  })

  it('打开详情弹窗设置 ARIA 并将焦点移入弹窗，按 Escape 关闭后焦点恢复至原触发按钮，且醒目披露伴生权限与 CSP', async () => {
    const html = readFileSync(resolve(storeWebDir, 'index.html'), 'utf8')
    expect(html).toContain('http-equiv="Content-Security-Policy"')
    const bodyMatch = html.match(/<body>([\s\S]*?)<\/body>/)
    expect(bodyMatch).not.toBeNull()
    document.body.innerHTML = bodyMatch![1]!.replace(/<script[\s\S]*?<\/script>/g, '')

    const fakeCatalog = {
      seq: 7,
      packages: [
        {
          id: 'hello',
          latest: '1.0.0',
          display: {
            name: '示例工作台',
            shortBadge: '示例',
            accent: 'indigo',
            description: '官方示例插件',
            category: 'tools',
            portals: [{ name: '控制台', desc: '说明', url: 'https://example.com' }],
          },
          versions: [
            {
              version: '1.0.0',
              minAppVersion: '0.6.0',
              changelog: '首版发布',
              dirSha256: '1234567890abcdef',
              summary: {
                origins: ['https://example.com'],
                downloadHosts: [],
                writeActions: [],
                hasCompanion: true,
                hasNativeRuntimes: true,
                extendsPackage: 'hub',
              },
            },
          ],
        },
      ],
    }

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => fakeCatalog,
      }),
    )

    const storeJs = readFileSync(resolve(storeWebDir, 'store.js'), 'utf8')
    const run = new Function(storeJs) as () => void
    run()

    await vi.waitFor(() => {
      expect(document.querySelector('[data-detail="hello"]')).not.toBeNull()
    })
    expect(document.querySelector('[data-companion-badge="true"]')).not.toBeNull()

    const detailBtn = document.querySelector<HTMLButtonElement>('[data-detail="hello"]')!
    const modal = document.getElementById('detail-modal')!
    const modalClose = document.getElementById('modal-close')!

    expect(modal.getAttribute('role')).toBe('dialog')
    expect(modal.getAttribute('aria-modal')).toBe('true')
    expect(modal.getAttribute('aria-labelledby')).toBe('modal-name')
    expect(modal.getAttribute('aria-hidden')).toBe('true')

    detailBtn.focus()
    detailBtn.click()

    expect(modal.classList.contains('hidden')).toBe(false)
    expect(modal.getAttribute('aria-hidden')).toBe('false')
    expect(modal.querySelector('[data-companion-warning="true"]')).not.toBeNull()
    expect(document.activeElement).toBe(modalClose)

    // 按 Escape 关闭弹窗并恢复焦点到触发按钮
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }))
    expect(modal.classList.contains('hidden')).toBe(true)
    expect(modal.getAttribute('aria-hidden')).toBe('true')
    expect(document.activeElement).toBe(detailBtn)
  })
})
