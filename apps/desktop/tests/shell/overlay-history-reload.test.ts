// @vitest-environment happy-dom
/**
 * 回归测试：主进程向 `overlay` 渲染器下发 `history-reload` 指令必须被 `bootShell('overlay', ...)` 消费，
 * 而不会像旧版 `viewKind !== 'chrome'` 那样被静默丢弃。
 */
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Outbound, ShellBridge, WindowProjection } from '@ginko/desktop-contracts'
import { bootShell } from '../../src/shell/runtime'
import { useShellStore } from '../../src/shell/store'

afterEach(() => {
  delete (globalThis as { ginko?: ShellBridge }).ginko
})

describe('overlay 渲染器消费 history-reload 指令', () => {
  it('bootShell(overlay) 收到 history-reload 后递增 historyReloadToken，但仍忽略 chrome 专属指令', async () => {
    setActivePinia(createPinia())
    let outboundListener: ((outbound: Outbound) => void) | null = null
    const mockBridge: ShellBridge = {
      viewKind: 'overlay',
      invoke: vi.fn(async () => ({ ok: true as const, data: {} as never })),
      shellUi: vi.fn(async () => ({ ok: true as const, data: {} as never })),
      hello: vi.fn(() => {
        const projection: WindowProjection = {
          viewKind: 'overlay',
          revision: 1,
          effectiveTheme: 'dark',
          windowId: 'win_1',
          activeSessionId: 'ses_1',
          uiScale: 1,
          overlayRect: { x: 0, y: 0, width: 360, height: 420 },
          catcher: null,
          surfaces: [],
          decisions: [],
          notices: [],
          noticeRect: null,
          focusOwner: 'page',
          sessions: [],
          activeTab: null,
          platform: 'linux',
          mcpSocketPath: '/tmp/ginko.sock',
          mcpBridgePath: '/tmp/ginko-mcp.cjs',
          bookmarksRevision: 0,
          inboxCount: 0,
          agentTabs: [],
          mirroringTabId: null,
          find: { open: false, query: '', matches: 0, activeMatchOrdinal: 0 },
        }
        outboundListener?.({ t: 'welcome', protocolVersion: 1, projection })
      }),
      onOutbound: (listener) => {
        outboundListener = listener
        return () => {
          outboundListener = null
        }
      },
    }
    ;(globalThis as { ginko?: ShellBridge }).ginko = mockBridge
    const container = document.createElement('div')
    container.id = 'app'
    document.body.replaceChildren(container)

    const app = await bootShell('overlay', { render: () => null })
    try {
      const store = useShellStore()
      const beforeToken = store.ui.historyReloadToken
      const beforeAddressFocus = store.ui.addressBarFocusedAt

      outboundListener?.({ t: 'command', command: { type: 'history-reload' } })
      await Promise.resolve()
      expect(store.ui.historyReloadToken).toBe(beforeToken + 1)

      // chrome 专属指令（如 focus-address-bar）在 overlay 侧保持安全隔离
      outboundListener?.({ t: 'command', command: { type: 'focus-address-bar' } })
      await Promise.resolve()
      expect(store.ui.addressBarFocusedAt).toBe(beforeAddressFocus)
    } finally {
      app.unmount()
    }
  })
})
