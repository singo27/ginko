/**
 * 受控 `page.*` 导航 / 查找 / 等待：客户端只能操作自有或已借出标签。
 */
import type { Context } from '../../bedrock/api'
import { GinkoError, isAllowedNavigationUrl, tryNormalizeOrigin } from '@ginko/browser-core'
import { matchOriginPattern } from '@ginko/control-plane'
import { withTabLease } from './lease-helper'
import { notifyTabChanged } from './tab-commands'

export function markReadIfPeeking(
  ctx: Context,
  tabId: string,
  clientId: string,
  windowId: string | null,
  type: string,
  meta?: { origin?: string; sessionId?: string },
): void {
  try {
    const record = ctx.sessionHost.tabs.get(tabId)
    const lentToCaller = record.lend?.status === 'active' && record.lend.clientId === clientId
    if (clientId !== 'human' && record.owner === 'human' && !lentToCaller) {
      ctx.sessionHost.tabs.markReadBy(tabId, clientId)
      const sessionId = meta?.sessionId ?? record.sessionId
      ctx.core.onAudit({
        type,
        tabId,
        clientId,
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(meta?.origin !== undefined && meta.origin !== '' ? { origin: meta.origin } : {}),
      })
      notifyTabChanged(ctx, windowId)
    }
  } catch {
    // 标签可能在读取期间关闭
  }
}

export function requireClientMayNavigate(ctx: Context, clientId: string, tabId: string, targetUrl?: string): void {
  if (clientId === 'human') return
  const record = ctx.sessionHost.tabs.get(tabId)
  if (record.owner === 'human') {
    const lend = record.lend
    if (lend === undefined || lend.status !== 'active' || lend.clientId !== clientId) {
      throw new GinkoError('NOT_LENT', '人的标签未借出，不允许客户端导航', {
        tabId,
        lendStatus: lend?.status ?? 'none',
      })
    }
    if (targetUrl !== undefined) {
      const origin = tryNormalizeOrigin(targetUrl)
      if ((lend.lentOrigin === undefined || lend.lentOrigin === '') && lend.allowedOrigins.length === 0) {
        throw new GinkoError('GRANT_DENIED', '单页借出未锁定站点且无授权范围，禁止导航', {
          tabId,
          targetOrigin: origin,
        })
      }
      if (lend.lentOrigin !== undefined && lend.lentOrigin !== '' && origin !== lend.lentOrigin) {
        throw new GinkoError('GRANT_DENIED', '单页借出仅限同源导航，跨域访问请使用 tab_open 在自有标签打开', {
          tabId,
          lentOrigin: lend.lentOrigin,
          targetOrigin: origin,
        })
      }
      if (lend.allowedOrigins.length > 0 && !lend.allowedOrigins.includes('all')) {
        if (origin === null || !lend.allowedOrigins.some((pattern) => matchOriginPattern(pattern, origin))) {
          throw new GinkoError('GRANT_DENIED', '借出授权范围不包含目标站点', {
            tabId,
            origin,
            allowedOrigins: lend.allowedOrigins,
          })
        }
      }
    }
    return
  }
  if (record.owner.clientId !== clientId) {
    throw new GinkoError('GRANT_DENIED', '该标签属于其他客户端，不能导航', { tabId })
  }
}

export function requireClientMayReadTab(ctx: Context, clientId: string, tabId: string): void {
  if (clientId === 'human') return
  const record = ctx.sessionHost.tabs.get(tabId)
  if (record.owner === 'human') return
  if (record.owner.clientId !== clientId) {
    throw new GinkoError('GRANT_DENIED', '该标签属于其他客户端，不能读取', { tabId })
  }
}

function resolveHistoryTargetUrl(webContents: unknown, delta: -1 | 1): string | undefined {
  const history = (
    webContents as {
      navigationHistory?: {
        getActiveIndex?: () => number
        getEntryAtIndex?: (index: number) => { url?: string } | undefined
      }
    }
  )?.navigationHistory
  if (
    history === undefined ||
    typeof history.getActiveIndex !== 'function' ||
    typeof history.getEntryAtIndex !== 'function'
  ) {
    return undefined
  }
  const targetIndex = history.getActiveIndex() + delta
  if (targetIndex < 0) return undefined
  const entry = history.getEntryAtIndex(targetIndex)
  return typeof entry?.url === 'string' && entry.url !== '' ? entry.url : undefined
}

function isRedirectAbortError(error: unknown): boolean {
  if (error instanceof GinkoError || !(error instanceof Error)) return false
  const meta = error as Error & { errno?: number; code?: string }
  return meta.errno === -3 || meta.code === 'ERR_ABORTED' || meta.message.includes('ERR_ABORTED')
}

export const HISTORY_NAV_WAIT_MS = 2_000

type HistoryNavWebContents = {
  getURL(): string
  getTitle(): string
  isDestroyed?: () => boolean
  navigationHistory?: {
    canGoBack?: () => boolean
    canGoForward?: () => boolean
  }
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown
}

function createHistoryNavWaiter(
  webContents: HistoryNavWebContents,
  direction: 'back' | 'forward',
  signal?: AbortSignal,
  timeoutMs = HISTORY_NAV_WAIT_MS,
): { wait: () => Promise<void>; cancel: () => void } | null {
  if (webContents.isDestroyed?.() === true || signal?.aborted === true) return null
  const canNavigate =
    direction === 'back'
      ? webContents.navigationHistory?.canGoBack?.() === true
      : webContents.navigationHistory?.canGoForward?.() === true
  if (!canNavigate || typeof webContents.on !== 'function' || typeof webContents.removeListener !== 'function') {
    return null
  }

  let settled = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let resolveWait!: () => void
  const promise = new Promise<void>((resolve) => {
    resolveWait = resolve
  })

  const onNavigate = (): void => finish()
  const onNavigateInPage = (_event: unknown, _url: unknown, isMainFrame?: unknown): void => {
    if (isMainFrame === false) return
    finish()
  }
  const onFailLoad = (
    _event: unknown,
    _errorCode: unknown,
    _errorDescription: unknown,
    _validatedURL: unknown,
    isMainFrame?: unknown,
  ): void => {
    if (isMainFrame === false) return
    finish()
  }
  const onDestroyed = (): void => finish()
  const onAbort = (): void => finish()

  const finish = (): void => {
    if (settled) return
    settled = true
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    webContents.removeListener?.('did-navigate', onNavigate)
    webContents.removeListener?.('did-navigate-in-page', onNavigateInPage)
    webContents.removeListener?.('did-fail-load', onFailLoad)
    webContents.removeListener?.('destroyed', onDestroyed)
    signal?.removeEventListener('abort', onAbort)
    resolveWait()
  }

  webContents.on('did-navigate', onNavigate)
  webContents.on('did-navigate-in-page', onNavigateInPage)
  webContents.on('did-fail-load', onFailLoad)
  webContents.on('destroyed', onDestroyed)
  signal?.addEventListener('abort', onAbort, { once: true })
  timer = setTimeout(finish, timeoutMs)
  timer.unref?.()

  return { wait: () => promise, cancel: finish }
}

async function runHistoryNavigation(
  ctx: Context,
  found: ReturnType<Context['sessionHost']['requireFoundTab']>,
  tabId: string,
  clientId: string,
  direction: 'back' | 'forward',
  signal?: AbortSignal,
): Promise<{ url: string; title: string }> {
  const host = ctx.sessionHost
  return withTabLease(ctx, tabId, clientId, async (lease) => {
    if (lease !== null) {
      host.leases.verify?.(tabId, clientId, lease.callId, lease.generation)
    }
    found.runtime.ensureTabHydrated?.(tabId)
    found.runtime.ensureTabPainting?.(tabId)
    let webContents: HistoryNavWebContents | null = null
    try {
      webContents = found.runtime.webContentsFor(tabId) as unknown as HistoryNavWebContents
    } catch {
      webContents = null
    }
    const waiter = webContents !== null ? createHistoryNavWaiter(webContents, direction, signal) : null
    let result: { url: string; title: string }
    try {
      result = direction === 'back' ? found.runtime.goBackTab(tabId) : found.runtime.goForwardTab(tabId)
    } catch (error) {
      waiter?.cancel()
      throw error
    }
    if (waiter !== null) {
      await waiter.wait()
      if (lease !== null) {
        host.leases.verify?.(tabId, clientId, lease.callId, lease.generation)
      }
      if (webContents !== null && webContents.isDestroyed?.() !== true) {
        result = { url: webContents.getURL(), title: webContents.getTitle() }
      }
    }
    notifyTabChanged(ctx, found.windowId)
    return result
  })
}

export function bindPageNavWait(ctx: Context): void {
  const host = ctx.sessionHost
  ctx.capabilities.bind('page_navigate', async (input, invocation) => {
    const action = input.action ?? 'goto'
    if (action !== 'goto' && input.url !== undefined) {
      throw new GinkoError('INVALID_INPUT', `page_navigate(action=${action}) 禁止传入 url`)
    }
    const found = host.findTab(input.tabId)
    if (found === null) throw new GinkoError('NOT_FOUND', `标签不存在：${input.tabId}`)

    if (action === 'back' || action === 'forward') {
      requireClientMayNavigate(ctx, invocation.clientId, input.tabId)
      if (invocation.clientId !== 'human' && host.tabs.get(input.tabId).owner === 'human') {
        const targetUrl = resolveHistoryTargetUrl(found.runtime.webContentsFor(input.tabId), action === 'back' ? -1 : 1)
        if (targetUrl !== undefined) requireClientMayNavigate(ctx, invocation.clientId, input.tabId, targetUrl)
      }
      const signal = (invocation as { signal?: AbortSignal }).signal
      return runHistoryNavigation(ctx, found, input.tabId, invocation.clientId, action, signal)
    }

    if (action === 'reload') {
      requireClientMayNavigate(ctx, invocation.clientId, input.tabId)
      return withTabLease(ctx, input.tabId, invocation.clientId, (lease) => {
        if (lease !== null) {
          host.leases.verify?.(input.tabId, invocation.clientId, lease.callId, lease.generation)
        }
        found.runtime.reloadTab(input.tabId, input.ignoreCache === true)
        notifyTabChanged(ctx, found.windowId)
        const wc = found.runtime.webContentsFor(input.tabId)
        return { url: wc.getURL(), title: wc.getTitle() }
      })
    }

    const url = input.url
    if (typeof url !== 'string' || url.trim() === '') {
      throw new GinkoError('INVALID_INPUT', 'page_navigate(action=goto) 必须提供 url')
    }
    requireClientMayNavigate(ctx, invocation.clientId, input.tabId, url)
    if (!isAllowedNavigationUrl(url)) {
      throw new GinkoError('INVALID_INPUT', `仅允许 http/https 导航：${url}`)
    }
    return withTabLease(ctx, input.tabId, invocation.clientId, async (lease) => {
      host.noteAgentAction(input.tabId, '等待页面加载')
      found.runtime.ensureTabPainting?.(input.tabId)
      const webContents = found.runtime.webContentsFor(input.tabId)
      if (lease !== null) {
        host.leases.verify?.(input.tabId, invocation.clientId, lease.callId, lease.generation)
      }
      try {
        await webContents.loadURL(url)
      } catch (error) {
        const wc = webContents as { isDestroyed?: () => boolean; isLoading?: () => boolean }
        const signal = (invocation as { signal?: AbortSignal }).signal
        if (!isRedirectAbortError(error) || wc.isDestroyed?.() === true || signal?.aborted === true) {
          throw error
        }
        if (lease !== null) {
          host.leases.verify?.(input.tabId, invocation.clientId, lease.callId, lease.generation)
        }
        if (wc.isLoading?.() === true) {
          await host.tabGuard
            .waitUntil(webContents, { load: 'complete' }, 8_000, signal !== undefined ? { signal } : undefined)
            .catch(() => undefined)
        }
        if (webContents.getURL() === '') throw error
      }
      if (lease !== null) {
        host.leases.verify?.(input.tabId, invocation.clientId, lease.callId, lease.generation)
      }
      notifyTabChanged(ctx, found.windowId)
      return { url: webContents.getURL(), title: webContents.getTitle() }
    })
  })
  ctx.capabilities.bind('page_back', async (input, invocation) => {
    requireClientMayNavigate(ctx, invocation.clientId, input.tabId)
    const found = host.requireFoundTab(input.tabId)
    if (invocation.clientId !== 'human' && host.tabs.get(input.tabId).owner === 'human') {
      const targetUrl = resolveHistoryTargetUrl(found.runtime.webContentsFor(input.tabId), -1)
      if (targetUrl !== undefined) requireClientMayNavigate(ctx, invocation.clientId, input.tabId, targetUrl)
    }
    const signal = (invocation as { signal?: AbortSignal }).signal
    return runHistoryNavigation(ctx, found, input.tabId, invocation.clientId, 'back', signal)
  })
  ctx.capabilities.bind('page_forward', async (input, invocation) => {
    requireClientMayNavigate(ctx, invocation.clientId, input.tabId)
    const found = host.requireFoundTab(input.tabId)
    if (invocation.clientId !== 'human' && host.tabs.get(input.tabId).owner === 'human') {
      const targetUrl = resolveHistoryTargetUrl(found.runtime.webContentsFor(input.tabId), 1)
      if (targetUrl !== undefined) requireClientMayNavigate(ctx, invocation.clientId, input.tabId, targetUrl)
    }
    const signal = (invocation as { signal?: AbortSignal }).signal
    return runHistoryNavigation(ctx, found, input.tabId, invocation.clientId, 'forward', signal)
  })
  ctx.capabilities.bind('page_reload', async (input, invocation) => {
    requireClientMayNavigate(ctx, invocation.clientId, input.tabId)
    const found = host.requireFoundTab(input.tabId)
    return withTabLease(ctx, input.tabId, invocation.clientId, (lease) => {
      if (lease !== null) {
        host.leases.verify?.(input.tabId, invocation.clientId, lease.callId, lease.generation)
      }
      found.runtime.reloadTab(input.tabId, input.ignoreCache === true)
      notifyTabChanged(ctx, found.windowId)
      return { ok: true }
    })
  })
  ctx.capabilities.bind('page_findInPage', async (input, invocation) => {
    requireClientMayReadTab(ctx, invocation.clientId, input.tabId)
    const found = host.requireFoundTab(input.tabId)
    const result = await host.tabGuard.findInPage(found.runtime.webContentsFor(input.tabId), input.query)
    markReadIfPeeking(ctx, input.tabId, invocation.clientId, found.windowId, 'page_find_read')
    return result
  })
  ctx.capabilities.bind('page_wait', async (input, invocation) => {
    requireClientMayReadTab(ctx, invocation.clientId, input.tabId)
    const found = host.requireFoundTab(input.tabId)
    host.noteAgentAction(input.tabId, '等待页面加载')
    markReadIfPeeking(ctx, input.tabId, invocation.clientId, found.windowId, 'page_wait_read', {
      sessionId: found.sessionId,
    })
    const signal = (invocation as { signal?: AbortSignal }).signal
    return host.tabGuard.waitUntil(
      found.runtime.webContentsFor(input.tabId),
      input.until,
      input.timeoutMs,
      signal !== undefined ? { signal } : undefined,
    )
  })
}
