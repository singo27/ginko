/**
 * 开发者工具控制器（`devtools_toggle` / `devtools_inspect`，`human-only`）。
 *
 * 纪律（`I12` / `S5`）：
 * - 仅对未借出的人类可见标签开放；受控或借出中的标签 CDP 归 Agent 独占，拒绝抢占并给出轻提示；
 * - 停靠模式每次新建未导航承载视图，`right ↔ bottom` 原地重排零重开；切离停靠先销毁旧视图解绑；
 * - 独立窗口使用原生 `setDevToolsTitle` 附加 `[身份名]` 标题锚点，防多账号串窗。
 */
import type { Context } from '../../bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import type { DevToolsDockMode } from '@ginko/desktop-contracts'

type WindowState = ReturnType<Context['windowManager']['requireWindow']>

export const DEVTOOLS_PREFS_SETTING_KEY = 'devtools.prefs'

const DEFAULT_RIGHT_SIZE_PX = 420
const DEFAULT_BOTTOM_SIZE_PX = 300
const MIN_RIGHT_SIZE_PX = 240
const MIN_BOTTOM_SIZE_PX = 160
const MAX_DEVTOOLS_SIZE_PX = 1600
const DEVTOOLS_RESIZE_PERSIST_DEBOUNCE_MS = 250

function clampSize(sizePx: number, dock: DevToolsDockMode = 'right'): number {
  const min = dock === 'bottom' ? MIN_BOTTOM_SIZE_PX : MIN_RIGHT_SIZE_PX
  if (!Number.isFinite(sizePx)) return dock === 'bottom' ? DEFAULT_BOTTOM_SIZE_PX : DEFAULT_RIGHT_SIZE_PX
  return Math.max(min, Math.min(MAX_DEVTOOLS_SIZE_PX, Math.round(sizePx)))
}

function persistPrefs(ctx: Context, state: WindowState): void {
  try {
    ctx.core.store?.setSetting?.(
      DEVTOOLS_PREFS_SETTING_KEY,
      { dock: state.devTools.dock, sizePx: state.devTools.sizePx },
      ctx.core.clock.now(),
    )
  } catch {
    // 偏好持久化失败不阻塞调试交互
  }
}

function isTabLendActive(ctx: Context, tabId: string): boolean {
  try {
    const lend = ctx.sessionHost.tabs.get(tabId).lend
    return lend !== undefined && lend.status !== 'returned' && lend.status !== 'expired'
  } catch {
    return false
  }
}

function resolveTargetTab(ctx: Context, state: WindowState, explicitTabId?: string) {
  const sessionId = state.sessionId
  if (sessionId === null) throw new GinkoError('NOT_FOUND', '当前窗口没有激活身份')
  if (explicitTabId !== undefined && explicitTabId !== '') {
    const found = ctx.sessionHost.findTab(explicitTabId)
    if (found === null) throw new GinkoError('NOT_FOUND', `标签不存在：${explicitTabId}`)
    if (found.sessionId !== sessionId) {
      throw new GinkoError('GRANT_DENIED', '目标标签不属于当前窗口身份，不能跨身份挂载开发者工具', {
        tabId: explicitTabId,
      })
    }
    return found
  }
  const runtime = ctx.sessionHost.sessionRuntime.get(sessionId)
  const active = runtime?.getActiveEntry() ?? null
  if (active === null || runtime === null) throw new GinkoError('NOT_FOUND', '当前窗口没有激活标签')
  return { sessionId, runtime, entry: active, windowId: state.host.windowId }
}

function assertHumanUnlentTab(ctx: Context, windowId: string, tabId: string, owner: unknown): void {
  if (owner !== 'human' || isTabLendActive(ctx, tabId)) {
    const message = '受控或借出中的标签由 Agent 持有调试通道，请先收回控制权后再打开开发者工具'
    try {
      ctx.windowManager.notices?.raise?.(windowId, {
        severity: 'info',
        message,
        dedupeKey: `devtools-blocked-controlled:${tabId}`,
      })
    } catch {
      // 通知路由异常不影响拒权语义
    }
    throw new GinkoError('GRANT_DENIED', message, { tabId })
  }
}

function formatDetachedTitle(sessionName: string, pageTitle: string): string {
  const cleanTitle = pageTitle.trim() === '' ? '新标签页' : pageTitle.trim()
  return `[${sessionName}] DevTools — ${cleanTitle}`
}

function applyDetachedTitle(webContents: Electron.WebContents, sessionName: string, pageTitle: string): void {
  const nextTitle = formatDetachedTitle(sessionName, pageTitle)
  const target = webContents as Electron.WebContents & { setDevToolsTitle?: (title: string) => void }
  const apply = () => {
    try {
      if (!webContents.isDestroyed()) target.setDevToolsTitle?.(nextTitle)
    } catch {
      // 忽略标题同步异常
    }
  }
  apply()
  webContents.once('devtools-opened', apply)
}

function devToolsStateForTab(
  state: WindowState,
  tabId: string,
  wc: Electron.WebContents,
): 'docked' | 'detached' | 'closed' {
  if (state.devTools.openTabId === tabId) return 'docked'
  try {
    if (wc.isDevToolsOpened?.() === true) return 'detached'
  } catch {
    // 忽略已销毁状态
  }
  return 'closed'
}

async function closeDockedDevTools(state: WindowState): Promise<boolean> {
  const hadDocked = state.devTools.openTabId !== null
  state.devTools.openGen += 1
  state.devTools.openTabId = null
  const host = state.host as { detachDevToolsView?: () => void | Promise<void> }
  await host.detachDevToolsView?.()
  return hadDocked
}

async function openDevToolsForTab(
  ctx: Context,
  state: WindowState,
  tabId: string,
  sessionName: string,
  pageTitle: string,
  webContents: Electron.WebContents,
  dock: DevToolsDockMode,
): Promise<void> {
  const host = state.host as {
    attachDevToolsView?: (target: Electron.WebContents) => unknown
    detachDevToolsView?: () => void | Promise<void>
  }
  const canDock = dock !== 'detach' && typeof host.attachDevToolsView === 'function'
  await closeDockedDevTools(state)
  const openGen = (state.devTools.openGen += 1)

  if (canDock && host.attachDevToolsView?.(webContents) != null) {
    state.devTools.openTabId = tabId
    webContents.openDevTools({ mode: 'detach', activate: true })
  } else {
    webContents.openDevTools({ mode: 'detach', activate: true })
    applyDetachedTitle(webContents, sessionName, pageTitle)
  }

  webContents.once('devtools-closed', () => {
    if (state.devTools.openGen !== openGen) return
    if (state.devTools.openTabId === tabId) {
      state.devTools.openTabId = null
      void host.detachDevToolsView?.()
    }
    if (!state.host.isClosed) ctx.windowManager.broadcast(state.host.windowId)
  })
}

function triggerElementPicker(state: WindowState, webContents: Electron.WebContents, alreadyOpen: boolean): void {
  const dispatch = () => {
    try {
      const host = state.host as { devtoolsWebContents?: Electron.WebContents | null }
      const devWc = host.devtoolsWebContents ?? webContents.devToolsWebContents
      if (devWc == null || devWc.isDestroyed() || typeof devWc.sendInputEvent !== 'function') return
      const modifiers: Array<'meta' | 'control' | 'shift'> =
        process.platform === 'darwin' ? ['meta', 'shift'] : ['control', 'shift']
      devWc.focus?.()
      devWc.sendInputEvent({ type: 'keyDown', keyCode: 'C', modifiers })
      devWc.sendInputEvent({ type: 'keyUp', keyCode: 'C', modifiers })
    } catch {
      // 忽略测试桩或销毁中的输入派发失败
    }
  }
  if (alreadyOpen) {
    dispatch()
    return
  }
  webContents.once('devtools-opened', () => {
    setTimeout(dispatch, 80).unref?.()
  })
}

export function bindDevToolsCommands(ctx: Context): void {
  const windows = ctx.windowManager
  const resizePersistTimers = new Map<string, NodeJS.Timeout>()
  const clearResizePersistTimer = (windowId: string): void => {
    const timer = resizePersistTimers.get(windowId)
    if (timer !== undefined) {
      clearTimeout(timer)
      resizePersistTimers.delete(windowId)
    }
  }
  ctx.effect?.(() => () => {
    for (const timer of resizePersistTimers.values()) clearTimeout(timer)
    resizePersistTimers.clear()
  })

  ctx.shellUi?.handle('devtools_resize', (input, invocation) => {
    const state = windows.requireWindow(invocation.windowId)
    if (typeof input.sizePx !== 'number' || !Number.isFinite(input.sizePx)) {
      throw new GinkoError('INVALID_INPUT', 'devtools_resize 必须提供有限数值 sizePx')
    }
    state.devTools.sizePx = clampSize(input.sizePx, state.devTools.dock)
    clearResizePersistTimer(invocation.windowId)
    if (input.commit === true) {
      persistPrefs(ctx, state)
    } else {
      const timer = setTimeout(() => {
        resizePersistTimers.delete(invocation.windowId)
        const latest = windows.windows.get(invocation.windowId)
        if (latest !== undefined && !latest.host.isClosed) persistPrefs(ctx, latest)
      }, DEVTOOLS_RESIZE_PERSIST_DEBOUNCE_MS)
      timer.unref?.()
      resizePersistTimers.set(invocation.windowId, timer)
    }
    windows.applyPlan(invocation.windowId)
    if (input.commit === true || typeof windows.scheduleBroadcast !== 'function') {
      windows.broadcast(invocation.windowId)
    } else {
      windows.scheduleBroadcast(invocation.windowId)
    }
    return {
      open: state.devTools.openTabId !== null,
      dock: state.devTools.dock,
      sizePx: state.devTools.sizePx,
      tabId: state.devTools.openTabId,
    }
  })

  ctx.on('ginko:tab/changed', () => {
    for (const [windowId, state] of windows.windows) {
      const dockedTabId = state.devTools?.openTabId
      if (dockedTabId != null && ctx.sessionHost.findTab(dockedTabId) === null) {
        void closeDockedDevTools(state)
        if (!state.host.isClosed) windows.applyPlan(windowId)
      }
    }
  })

  ctx.on('ginko:tab/title-updated', (sessionId, tabId, _url, title) => {
    const wc = ctx.sessionHost.findTab(tabId)?.entry.view?.webContents
    if (wc === undefined) return
    try {
      if (wc.isDestroyed() || wc.isDevToolsOpened?.() !== true) return
      const sessionName = ctx.core.store.getSession(sessionId)?.name ?? '默认身份'
      ;(wc as Electron.WebContents & { setDevToolsTitle?: (next: string) => void }).setDevToolsTitle?.(
        formatDetachedTitle(sessionName, title),
      )
    } catch {
      // 忽略已销毁标签
    }
  })

  ctx.capabilities.bind('devtools_toggle', async (input, invocation) => {
    const state = windows.requireWindow(invocation.windowId)
    const action = input.action ?? 'toggle'

    if (action === 'resize') {
      if (typeof input.sizePx === 'number') {
        state.devTools.sizePx = clampSize(input.sizePx, state.devTools.dock)
        persistPrefs(ctx, state)
        windows.applyPlan(invocation.windowId)
        windows.broadcast(invocation.windowId)
      }
      return {
        open: state.devTools.openTabId !== null,
        dock: state.devTools.dock,
        sizePx: state.devTools.sizePx,
        tabId: state.devTools.openTabId,
      }
    }

    const found = resolveTargetTab(ctx, state, input.tabId)
    assertHumanUnlentTab(ctx, invocation.windowId, found.entry.tabId, found.entry.owner)
    found.runtime.ensureTabHydrated?.(found.entry.tabId)
    const wc = found.runtime.webContentsFor(found.entry.tabId)
    const sessionName = ctx.core.store.getSession(found.sessionId)?.name ?? '默认身份'
    const currentState = devToolsStateForTab(state, found.entry.tabId, wc)
    const isOpenNow = currentState !== 'closed'

    if (action === 'set-dock' && input.dock !== undefined) {
      const prevDock = state.devTools.dock
      const nextDock = input.dock
      state.devTools.dock = nextDock
      if (input.sizePx !== undefined) {
        state.devTools.sizePx = clampSize(input.sizePx, nextDock)
      } else if (prevDock !== nextDock) {
        if (nextDock === 'right' && prevDock === 'bottom') state.devTools.sizePx = DEFAULT_RIGHT_SIZE_PX
        if (nextDock === 'bottom' && prevDock === 'right') state.devTools.sizePx = DEFAULT_BOTTOM_SIZE_PX
      }
      persistPrefs(ctx, state)
      if (isOpenNow && !(currentState === 'docked' && nextDock !== 'detach')) {
        if (currentState === 'detached') wc.closeDevTools()
        await openDevToolsForTab(ctx, state, found.entry.tabId, sessionName, found.entry.title, wc, nextDock)
      }
      windows.broadcast(invocation.windowId)
      return {
        open: isOpenNow,
        dock: state.devTools.dock,
        sizePx: state.devTools.sizePx,
        tabId: isOpenNow ? found.entry.tabId : null,
      }
    }

    if (input.dock !== undefined) state.devTools.dock = input.dock
    if (input.sizePx !== undefined) state.devTools.sizePx = clampSize(input.sizePx, state.devTools.dock)
    if (input.dock !== undefined || input.sizePx !== undefined) persistPrefs(ctx, state)

    const shouldOpen = action === 'open' ? true : action === 'close' ? false : !isOpenNow
    if (shouldOpen) {
      const wantsDocked = state.devTools.dock !== 'detach'
      if (!isOpenNow || (wantsDocked && currentState !== 'docked') || (!wantsDocked && currentState !== 'detached')) {
        if (currentState === 'detached') wc.closeDevTools()
        await openDevToolsForTab(ctx, state, found.entry.tabId, sessionName, found.entry.title, wc, state.devTools.dock)
      }
      windows.broadcast(invocation.windowId)
      return { open: true, dock: state.devTools.dock, sizePx: state.devTools.sizePx, tabId: found.entry.tabId }
    }

    if (currentState === 'docked') await closeDockedDevTools(state)
    else if (currentState === 'detached') {
      state.devTools.openGen += 1
      wc.closeDevTools()
    }
    windows.broadcast(invocation.windowId)
    return { open: false, dock: state.devTools.dock, sizePx: state.devTools.sizePx, tabId: null }
  })

  ctx.capabilities.bind('devtools_inspect', async (input, invocation) => {
    const state = windows.requireWindow(invocation.windowId)
    const found = resolveTargetTab(ctx, state, input.tabId)
    assertHumanUnlentTab(ctx, invocation.windowId, found.entry.tabId, found.entry.owner)
    found.runtime.ensureTabHydrated?.(found.entry.tabId)
    const wc = found.runtime.webContentsFor(found.entry.tabId)
    const sessionName = ctx.core.store.getSession(found.sessionId)?.name ?? '默认身份'
    const wasOpen = devToolsStateForTab(state, found.entry.tabId, wc) !== 'closed'

    if (!wasOpen) {
      await openDevToolsForTab(ctx, state, found.entry.tabId, sessionName, found.entry.title, wc, state.devTools.dock)
    }
    if (typeof input.x === 'number' && typeof input.y === 'number' && typeof wc.inspectElement === 'function') {
      wc.inspectElement(Math.round(input.x), Math.round(input.y))
    } else {
      triggerElementPicker(state, wc, wasOpen)
    }
    windows.broadcast(invocation.windowId)
    return { open: true, dock: state.devTools.dock, tabId: found.entry.tabId }
  })
}
