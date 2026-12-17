/**
 * OSR 后台标签崩溃自动重建与限频降级回归测试（tab-model §5）。
 */
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { createDefaultSessionPolicy, ManualClock, MemoryBrowserStore } from '@ginko/browser-core'
import {
  OSR_RECOVERY_MAX_ATTEMPTS,
  OSR_RECOVERY_WINDOW_MS,
  wireTabPageEvents,
  type TabPageHost,
} from '../../src/main/session-runtime/tab-page-events'
import type { TabViewEntry } from '../../src/main/session-runtime/types'

vi.mock('electron', () => ({
  nativeImage: { createFromBuffer: vi.fn() },
  clipboard: { writeText: vi.fn() },
  Menu: { buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })) },
}))

type FakeOsrWindow = {
  destroyed: boolean
  destroy: ReturnType<typeof vi.fn>
  webContents: EventEmitter & {
    id: number
    loadURL: ReturnType<typeof vi.fn>
    setUserAgent: ReturnType<typeof vi.fn>
    isDestroyed: () => boolean
    navigationHistory: { canGoBack: () => boolean; canGoForward: () => boolean }
  }
}

function makeFakeOsrWindow(id: number): FakeOsrWindow {
  const win: FakeOsrWindow = {
    destroyed: false,
    destroy: vi.fn(() => {
      win.destroyed = true
    }),
    webContents: Object.assign(new EventEmitter(), {
      id,
      loadURL: vi.fn(async () => undefined),
      setUserAgent: vi.fn(),
      isDestroyed: () => win.destroyed,
      navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    }),
  }
  return win
}

function createOsrHarness(options: { failRebuild?: boolean } = {}) {
  const clock = new ManualClock(10_000)
  const store = new MemoryBrowserStore()
  store.insertSession({
    id: 'ses_1',
    name: 'S1',
    color: 'crimson',
    platform: 'generic',
    proxy: { mode: 'system' },
    partitionKey: 'session:ses_1',
    storagePath: '/tmp/ses_1',
    health: 'unknown',
    identityFingerprint: 'generic',
    identityEpoch: 0,
    policy: createDefaultSessionPolicy(),
    createdAt: 1,
    lastUsedAt: 1,
    pinned: false,
    position: 0,
  })
  const audits: Array<{ type: string; [k: string]: unknown }> = []
  const tabUpdates: Array<{ tabId: string; patch: Record<string, unknown> }> = []
  const disposedWcIds: number[] = []
  const rebuiltWindows: FakeOsrWindow[] = []
  let nextWcId = 100
  const initialOsr = makeFakeOsrWindow(nextWcId++)

  const entry: TabViewEntry = {
    tabId: 'tab_osr_1',
    sessionId: 'ses_1',
    owner: { clientId: 'harness:1' },
    render: 'background',
    view: null,
    osrWindow: initialOsr as unknown as Electron.BrowserWindow,
    needsHuman: null,
    needsHumanAt: null,
    url: 'https://shop.example.com/dashboard',
    title: 'Dashboard',
    loading: false,
    crashed: false,
    audible: false,
    muted: false,
    pinned: false,
    zoomFactor: 1,
    faviconUrl: null,
    createdAt: 1,
  }

  const startMirror = vi.fn((tabId: string) => {
    host.mirrorTabId = tabId
  })
  const stopMirror = vi.fn(() => {
    host.mirrorTabId = null
  })

  const host: TabPageHost = {
    deps: {
      sessionId: 'ses_1',
      store,
      clock,
      sessions: { touch: vi.fn(), setLastActiveTabUrl: vi.fn() } as never,
      tabs: {
        updateTabState: vi.fn((tabId: string, patch: Record<string, unknown>) => tabUpdates.push({ tabId, patch })),
        get: vi.fn(() => ({ tabId: entry.tabId, sessionId: 'ses_1', owner: entry.owner, render: 'background' })),
      } as never,
      clipboard: { registerCopiedUrl: vi.fn() } as never,
      getElectronSession: () => ({}) as Electron.Session,
      onChanged: vi.fn(),
      openInOtherIdentity: vi.fn(),
      openUrlInNewTab: vi.fn(),
      onTabWebContentsDisposed: (wcId) => disposedWcIds.push(wcId),
      resolveSessionUserAgent: () => 'CustomUA/1.0',
      onAudit: (ev) => audits.push(ev),
    },
    boundWindow: null,
    findState: { open: false, query: '', matches: 0, activeMatchOrdinal: 0 },
    activeTabId: null,
    mirrorTabId: null,
    peekEntry: (tabId) => (tabId === entry.tabId ? entry : undefined),
    webContentsOf: (e) => (e.osrWindow as unknown as FakeOsrWindow).webContents as unknown as Electron.WebContents,
    persistOpenTabs: vi.fn(),
    cancelOsrIdleSuspend: vi.fn(),
    scheduleOsrIdleSuspend: vi.fn(),
    startMirror,
    stopMirror,
    rebuildOsrWindow: () => {
      if (options.failRebuild) throw new Error('GPU 进程不可用')
      const win = makeFakeOsrWindow(nextWcId++)
      rebuiltWindows.push(win)
      return win as unknown as Electron.BrowserWindow
    },
    updateWindowTitle: vi.fn(),
    applyZoom: vi.fn(),
    setZoom: vi.fn(() => 1),
    markNeedsHuman: vi.fn(),
    navigateActive: vi.fn(() => ({ kind: 'url', url: '' })),
    goBack: vi.fn(),
    goForward: vi.fn(),
    reload: vi.fn(),
    getInternalNavigationUrl: () => null,
    setInternalNavigationUrl: vi.fn(),
  }

  wireTabPageEvents(host, entry, 'S1')
  return { clock, host, entry, initialOsr, audits, tabUpdates, disposedWcIds, rebuiltWindows, startMirror, stopMirror }
}

describe('OSR 后台标签崩溃自动重建', () => {
  it('崩溃后自动销毁旧 OSR、重建新窗口、重挂事件、重载原 URL 并在超限时降级', () => {
    const h = createOsrHarness()
    h.host.mirrorTabId = h.entry.tabId

    // 第 1 次崩溃：重建成功并恢复镜像 + 重载原 URL
    h.initialOsr.webContents.emit('render-process-gone', {}, { reason: 'crashed' })
    expect(h.initialOsr.destroy).toHaveBeenCalledTimes(1)
    expect(h.disposedWcIds).toContain(100)
    expect(h.rebuiltWindows).toHaveLength(1)
    expect(h.entry.crashed).toBe(false)
    expect(h.rebuiltWindows[0]!.webContents.setUserAgent).toHaveBeenCalledWith('CustomUA/1.0')
    expect(h.rebuiltWindows[0]!.webContents.loadURL).toHaveBeenCalledWith('https://shop.example.com/dashboard')
    expect(h.stopMirror).toHaveBeenCalledTimes(1)
    expect(h.startMirror).toHaveBeenCalledWith('tab_osr_1')
    expect(h.audits.some((ev) => ev.type === 'osr_recovered' && ev.attempt === 1)).toBe(true)

    // 第 2 次崩溃（仍在 60s 内）：达到最大自动重建次数 2
    h.clock.advance(5_000)
    h.rebuiltWindows[0]!.webContents.emit('render-process-gone', {}, { reason: 'oom' })
    expect(h.rebuiltWindows).toHaveLength(OSR_RECOVERY_MAX_ATTEMPTS)
    expect(h.entry.crashed).toBe(false)
    expect(h.audits.some((ev) => ev.type === 'osr_recovered' && ev.attempt === 2)).toBe(true)

    // 第 3 次崩溃（窗口内超限）：停止重建，降级置 crashed=true 并审计 osr_recovery_exhausted
    h.clock.advance(5_000)
    h.rebuiltWindows[1]!.webContents.emit('render-process-gone', {}, { reason: 'crashed' })
    expect(h.rebuiltWindows).toHaveLength(OSR_RECOVERY_MAX_ATTEMPTS)
    expect(h.entry.crashed).toBe(true)
    expect(h.audits.some((ev) => ev.type === 'osr_recovery_exhausted')).toBe(true)

    // 滑窗过期后允许再次自动重建
    h.clock.advance(OSR_RECOVERY_WINDOW_MS + 1)
    h.rebuiltWindows[1]!.webContents.emit('render-process-gone', {}, { reason: 'crashed' })
    expect(h.rebuiltWindows).toHaveLength(OSR_RECOVERY_MAX_ATTEMPTS + 1)
    expect(h.entry.crashed).toBe(false)
  })

  it('重建异常时降级置 crashed=true 并记录 osr_recovery_failed 审计', () => {
    const h = createOsrHarness({ failRebuild: true })
    h.initialOsr.webContents.emit('render-process-gone', {}, { reason: 'gpu-crashed' })
    expect(h.entry.crashed).toBe(true)
    expect(h.audits.some((ev) => ev.type === 'osr_recovery_failed')).toBe(true)
  })
})
