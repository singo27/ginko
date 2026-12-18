/**
 * 窗口激活会话时的已保存标签恢复（按单身份可见上限裁剪并保持活跃标签高亮）。
 */
import { isAllowedNavigationUrl } from '@ginko/browser-core'
import type { Context } from '@ginko/cordis'
import { sanitizeRestoredTabUrl, type SessionTabRuntime, type TabViewEntry } from '../session-runtime'
import type { WindowManagerService, WindowState } from './types-host'

export function restoreSessionTabs(
  wm: WindowManagerService,
  ctx: Context,
  state: WindowState,
  runtime: SessionTabRuntime,
  sessionId: string,
  lastUrl: string | null,
): { candidates: TabViewEntry[]; targetTabId: string | null } {
  const host = ctx.sessionHost
  const startPage = typeof ctx.get === 'function' ? ctx.get('startPage') : undefined
  const urlDeps =
    startPage === undefined
      ? undefined
      : {
          isStartPageUrl: (url: string) => startPage.isStartPageUrl(url),
          isInternalPageUrl: (url: string) => startPage.isInternalPageUrl(url),
        }
  const sanitizedLastUrl = lastUrl === null ? null : sanitizeRestoredTabUrl(lastUrl, urlDeps)
  if (lastUrl !== null && sanitizedLastUrl !== lastUrl) {
    // 自愈历史遗留的旧随机端口起始页 / 内置页记录，避免后续重启继续命中死端口。
    host.sessions.setLastActiveTabUrl(sessionId, sanitizedLastUrl === 'about:blank' ? null : sanitizedLastUrl)
  }
  const effectiveLastUrl = sanitizedLastUrl === 'about:blank' ? null : sanitizedLastUrl
  const saved = ctx.core.store
    .listSessionTabsState(sessionId, 'open')
    .sort((a, b) => a.position - b.position)
    .map((item) => {
      const cleanUrl = sanitizeRestoredTabUrl(item.url, urlDeps)
      return cleanUrl === item.url ? item : { ...item, url: cleanUrl }
    })
  const maxVisible = host.tabs.limitsSnapshot.MAX_VISIBLE_TABS_PER_SESSION
  const currentClientVisible = runtime.listClientTabs(sessionId).filter((t) => t.render === 'visible').length
  const budget = Math.max(1, maxVisible - currentClientVisible)
  let restorable = saved
  if (saved.length > budget) {
    const mustKeep = new Set<string>()
    for (const item of saved) {
      if (item.pinned && mustKeep.size < budget) mustKeep.add(item.id)
    }
    const activeSaved = effectiveLastUrl === null ? undefined : saved.find((item) => item.url === effectiveLastUrl)
    if (activeSaved !== undefined && mustKeep.size < budget) mustKeep.add(activeSaved.id)
    for (const item of saved) {
      if (mustKeep.size >= budget) break
      mustKeep.add(item.id)
    }
    restorable = saved.filter((item) => mustKeep.has(item.id))
    const omitted = saved.length - restorable.length
    wm.notices.raise(state.host.windowId, {
      severity: 'info',
      message: `已按单身份上限恢复前 ${restorable.length} 个标签（省略 ${omitted} 个）`,
    })
  }
  const activeRecord =
    (effectiveLastUrl === null ? undefined : restorable.find((record) => record.url === effectiveLastUrl)) ??
    restorable[restorable.length - 1]
  let candidates: TabViewEntry[] = []
  let targetTabId: string | null = null
  for (const record of restorable) {
    if (record.id === activeRecord?.id) {
      const tab = runtime.openTab(sessionId, record.url, { activate: false })
      targetTabId = tab.tabId
      tab.pinned = record.pinned
      tab.muted = record.muted
      tab.title = record.title
      if (record.muted) runtime.webContentsFor(tab.tabId).setAudioMuted(true)
      candidates.push(tab)
    } else {
      candidates.push(
        runtime.openDeferredHumanTab(sessionId, {
          url: record.url,
          title: record.title,
          pinned: record.pinned,
          muted: record.muted,
        }),
      )
    }
  }
  if (candidates.length === 0) {
    const rawFallback = host.sessions.getLastActiveTabUrl(sessionId)
    const fallbackUrl = rawFallback === null ? null : sanitizeRestoredTabUrl(rawFallback, urlDeps)
    candidates = [
      runtime.openTab(
        sessionId,
        fallbackUrl !== null && fallbackUrl !== 'about:blank' && isAllowedNavigationUrl(fallbackUrl)
          ? fallbackUrl
          : 'about:blank',
        { activate: false },
      ),
    ]
  }
  runtime.persistOpenTabs(sessionId, candidates)
  return { candidates, targetTabId }
}
