/**
 * 可逆投影合成器：chrome / overlay / notice 三视图。
 */
import type { HostContainer } from './container'
import {
  APP_DISPLAY_NAME,
  THEME_PREFERENCE_SETTING_KEY,
  normalizeStartedPackageIds,
  normalizeUiScale,
  parseThemePreference,
  type ChromeProjection,
  type DownloadSummary,
  type NoticeProjection,
  type OverlayProjection,
  type ShellPreferences,
  type ShellSnapshot,
  type ThemePreference,
  type ViewPlan,
} from '@ginko/desktop-contracts'
import { planWindowViews, solveDockedDevToolsLayout } from '../window-runtime/plan'
import { ProjectionDomainCache } from './projection-cache'
import {
  buildWindowDevToolsProjection,
  DEFAULT_PREFERENCES,
  normalizeStoredPreferences,
  STARTED_PACKAGES_SETTING_KEY,
} from './tab-summary'
import type { AppSliceFn, ProjectionComposerService, SessionSummarySliceFn, WindowSliceFn, WindowState } from './types'
import {
  buildAgentTabSummariesOf,
  buildHumanTabSummariesOf,
  composeSessionSummariesOf,
} from './window-projection-slices'

function platformOf(): ShellSnapshot['app']['platform'] {
  if (process.platform === 'darwin') return 'macos'
  if (process.platform === 'win32') return 'windows'
  return 'linux'
}

export class ProjectionComposer implements ProjectionComposerService {
  private readonly ctx: HostContainer
  private readonly appSlices: AppSliceFn[] = []
  private readonly windowSlices: WindowSliceFn[] = []
  private readonly sessionSlices: SessionSummarySliceFn[] = []
  private readonly cache = new ProjectionDomainCache()
  private sessionSliceEpoch = 0
  revision = 0

  constructor(ctx: HostContainer) {
    this.ctx = ctx
    ctx.provideScoped('projection', this, (scopeCtx) => this.bindFor(scopeCtx))
  }

  private bindFor(scopeCtx: HostContainer): ProjectionComposerService {
    return {
      contributeApp: (fn) =>
        scopeCtx.effect(() => {
          this.appSlices.push(fn)
          return () => {
            const index = this.appSlices.indexOf(fn)
            if (index >= 0) this.appSlices.splice(index, 1)
          }
        }, 'ctx.projection.contributeApp'),
      contributeWindow: (fn) =>
        scopeCtx.effect(() => {
          this.windowSlices.push(fn)
          return () => {
            const index = this.windowSlices.indexOf(fn)
            if (index >= 0) this.windowSlices.splice(index, 1)
          }
        }, 'ctx.projection.contributeWindow'),
      contributeSessionSummary: (fn) =>
        scopeCtx.effect(() => {
          this.sessionSlices.push(fn)
          this.sessionSliceEpoch += 1
          return () => {
            const index = this.sessionSlices.indexOf(fn)
            if (index >= 0) this.sessionSlices.splice(index, 1)
            this.sessionSliceEpoch += 1
          }
        }, 'ctx.projection.contributeSessionSummary'),
      getPreferences: () => this.getPreferences(),
      storedThemePreference: () => this.storedThemePreference(),
      buildSnapshot: (state) => this.buildSnapshot(state),
      buildChromeProjection: (state, snapshot) => this.buildChromeProjection(state, snapshot),
      buildOverlayProjection: (state, precomputed) => this.buildOverlayProjection(state, precomputed),
      buildNoticeProjection: (state) => this.buildNoticeProjection(state),
    }
  }

  contributeApp(fn: AppSliceFn): () => void {
    return this.bindFor(this.ctx).contributeApp(fn)
  }

  contributeWindow(fn: WindowSliceFn): () => void {
    return this.bindFor(this.ctx).contributeWindow(fn)
  }

  contributeSessionSummary(fn: SessionSummarySliceFn): () => void {
    return this.bindFor(this.ctx).contributeSessionSummary(fn)
  }

  storedThemePreference(): ThemePreference {
    return (
      parseThemePreference(this.ctx.core.store.getSetting(THEME_PREFERENCE_SETTING_KEY)) ??
      DEFAULT_PREFERENCES.themePreference
    )
  }

  getPreferences(): ShellPreferences {
    return this.cache.getPreferences(this.ctx.core.store, () =>
      normalizeStoredPreferences(
        this.ctx.core.store.getSetting('preferences'),
        this.storedThemePreference(),
        normalizeUiScale(this.ctx.core.store.getSetting('ui.scale')),
      ),
    )
  }

  buildSnapshot(state: WindowState): ShellSnapshot {
    const core = this.ctx.core
    const host = this.ctx.sessionHost
    const windows = this.ctx.windowManager
    const sessionId = state.sessionId
    const runtime = sessionId === null ? null : host.sessionRuntime.get(sessionId)
    const activeTab = runtime?.getActiveEntry() ?? null
    const history =
      runtime !== null && activeTab !== null ? runtime.webContentsFor(activeTab.tabId).navigationHistory : null
    const downloads: DownloadSummary[] = sessionId === null ? [] : this.cache.listDownloads(core.store, sessionId)
    const activeTabBookmarked =
      sessionId !== null && activeTab !== null && activeTab.url !== '' && activeTab.url !== 'about:blank'
        ? this.cache.isUrlBookmarked(core.store, sessionId, activeTab.url)
        : false
    const sessions = composeSessionSummariesOf(this.ctx, this.cache, this.sessionSlices, this.sessionSliceEpoch)
    const sessionNameById = new Map<string, string>(sessions.map((item) => [item.id, item.name]))
    const snapshot: ShellSnapshot = {
      revision: (this.revision += 1),
      app: {
        name: APP_DISPLAY_NAME,
        version: core.appVersion,
        platform: platformOf(),
        runtime: {
          arch: process.arch,
          ...(process.versions.electron !== undefined ? { electron: process.versions.electron } : {}),
          ...(process.versions.chrome !== undefined ? { chromium: process.versions.chrome } : {}),
          ...(process.versions.node !== undefined ? { node: process.versions.node } : {}),
        },
        effectiveTheme: windows.effectiveTheme,
        isDefaultBrowser: false,
        defaultBrowserPrompted: false,
        preferences: this.getPreferences(),
        startedPackageIds: this.cache.getStartedPackageIds(core.store, () =>
          normalizeStartedPackageIds(core.store.getSetting(STARTED_PACKAGES_SETTING_KEY)),
        ),
        mcpSocketPath: core.paths.mcpSocketPath,
        mcpBridgePath: core.paths.mcpBridgePath,
        mcpHttpUrl: core.paths.mcpHttpUrl ?? '',
        lastRunClean: core.bootFlags.lastRunClean,
        trayAvailable: windows.trayAvailable,
      },
      sessions,
      windows: [...windows.windows.values()].map((windowState) => ({
        windowId: windowState.host.windowId,
        sessionId: windowState.sessionId,
        focused: windowState.host.window.isFocused(),
        title: windowState.sessionId !== null ? (sessionNameById.get(windowState.sessionId) ?? 'Ginko') : 'Ginko',
        viewMode: windowState.viewMode.kind,
      })),
      window: {
        windowId: state.host.windowId,
        activeSessionId: sessionId,
        tabs: buildHumanTabSummariesOf(this.ctx, sessionId, runtime),
        activeTabId: activeTab?.tabId ?? null,
        maxVisibleTabsPerSession: host.tabs.limitsSnapshot.MAX_VISIBLE_TABS_PER_SESSION,
        activeTabBookmarked,
        viewMode: state.viewMode,
        surfaces: windows.surfaces.list(state.host.windowId),
        loading: activeTab?.loading === true,
        canGoBack: history?.canGoBack() === true,
        canGoForward: history?.canGoForward() === true,
        find: runtime?.currentFind ?? { open: false, query: '', matches: 0, activeMatchOrdinal: 0 },
        mirroringTabId: windows.mirroringTabId(state.host.windowId),
        agentTabs: buildAgentTabSummariesOf(this.ctx, sessionId, runtime),
        downloads,
        bookmarksRevision: 0,
        inboxCount: this.inboxCountOf(state.host.windowId),
        runningCount: 0,
        decisions: windows.decisions.listPendingViewsForWindow(state.host.windowId),
        devTools: buildWindowDevToolsProjection({
          devTools: state.devTools,
          activeTabId: activeTab?.tabId ?? null,
          activeWebContents: activeTab?.view?.webContents ?? null,
          canShowDocked:
            state.viewMode.kind === 'browse' &&
            state.host.shieldTab === null &&
            windows.mirroringTabId(state.host.windowId) === null &&
            !state.viewportBridging,
          contentRect: state.contentRect ?? windows.defaultContentRect(state),
          solveAppliedSize: (r, d, s) => solveDockedDevToolsLayout(r, { open: true, dock: d, sizePx: s }).appliedSizePx,
        }),
      },
    }
    for (const slice of this.appSlices) {
      try {
        Object.assign(snapshot.app, slice())
      } catch (error) {
        this.ctx.core.onWarning('app 投影切片执行失败（已隔离）', {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    const activeTabUrl = activeTab?.url ?? null
    for (const slice of this.windowSlices) {
      try {
        Object.assign(snapshot.window, slice(state.host.windowId, sessionId, activeTabUrl))
      } catch (error) {
        this.ctx.core.onWarning('window 投影切片执行失败（已隔离）', {
          windowId: state.host.windowId,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return snapshot
  }

  buildChromeProjection(state: WindowState, prebuilt?: ShellSnapshot): ChromeProjection {
    const snapshot = prebuilt ?? this.buildSnapshot(state)
    state.revisions.chrome += 1
    return {
      viewKind: 'chrome',
      revision: state.revisions.chrome,
      app: snapshot.app,
      sessions: snapshot.sessions,
      windows: snapshot.windows,
      window: snapshot.window,
    }
  }

  buildOverlayProjection(
    state: WindowState,
    precomputed?: { snapshot?: ShellSnapshot; plan?: ViewPlan | null },
  ): OverlayProjection {
    const snapshot = precomputed?.snapshot ?? this.buildSnapshot(state)
    const windows = this.ctx.windowManager
    const bounds = state.host.getSurfacePlaneBounds()
    const surfaces = snapshot.window.surfaces
    const plan =
      precomputed?.plan ??
      planWindowViews({
        bounds: {
          x: 0,
          y: 0,
          width: state.host.window.getContentBounds().width,
          height: state.host.window.getContentBounds().height,
        },
        contentRect: state.contentRect ?? windows.defaultContentRect(state),
        contentMode: windows.contentModeOf(state),
        layoutReady: state.contentRect !== null,
        uiScale: state.uiScale,
        lendingActive: state.host.shieldTab !== null,
        mirroring: snapshot.window.mirroringTabId !== null,
        viewportBridging: state.viewportBridging,
        ...(state.devTools !== undefined &&
        state.devTools.openTabId === snapshot.window.activeTabId &&
        state.devTools.openTabId !== null &&
        state.devTools.dock !== 'detach'
          ? { devtools: { open: true, dock: state.devTools.dock, sizePx: state.devTools.sizePx } }
          : {}),
        surfaces,
        noticeCount: windows.notices.count(state.host.windowId),
        expandedNoticeCount: windows.notices.expandedCount(state.host.windowId),
        focus: state.record.focus,
        generation: state.planGeneration,
      })
    const sessionSummary =
      state.sessionId !== null ? (snapshot.sessions.find((item) => item.id === state.sessionId) ?? null) : null
    const downloadsRevision =
      typeof this.ctx.core.store.domainVersion === 'function' ? this.ctx.core.store.domainVersion('downloads') : 0
    let activeDownloadCount = 0
    for (const item of snapshot.window.downloads) {
      if (item.state === 'progressing') activeDownloadCount += 1
    }
    state.revisions.overlay += 1
    return {
      viewKind: 'overlay',
      revision: state.revisions.overlay,
      effectiveTheme: windows.effectiveTheme,
      windowId: state.host.windowId,
      activeSessionId: state.sessionId,
      ...(sessionSummary !== null ? { sessionColor: sessionSummary.color } : {}),
      uiScale: normalizeUiScale(state.uiScale),
      overlayRect: bounds,
      catcher: plan.overlay.catcher,
      surfaces,
      decisions: snapshot.window.decisions,
      focusOwner: plan.focusOwner,
      sessions: snapshot.sessions,
      activeTab: snapshot.window.tabs.find((tab) => tab.tabId === snapshot.window.activeTabId) ?? null,
      tabs: snapshot.window.tabs,
      startedPackageIds: snapshot.app.startedPackageIds,
      ...(snapshot.app.installedPackages !== undefined ? { installedPackages: snapshot.app.installedPackages } : {}),
      platform: snapshot.app.platform,
      mcpSocketPath: snapshot.app.mcpSocketPath,
      mcpBridgePath: snapshot.app.mcpBridgePath,
      mcpHttpUrl: snapshot.app.mcpHttpUrl ?? '',
      bookmarksRevision: snapshot.window.bookmarksRevision,
      downloadsRevision,
      hasActiveDownloads: activeDownloadCount > 0,
      activeDownloadCount,
      defaultBookmarkScope: snapshot.app.preferences.defaultBookmarkScope,
      inboxCount: snapshot.window.inboxCount,
      agentTabs: snapshot.window.agentTabs,
      mirroringTabId: snapshot.window.mirroringTabId,
      find: snapshot.window.find,
    }
  }

  buildNoticeProjection(state: WindowState): NoticeProjection {
    state.revisions.notice += 1
    return {
      viewKind: 'notice',
      revision: state.revisions.notice,
      effectiveTheme: this.ctx.windowManager.effectiveTheme,
      notices: this.ctx.windowManager.notices.list(state.host.windowId),
    }
  }

  private inboxCountOf(windowId: string): number {
    const windows = this.ctx.windowManager
    const host = this.ctx.sessionHost
    const resolutionCount = this.ctx.core.confirmations.listPending().length + windows.decisions.listPending().length
    const presentedHere = windows.decisions
      .listPending()
      .filter((record) => record.presentation?.windowId === windowId).length
    return (
      resolutionCount - presentedHere + host.listLendRequests().requests.length + host.listNeedsHuman().items.length
    )
  }
}
