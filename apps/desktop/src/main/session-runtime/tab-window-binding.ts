/**
 * 窗口借还、激活与后台镜像：从 `SessionTabRuntime` 拆出以遵守 ≤450 行上限。
 *
 * 权威出处：`docs/design/01-browser/tab-model.md` §1 / §5（I5：后台标签永不上窗）。
 */
import type { WebContentsView } from 'electron'
import { AUTOMATION_IDLE_FPS, AUTOMATION_WATCH_FPS, GinkoError } from '@ginko/browser-core'
import type { TabRender } from '@ginko/browser-core'
import { persistedUrlForTab } from './internal-url'
import type { BoundWindowHost, SessionTabRuntimeDeps, TabViewEntry } from './types'

/** 仅用外部可恢复地址更新会话 `last_active_tab_url`，杜绝把随机端口起始页或错误页写脏进库。 */
function recordLastActiveTabUrl(host: TabBindingHost, entry: TabViewEntry): void {
  const persisted = persistedUrlForTab(host.deps, entry.url)
  if (persisted !== 'about:blank') {
    host.deps.sessions.setLastActiveTabUrl(entry.sessionId, persisted)
  }
}

export type TabBindingHost = {
  deps: SessionTabRuntimeDeps
  boundWindow: BoundWindowHost | null
  activeTabId: string | null
  mirrorTabId: string | null
  mirrorLastFrameAt: Map<string, number>
  mirrorListeners: Map<string, (event: Electron.Event, dirty: Electron.Rectangle, image: Electron.NativeImage) => void>
  getEntry(tabId: string): TabViewEntry
  peekEntry(tabId: string): TabViewEntry | undefined
  getActiveEntry(): TabViewEntry | null
  webContentsOf(entry: TabViewEntry): Electron.WebContents
  listForSession(sessionId: string): TabViewEntry[]
  listClientTabs(sessionId: string): TabViewEntry[]
  applyZoom(entry: TabViewEntry): void
  updateWindowTitle(): void
  persistOpenTabs(sessionId: string): void
  stopFind(clearSelection: boolean): void
  cancelOsrIdleSuspend?(tabId: string): void
  scheduleOsrIdleSuspend?(tabId: string): void
  ensureEntryHydrated?(entry: TabViewEntry): boolean
}

/** 唤醒已停表的离屏 WebContents，确保镜像与截图能立即拿到新合成帧。 */
export function ensureWebContentsPainting(webContents: Electron.WebContents): boolean {
  const candidate = webContents as Electron.WebContents & {
    isPainting?: () => boolean
    startPainting?: () => void
    invalidate?: () => void
  }
  if (typeof candidate.isPainting === 'function' && !candidate.isPainting()) {
    candidate.startPainting?.()
    candidate.invalidate?.()
    return true
  }
  return false
}

/** ③ 后台离屏标签不得成为窗口 `activeTabId`。 */
export function assertCanActivateTab(render: TabRender): void {
  if (render === 'background') {
    throw new GinkoError('INVALID_INPUT', '后台离屏标签不挂载到可见窗口，无需 activate；可直接调用 page.* 操作')
  }
}

const mirrorNudgeTimers = new WeakMap<TabBindingHost, ReturnType<typeof setInterval>>()

function clearMirrorNudgeTimer(host: TabBindingHost): void {
  const timer = mirrorNudgeTimers.get(host)
  if (timer !== undefined) {
    clearInterval(timer)
    mirrorNudgeTimers.delete(host)
  }
}

export function startMirror(host: TabBindingHost, tabId: string): void {
  const entry = host.getEntry(tabId)
  if (entry.render !== 'background' || entry.osrWindow === null) {
    throw new GinkoError('INVALID_INPUT', '只有后台标签可以查看镜像')
  }
  if (host.mirrorTabId === tabId) return
  stopMirror(host)
  host.mirrorTabId = tabId
  host.cancelOsrIdleSuspend?.(tabId)
  const webContents = entry.osrWindow.webContents
  let captureInFlight = false
  const deliverFrame = (image: Electron.NativeImage): void => {
    const now = Date.now()
    // 28ms 节流以消除 24fps（41.7ms 理论周期）下的合成器抖动拍频丢帧。
    if ((host.mirrorLastFrameAt.get(tabId) ?? 0) + 28 > now) return
    if (host.mirrorTabId !== tabId || image.isEmpty()) return
    host.mirrorLastFrameAt.set(tabId, now)
    host.deps.onMirrorFrame?.(tabId, image)
  }
  const fallbackCapture = (): void => {
    if (captureInFlight || host.mirrorTabId !== tabId || webContents.isDestroyed()) return
    if (typeof webContents.capturePage !== 'function') return
    captureInFlight = true
    void webContents
      .capturePage()
      .then((captured) => {
        captureInFlight = false
        if (!captured.isEmpty()) deliverFrame(captured)
      })
      .catch(() => {
        captureInFlight = false
      })
  }
  const listener = (_event: Electron.Event, _dirty: Electron.Rectangle, image: Electron.NativeImage): void => {
    if (host.mirrorTabId !== tabId) return
    if (image.isEmpty()) {
      // 无硬件 GPU 的 Linux X11 / 云容器软渲染下 OSR paint 可能回传空共享纹理，自动降级单飞 capturePage 取帧。
      fallbackCapture()
      return
    }
    deliverFrame(image)
  }
  webContents.on('paint', listener)
  host.mirrorListeners.set(tabId, listener)
  ensureWebContentsPainting(webContents)
  webContents.setFrameRate(AUTOMATION_WATCH_FPS)
  webContents.invalidate()
  const nudgeTimer = setInterval(() => {
    if (host.mirrorTabId !== tabId || webContents.isDestroyed()) {
      clearMirrorNudgeTimer(host)
      return
    }
    if (Date.now() - (host.mirrorLastFrameAt.get(tabId) ?? 0) >= 80) {
      ensureWebContentsPainting(webContents)
      webContents.invalidate()
      fallbackCapture()
    }
  }, 80)
  nudgeTimer.unref?.()
  mirrorNudgeTimers.set(host, nudgeTimer)
  host.deps.onChanged()
}

export function stopMirror(
  host: TabBindingHost,
  options: { silent?: boolean; closingEntry?: TabViewEntry } = {},
): void {
  clearMirrorNudgeTimer(host)
  if (host.mirrorTabId === null) return
  const tabId = host.mirrorTabId
  host.mirrorTabId = null
  host.mirrorLastFrameAt.delete(tabId)
  const entry = options.closingEntry ?? host.peekEntry(tabId)
  const webContents = entry?.osrWindow?.webContents
  if (webContents !== undefined) {
    try {
      if (!webContents.isDestroyed()) {
        webContents.setFrameRate(AUTOMATION_IDLE_FPS)
      }
      const listener = host.mirrorListeners.get(tabId)
      if (listener !== undefined) {
        webContents.removeListener('paint', listener)
      }
    } catch {
      // webContents 已随关闭销毁
    }
    host.mirrorListeners.delete(tabId)
    if (options.closingEntry === undefined) {
      host.scheduleOsrIdleSuspend?.(tabId)
    }
  } else {
    host.mirrorListeners.delete(tabId)
  }
  if (options.silent !== true) {
    host.deps.onChanged()
  }
}

export function markNeedsHuman(
  host: TabBindingHost,
  tabId: string,
  reason: NonNullable<TabViewEntry['needsHuman']>,
): void {
  const entry = host.peekEntry(tabId)
  if (entry === undefined || entry.needsHuman === reason) return
  entry.needsHuman = reason
  entry.needsHumanAt = host.deps.clock.now()
  host.deps.onAudit?.({ type: 'needs_human', tabId, reason, flaggedAt: entry.needsHumanAt })
  host.deps.onChanged()
}

export function clearNeedsHuman(host: TabBindingHost, tabId: string): void {
  const entry = host.peekEntry(tabId)
  if (entry === undefined || entry.needsHuman === null) return
  entry.needsHuman = null
  entry.needsHumanAt = null
  host.deps.onChanged()
}

export function activateTab(host: TabBindingHost, tabId: string): void {
  const entry = host.getEntry(tabId)
  assertCanActivateTab(entry.render)
  host.ensureEntryHydrated?.(entry)
  if (entry.view === null) {
    throw new GinkoError('STAGE_UNAVAILABLE', `可见标签缺少视图：${tabId}`)
  }
  const now = host.deps.clock.now()
  const previous = host.getActiveEntry()
  if (previous && previous.tabId === tabId && host.boundWindow !== null) {
    entry.lastActiveAt = now
    return
  }
  // 切标签即结束上一个标签的页内查找：查找条不能带着上一页的「3 / 17」留在新页上。
  if (previous && previous.tabId !== tabId) {
    previous.lastActiveAt = now
    host.stopFind(true)
  }
  const bound = host.boundWindow
  let movedPreviousToIdle = false
  if (previous && previous.tabId !== tabId && previous.view !== null && bound !== null) {
    bound.detachPage()
    parkOrIdle(host, previous)
    movedPreviousToIdle = true
  }
  entry.lastActiveAt = now
  host.activeTabId = tabId
  if (bound === null) {
    parkOrIdle(host, entry)
    recordLastActiveTabUrl(host, entry)
    host.deps.sessions.touch(entry.sessionId)
    host.deps.onTabActivated?.(tabId)
    host.deps.onChanged()
    host.deps.onIdlePoolChanged?.()
    return
  }
  host.deps.keepalive?.unpark(entry.view)
  if (!mustKeepalive(host, entry)) {
    host.webContentsOf(entry).setBackgroundThrottling?.(true)
  }
  bound.attachPage(entry.view)
  // 保活期间被静音过的标签，回到窗口时恢复用户自己的静音设置。
  host.webContentsOf(entry).setAudioMuted(entry.muted)
  host.deps.tabs.setMount(tabId, 'active_in_window')
  recordLastActiveTabUrl(host, entry)
  host.deps.sessions.touch(entry.sessionId)
  host.applyZoom(entry)
  host.deps.onTabActivated?.(tabId)
  host.updateWindowTitle()
  if (!isTabShielded(host, entry)) {
    host.webContentsOf(entry).focus()
  }
  host.deps.onChanged()
  if (movedPreviousToIdle) host.deps.onIdlePoolChanged?.()
}

export function releaseFromWindow(host: TabBindingHost): void {
  const bound = host.boundWindow
  const entry = host.getActiveEntry()
  if (bound !== null) bound.detachPage()
  host.boundWindow = null
  if (entry !== null) entry.lastActiveAt = host.deps.clock.now()
  if (entry !== null && entry.view !== null) parkOrIdle(host, entry)
  if (entry !== null) {
    recordLastActiveTabUrl(host, entry)
    host.persistOpenTabs(entry.sessionId)
    host.stopFind(false)
  }
}

export function attachActiveToWindow(host: TabBindingHost, bound: BoundWindowHost): WebContentsView | null {
  host.boundWindow = bound
  const entry =
    host.getActiveEntry() ??
    host.listForSession(host.deps.sessionId).at(-1) ??
    host.listClientTabs(host.deps.sessionId).find((item) => item.render === 'visible') ??
    null
  if (entry === null || entry.render === 'background') {
    host.updateWindowTitle()
    return null
  }
  host.ensureEntryHydrated?.(entry)
  if (entry.view === null) {
    host.updateWindowTitle()
    return null
  }
  entry.lastActiveAt = host.deps.clock.now()
  host.activeTabId = entry.tabId
  host.deps.keepalive?.unpark(entry.view)
  if (!mustKeepalive(host, entry)) {
    host.webContentsOf(entry).setBackgroundThrottling?.(true)
  }
  bound.attachPage(entry.view)
  host.webContentsOf(entry).setAudioMuted(entry.muted)
  host.deps.tabs.setMount(entry.tabId, 'active_in_window')
  host.applyZoom(entry)
  host.deps.onTabActivated?.(entry.tabId)
  host.updateWindowTitle()
  if (!isTabShielded(host, entry)) {
    host.webContentsOf(entry).focus()
  }
  host.deps.onChanged()
  return entry.view
}

export function parkOrIdle(host: TabBindingHost, entry: TabViewEntry): void {
  if (entry.view === null || entry.render === 'background') return
  if (mustKeepalive(host, entry)) {
    host.deps.keepalive?.park(entry.view)
    host.deps.tabs.setMount(entry.tabId, 'parked_keepalive')
    return
  }
  entry.view.webContents.setBackgroundThrottling?.(true)
  host.deps.tabs.setMount(entry.tabId, 'detached_idle')
}

function isTabShielded(host: TabBindingHost, entry: TabViewEntry): boolean {
  if (entry.owner !== 'human' && entry.render === 'visible') return true
  try {
    const record = host.deps.tabs.get(entry.tabId)
    return record.lend?.status === 'active' || (record.owner !== 'human' && record.render === 'visible')
  } catch {
    return false
  }
}

function mustKeepalive(host: TabBindingHost, entry: TabViewEntry): boolean {
  if (entry.owner !== 'human') return true
  try {
    const record = host.deps.tabs.get(entry.tabId)
    return record.lend?.status === 'active' || record.lend?.status === 'suspended'
  } catch {
    return false
  }
}
