/**
 * 标签页面生命周期接线：标题 / 导航 / 失败页 / 右键菜单 / 受控原生 UI 策略。
 *
 * 权威出处：`docs/design/01-browser/tab-model.md` §6 / §8。
 */
import { clipboard, Menu } from 'electron'
import { MAX_PAGE_URL_CHARS, MAX_TAB_TITLE_CHARS, tryNormalizeOrigin } from '@ginko/browser-core'
import {
  buildSearchUrl,
  DEFAULT_SEARCH_ENGINE_TEMPLATE,
  parsePackageDeepLink,
  type FindStateView,
} from '@ginko/desktop-contracts'
import {
  isProxyErrorCode,
  renderCrashPage,
  renderErrorPage,
  renderProxyBlockedPage,
} from '../../adapters/electron/page-assets'
import { runSystemEventFrame } from '../event/cause'
import { isAnyInternalUrl, isRecoverableExternalHttpUrl, persistedUrlForTab } from './internal-url'
import { syncTabCachedFavicon, wireTabFaviconEvents } from './tab-favicon'
import { createClientTabView } from './tab-view-factory'
import type { BoundWindowHost, SessionTabRuntimeDeps, TabViewEntry } from './types'

/** OSR 后台标签崩溃自动重建限频窗口与最大次数（tab-model §5，防无限崩溃循环）。 */
export const OSR_RECOVERY_WINDOW_MS = 60_000
export const OSR_RECOVERY_MAX_ATTEMPTS = 2

const osrRecoveryAttempts = new WeakMap<TabPageHost, Map<string, number[]>>()

export type TabPageHost = {
  deps: SessionTabRuntimeDeps
  boundWindow: BoundWindowHost | null
  findState: FindStateView
  activeTabId: string | null
  disposed?: boolean
  mirrorTabId?: string | null
  peekEntry?(tabId: string): TabViewEntry | undefined
  webContentsOf(entry: TabViewEntry): Electron.WebContents
  persistOpenTabs(sessionId: string): void
  schedulePersistOpenTabs?(sessionId: string): void
  cancelOsrIdleSuspend?(tabId: string): void
  scheduleOsrIdleSuspend?(tabId: string): void
  startMirror?(tabId: string): void
  stopMirror?(): void
  /** 可选钩子：供测试或自定义 runtime 覆写 OSR 窗口重建。 */
  rebuildOsrWindow?(entry: TabViewEntry): Electron.BrowserWindow | null
  updateWindowTitle(): void
  applyZoom(entry: TabViewEntry): void
  setZoom(action: 'in' | 'out' | 'reset'): number
  markNeedsHuman(tabId: string, reason: NonNullable<TabViewEntry['needsHuman']>): void
  navigateActive(rawInput: string): { kind: 'url' | 'search'; url: string }
  goBack(): void
  goForward(): void
  reload(ignoreCache?: boolean): void
  getInternalNavigationUrl(tabId: string): string | null
  setInternalNavigationUrl(tabId: string, url: string | null): void
  getRetryTargetUrl?(tabId: string): string | null
  setRetryTargetUrl?(tabId: string, url: string | null): void
}

function isErrorOrProxyOrCrashPath(url: string): boolean {
  try {
    const { pathname } = new URL(url)
    return pathname === '/error' || pathname === '/proxy-blocked' || pathname === '/crash'
  } catch {
    return false
  }
}

function isCrashPagePath(url: string): boolean {
  try {
    return new URL(url).pathname === '/crash'
  } catch {
    return false
  }
}

export function wireTabPageEvents(host: TabPageHost, entry: TabViewEntry, _sessionName: string): void {
  const webContents = host.webContentsOf(entry)
  const current = entry
  let loadingCrashPage = false

  wireTabFaviconEvents(host, current)

  webContents.on('page-title-updated', (_event, rawTitle) => {
    if (host.peekEntry !== undefined && host.peekEntry(current.tabId) !== current) return
    // 标题完全由页面控制：截断，避免把 MB 级标题写进快照 / DB / 窗口标题。
    const title = rawTitle.slice(0, MAX_TAB_TITLE_CHARS)
    if (current.title === title) return
    current.title = title
    host.deps.onTitleUpdated?.({ tabId: current.tabId, url: current.url, title })
    host.deps.tabs.updateTabState(current.tabId, { title })
    if (host.schedulePersistOpenTabs !== undefined) host.schedulePersistOpenTabs(current.sessionId)
    else host.persistOpenTabs(current.sessionId)
    host.updateWindowTitle()
    host.deps.onChanged()
  })

  webContents.on('did-start-loading', () => {
    if (host.peekEntry !== undefined && host.peekEntry(current.tabId) !== current) return
    current.loading = true
    host.cancelOsrIdleSuspend?.(current.tabId)
    host.deps.tabs.updateTabState(current.tabId, { loading: true })
    host.deps.onChanged()
  })

  webContents.on('did-stop-loading', () => {
    if (host.peekEntry !== undefined && host.peekEntry(current.tabId) !== current) return
    current.loading = false
    host.deps.tabs.updateTabState(current.tabId, { loading: false })
    if (current.render === 'background') host.scheduleOsrIdleSuspend?.(current.tabId)
    host.deps.onChanged()
  })

  const recordNavigation = (url: string, topLevel: boolean) => {
    if (host.peekEntry !== undefined && host.peekEntry(current.tabId) !== current) return
    if (!/^https?:/i.test(url)) return
    // 顶层导航已被 will-navigate 拦截；SPA 的 pushState 可绕过它，这里再兜一层。
    if (url.length > MAX_PAGE_URL_CHARS) return
    const prevOrigin = tryNormalizeOrigin(current.url)
    const isInternalPage = host.deps.isStartPageUrl?.(url) === true || host.deps.isInternalPageUrl?.(url) === true
    const isCrashInternalPage = host.deps.isInternalPageUrl?.(url) === true && isCrashPagePath(url)
    const isStatusInternalPage = host.deps.isInternalPageUrl?.(url) === true && isErrorOrProxyOrCrashPath(url)
    current.url = url
    current.loading = false
    current.closeOnInitialDownload = false
    current.openerTabId = null
    if (!isCrashInternalPage) {
      current.crashed = false
      loadingCrashPage = false
      host.setInternalNavigationUrl(current.tabId, null)
    }
    if (!isStatusInternalPage) {
      host.setRetryTargetUrl?.(current.tabId, null)
    }
    if (isInternalPage) {
      current.faviconUrl = null
      if (topLevel && prevOrigin !== null) {
        host.deps.onTabOriginChanged?.(webContents.id, '')
      }
    } else {
      const nextOrigin = tryNormalizeOrigin(url)
      if (topLevel && prevOrigin !== nextOrigin) {
        host.deps.onTabOriginChanged?.(webContents.id, nextOrigin ?? '')
      }
      if ((topLevel && prevOrigin !== nextOrigin) || current.faviconUrl === null) {
        syncTabCachedFavicon(
          current,
          url,
          host.deps.store,
          (targetUrl) =>
            host.deps.isStartPageUrl?.(targetUrl) === true || host.deps.isInternalPageUrl?.(targetUrl) === true,
        )
      }
    }
    const persistedUrl = persistedUrlForTab(host.deps, url, host.getRetryTargetUrl?.(current.tabId))
    host.deps.tabs.updateTabState(current.tabId, {
      url: persistedUrl,
      loading: false,
      title: current.title,
      crashed: current.crashed,
    })
    if (current.owner !== 'human') {
      if (/\/(login|signin|passport|sso)\b|\/verify\b|\/captcha\b/i.test(url)) {
        host.markNeedsHuman(current.tabId, 'login')
      } else if (/captcha|challenge|sec_check|risk/i.test(url)) {
        host.markNeedsHuman(current.tabId, 'challenge')
      }
    }
    if (!isInternalPage) {
      host.deps.onDidNavigate?.({
        tabId: current.tabId,
        url,
        title: current.title,
        isTopLevel: topLevel,
      })
    }
    // 只有顶层导航让「仅这次」的设备权限放行失效；SPA / hash 路由不算加载新页面。
    if (topLevel) host.deps.onNavigation?.(url)
    // 只有当前激活标签的非内部页导航才更新「退出时激活标签」：后台标签或内置错误/起始页不得覆盖恢复目标。
    if (!isInternalPage && host.activeTabId === current.tabId) {
      host.deps.sessions.setLastActiveTabUrl(current.sessionId, url)
    }
    host.applyZoom(current)
    if (topLevel || host.schedulePersistOpenTabs === undefined) {
      host.persistOpenTabs(current.sessionId)
    } else {
      host.schedulePersistOpenTabs(current.sessionId)
    }
    host.updateWindowTitle()
    host.deps.onChanged()
  }
  webContents.on('did-navigate', (_event, url) => recordNavigation(url, true))
  webContents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
    if (isMainFrame) recordNavigation(url, false)
  })

  webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (host.peekEntry !== undefined && host.peekEntry(current.tabId) !== current) return
    if (!isMainFrame || errorCode === -3) return
    showErrorPage(host, current, validatedURL, errorCode, errorDescription, _sessionName)
  })

  webContents.on('render-process-gone', (_event, details) => {
    if (host.peekEntry !== undefined && host.peekEntry(current.tabId) !== current) return
    const reason = details?.reason ?? 'crashed'
    if (reason === 'clean-exit') return
    current.crashed = true
    current.loading = false
    host.deps.tabs.updateTabState(current.tabId, { loading: false, crashed: true })
    host.deps.onAudit?.({ type: 'tab_crashed', tabId: current.tabId, reason })
    if (current.render === 'background') {
      recoverBackgroundOsrTab(host, current, webContents, _sessionName, reason)
      return
    }
    if (current.render === 'visible' && /^https?:/i.test(current.url)) {
      if (loadingCrashPage || host.deps.isInternalPageUrl?.(current.url) === true) {
        host.deps.onAudit?.({ type: 'error_page_suppressed', tabId: current.tabId, reason })
        host.deps.onChanged()
        return
      }
      loadingCrashPage = true
      showCrashPage(host, current, current.url, reason)
      return
    }
    host.deps.onChanged()
  })

  webContents.on('audio-state-changed', (event) => {
    current.audible = event.audible
    host.deps.onChanged()
  })

  // 单参数签名（Electron 35+ Event<WebContentsConsoleMessageEventParams>），避免触发已废弃 5 参数告警。
  webContents.on('console-message', (event) => {
    const details = event as unknown as {
      level?: unknown
      message?: unknown
      lineNumber?: unknown
      sourceId?: unknown
    }
    const levelMap: Record<string, number> = { debug: 0, info: 1, warning: 2, error: 3 }
    const level =
      typeof details.level === 'string' && Object.hasOwn(levelMap, details.level)
        ? levelMap[details.level]!
        : typeof details.level === 'number'
          ? details.level
          : 1
    const message = typeof details.message === 'string' ? details.message : ''
    const line = typeof details.lineNumber === 'number' ? details.lineNumber : 0
    const sourceId = typeof details.sourceId === 'string' ? details.sourceId : ''
    host.deps.onConsoleMessage?.({
      tabId: current.tabId,
      webContentsId: webContents.id,
      level,
      message,
      line,
      sourceId,
      origin: tryNormalizeOrigin(webContents.getURL()) ?? '',
    })
  })

  webContents.on('found-in-page', (_event, result) => {
    // 只有当前激活标签的查找结果能写共享状态：后台标签迟到的结果会把查找条计数改乱。
    if (host.activeTabId !== current.tabId) return
    host.findState = {
      open: host.findState.open,
      query: host.findState.query,
      matches: result.matches ?? 0,
      activeMatchOrdinal: result.activeMatchOrdinal ?? 0,
    }
    host.deps.onChanged()
  })

  webContents.on('context-menu', (_event, params) => {
    runSystemEventFrame('context-menu', { tabId: current.tabId, sessionId: current.sessionId }, () => {
      showContextMenu(host, current, params)
    })
  })

  const isControlledNow = (): boolean => {
    if (current.owner !== 'human') return true
    try {
      const lend = host.deps.tabs.get(current.tabId).lend
      return lend !== undefined && (lend.status === 'active' || lend.status === 'reclaiming')
    } catch {
      return false
    }
  }

  webContents.on('will-prevent-unload', (event) => {
    if (!isControlledNow()) return
    event.preventDefault()
    host.deps.onAudit?.({ type: 'beforeunload_accepted', tabId: current.tabId })
  })
  webContents.on('enter-html-full-screen', () => {
    if (!isControlledNow()) return
    void webContents.executeJavaScript('document.exitFullscreen?.().catch(() => {})').catch(() => {})
    host.deps.onAudit?.({ type: 'fullscreen_denied', tabId: current.tabId })
  })
  webContents.on('did-finish-load', () => {
    if (isControlledNow()) host.deps.onControlledTabReady?.(current.tabId)
  })
  // 决策 0059：受控标签内动态加载的子帧同样补发拖放拦截策略（tab-model §8）。
  webContents.on('did-frame-finish-load', (_event, isMainFrame) => {
    if (!isMainFrame && isControlledNow()) host.deps.onControlledTabReady?.(current.tabId)
  })

  webContents.on('zoom-changed', (_event, zoomDirection) => {
    const action = zoomDirection === 'in' ? 'in' : zoomDirection === 'out' ? 'out' : 'reset'
    host.setZoom(action)
    host.deps.onChanged()
  })

  webContents.on('will-navigate', (event, url) => {
    runSystemEventFrame('will-navigate', { tabId: current.tabId, sessionId: current.sessionId }, () => {
      const allowedInternalUrl = host.getInternalNavigationUrl(current.tabId)
      if (allowedInternalUrl !== null && url === allowedInternalUrl) return
      if (url.length > MAX_PAGE_URL_CHARS) {
        event.preventDefault()
        host.deps.onAudit?.({
          type: 'navigation_blocked',
          url: url.slice(0, 2_000),
          tabId: current.tabId,
          reason: 'url_too_long',
        })
        return
      }
      if (url.startsWith('ginko://')) {
        event.preventDefault()
        if (parsePackageDeepLink(url) !== null) {
          const isUnlentHumanTab =
            current.owner === 'human' &&
            current.render === 'visible' &&
            host.deps.tabs.get(current.tabId).lend === undefined
          if (isUnlentHumanTab) {
            host.deps.onInternalLink?.(url)
            return
          }
          host.deps.onAudit?.({
            type: 'navigation_blocked',
            url: url.slice(0, 2_000),
            tabId: current.tabId,
            reason: 'controlled_package_deeplink',
          })
          return
        }
        if (
          current.owner === 'human' &&
          current.render === 'visible' &&
          host.deps.isInternalPageUrl?.(current.url) === true
        ) {
          const action = url.slice('ginko://'.length).split(/[/?#]/)[0] ?? ''
          host.deps.onInternalLink?.(action)
          return
        }
        host.deps.onAudit?.({ type: 'navigation_blocked', url: url.slice(0, 2_000), tabId: current.tabId })
        return
      }
      if (!/^https?:/i.test(url)) {
        event.preventDefault()
        // 审计只留可诊断的前 2k：data: / 巨型 URL 不能把审计文件撑爆。
        host.deps.onAudit?.({ type: 'navigation_blocked', url: url.slice(0, 2_000), tabId: current.tabId })
      }
    })
  })

  host.deps.sessions.touch(current.sessionId)
}

function isLoopbackTarget(rawUrl: string): boolean {
  try {
    const { hostname } = new URL(rawUrl)
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1'
  } catch {
    return false
  }
}

function loadInternalPageOrDataFallback(
  host: TabPageHost,
  entry: TabViewEntry,
  failedUrl: string,
  localUrl: string | null | undefined,
  renderFallbackHtml: () => string,
): void {
  entry.faviconUrl = null
  // 递归保护：错误页自身加载失败（例如白名单拦掉 data: / 本机错误页）时绝不能再嵌一层错误页，
  // 否则 URL 会指数级增长并把 main 进程 OOM。
  if (
    failedUrl.startsWith('data:') ||
    failedUrl === host.getInternalNavigationUrl(entry.tabId) ||
    isAnyInternalUrl(host.deps, failedUrl)
  ) {
    host.deps.onAudit?.({ type: 'error_page_suppressed', tabId: entry.tabId, length: failedUrl.length })
    return
  }
  const retryTarget = isRecoverableExternalHttpUrl(failedUrl, host.deps)
    ? failedUrl.trim()
    : (host.getRetryTargetUrl?.(entry.tabId) ??
      (isRecoverableExternalHttpUrl(entry.url, host.deps) ? entry.url.trim() : null))
  host.setRetryTargetUrl?.(entry.tabId, retryTarget)
  entry.loading = false
  entry.closeOnInitialDownload = false
  entry.openerTabId = null
  if (retryTarget !== null && (entry.url === '' || entry.url === 'about:blank' || entry.url.startsWith('data:'))) {
    entry.url = retryTarget
  }
  const persistedUrl = retryTarget ?? persistedUrlForTab(host.deps, entry.url)
  host.deps.tabs.updateTabState(entry.tabId, {
    url: persistedUrl,
    loading: false,
    title: entry.title,
    crashed: entry.crashed,
  })
  if (host.schedulePersistOpenTabs !== undefined) host.schedulePersistOpenTabs(entry.sessionId)
  else host.persistOpenTabs(entry.sessionId)

  const targetUrl =
    localUrl !== undefined && localUrl !== null
      ? localUrl
      : `data:text/html;charset=utf-8,${encodeURIComponent(renderFallbackHtml())}`
  host.setInternalNavigationUrl(entry.tabId, targetUrl)
  void host
    .webContentsOf(entry)
    .loadURL(targetUrl)
    .catch(() => {})
  host.deps.onChanged()
}

function showErrorPage(
  host: TabPageHost,
  entry: TabViewEntry,
  failedUrl: string,
  errorCode: number,
  errorDescription: string,
  sessionName = '',
): void {
  const sessionBlocked = !isLoopbackTarget(failedUrl) && host.deps.isSessionProxyBlocked?.(entry.sessionId) === true
  const proxyBlocked = isProxyErrorCode(errorCode, errorDescription) || sessionBlocked

  if (proxyBlocked) {
    const localProxyUrl = host.deps.proxyBlockedPageUrl?.({
      code: errorCode,
      description: errorDescription,
      url: failedUrl,
      sessionId: entry.sessionId,
      ...(sessionName !== '' ? { identity: sessionName } : {}),
      ...(sessionBlocked ? { blocked: true } : {}),
    })
    loadInternalPageOrDataFallback(host, entry, failedUrl, localProxyUrl, () =>
      renderProxyBlockedPage(
        new URLSearchParams({
          code: String(errorCode),
          description: errorDescription,
          url: failedUrl.slice(0, 2000),
          ...(sessionName !== '' ? { identity: sessionName } : {}),
          ...(sessionBlocked ? { blocked: '1' } : {}),
        }),
        { inlineStyles: true },
      ),
    )
    return
  }

  const localErrorUrl = host.deps.errorPageUrl?.({ code: errorCode, description: errorDescription, url: failedUrl })
  loadInternalPageOrDataFallback(host, entry, failedUrl, localErrorUrl, () =>
    renderErrorPage(
      new URLSearchParams({ code: String(errorCode), description: errorDescription, url: failedUrl.slice(0, 2000) }),
      { inlineStyles: true },
    ),
  )
}

function recoverBackgroundOsrTab(
  host: TabPageHost,
  entry: TabViewEntry,
  oldWebContents: Electron.WebContents,
  sessionName: string,
  reason: string,
): void {
  if (host.disposed === true) {
    host.deps.onChanged()
    return
  }
  let byTab = osrRecoveryAttempts.get(host)
  if (byTab === undefined) {
    byTab = new Map()
    osrRecoveryAttempts.set(host, byTab)
  }
  const now = host.deps.clock.now()
  const recent = (byTab.get(entry.tabId) ?? []).filter((ts) => now - ts < OSR_RECOVERY_WINDOW_MS)
  if (recent.length >= OSR_RECOVERY_MAX_ATTEMPTS) {
    byTab.set(entry.tabId, recent)
    entry.crashed = true
    entry.loading = false
    host.deps.tabs.updateTabState(entry.tabId, { loading: false, crashed: true })
    host.deps.onAudit?.({
      type: 'osr_recovery_exhausted',
      tabId: entry.tabId,
      reason,
      attempts: recent.length,
    })
    host.deps.onChanged()
    return
  }
  recent.push(now)
  byTab.set(entry.tabId, recent)

  const wasMirroring = host.mirrorTabId === entry.tabId
  const previousUrl = entry.url
  host.cancelOsrIdleSuspend?.(entry.tabId)
  if (wasMirroring) host.stopMirror?.()

  try {
    host.deps.onTabWebContentsDisposed?.(oldWebContents.id, entry.tabId)
    oldWebContents.removeAllListeners?.()
  } catch {
    // 旧 webContents 可能已销毁
  }
  try {
    entry.osrWindow?.destroy()
  } catch {
    // 旧 OSR 窗口可能已销毁
  }
  entry.osrWindow = null

  try {
    if (entry.owner === 'human') {
      throw new Error('OSR 后台标签必须归属客户端')
    }
    const newOsrWindow =
      host.rebuildOsrWindow !== undefined
        ? host.rebuildOsrWindow(entry)
        : createClientTabView(
            host.deps,
            entry.sessionId,
            entry.owner.clientId,
            host.deps.tabs.get(entry.tabId),
            'background',
            host.deps.getElectronSession(entry.sessionId),
            (tabId, targetUrl) => {
              host.markNeedsHuman(tabId, 'window_open')
              host.deps.onAudit?.({ type: 'window_open_denied', tabId, url: targetUrl.slice(0, 2_000) })
            },
          ).osrWindow
    if (newOsrWindow === null) {
      throw new Error('OSR 窗口重建返回空实例')
    }
    const ua = host.deps.resolveSessionUserAgent?.(entry.sessionId)?.trim()
    if (ua !== undefined && ua !== '') {
      newOsrWindow.webContents.setUserAgent?.(ua)
    }
    entry.osrWindow = newOsrWindow
    entry.crashed = false
    entry.loading = false
    host.deps.tabs.updateTabState(entry.tabId, { loading: false, crashed: false })
    wireTabPageEvents(host, entry, sessionName)
    if (wasMirroring) host.startMirror?.(entry.tabId)
    if (/^https?:/i.test(previousUrl)) {
      void host
        .webContentsOf(entry)
        .loadURL(previousUrl)
        .catch(() => {})
    } else if (!wasMirroring) {
      host.scheduleOsrIdleSuspend?.(entry.tabId)
    }
    host.deps.onAudit?.({
      type: 'osr_recovered',
      tabId: entry.tabId,
      reason,
      attempt: recent.length,
      url: previousUrl,
    })
    host.deps.onChanged()
  } catch (error) {
    entry.crashed = true
    entry.loading = false
    host.deps.tabs.updateTabState(entry.tabId, { loading: false, crashed: true })
    host.deps.onAudit?.({
      type: 'osr_recovery_failed',
      tabId: entry.tabId,
      reason,
      attempt: recent.length,
      error: error instanceof Error ? error.message : String(error),
    })
    host.deps.onChanged()
  }
}

function showCrashPage(host: TabPageHost, entry: TabViewEntry, crashedUrl: string, reason: string): void {
  const localCrashUrl = host.deps.crashPageUrl?.({ reason, url: crashedUrl })
  loadInternalPageOrDataFallback(host, entry, crashedUrl, localCrashUrl, () =>
    renderCrashPage(new URLSearchParams({ reason: reason.slice(0, 64), url: crashedUrl.slice(0, 2000) }), {
      inlineStyles: true,
    }),
  )
}

function invokeMenuAction(host: TabPageHost, capabilityId: string, payload: unknown): void {
  const windowId = host.boundWindow?.windowId ?? ''
  host.deps.invokeHumanCapability?.(capabilityId, payload, windowId)
}

function showContextMenu(host: TabPageHost, entry: TabViewEntry, params: Electron.ContextMenuParams): void {
  const template: Electron.MenuItemConstructorOptions[] = []
  if (params.selectionText.trim() !== '') {
    template.push({ label: '复制', role: 'copy' })
    template.push({
      label: `搜索「${params.selectionText.slice(0, 18)}」`,
      click: () => {
        const preferences = host.deps.store.getSetting('preferences') as { searchEngineTemplate?: string } | null
        const engine = preferences?.searchEngineTemplate ?? DEFAULT_SEARCH_ENGINE_TEMPLATE
        const searchUrl = buildSearchUrl(engine, params.selectionText)
        invokeMenuAction(host, 'tab_open', { sessionId: entry.sessionId, url: searchUrl, activate: true })
      },
    })
    template.push({ type: 'separator' })
  }
  if (params.isEditable) {
    template.push(
      { label: '撤销', role: 'undo' },
      { label: '重做', role: 'redo' },
      { type: 'separator' },
      { label: '剪切', role: 'cut' },
      { label: '复制', role: 'copy' },
      { label: '粘贴', role: 'paste' },
      { label: '全选', role: 'selectAll' },
      { type: 'separator' },
    )
  }
  if (params.linkURL && /^https?:/i.test(params.linkURL)) {
    template.push(
      {
        label: '在新标签打开链接',
        click: () =>
          invokeMenuAction(host, 'tab_open', { sessionId: entry.sessionId, url: params.linkURL, activate: true }),
      },
      {
        label: '在其他身份中打开链接',
        click: () => host.deps.openInOtherIdentity(params.linkURL, entry.sessionId),
      },
      {
        label: '复制链接地址',
        click: () => {
          host.deps.clipboard.registerCopiedUrl({ url: params.linkURL, fromSessionId: entry.sessionId })
          clipboard.writeText(params.linkURL)
        },
      },
      { type: 'separator' },
    )
  }
  if (params.mediaType === 'image' && params.srcURL && /^https?:/i.test(params.srcURL)) {
    template.push(
      {
        label: '在新标签页中打开图片',
        click: () =>
          invokeMenuAction(host, 'tab_open', { sessionId: entry.sessionId, url: params.srcURL, activate: true }),
      },
      {
        label: '复制图片',
        click: () => {
          const wc = host.webContentsOf(entry)
          if (typeof wc.copyImageAt === 'function') wc.copyImageAt(params.x, params.y)
        },
      },
      {
        label: '复制图片地址',
        click: () => {
          host.deps.clipboard.registerCopiedUrl({ url: params.srcURL, fromSessionId: entry.sessionId })
          clipboard.writeText(params.srcURL)
        },
      },
      {
        label: '图片另存为',
        click: () => {
          const wc = host.webContentsOf(entry)
          if (typeof wc.downloadURL === 'function') wc.downloadURL(params.srcURL)
        },
      },
      { type: 'separator' },
    )
  }
  template.push(
    {
      label: '后退',
      enabled: host.webContentsOf(entry).navigationHistory.canGoBack(),
      click: () => invokeMenuAction(host, 'nav_back', {}),
    },
    {
      label: '前进',
      enabled: host.webContentsOf(entry).navigationHistory.canGoForward(),
      click: () => invokeMenuAction(host, 'nav_forward', {}),
    },
    { label: '重新加载', click: () => invokeMenuAction(host, 'nav_reload', {}) },
  )
  // 起始页 / about:blank / 内部页没有可收藏的 http(s) 地址：不显示注定失败的菜单项。
  const isEntryInternal =
    host.deps.isStartPageUrl?.(entry.url) === true || host.deps.isInternalPageUrl?.(entry.url) === true
  if (/^https?:/i.test(entry.url) && !isEntryInternal) {
    template.push(
      { type: 'separator' },
      {
        label: '收藏当前页',
        click: () =>
          invokeMenuAction(host, 'bookmark_add', {
            sessionId: entry.sessionId,
            title: entry.title === '' ? entry.url : entry.title,
            url: entry.url,
          }),
      },
    )
  }
  // 「交给 Agent」与「检查元素」只给人侧未借出的 ① 标签：受控 / 借出中标签不能被重复交出或抢占 CDP。
  const record = host.deps.tabs.get(entry.tabId)
  const lendActive = record.lend !== undefined && record.lend.status !== 'returned' && record.lend.status !== 'expired'
  if (entry.owner === 'human' && entry.render === 'visible' && !lendActive) {
    const activePairings = (host.deps.store.listPairings?.() ?? []).filter((pairing) => pairing.revokedAt === null)
    template.push(
      { type: 'separator' },
      {
        label: '交给 Agent',
        submenu:
          activePairings.length > 0
            ? activePairings.map((pairing) => ({
                label: pairing.displayName,
                click: () => invokeMenuAction(host, 'tab_lend', { tabId: entry.tabId, clientId: pairing.clientId }),
              }))
            : [{ label: '暂无已配对客户端', enabled: false }],
      },
      { type: 'separator' },
      {
        label: '检查元素',
        click: () => {
          if (host.deps.invokeHumanCapability !== undefined) {
            invokeMenuAction(host, 'devtools_inspect', { x: params.x, y: params.y, tabId: entry.tabId })
            return
          }
          const wc = host.webContentsOf(entry)
          if (typeof wc.inspectElement === 'function') wc.inspectElement(params.x, params.y)
          else wc.openDevTools({ mode: 'detach' })
        },
      },
    )
  }
  const popup = host.boundWindow?.popupWindow()
  if (popup !== null && popup !== undefined) Menu.buildFromTemplate(template).popup({ window: popup })
}
