/**
 * `ProjectionComposer` 按域脏切片缓存（见 `docs/design/01-browser/window-and-surface.md` §9）：
 * 基于 `BrowserStore.domainVersion(domain)` 单调版本号跳过未脏 SQLite 查询与重复对象构建；
 * 当注入的最小测试桩未实现 `domainVersion` 时透明退回直读，保证零静默陈旧数据。
 */
import type { BrowserStore, Session, StoreDomain } from '@ginko/browser-core'
import type { DownloadSummary, ShellPreferences } from '@ginko/desktop-contracts'

const MAX_BOOKMARK_URL_CACHE_ENTRIES = 512

function versionOf(store: BrowserStore, domain: StoreDomain): number | null {
  return typeof store.domainVersion === 'function' ? store.domainVersion(domain) : null
}

export class ProjectionDomainCache {
  private settingsVersion: number | null = null
  private cachedPreferences: ShellPreferences | null = null
  private cachedStartedPackageIds: string[] | null = null

  private sessionsVersion: number | null = null
  private sessionsSliceEpoch = -1
  private cachedSessions: readonly Session[] | null = null

  private downloadsVersion: number | null = null
  private readonly downloadsBySession = new Map<string, DownloadSummary[]>()

  private bookmarksVersion: number | null = null
  private readonly bookmarkedUrls = new Map<string, boolean>()

  getPreferences(store: BrowserStore, compute: () => ShellPreferences): ShellPreferences {
    const version = versionOf(store, 'settings')
    if (version === null) return compute()
    if (this.settingsVersion !== version) {
      this.settingsVersion = version
      this.cachedPreferences = null
      this.cachedStartedPackageIds = null
    }
    if (this.cachedPreferences === null) {
      this.cachedPreferences = compute()
    }
    return {
      ...this.cachedPreferences,
      ...(this.cachedPreferences.addressBarPins !== undefined
        ? { addressBarPins: { ...this.cachedPreferences.addressBarPins } }
        : {}),
    }
  }

  getStartedPackageIds(store: BrowserStore, compute: () => string[]): string[] {
    const version = versionOf(store, 'settings')
    if (version === null) return compute()
    if (this.settingsVersion !== version) {
      this.settingsVersion = version
      this.cachedPreferences = null
      this.cachedStartedPackageIds = null
    }
    if (this.cachedStartedPackageIds === null) {
      this.cachedStartedPackageIds = compute()
    }
    return [...this.cachedStartedPackageIds]
  }

  listSessions(store: BrowserStore, sliceEpoch: number): readonly Session[] {
    const version = versionOf(store, 'sessions')
    if (version === null) return store.listSessions()
    if (this.sessionsVersion !== version || this.sessionsSliceEpoch !== sliceEpoch || this.cachedSessions === null) {
      this.sessionsVersion = version
      this.sessionsSliceEpoch = sliceEpoch
      this.cachedSessions = store.listSessions()
    }
    return this.cachedSessions
  }

  listDownloads(store: BrowserStore, sessionId: string): DownloadSummary[] {
    const version = versionOf(store, 'downloads')
    if (version === null) return mapDownloads(store, sessionId)
    if (this.downloadsVersion !== version) {
      this.downloadsVersion = version
      this.downloadsBySession.clear()
    }
    let cached = this.downloadsBySession.get(sessionId)
    if (cached === undefined) {
      cached = mapDownloads(store, sessionId)
      this.downloadsBySession.set(sessionId, cached)
    }
    return [...cached]
  }

  isUrlBookmarked(store: BrowserStore, sessionId: string, url: string): boolean {
    const version = versionOf(store, 'bookmarks')
    if (version === null) return store.isUrlBookmarked(sessionId, url)
    if (this.bookmarksVersion !== version) {
      this.bookmarksVersion = version
      this.bookmarkedUrls.clear()
    }
    const key = `${sessionId}\0${url}`
    const cached = this.bookmarkedUrls.get(key)
    if (cached !== undefined) return cached
    const value = store.isUrlBookmarked(sessionId, url)
    if (this.bookmarkedUrls.size >= MAX_BOOKMARK_URL_CACHE_ENTRIES) {
      this.bookmarkedUrls.clear()
    }
    this.bookmarkedUrls.set(key, value)
    return value
  }
}

function mapDownloads(store: BrowserStore, sessionId: string): DownloadSummary[] {
  return store.listDownloads(sessionId).map((record) => ({
    id: record.id,
    sessionId: record.sessionId,
    fileName: record.savePath.split(/[\\/]/).pop() ?? record.savePath,
    url: record.url,
    state: record.state,
    receivedBytes: record.receivedBytes,
    totalBytes: record.totalBytes,
    savePath: record.savePath,
    startedAt: record.startedAt,
  }))
}
