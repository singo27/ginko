/**
 * 可逆投影合成器：chrome / overlay / notice 三视图。
 */
import { Service } from '@ginko/cordis'
import type { Context } from '@ginko/cordis'
import type { Session } from '@ginko/browser-core'
import {
  APP_DISPLAY_NAME,
  THEME_PREFERENCE_SETTING_KEY,
  normalizeAddressBarPins,
  normalizeCloseBehavior,
  normalizeStartedPackageIds,
  normalizeUiScale,
  parseThemePreference,
  type ChromeProjection,
  type DownloadSummary,
  type NoticeProjection,
  type OverlayProjection,
  type SessionSummary,
  type ShellPreferences,
  type ShellSnapshot,
  type ThemePreference,
  type ViewPlan,
} from '@ginko/contracts'
import { planWindowViews, solveDockedDevToolsLayout } from '../window-runtime/plan'
import { ProjectionDomainCache } from './projection-cache'
import { listSessionsOf } from './session-host-queries'
import {
  buildWindowDevToolsProjection,
  DEFAULT_PREFERENCES,
  enrichHumanTabSummary,
  readHomeUrl,
  STARTED_PACKAGES_SETTING_KEY,
} from './tab-summary'
import type { AppSliceFn, ProjectionComposerService, SessionSummarySliceFn, WindowSliceFn, WindowState } from './types'

function platformOf(): ShellSnapshot['app']['platform'] {
  if (process.platform === 'darwin') return 'macos'
  if (process.platform === 'win32') return 'windows'
  return 'linux'
}

export class ProjectionComposer extends Service implements ProjectionComposerService {
  private readonly appSlices: AppSliceFn[] = []
  private readonly windowSlices: WindowSliceFn[] = []
  private readonly sessionSlices: SessionSummarySliceFn[] = []
  private readonly cache = new ProjectionDomainCache()
  private sessionSliceEpoch = 0
  revision = 0

  constructor(ctx: Context) {
    super(ctx, 'projection')
  }

  contributeApp(fn: AppSliceFn): () => void {
    return this.ctx.effect(() => {
      this.appSlices.push(fn)
      return () => {
        const index = this.appSlices.indexOf(fn)
        if (index >= 0) this.appSlices.splice(index, 1)
      }
    }, 'ctx.projection.contributeApp')
  }

  contributeWindow(fn: WindowSliceFn): () => void {
    return this.ctx.effect(() => {
      this.windowSlices.push(fn)
      return () => {
        const index = this.windowSlices.indexOf(fn)
        if (index >= 0) this.windowSlices.splice(index, 1)
      }
    }, 'ctx.projection.contributeWindow')
  }

  contributeSessionSummary(fn: SessionSummarySliceFn): () => void {
    return this.ctx.effect(() => {
      this.sessionSlices.push(fn)
      this.sessionSliceEpoch += 1
      return () => {
        const index = this.sessionSlices.indexOf(fn)
        if (index >= 0) this.sessionSlices.splice(index, 1)
        this.sessionSliceEpoch += 1
      }
    }, 'ctx.projection.contributeSessionSummary')
  }

  storedThemePreference(): ThemePreference {
    return (
      parseThemePreference(this.ctx.core.store.getSetting(THEME_PREFERENCE_SETTING_KEY)) ??
      DEFAULT_PREFERENCES.themePreference
    )
  }

  getPreferences(): ShellPreferences {
    return this.cache.getPreferences(this.ctx.core.store, () => {
      const raw = this.ctx.core.store.getSetting('preferences')
      const value = (typeof raw === 'object' && raw !== null ? raw : {}) as Partial<ShellPreferences>
      return {
        bookmarkBarVisible:
          typeof value.bookmarkBarVisible === 'boolean'
            ? value.bookmarkBarVisible
            : DEFAULT_PREFERENCES.bookmarkBarVisible,
        defaultBookmarkScope: value.defaultBookmarkScope === 'session' ? 'session' : 'global',
        addressBarPins: normalizeAddressBarPins(value.addressBarPins),
        searchEngineTemplate:
          typeof value.searchEngineTemplate === 'string' &&
          value.searchEngineTemplate.startsWith('https://') &&
          value.searchEngineTemplate.includes('%s')
            ? value.searchEngineTemplate
            : DEFAULT_PREFERENCES.searchEngineTemplate,
        themePreference: this.storedThemePreference(),
        homeUrl: readHomeUrl(value.homeUrl),
        uiScale: normalizeUiScale(this.ctx.core.store.getSetting('ui.scale')),
        closeBehavior: normalizeCloseBehavior(value.closeBehavior),
      }
    })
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
    const sessions = this.composeSessions()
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
        tabs:
          sessionId && runtime
            ? runtime.summaries(sessionId).map((tab) => {
                try {
                  const enriched = enrichHumanTabSummary(
                    tab,
                    host.tabs.get(tab.tabId),
                    (id) => core.pairing.get(id)?.displayName ?? id,
                  )
                  const action = host.getAgentAction(tab.tabId)
                  return action !== undefined && core.clock.now() - action.at < 15_000
                    ? { ...enriched, agentAction: action.action }
                    : enriched
                } catch {
                  return tab
                }
              })
            : [],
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
        agentTabs:
          sessionId && runtime
            ? runtime
                .listClientTabs(sessionId)
                .filter((e) => host.tabs.has(e.tabId))
                .map((entry) => {
                  const clientId = entry.owner === 'human' ? 'human' : entry.owner.clientId
                  const action = host.getAgentAction(entry.tabId)
                  return {
                    tabId: entry.tabId,
                    sessionId: entry.sessionId,
                    clientId,
                    clientName: core.pairing.get(clientId)?.displayName ?? clientId,
                    render: entry.render,
                    title: entry.title === '' ? '新标签页' : entry.title,
                    url: entry.url,
                    loading: entry.loading,
                    active: runtime.getActiveEntry()?.tabId === entry.tabId,
                    needsHuman: entry.needsHuman,
                    ...(action !== undefined && core.clock.now() - action.at < 15_000
                      ? { agentAction: action.action }
                      : {}),
                  }
                })
            : [],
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
      platform: snapshot.app.platform,
      mcpSocketPath: snapshot.app.mcpSocketPath,
      mcpBridgePath: snapshot.app.mcpBridgePath,
      mcpHttpUrl: snapshot.app.mcpHttpUrl ?? '',
      bookmarksRevision: snapshot.window.bookmarksRevision,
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

  private composeSessions(): SessionSummary[] {
    const canPreload = this.ctx.sessionHost.proxyBlocked instanceof Set
    const rawSessions = canPreload ? this.cache.listSessions(this.ctx.core.store, this.sessionSliceEpoch) : null
    if (this.sessionSlices.length === 0) {
      return rawSessions !== null
        ? listSessionsOf(this.ctx.sessionHost, this.ctx, rawSessions)
        : this.ctx.sessionHost.listSessions()
    }
    const records = rawSessions ?? this.cache.listSessions(this.ctx.core.store, this.sessionSliceEpoch)
    const sessionsById = new Map<string, Session>(records.map((record) => [record.id, record]))
    let sessions =
      rawSessions !== null
        ? listSessionsOf(this.ctx.sessionHost, this.ctx, rawSessions)
        : this.ctx.sessionHost.listSessions()
    for (const slice of this.sessionSlices) {
      sessions = sessions.map((summary) => {
        const record = sessionsById.get(summary.id) ?? this.ctx.core.store.getSession(summary.id)
        if (record === null) return summary
        try {
          return slice(record, summary)
        } catch (error) {
          this.ctx.core.onWarning('session 投影切片执行失败（已隔离）', {
            sessionId: summary.id,
            error: error instanceof Error ? error.message : String(error),
          })
          return summary
        }
      })
    }
    return sessions
  }

  private inboxCountOf(windowId: string): number {
    const windows = this.ctx.windowManager
    const host = this.ctx.sessionHost
    const resolutionCount = windows.resolution?.pendingCount() ?? windows.decisions.listPending().length
    const presentedHere = windows.decisions
      .listPending()
      .filter((record) => record.presentation?.windowId === windowId).length
    return (
      resolutionCount - presentedHere + host.listLendRequests().requests.length + host.listNeedsHuman().items.length
    )
  }
}
