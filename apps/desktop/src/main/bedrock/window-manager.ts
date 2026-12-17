/**
 * Bedrock `ctx.windowManager`：窗口表、五槽位计划器、浮层 / 决定 / 通知与广播。
 */
import { nativeTheme } from 'electron'
import { Service } from '@ginko/cordis'
import type { Context } from '@ginko/cordis'
import type { Clock } from '@ginko/browser-core'
import {
  normalizeStartedPackageIds,
  type DecisionInput,
  type DecisionResolution,
  type EffectiveTheme,
  type HelloPayload,
  type NoticeProjection,
  type ShellSnapshot,
  type SurfaceRequest,
  type ThemePreference,
  type UiCommand,
  type ViewportRect,
  type WindowContentMode,
  type WindowLifecycle,
  type WindowRecord,
} from '@ginko/contracts'
import { ResolutionCenter, type AuditLog, type AuditTier, type ConfirmationService } from '@ginko/control-plane'
import type { BaseWindow, BrowserWindow, WebContents } from 'electron'
import type { PlanTraceEntry } from '../../adapters/electron/window-host'
import type { EventHub } from '../event/hub'
import { DecisionService } from '../decision/service'
import { NoticeCenter } from '../notice-center'
import { SurfaceManager } from '../surface-model'
import { setBaseFocus } from '../window-focus'
import { STARTED_PACKAGES_SETTING_KEY } from './tab-summary'
import type { BoundWindowHost } from '../session-runtime'
import type {
  CreateWindowOptions,
  MirrorStateResolver,
  PluginViewBinding,
  ViewBinding,
  WindowManagerService,
  WindowState,
} from './types-host'
import * as closeOps from './window-close-ops'
import * as broadcastOps from './window-manager-broadcast'
import * as lifecycle from './window-lifecycle-ops'

export type WindowManagerDeps = {
  clock: Clock
  auditLog: AuditLog
  confirmations: ConfirmationService
  events: EventHub
  onAudit: (event: { type: string; [key: string]: unknown }) => void
}

export class WindowManager extends Service implements WindowManagerService {
  readonly windows = new Map<string, WindowState>()
  readonly viewBindings = new Map<number, ViewBinding>()
  readonly pluginViewBindings = new Map<number, PluginViewBinding>()
  readonly snapshotTimers = new Map<string, NodeJS.Timeout>()
  readonly windowPersistTimers = new Map<string, NodeJS.Timeout>()
  readonly revealDeadlineTimers = new Map<string, NodeJS.Timeout>()
  readonly uiScaleTimers = new Map<string, NodeJS.Timeout>()
  readonly surfaces: SurfaceManager
  readonly notices: NoticeCenter
  readonly decisions: DecisionService
  readonly resolution: ResolutionCenter | null
  effectiveTheme: EffectiveTheme = 'light'
  trayAvailable = false
  /** 有序提供者栈：支持任意乱序 dispose，绝不复活已卸载提供者（BR-SH6）。 */
  private readonly mirrorResolvers: Array<{ token: symbol; fn: MirrorStateResolver }> = []

  constructor(ctx: Context, deps: WindowManagerDeps) {
    super(ctx, 'windowManager')
    this.surfaces = new SurfaceManager({
      clock: deps.clock,
      onChanged: (windowId) => {
        this.notices.setSuspended(
          windowId,
          this.surfaces.list(windowId).some((s) => s.band === 'critical'),
        )
        this.broadcast(windowId)
      },
    })
    this.notices = new NoticeCenter({
      clock: deps.clock,
      onEvent: (windowId, event) => broadcastOps.emitNoticeSignal(this, this.ctx, windowId, event),
      onChanged: (windowId) => broadcastOps.broadcastNotice(this, this.ctx, windowId),
    })
    this.decisions = new DecisionService({
      clock: deps.clock,
      audit: deps.auditLog,
      onAuditError: (error) => {
        this.ctx.core.onWarning('决定终态审计失败', { error: error instanceof Error ? error.message : String(error) })
      },
      onChanged: (windowId) => (windowId !== null ? this.broadcast(windowId) : this.broadcastAll()),
      onResolved: (resolution) => {
        deps.onAudit({
          type: 'decision_resolved',
          decisionId: resolution.decisionId,
          actionId: resolution.actionId ?? 'cancelled',
          windowId: resolution.windowId,
        })
        this.closeDecisionSurface(resolution.decisionId)
      },
    })
    this.resolution = new ResolutionCenter({ confirmations: deps.confirmations, decisions: this.decisions })
    // BR-WM4：任意浮层关闭 / 替换 / 互不相交清退时，自动释放或取消所绑定的 DecisionRecord。
    const disposeSurfaceClose = this.surfaces.onDidClose((surface, reason) => {
      if (surface.decisionId === undefined) return
      if (reason === 'window_close' || reason === 'overlay_crash' || reason === 'dispose') return
      this.releaseDecisionOnSurfaceClose(surface.decisionId)
    })
    this.ctx.effect(() => () => disposeSurfaceClose(), 'windowManager.surfaceClose')
    this.effectiveTheme = nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
    broadcastOps.wireWindowManagerEvents(this, ctx, deps.events)
  }

  useMirrorStateResolver(fn: MirrorStateResolver): () => void {
    return this.ctx.effect(() => {
      const token = Symbol('mirror-state-resolver')
      this.mirrorResolvers.push({ token, fn })
      return () => {
        const index = this.mirrorResolvers.findIndex((entry) => entry.token === token)
        if (index >= 0) this.mirrorResolvers.splice(index, 1)
      }
    }, 'ctx.windowManager.useMirrorStateResolver')
  }

  isPackageStarted(packageId: string): boolean {
    return normalizeStartedPackageIds(this.ctx.core.store.getSetting(STARTED_PACKAGES_SETTING_KEY)).includes(
      packageId as never,
    )
  }

  mirroringTabId(windowId: string): string | null {
    const top = this.mirrorResolvers[this.mirrorResolvers.length - 1]
    return top?.fn(windowId) ?? null
  }

  activeTabIdOf(windowId: string): string | null {
    const state = this.windows.get(windowId)
    if (state === undefined || state.sessionId === null) return null
    return this.ctx.sessionHost.sessionRuntime.get(state.sessionId)?.getActiveEntry()?.tabId ?? null
  }

  start(): Promise<void> {
    return lifecycle.startWindows(this, this.ctx)
  }
  createWindow(sessionId?: string, options: CreateWindowOptions = {}): Promise<string> {
    return lifecycle.createWindow(this, this.ctx, sessionId, options)
  }
  activateSession(state: WindowState, sessionId: string): Promise<void> {
    return lifecycle.activateSession(this, this.ctx, state, sessionId)
  }
  switchSession(windowId: string, sessionId: string): Promise<{ ok: true }> {
    return lifecycle.switchSession(this, this.ctx, windowId, sessionId)
  }
  handleHello(webContentsId: number, payload?: HelloPayload): void {
    broadcastOps.handleHello(this, this.ctx, webContentsId, payload)
  }
  applyPlan(windowId: string) {
    return broadcastOps.applyPlan(this, windowId)
  }
  snapshotFor(windowId: string): ShellSnapshot {
    return this.ctx.projection.buildSnapshot(this.requireWindow(windowId))
  }
  broadcast(windowId: string): void {
    broadcastOps.broadcast(this, this.ctx, windowId)
  }
  scheduleBroadcast(windowId: string): void {
    if (this.ctx.core?.quitting === true) return
    broadcastOps.scheduleBroadcast(this, windowId)
  }
  broadcastAll(): void {
    broadcastOps.broadcastAll(this)
  }
  broadcastSession(sessionId: string): void {
    broadcastOps.broadcastSession(this, sessionId)
  }

  openDecision(
    windowId: string,
    request: SurfaceRequest & { decision: DecisionInput },
    continuation: (resolution: DecisionResolution) => Promise<void> | void,
    audit?: { capability: string; tier: AuditTier; paramsRedacted?: Record<string, unknown> },
  ): string {
    const decision = this.decisions.create(
      { ...request.decision, scope: { ...(request.decision.scope ?? {}), windowId } },
      continuation,
      audit,
    )
    const surface = this.surfaces.open(windowId, {
      band: request.band,
      content: request.content,
      ...(request.trust !== undefined ? { trust: request.trust } : {}),
      ...(request.geometry !== undefined ? { geometry: request.geometry } : {}),
      decisionId: decision.decisionId,
      restore: 'reload',
    })
    this.decisions.bindPresentation(decision.decisionId, windowId, surface.surfaceId)
    return decision.decisionId
  }

  closeDecisionSurface(decisionId: string): void {
    for (const windowId of this.windows.keys()) {
      for (const surface of this.surfaces.list(windowId)) {
        if (surface.decisionId !== decisionId) continue
        this.surfaces.close(windowId, surface.surfaceId)
      }
    }
  }

  releaseDecisionOnSurfaceClose(decisionId: string): void {
    const record = this.decisions.get(decisionId)
    if (record === null || record.state !== 'pending') return
    if (record.kind === 'ui') {
      try {
        this.decisions.cancel(decisionId, 'surface_closed')
      } catch {
        this.decisions.unbindPresentation(decisionId)
      }
      return
    }
    this.decisions.unbindPresentation(decisionId)
  }

  closeOutsideSurfaces(windowId: string): void {
    for (const surface of this.surfaces.list(windowId)) {
      if (surface.dismissal.outside !== 'close') continue
      this.surfaces.close(windowId, surface.surfaceId)
      if (surface.decisionId !== undefined) this.releaseDecisionOnSurfaceClose(surface.decisionId)
    }
  }

  sendUiCommand(windowId: string, command: UiCommand): void {
    const state = this.windows.get(windowId)
    if (state === undefined) return
    if (command.type === 'focus-address-bar') setBaseFocus(state, 'chrome')
    broadcastOps.sendToView(this, state, 'chrome', { t: 'command', command })
  }

  focusedWindowId(): string | null {
    for (const [windowId, state] of this.windows) {
      if (state.host.window.isFocused()) return windowId
    }
    return this.windows.keys().next().value ?? null
  }

  windowIdShowingSession(sessionId: string): string | null {
    for (const [windowId, state] of this.windows) {
      if (state.sessionId === sessionId) return windowId
    }
    return null
  }
  windowIdForWebContents(webContentsId: number): string | null {
    return this.viewBindings.get(webContentsId)?.windowId ?? null
  }
  windowIdForShieldWebContents(webContentsId: number): string | null {
    for (const [windowId, state] of this.windows) {
      if (state.host.shieldWebContents?.id === webContentsId) return windowId
    }
    return null
  }
  viewBindingFor(webContentsId: number): ViewBinding | null {
    return this.viewBindings.get(webContentsId) ?? null
  }
  pluginBindingFor(webContentsId: number): PluginViewBinding | null {
    return this.pluginViewBindings.get(webContentsId) ?? null
  }

  reportError(windowId: string | null, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    const rawTarget = windowId ?? this.focusedWindowId()
    if (rawTarget !== null) {
      this.notices.raise(this.routeNoticeWindow(rawTarget), { severity: 'error', message, untrusted: true })
    }
    this.ctx.core.onAudit({ type: 'error_reported', message })
  }

  routeNoticeWindow(windowId: string): string {
    if (this.windows.has(windowId)) return windowId
    return this.focusedWindowId() ?? windowId
  }

  maybeQuitWhenIdle(): void {
    lifecycle.maybeQuitWhenIdle(this, this.ctx)
  }

  visibleWindowCount(): number {
    return closeOps.visibleWindowCount(this)
  }
  hideWindowToTray(windowId: string): void {
    closeOps.hideWindowToTray(this, this.ctx, windowId)
  }
  showWindow(windowId: string): void {
    closeOps.showWindow(this, this.ctx, windowId)
  }
  showAllWindows(): void {
    closeOps.showAllWindows(this, this.ctx)
  }
  showMostRecentWindow(): void {
    closeOps.showMostRecentWindow(this, this.ctx)
  }

  persistAllWindowStates(): void {
    lifecycle.persistAllWindowStates(this, this.ctx)
  }
  schedulePersistWindowState(windowId: string): void {
    lifecycle.schedulePersistWindowState(this, this.ctx, windowId)
  }

  applyThemeSource(preference: ThemePreference): void {
    nativeTheme.themeSource = preference
    this.effectiveTheme = nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
    for (const state of this.windows.values()) state.host.applyTheme(this.effectiveTheme)
  }

  windowActiveTarget(windowId: string): { sessionId?: string; tabId?: string } {
    const state = this.windows.get(windowId)
    if (state === undefined || state.sessionId === null) return {}
    const activeTabId = this.ctx.sessionHost.sessionRuntime.get(state.sessionId)?.getActiveEntry()?.tabId
    return { sessionId: state.sessionId, ...(activeTabId !== undefined ? { tabId: activeTabId } : {}) }
  }

  listWindowIds(): string[] {
    return [...this.windows.keys()]
  }
  windowHandleFor(windowId: string): BaseWindow | null {
    return this.windows.get(windowId)?.host.window ?? null
  }
  shellWebContentsFor(windowId: string): WebContents | null {
    return this.windows.get(windowId)?.host.shellWebContents ?? null
  }
  overlayWebContentsFor(windowId: string): WebContents | null {
    return this.windows.get(windowId)?.host.overlayWebContents ?? null
  }
  noticeWebContentsFor(windowId: string): WebContents | null {
    return this.windows.get(windowId)?.host.noticeWebContents ?? null
  }
  pageWebContentsFor(windowId: string): WebContents | null {
    return this.windows.get(windowId)?.host.pageWebContents ?? null
  }
  shieldWebContentsFor(windowId: string): WebContents | null {
    return this.windows.get(windowId)?.host.shieldWebContents ?? null
  }
  surfacePlaneBoundsFor(windowId: string): ViewportRect | null {
    return this.windows.get(windowId)?.host.getSurfacePlaneBounds() ?? null
  }
  noticePlaneBoundsFor(windowId: string): ViewportRect | null {
    return this.windows.get(windowId)?.host.getNoticePlaneBounds() ?? null
  }
  sandboxFlagsFor(windowId: string): ReturnType<WindowState['host']['sandboxFlagsForTest']> | null {
    return this.windows.get(windowId)?.host.sandboxFlagsForTest() ?? null
  }
  noticeProjectionFor(windowId: string): NoticeProjection | null {
    const state = this.windows.get(windowId)
    return state === undefined ? null : this.ctx.projection.buildNoticeProjection(state)
  }
  focusStackFor(windowId: string): WindowRecord['focus'] | null {
    return this.windows.get(windowId)?.record.focus ?? null
  }
  planTraceFor(windowId: string): readonly PlanTraceEntry[] {
    return this.windows.get(windowId)?.host.planTraceForTest() ?? []
  }
  lifecycleTraceFor(windowId: string): readonly WindowLifecycle[] {
    return this.windows.get(windowId)?.host.lifecycleTraceForTest() ?? []
  }
  setWindowFocusStateForTest(windowId: string, focused: boolean): void {
    this.windows.get(windowId)?.host.noteFocusStateForTest(focused)
  }
  contentModeOf(state: WindowState): WindowContentMode {
    return lifecycle.contentModeOf(state)
  }
  defaultContentRect(state: WindowState): ViewportRect {
    return lifecycle.defaultContentRect(state)
  }
  requireWindow(windowId: string): WindowState {
    return lifecycle.requireWindow(this, windowId)
  }

  boundHost(state: WindowState): BoundWindowHost {
    return {
      windowId: state.host.windowId,
      attachPage: (view) => state.host.attachPage(view),
      detachPage: () => state.host.detachPage(),
      setTitle: (sessionName, title) => state.host.setTitle(sessionName, title),
      popupWindow: () => state.host.window as unknown as BrowserWindow,
    }
  }

  handleCatcherPointerDown(windowId: string): void {
    if (this.windows.get(windowId)?.host.shieldTab !== null) {
      this.ctx.sessionHost.handleShieldInput(windowId, 'pointerdown')
    }
  }
}
