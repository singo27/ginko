/**
 * 壳层无头 Vue 组件挂载单测共享辅助：
 * 提供最小合法的 `OverlayProjection` / `SurfaceSpec` 构造器与 `globalThis.ginko` 假桥。
 */
import { createPinia, setActivePinia } from 'pinia'
import { vi } from 'vitest'
import type {
  DecisionView,
  InstalledPackageView,
  OverlayProjection,
  SessionSummary,
  ShellBridge,
  SurfaceSpec,
  TabSummary,
} from '@ginko/desktop-contracts'
import { resetAllShellComposables } from '../../../src/shell/composables/reset'

export type MockShellEnv = {
  pinia: ReturnType<typeof createPinia>
  invokeSpy: ReturnType<typeof vi.fn>
  cleanup: () => void
}

const sharedInvokeSpy = vi.fn()
const sharedBridge: ShellBridge = {
  viewKind: 'overlay',
  hello: () => {},
  invoke: ((channel, payload) => sharedInvokeSpy(channel, payload)) as ShellBridge['invoke'],
  onOutbound: () => () => {},
}

export function installMockShellBridge(viewKind: 'chrome' | 'overlay' = 'overlay'): MockShellEnv {
  const pinia = createPinia()
  setActivePinia(pinia)
  sharedInvokeSpy.mockReset()
  sharedInvokeSpy.mockResolvedValue({ ok: true, data: {} })
  ;(sharedBridge as { viewKind: 'chrome' | 'overlay' }).viewKind = viewKind
  ;(globalThis as { ginko?: ShellBridge }).ginko = sharedBridge
  return {
    pinia,
    invokeSpy: sharedInvokeSpy,
    cleanup: () => {
      resetAllShellComposables()
      sharedInvokeSpy.mockReset()
    },
  }
}

export function makeSession(id: string, name: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    name,
    color: 'teal',
    platform: 'generic',
    proxyMode: 'direct',
    health: 'ok',
    pinned: false,
    position: 0,
    lastUsedAt: 1_700_000_000_000,
    ...overrides,
  }
}

export function makeTab(
  tabId: string,
  sessionId: string,
  url: string,
  title: string,
  overrides: Partial<TabSummary> = {},
): TabSummary {
  return {
    tabId,
    sessionId,
    owner: 'human',
    render: 'visible',
    url,
    title,
    active: false,
    loading: false,
    crashed: false,
    audible: false,
    muted: false,
    pinned: false,
    zoomFactor: 1,
    canGoBack: false,
    canGoForward: false,
    ...overrides,
  }
}

export function makeSurface(overrides: Partial<SurfaceSpec> & Pick<SurfaceSpec, 'surfaceId' | 'content'>): SurfaceSpec {
  const band = overrides.band ?? 'modal'
  return {
    windowId: 'win_1',
    slot: 'overlay',
    plane: band === 'float' ? 'float' : 'modal',
    band,
    modality: band === 'float' ? 'none' : 'window',
    geometry: band === 'float' ? { kind: 'floating', dock: 'top-right' } : { kind: 'full' },
    rect: { x: 0, y: 0, width: 1280, height: 800 },
    dismissal: { esc: true, outside: band === 'float' ? 'close' : 'none', closeButton: band !== 'float' },
    trust: 'trusted',
    restore: band === 'float' ? 'drop' : 'reload',
    openedAt: 1_700_000_000_000,
    ...overrides,
  }
}

export function makeOverlayProjection(
  overrides: Partial<OverlayProjection> & {
    surfaces?: SurfaceSpec[]
    decisions?: DecisionView[]
    sessions?: SessionSummary[]
    tabs?: TabSummary[]
    installedPackages?: InstalledPackageView[]
  } = {},
): OverlayProjection {
  return {
    viewKind: 'overlay',
    revision: 1,
    effectiveTheme: 'light',
    windowId: 'win_1',
    activeSessionId: 'ses_1',
    uiScale: 1,
    overlayRect: { x: 0, y: 0, width: 1280, height: 800 },
    catcher: null,
    surfaces: [],
    decisions: [],
    focusOwner: 'overlay',
    sessions: [makeSession('ses_1', '主力身份')],
    activeTab: null,
    tabs: [],
    startedPackageIds: [],
    installedPackages: [],
    platform: 'macos',
    mcpSocketPath: '/tmp/ginko.sock',
    mcpBridgePath: '/tmp/bridge.mjs',
    bookmarksRevision: 1,
    inboxCount: 0,
    agentTabs: [],
    mirroringTabId: null,
    find: { open: false, query: '', matches: 0, activeMatchOrdinal: 0 },
    ...overrides,
  }
}
