/**
 * 标签站点图标（Favicon）被动采集与缓存同步（I1 / `0053` / `security.md` S2）。
 *
 * 纪律：
 * - 只经当前身份的 `Electron.Session.fetch()` 被动拉取，自动走该身份代理与 fail-closed 规则；
 * - 严禁 SVG 与超限响应；经 `nativeImage` 规整为 ≤ 32px PNG 并再次校验魔数与字符上限。
 */
import {
  detectRasterImageMime,
  FAVICON_FETCH_TIMEOUT_MS,
  FAVICON_MAX_DATA_URL_CHARS,
  FAVICON_MAX_FETCH_BYTES,
  isSafeFaviconFetchUrl,
  isSafeRasterImageDimensions,
  sanitizeFaviconDataUrl,
  selectFaviconCandidates,
  tryNormalizeOrigin,
  type BrowserStore,
} from '@ginko/browser-core'
import {
  defaultRasterizeFavicon,
  rasterizeFaviconDataUrl,
  type FaviconRasterizer,
} from '../../adapters/electron/favicon-raster'
import type { SessionTabRuntimeDeps, TabViewEntry } from './types'

export { defaultRasterizeFavicon, type FaviconRasterizer }

export type TabFaviconHost = {
  deps: SessionTabRuntimeDeps
  disposed?: boolean
  peekEntry?(tabId: string): TabViewEntry | undefined
  webContentsOf(entry: TabViewEntry): Electron.WebContents
}

export type FaviconFetchResponse = {
  ok: boolean
  status?: number
  url?: string
  headers?: { get(name: string): string | null }
  body?: ReadableStream<Uint8Array> | null
  arrayBuffer(): Promise<ArrayBuffer>
}

export type FaviconFetchSession = {
  fetch?(
    input: string,
    init?: {
      redirect?: 'manual'
      credentials?: 'omit'
      signal?: AbortSignal
      bypassCustomProtocolHandlers?: boolean
    },
  ): Promise<FaviconFetchResponse>
}

const MAX_FAVICON_REDIRECTS = 3
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

async function readBytesWithLimit(response: FaviconFetchResponse, maxBytes: number): Promise<Uint8Array | null> {
  const lengthHeader = response.headers?.get('content-length')
  if (lengthHeader !== null && lengthHeader !== undefined && lengthHeader.trim() !== '') {
    const parsed = Number(lengthHeader)
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      await response.body?.cancel?.().catch(() => {})
      return null
    }
  }
  if (response.body != null && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value === undefined || value.byteLength === 0) continue
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          return null
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    return merged
  }
  const buffer = new Uint8Array(await response.arrayBuffer())
  return buffer.byteLength <= maxBytes ? buffer : null
}

/**
 * 经指定身份的 `Electron.Session.fetch` 按候选顺序拉取并清洗站点图标。
 */
export async function fetchFaviconViaSession(options: {
  session: FaviconFetchSession
  candidates: readonly string[]
  pageOrigin?: string
  timeoutMs?: number
  maxBytes?: number
  signal?: AbortSignal
  rasterize?: FaviconRasterizer
}): Promise<string | null> {
  const timeoutMs = options.timeoutMs ?? FAVICON_FETCH_TIMEOUT_MS
  const maxBytes = options.maxBytes ?? FAVICON_MAX_FETCH_BYTES
  const rasterize = options.rasterize ?? defaultRasterizeFavicon

  for (const candidate of options.candidates) {
    if (options.signal?.aborted) return null
    if (candidate.toLowerCase().startsWith('data:')) {
      const cleaned = rasterizeFaviconDataUrl(candidate, rasterize)
      if (cleaned !== null) return cleaned
      continue
    }
    if (typeof options.session.fetch !== 'function') continue
    const effectiveOrigin = options.pageOrigin ?? tryNormalizeOrigin(candidate) ?? ''
    if (effectiveOrigin === '' || !isSafeFaviconFetchUrl(candidate, effectiveOrigin)) continue

    const controller = new AbortController()
    const onOuterAbort = () => controller.abort()
    options.signal?.addEventListener('abort', onOuterAbort, { once: true })
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    timer.unref?.()
    try {
      let currentUrl = candidate
      let response: FaviconFetchResponse | null = null
      let redirects = 0
      while (true) {
        const res = await options.session.fetch(currentUrl, {
          redirect: 'manual',
          credentials: 'omit',
          signal: controller.signal,
          bypassCustomProtocolHandlers: true,
        })
        const status = res.status ?? 0
        if (REDIRECT_STATUSES.has(status)) {
          await res.body?.cancel?.().catch(() => {})
          if (redirects >= MAX_FAVICON_REDIRECTS) {
            response = null
            break
          }
          const location = res.headers?.get('location')
          if (location === null || location === undefined || location.trim() === '') {
            response = null
            break
          }
          let nextUrl: string
          try {
            nextUrl = new URL(location, currentUrl).toString()
          } catch {
            response = null
            break
          }
          if (!isSafeFaviconFetchUrl(nextUrl, effectiveOrigin)) {
            response = null
            break
          }
          currentUrl = nextUrl
          redirects += 1
          continue
        }
        response = res
        break
      }
      if (response === null || !response.ok) continue
      // Electron net.fetch 文档提示 response.url 可能为空串；非空时复核 SSRF 与协议安全。
      if (
        typeof response.url === 'string' &&
        response.url !== '' &&
        !isSafeFaviconFetchUrl(response.url, effectiveOrigin)
      ) {
        await response.body?.cancel?.().catch(() => {})
        continue
      }
      const bytes = await readBytesWithLimit(response, maxBytes)
      if (bytes === null || bytes.byteLength === 0) continue
      const detectedMime = detectRasterImageMime(bytes)
      if (detectedMime === null || !isSafeRasterImageDimensions(bytes, detectedMime)) continue
      const rasterized = rasterize(bytes, detectedMime)
      const sanitized = sanitizeFaviconDataUrl(rasterized, FAVICON_MAX_DATA_URL_CHARS)
      if (sanitized !== null) return sanitized
    } catch {
      // 超时 / 网络阻断 / 代理失败：尝试下一个候选
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onOuterAbort)
    }
  }
  return null
}

/** 立即用 `site_favicons` 缓存回填标签图标；起始页 / 非 http(s) 清空。 */
export function syncTabCachedFavicon(
  entry: Pick<TabViewEntry, 'sessionId' | 'faviconUrl'>,
  url: string,
  store: Pick<BrowserStore, 'getSiteFavicon'>,
  isStartPageUrl?: (url: string) => boolean,
): void {
  if (url === '' || url === 'about:blank' || isStartPageUrl?.(url) === true) {
    entry.faviconUrl = null
    return
  }
  const origin = tryNormalizeOrigin(url)
  if (origin === null) {
    entry.faviconUrl = null
    return
  }
  entry.faviconUrl = store.getSiteFavicon(entry.sessionId, origin)?.dataUrl ?? null
}

const FAVICON_EVENT_THROTTLE_MS = 1_000

function isInternalOrStartUrl(deps: SessionTabRuntimeDeps, url: string): boolean {
  return deps.isStartPageUrl?.(url) === true || deps.isInternalPageUrl?.(url) === true
}

/** 监听页面 `page-favicon-updated`，在当前身份分区内被动更新标签与书签缓存。 */
export function wireTabFaviconEvents(host: TabFaviconHost, entry: TabViewEntry): void {
  const webContents = host.webContentsOf(entry)
  let fetchSeq = 0
  let inFlightController: AbortController | null = null
  let lastFetchOrigin: string | null = null
  let lastFetchAt = 0

  const abortInFlight = () => {
    inFlightController?.abort()
    inFlightController = null
  }
  webContents.on('did-navigate', (_event, nextUrl) => {
    if (tryNormalizeOrigin(nextUrl) !== lastFetchOrigin) abortInFlight()
  })
  webContents.once('destroyed', abortInFlight)

  webContents.on('page-favicon-updated', (_event, rawFavicons) => {
    if (entry.crashed || isInternalOrStartUrl(host.deps, entry.url)) return
    // I6：代理阻断（fail-closed 黑洞）状态下严禁主进程代发任何外连（含回环）Favicon 请求。
    if (host.deps.isSessionProxyBlocked?.(entry.sessionId) === true) return
    const origin = tryNormalizeOrigin(entry.url)
    if (origin === null) return
    const now = host.deps.clock.now()
    if (origin === lastFetchOrigin && entry.faviconUrl !== null && now - lastFetchAt < FAVICON_EVENT_THROTTLE_MS) {
      return
    }
    const candidates = selectFaviconCandidates(rawFavicons, origin)
    if (candidates.length === 0) return

    abortInFlight()
    const controller = new AbortController()
    inFlightController = controller
    lastFetchOrigin = origin
    lastFetchAt = now
    const seq = (fetchSeq += 1)
    const electronSession = host.deps.getElectronSession(entry.sessionId) as unknown as FaviconFetchSession
    void fetchFaviconViaSession({
      session: electronSession,
      candidates,
      pageOrigin: origin,
      signal: controller.signal,
    })
      .then((dataUrl) => {
        if (inFlightController === controller) inFlightController = null
        if (dataUrl === null || seq !== fetchSeq) return
        if (host.disposed === true || webContents.isDestroyed()) return
        if (host.peekEntry !== undefined && host.peekEntry(entry.tabId) !== entry) return
        if (isInternalOrStartUrl(host.deps, entry.url)) return
        if (host.deps.isSessionProxyBlocked?.(entry.sessionId) === true) return
        if (tryNormalizeOrigin(entry.url) !== origin) return

        entry.faviconUrl = dataUrl
        host.deps.onChanged()
        try {
          const changed = host.deps.store.upsertSiteFavicon({
            sessionId: entry.sessionId,
            origin,
            dataUrl,
            updatedAt: host.deps.clock.now(),
          })
          if (changed) host.deps.onSiteFaviconUpdated?.(origin)
        } catch {
          // 身份可能已在异步抓取期间被删除，静默跳过落库。
        }
      })
      .catch(() => {
        if (inFlightController === controller) inFlightController = null
      })
  })
}
