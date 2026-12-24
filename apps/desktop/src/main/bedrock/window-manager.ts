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
import type { BaseWindow, WebContents } from 'electron'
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
import * as helpers from './window-manager-helpers'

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
    return helpers.openDecisionOf(this, windowId, request, continuation, audit)
  }
  closeDecisionSurface(decisionId: string): void {
    helpers.closeDecisionSurfaceOf(this, decisionId)
  }
  releaseDecisionOnSurfaceClose(decisionId: string): void {
    helpers.releaseDecisionOnSurfaceCloseOf(this, decisionId)
  }
  closeOutsideSurfaces(windowId: string): void {
    helpers.closeOutsideSurfacesOf(this, windowId)
  }

  sendUiCommand(windowId: string, command: UiCommand): void {
    const state = this.windows.get(windowId)
    if (state === undefined) return
    if (command.type === 'focus-address-bar') setBaseFocus(state, 'chrome')
    broadcastOps.sendToView(this, state, 'chrome', { t: 'command', command })
    if (command.type === 'history-reload') {
      broadcastOps.sendToView(this, state, 'overlay', { t: 'command', command })
    }
  }

  focusedWindowId(): string | null {
    return helpers.focusedWindowIdOf(this)
  }
  windowIdShowingSession(sessionId: string): string | null {
    return helpers.windowIdShowingSessionOf(this, sessionId)
  }
  windowIdForWebContents(webContentsId: number): string | null {
    return this.viewBindings.get(webContentsId)?.windowId ?? null
  }
  windowIdForShieldWebContents(webContentsId: number): string | null {
    return helpers.windowIdForShieldWebContentsOf(this, webContentsId)
  }
  viewBindingFor(webContentsId: number): ViewBinding | null {
    return this.viewBindings.get(webContentsId) ?? null
  }
  pluginBindingFor(webContentsId: number): PluginViewBinding | null {
    return this.pluginViewBindings.get(webContentsId) ?? null
  }
  reportError(windowId: string | null, error: unknown): void {
    helpers.reportWindowErrorOf(this, this.ctx, windowId, error)
  }
  routeNoticeWindow(windowId: string): string {
    return helpers.routeNoticeWindowOf(this, windowId)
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
  windowActiveTarget(windowId: string) {
    return helpers.windowActiveTargetOf(this, this.ctx, windowId)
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
    return helpers.boundHostOf(state)
  }
  handleCatcherPointerDown(windowId: string): void {
    if (this.windows.get(windowId)?.host.shieldTab !== null) {
      this.ctx.sessionHost.handleShieldInput(windowId, 'pointerdown')
    }
  }
}
