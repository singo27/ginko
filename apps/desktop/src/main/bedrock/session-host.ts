/**
 * Bedrock `ctx.sessionHost`：分区挂载、运行态、下载单一入口与紧急收回原语。
 */
import { Service } from '@ginko/cordis'
import type { Context } from '@ginko/cordis'
import {
  ClipboardOriginRegistry,
  GinkoError,
  SessionLockManager,
  SessionRegistry,
  TabLeaseManager,
  TabRegistry,
  limitsFromEnv,
  tryNormalizeOrigin,
  type BrowserStore,
  type Clock,
  type PermissionKind,
  type Session,
} from '@ginko/browser-core'
import type { SessionSummary } from '@ginko/contracts'
import type { TabLookup } from '@ginko/control-plane'
import type { Session as ElectronSession, WebContents } from 'electron'
import type { KeepaliveHost } from '../../adapters/electron/keepalive-host'
import type { SessionPartitionHost } from '../../adapters/partition'
import { ControlledTabGuard, SessionRuntimeManager } from '../session-runtime'
import type {
  AgentAction,
  FoundHostTab,
  LendRequestView,
  NeedsHumanItem,
  SessionCreateInputLite,
  SessionHostService,
  SessionWriteGateInfo,
  ShieldInputResult,
} from './types'
import {
  createSessionInternalOf,
  ensurePartitionOf,
  reapplyProxiesOf,
  requireElectronSessionOf,
} from './session-host-mount'
import {
  findTabOf,
  getWriteGateStatusOf,
  hasEntityBindingOf,
  isControlledWebContentsOf,
  listLendRequestsOf,
  listNeedsHumanOf,
  listSessionsOf,
  lookupTabOf,
  openHumanTabInSessionOf,
  persistDevicePermissionOf,
} from './session-host-queries'
import {
  attachShieldFor as attachShieldOp,
  cleanupExpiredLend as cleanupExpiredLendOp,
  handleActiveTabChanged as handleActiveTabChangedOp,
  handleShieldInput as handleShieldInputOp,
  pushShieldState as pushShieldOp,
  reclaimFocusedWindowTab as reclaimFocusedOp,
  reclaimTab as reclaimTabOp,
  takeOverTab as takeOverTabOp,
} from './session-host-reclaim'

export type SessionHostDeps = {
  store: BrowserStore
  clock: Clock
  partitions: SessionPartitionHost
  sessionDataDir: string
  keepalive?: KeepaliveHost
  sessionLocks?: SessionLockManager
  leases?: TabLeaseManager
  clipboard?: ClipboardOriginRegistry
  probePreloadPath?: string
  onAudit: (event: { type: string; [key: string]: unknown }) => void
  onWarning: (message: string, details?: Record<string, unknown>) => void
}

export class SessionHost extends Service implements SessionHostService {
  readonly sessions: SessionRegistry
  readonly tabs: TabRegistry
  readonly sessionLocks: SessionLockManager
  readonly leases: TabLeaseManager
  readonly clipboard: ClipboardOriginRegistry
  readonly partitions: SessionPartitionHost
  readonly keepalive?: KeepaliveHost
  readonly sessionRuntime: SessionRuntimeManager
  readonly tabGuard: ControlledTabGuard
  readonly electronSessions = new Map<string, ElectronSession>()
  readonly proxyBlocked = new Set<string>()
  readonly downloadWired = new Set<string>()
  readonly sessionDataDir: string
  readonly onAuditFn: SessionHostDeps['onAudit']
  private readonly agentActions = new Map<string, AgentAction>()
  private mirrorFrames = 0
  private readonly clock: Clock
  private readonly onWarningFn: SessionHostDeps['onWarning']

  constructor(ctx: Context, deps: SessionHostDeps) {
    super(ctx, 'sessionHost')
    this.partitions = deps.partitions
    this.sessionDataDir = deps.sessionDataDir
    this.clock = deps.clock
    this.onAuditFn = deps.onAudit
    this.onWarningFn = deps.onWarning
    this.sessionLocks = deps.sessionLocks ?? new SessionLockManager()
    this.leases = deps.leases ?? new TabLeaseManager({ clock: deps.clock })
    this.clipboard = deps.clipboard ?? new ClipboardOriginRegistry({ clock: deps.clock })
    if (deps.keepalive !== undefined) this.keepalive = deps.keepalive
    this.sessions = new SessionRegistry({
      store: deps.store,
      clock: deps.clock,
      sessionDataDir: deps.sessionDataDir,
      // I21：读取通用实体锁表 app_settings['pkg.entityBindings']（双读兼容旧 'data.bindings'），重启锁死 page.evaluate。
      hasEntityBinding: (sessionId) => hasEntityBindingOf(deps.store, sessionId),
      onEvent: (event) => {
        if (event.type === 'session.created') this.ctx.emit('ginko:session/created', event.session)
        if (event.type === 'session.deleted') this.ctx.emit('ginko:session/deleted', event.sessionId)
      },
    })
    this.tabs = new TabRegistry({
      store: deps.store,
      clock: deps.clock,
      leases: this.leases,
      limits: limitsFromEnv(),
      onEvent: (event) => {
        this.onAuditFn({ ...event, type: `tab.${event.type}` })
        if (event.type === 'lend.expired') cleanupExpiredLendOp(this, this.ctx, event.tab)
      },
    })
    this.tabGuard = new ControlledTabGuard({
      clock: deps.clock,
      onDetach: (tabId, reason) => this.onWarningFn('CDP 被外部断开（崩溃 / 抢占）', { tabId, reason }),
      onAudit: (event) => this.onAuditFn(event),
      onFileChooser: (tabId) => this.sessionRuntime.findTab(tabId)?.runtime.markNeedsHuman(tabId, 'file_chooser'),
      onGatedRequest: (tabId, details) => this.ctx.writeGateSource.handleGatedRequest(tabId, details),
    })
    this.sessionRuntime = new SessionRuntimeManager({
      store: deps.store,
      clock: deps.clock,
      sessions: this.sessions,
      tabs: this.tabs,
      clipboard: this.clipboard,
      getElectronSession: (sessionId) => requireElectronSessionOf(this, sessionId),
      webRtcProxyMode: (sessionId) => {
        try {
          return this.ctx.proxyResolver.resolve(this.sessions.get(sessionId)).config.mode
        } catch {
          return 'system'
        }
      },
      ...(this.keepalive !== undefined ? { keepalive: this.keepalive } : {}),
      ...(deps.probePreloadPath !== undefined ? { probePreloadPath: deps.probePreloadPath } : {}),
      startPageUrl: (sessionId) => this.ctx.get('startPage')?.urlForSession(sessionId) ?? null,
      isStartPageUrl: (url) => this.ctx.get('startPage')?.isStartPageUrl(url) ?? false,
      isInternalPageUrl: (url) => this.ctx.get('startPage')?.isInternalPageUrl(url) ?? false,
      isSessionProxyBlocked: (sessionId) => this.proxyBlocked.has(sessionId),
      errorPageUrl: (info) => this.ctx.get('startPage')?.errorPageUrl(info) ?? null,
      proxyBlockedPageUrl: (info) => this.ctx.get('startPage')?.proxyBlockedPageUrl(info) ?? null,
      crashPageUrl: (info) => this.ctx.get('startPage')?.crashPageUrl(info) ?? null,
      onChanged: (sessionId) => {
        this.ctx.emit('ginko:tab/changed', sessionId)
        this.ctx.windowManager.broadcastSession(sessionId)
      },
      openInOtherIdentity: (url, fromSessionId) => {
        this.ctx.emit('ginko:tab/open-in-other-identity', url, fromSessionId)
      },
      openUrlInNewTab: (sessionId, url, options) => {
        const windowId =
          this.ctx.windowManager.windowIdShowingSession(sessionId) ??
          this.ctx.windowManager.focusedWindowId() ??
          this.ctx.windowManager.listWindowIds()[0] ??
          ''
        this.ctx.core.runHuman('tab.open', { sessionId, url, activate: options?.activate !== false }, windowId)
      },
      invokeHumanCapability: (capabilityId, payload, windowId) => {
        this.ctx.core.runHuman(capabilityId, payload, windowId)
      },
      onInternalLink: (sessionId, action) => this.ctx.emit('ginko:tab/internal-link', sessionId, action),
      focusAddressBar: (sessionId) => {
        const windowId =
          this.ctx.windowManager.windowIdShowingSession(sessionId) ?? this.ctx.windowManager.focusedWindowId()
        if (windowId !== null) this.ctx.windowManager.sendUiCommand(windowId, { type: 'focus-address-bar' })
      },
      onNavigation: () => {},
      onDidNavigate: (sessionId, info) => {
        this.ctx.emit('ginko:tab/did-navigate', sessionId, info.tabId, info.url, info.title, info.isTopLevel)
      },
      onTitleUpdated: (sessionId, info) => {
        this.ctx.emit('ginko:tab/title-updated', sessionId, info.tabId, info.url, info.title)
      },
      onSiteFaviconUpdated: (sessionId, origin) => {
        if (deps.store.listBookmarkUrls(sessionId).some((url) => tryNormalizeOrigin(url) === origin)) {
          this.ctx.emit('ginko:bookmarks/changed', sessionId)
        }
      },
      onTabActivated: (sessionId, tabId) => {
        const windowId = this.ctx.windowManager.windowIdShowingSession(sessionId)
        if (windowId !== null) {
          this.ctx.emit('ginko:tab/activated', windowId, tabId)
          this.handleActiveTabChanged(windowId, tabId)
        }
      },
      onMirrorFrame: (sessionId, tabId, image) => {
        this.noteMirrorFrame()
        this.ctx.emit('ginko:tab/mirror-frame', sessionId, tabId, image)
      },
      onControlledTabReady: (tabId) => {
        try {
          void this.tabGuard.probe.setControlled(this.sessionRuntime.webContentsFor(tabId), true).catch(() => {})
        } catch {
          // 标签可能已关闭
        }
      },
      onConsoleMessage: (info) => this.tabGuard.recordConsoleMessage(info),
      onTabOriginChanged: (wcId, origin) => this.tabGuard.handleTabOriginChanged(wcId, origin),
      onTabWebContentsDisposed: (wcId) => this.tabGuard.clearTab(wcId),
      isTabDevToolsOpen: (tabId) =>
        [...this.ctx.windowManager.windows.values()].some((w) => w.devTools?.openTabId === tabId),
      isTabDiscardSafe: (wc) =>
        (
          this.tabGuard.probe as { checkDiscardSafe?: (w: Electron.WebContents) => Promise<boolean> }
        ).checkDiscardSafe?.(wc) ?? Promise.resolve(true),
      isTabBlockedFromDiscard: (tabId) => {
        if (this.leases.current(tabId) !== null) return true
        try {
          return this.tabs.get(tabId).lend !== undefined
        } catch {
          return true
        }
      },
      resolveSessionUserAgent: (sid) => {
        try {
          return this.sessions.get(sid).userAgent
        } catch {
          return undefined
        }
      },
      onAudit: (event) => this.onAuditFn(event),
    })
    const proxyDispose = this.ctx.proxyResolver.onDidChange(() => {
      void reapplyProxiesOf(this, this.ctx)
    })
    const sweep = setInterval(() => {
      for (const lease of this.leases.sweepExpired()) {
        this.onAuditFn({ type: 'lease.expired', tabId: lease.tabId, holder: lease.holder })
      }
      const expired = this.tabs.expireSuspended()
      if (expired.length === 0) return
      for (const tab of expired) this.onAuditFn({ type: 'lend.expired', tabId: tab.tabId })
      this.ctx.windowManager.broadcastAll()
    }, 60_000)
    sweep.unref?.()
    this.ctx.effect(
      () => () => {
        proxyDispose()
        clearInterval(sweep)
      },
      'sessionHost.cleanup',
    )
  }

  noteAgentAction(tabId: string, action: string): void {
    const now = this.clock.now()
    const previous = this.agentActions.get(tabId)
    if (previous !== undefined && previous.action === action && now - previous.at < 200) return
    this.agentActions.set(tabId, { action, at: now })
    try {
      const windowId = this.ctx.windowManager.windowIdShowingSession(this.tabs.get(tabId).sessionId)
      if (windowId !== null) this.pushShieldState(windowId)
    } catch {
      // 标签已销毁或窗口未挂载：忽略
    }
  }

  getAgentAction(tabId: string): AgentAction | undefined {
    return this.agentActions.get(tabId)
  }

  noteMirrorFrame(): void {
    this.mirrorFrames += 1
  }

  mirrorFrameTotal(): number {
    return this.mirrorFrames
  }

  ensurePartition(session: Session): Promise<ElectronSession> {
    return ensurePartitionOf(this, this.ctx, session)
  }

  createSessionInternal(input: SessionCreateInputLite): Promise<Session> {
    return createSessionInternalOf(this, this.ctx, input)
  }

  reclaimTab(
    windowId: string,
    tabId: string,
    reason: 'human_input' | 'shortcut' | 'menu' | 'client_release' | 'window_close',
  ): Promise<{ ok: true }> {
    return reclaimTabOp(this, this.ctx, windowId, tabId, reason)
  }

  takeOverTab(windowId: string, tabId: string): Promise<{ ok: true; newTabId: string | null }> {
    return takeOverTabOp(this, this.ctx, windowId, tabId)
  }

  handleShieldInput(windowId: string, kind: 'pointerdown' | 'keydown', at?: number): ShieldInputResult {
    return handleShieldInputOp(this, this.ctx, windowId, kind, at)
  }

  reclaimFocusedWindowTab(reason?: 'shortcut' | 'menu'): void {
    reclaimFocusedOp(this, this.ctx, reason)
  }

  attachShieldFor(windowId: string, tabId: string): void {
    attachShieldOp(this, this.ctx, windowId, tabId)
  }

  pushShieldState(windowId: string): void {
    pushShieldOp(this, this.ctx, windowId)
  }

  handleActiveTabChanged(windowId: string, tabId: string): void {
    handleActiveTabChangedOp(this, this.ctx, windowId, tabId)
  }

  isTabLentTo(clientId: string, tabId: string): boolean {
    const record = this.tabs.get(tabId)
    return record.lend?.status === 'active' && record.lend.clientId === clientId
  }

  isControlledWebContents(webContentsId: number): boolean {
    return isControlledWebContentsOf(this, webContentsId)
  }

  async ensureCdp(tabId: string, webContents: WebContents, controlled = false): Promise<unknown> {
    const session = await this.tabGuard.ensureCdp(tabId, webContents, controlled)
    if (controlled && this.ctx.writeGateSource.getRules().length > 0) await this.tabGuard.enableWriteGate(tabId)
    return session
  }

  async setControlledPolicy(tabId: string, controlled: boolean): Promise<void> {
    const found = this.findTab(tabId)
    if (found === null) return
    const wc = found.runtime.webContentsFor(tabId)
    if (typeof wc.getURL === 'function' && wc.getURL() === '') return
    try {
      await this.tabGuard.probe.setControlled(wc, controlled)
    } catch {
      // 探针未就绪
    }
  }

  findTab(tabId: string): FoundHostTab | null {
    return findTabOf(this, this.ctx, tabId)
  }

  requireFoundTab(tabId: string): FoundHostTab {
    const found = this.findTab(tabId)
    if (found === null) throw new GinkoError('NOT_FOUND', `标签不存在：${tabId}`)
    return found
  }

  lookupTab(tabId: string): TabLookup | null {
    return lookupTabOf(this, this.ctx, tabId)
  }

  listSessions(): SessionSummary[] {
    return listSessionsOf(this, this.ctx)
  }

  listLendRequests(): { requests: LendRequestView[] } {
    return listLendRequestsOf(this, this.ctx)
  }

  listNeedsHuman(): { items: NeedsHumanItem[] } {
    return listNeedsHumanOf(this, this.ctx)
  }

  getWriteGateStatus(sessionId: string): SessionWriteGateInfo {
    return getWriteGateStatusOf(this, this.ctx, sessionId)
  }

  persistDevicePermission(sessionId: string, origin: string, permission: PermissionKind): void {
    persistDevicePermissionOf(this, this.ctx, sessionId, origin, permission)
  }

  openHumanTabInSession(sessionId: string, url: string): Promise<string> {
    return openHumanTabInSessionOf(this, this.ctx, sessionId, url)
  }
}
