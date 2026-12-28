import { describe, expect, it, vi } from 'vitest'
import { Context } from '../../src/main/bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import type { CommandName, TabSummary } from '@ginko/desktop-contracts'
import { assertCanActivateTab } from '../../src/main/session-runtime/tab-window-binding'
import { bindTabCommands } from '../../src/main/plugins/tabs-navigation/tab-commands'

describe('assertCanActivateTab', () => {
  it('可见标签允许 activate', () => {
    expect(() => assertCanActivateTab('visible')).not.toThrow()
  })

  it('后台离屏标签拒绝 activate', () => {
    try {
      assertCanActivateTab('background')
      throw new Error('应当抛出 INVALID_INPUT')
    } catch (error) {
      expect(error).toBeInstanceOf(GinkoError)
      expect((error as GinkoError).code).toBe('INVALID_INPUT')
      expect((error as GinkoError).message).toContain('后台离屏标签')
    }
  })
})

describe('tab_activate 与 tab_list active 状态同步', () => {
  it('tab_activate 激活客户端可见标签后，tab_list 将该标签的 active 标记为 true，切回或关闭后恢复', async () => {
    const handlers = new Map<string, (input: unknown, inv: { clientId: string; windowId: string }) => unknown>()
    const sessionId = 'ses_1'
    let activeTabId: string | null = 'tab_human'

    const humanEntry = {
      tabId: 'tab_human',
      sessionId,
      owner: 'human' as const,
      render: 'visible' as const,
      title: '人标签',
      url: 'https://example.com/human',
      loading: false,
      crashed: false,
      zoomFactor: 1,
    }
    const clientVisibleEntry = {
      tabId: 'tab_client_vis',
      sessionId,
      owner: { clientId: 'harness:1' },
      render: 'visible' as const,
      title: '客户端可见标签',
      url: 'https://example.com/client',
      loading: false,
      crashed: false,
      zoomFactor: 1,
    }
    const clientBgEntry = {
      tabId: 'tab_client_bg',
      sessionId,
      owner: { clientId: 'harness:1' },
      render: 'background' as const,
      title: '客户端后台标签',
      url: 'https://example.com/bg',
      loading: false,
      crashed: false,
      zoomFactor: 1,
    }
    const entries = new Map<string, typeof humanEntry | typeof clientVisibleEntry | typeof clientBgEntry>([
      [humanEntry.tabId, humanEntry],
      [clientVisibleEntry.tabId, clientVisibleEntry],
      [clientBgEntry.tabId, clientBgEntry],
    ])

    const runtime = {
      get activeTabId() {
        return activeTabId
      },
      getActiveEntry: () => (activeTabId !== null ? (entries.get(activeTabId) ?? null) : null),
      summaries: () => [
        {
          tabId: humanEntry.tabId,
          sessionId,
          title: humanEntry.title,
          url: humanEntry.url,
          loading: false,
          pinned: false,
          muted: false,
          audible: false,
          crashed: false,
          active: activeTabId === humanEntry.tabId,
          zoomFactor: 1,
        },
      ],
      listClientTabs: () => [...entries.values()].filter((entry) => entry.owner !== 'human'),
      activateTab: vi.fn((tabId: string) => {
        activeTabId = tabId
      }),
    }

    const ctx = {
      emit: vi.fn(),
      capabilities: {
        bind: (id: CommandName, fn: (input: unknown, inv: { clientId: string; windowId: string }) => unknown) => {
          handlers.set(id, fn)
          return () => handlers.delete(id)
        },
      },
      core: {
        pairing: { get: () => null },
      },
      windowManager: {
        windows: new Map([['win_1', { sessionId }]]),
        windowIdShowingSession: () => 'win_1',
        requireWindow: () => ({ sessionId }),
        boundHost: () => ({}),
        broadcast: vi.fn(),
        broadcastAll: vi.fn(),
      },
      shellUi: {
        handle: (id: string, fn: (input: unknown, inv: unknown) => unknown) => handlers.set(id, fn),
      },
      sessionHost: {
        sessions: { get: () => ({ id: sessionId }) },
        sessionRuntime: {
          get: () => runtime,
          ensure: () => runtime,
          acquireActiveView: vi.fn(),
        },
        tabs: {
          get: (tabId: string) => {
            const entry = entries.get(tabId)
            if (entry === undefined) throw new GinkoError('NOT_FOUND', tabId)
            return { tabId: entry.tabId, sessionId: entry.sessionId, owner: entry.owner, render: entry.render }
          },
        },
        requireFoundTab: (tabId: string) => {
          const entry = entries.get(tabId)
          if (entry === undefined) throw new GinkoError('NOT_FOUND', tabId)
          return { sessionId, windowId: 'win_1', runtime, entry }
        },
      },
    } as unknown as Context

    bindTabCommands(ctx)
    const tabList = (clientId: string): TabSummary[] =>
      (handlers.get('tab_list')!({ sessionId }, { clientId, windowId: '' }) as { tabs: TabSummary[] }).tabs

    // 激活前：人标签 active=true，客户端标签均为 active=false
    expect(tabList('harness:1').map((t) => [t.tabId, t.active])).toEqual([
      ['tab_human', true],
      ['tab_client_vis', false],
      ['tab_client_bg', false],
    ])

    // 激活客户端可见标签后：人标签 active=false，客户端可见标签 active=true，后台标签仍为 active=false
    await handlers.get('tab_activate')!({ tabId: 'tab_client_vis' }, { clientId: 'harness:1', windowId: '' })
    expect(runtime.activateTab).toHaveBeenCalledWith('tab_client_vis')
    expect(tabList('harness:1').map((t) => [t.tabId, t.active])).toEqual([
      ['tab_human', false],
      ['tab_client_vis', true],
      ['tab_client_bg', false],
    ])

    // 切回人标签后：人标签恢复 active=true，客户端可见标签回到 active=false
    await handlers.get('tab_activate')!({ tabId: 'tab_human' }, { clientId: 'human', windowId: 'win_1' })
    expect(tabList('harness:1').map((t) => [t.tabId, t.active])).toEqual([
      ['tab_human', true],
      ['tab_client_vis', false],
      ['tab_client_bg', false],
    ])
  })
})
