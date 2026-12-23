/**
 * 创建人的可见标签 / 客户端可见 / 后台 OSR 标签的 Electron 视图。
 *
 * 权威出处：`docs/design/01-browser/tab-model.md` §1 / §5。
 */
import { BrowserWindow, WebContentsView } from 'electron'
import { AUTOMATION_IDLE_FPS, OSR_VIEWPORT } from '@ginko/browser-core'
import type { TabOwner, TabRecord, TabRender } from '@ginko/browser-core'
import type { SessionTabRuntimeDeps, TabViewEntry } from './types'

export function blankTabEntry(
  input: {
    tabId: string
    sessionId: string
    owner: TabOwner
    render: TabRender
    view: WebContentsView | null
    osrWindow: BrowserWindow | null
    title?: string
  },
  now: number,
): TabViewEntry {
  return {
    tabId: input.tabId,
    sessionId: input.sessionId,
    owner: input.owner,
    render: input.render,
    view: input.view,
    osrWindow: input.osrWindow,
    needsHuman: null,
    needsHumanAt: null,
    url: 'about:blank',
    title: input.title ?? '',
    loading: false,
    crashed: false,
    audible: false,
    muted: false,
    pinned: false,
    zoomFactor: 1,
    faviconUrl: null,
    createdAt: now,
  }
}

export type WebRtcIpHandlingPolicy = 'default' | 'disable_non_proxied_udp'

export function webRtcPolicyForProxyMode(mode: string): WebRtcIpHandlingPolicy {
  return mode === 'direct' ? 'default' : 'disable_non_proxied_udp'
}

export function applyWebRtcPolicy(
  webContents: { setWebRTCIPHandlingPolicy?(policy: WebRtcIpHandlingPolicy): void } | undefined,
  mode: string,
): void {
  webContents?.setWebRTCIPHandlingPolicy?.(webRtcPolicyForProxyMode(mode))
}

function applyCreatedWebRtc(
  deps: SessionTabRuntimeDeps,
  sessionId: string,
  webContents: { setWebRTCIPHandlingPolicy?(policy: WebRtcIpHandlingPolicy): void } | undefined,
): void {
  const mode = deps.webRtcProxyMode?.(sessionId)
  if (mode === undefined) return
  applyWebRtcPolicy(webContents, mode)
}

function webPreferences(deps: SessionTabRuntimeDeps, electronSession: Electron.Session, backgroundThrottling: boolean) {
  return {
    session: electronSession,
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    spellcheck: deps.isSpellcheckEnabled?.() === true,
    backgroundThrottling,
    // 决策 0059 / S5：在 sandbox:true + contextIsolation:true + nodeIntegration:false 下仅加载签名探针到子帧
    ...(deps.probePreloadPath !== undefined
      ? { preload: deps.probePreloadPath, nodeIntegrationInSubFrames: true }
      : {}),
  }
}

function attachHumanWindowOpenHandler(
  deps: SessionTabRuntimeDeps,
  sessionId: string,
  tabId: string,
  webContents: Electron.WebContents,
): void {
  webContents.setWindowOpenHandler(({ url: targetUrl, disposition }) => {
    // 借出中的 ① 处于受控态（I4）：严禁自动开新人类标签并抢焦点，一律拒绝并记审计。
    let lentControlled = false
    try {
      const lend = deps.tabs.get(tabId).lend
      lentControlled = lend !== undefined && (lend.status === 'active' || lend.status === 'reclaiming')
    } catch {
      lentControlled = false
    }
    if (lentControlled) {
      if (targetUrl.trim() !== '') {
        deps.onAudit?.({ type: 'window_open_denied', tabId, url: targetUrl.slice(0, 2_000) })
      }
      return { action: 'deny' }
    }
    // Cmd/Ctrl+click / 中键在 Chromium 里是 background-tab：按浏览器习惯在后台开，不抢当前页焦点。
    if (targetUrl.trim() !== '') {
      queueMicrotask(() => deps.openUrlInNewTab(sessionId, targetUrl, { activate: disposition !== 'background-tab' }))
    }
    return { action: 'deny' }
  })
}

/** 人的可见标签 ①：原生 UI 保持原生行为，新窗口一律由壳层路由。 */
export function createHumanTabView(
  deps: SessionTabRuntimeDeps,
  sessionId: string,
  record: TabRecord,
  electronSession: Electron.Session,
): TabViewEntry {
  const view = new WebContentsView({
    webPreferences: webPreferences(deps, electronSession, true),
  })
  attachHumanWindowOpenHandler(deps, sessionId, record.tabId, view.webContents)
  applyCreatedWebRtc(deps, sessionId, view.webContents)
  return blankTabEntry(
    { tabId: record.tabId, sessionId, owner: 'human', render: 'visible', view, osrWindow: null },
    deps.clock.now(),
  )
}

/** 客户端 ② 可见 / ③ 后台 OSR。两种渲染方式永不互转（I5）。 */
export function createClientTabView(
  deps: SessionTabRuntimeDeps,
  sessionId: string,
  clientId: string,
  record: TabRecord,
  render: TabRender,
  electronSession: Electron.Session,
  onWindowOpen: (tabId: string, url: string) => void,
): TabViewEntry {
  const prefs = webPreferences(deps, electronSession, false)
  let view: WebContentsView | null = null
  let osrWindow: BrowserWindow | null = null
  if (render === 'background') {
    osrWindow = new BrowserWindow({
      show: false,
      width: OSR_VIEWPORT.width,
      height: OSR_VIEWPORT.height,
      webPreferences: { ...prefs, offscreen: true },
    })
    osrWindow.webContents.setBackgroundThrottling(false)
    osrWindow.webContents.setFrameRate(AUTOMATION_IDLE_FPS)
    deps.onAudit?.({ type: 'osr_tab_created', tabId: record.tabId })
  } else {
    view = new WebContentsView({ webPreferences: prefs })
  }
  const webContents = view?.webContents ?? osrWindow?.webContents
  const createdTabId = record.tabId
  webContents?.setWindowOpenHandler(({ url: targetUrl }) => {
    if (targetUrl.trim() !== '') onWindowOpen(createdTabId, targetUrl)
    return { action: 'deny' }
  })
  applyCreatedWebRtc(deps, sessionId, webContents)
  return blankTabEntry(
    { tabId: record.tabId, sessionId, owner: { clientId }, render, view, osrWindow },
    deps.clock.now(),
  )
}

/** 从最近关闭栈恢复：始终重建为人的可见标签（同样复用受控期 window.open 守卫，守 I4）。 */
export function createRestoredTabView(
  deps: SessionTabRuntimeDeps,
  record: TabRecord,
  electronSession: Electron.Session,
): TabViewEntry {
  const view = new WebContentsView({
    webPreferences: webPreferences(deps, electronSession, true),
  })
  attachHumanWindowOpenHandler(deps, record.sessionId, record.tabId, view.webContents)
  applyCreatedWebRtc(deps, record.sessionId, view.webContents)
  return blankTabEntry(
    {
      tabId: record.tabId,
      sessionId: record.sessionId,
      owner: record.owner,
      render: record.render,
      view,
      osrWindow: null,
      title: record.title,
    },
    deps.clock.now(),
  )
}
