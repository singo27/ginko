/**
 * 人的标签条动作 + 跨身份打开链接菜单。
 */
import { Menu, type BrowserWindow } from 'electron'
import type { Context } from '../../bedrock/api'
import { GinkoError, isAllowedNavigationUrl } from '@ginko/browser-core'
import type { CommandInput, TabSummary } from '@ginko/desktop-contracts'
import { enrichHumanTabSummary, type WindowState } from '../../bedrock/api'
import { assertCanActivateTab } from '../../session-runtime'

export function requireActiveSessionId(state: WindowState): string {
  if (state.sessionId === null) throw new GinkoError('INVALID_INPUT', '当前窗口没有活跃身份')
  return state.sessionId
}

export function windowRuntime(ctx: Context, state: WindowState) {
  return ctx.sessionHost.sessionRuntime.ensure(requireActiveSessionId(state))
}

export function notifyTabChanged(ctx: Context, windowId: string | null | undefined): void {
  if (windowId !== null && windowId !== undefined && windowId !== '') ctx.windowManager.broadcast(windowId)
  else ctx.windowManager.broadcastAll()
}

export function requireClientMayOperateTab(ctx: Context, clientId: string, tabId: string, action: string): void {
  if (clientId === 'human') return
  const record = ctx.sessionHost.tabs.get(tabId)
  if (record.owner === 'human') {
    const lend = record.lend
    if (lend !== undefined && lend.status === 'active' && lend.clientId === clientId) {
      throw new GinkoError('GRANT_DENIED', `借出只授予页面导航与输入，标签${action}需由人操作`, {
        tabId,
        action,
        lendStatus: lend.status,
      })
    }
    throw new GinkoError('NOT_LENT', `人的标签不允许客户端${action}；请先 tab_requestLend 借用，或使用自有标签`, {
      tabId,
      action,
      lendStatus: lend?.status ?? 'none',
    })
  }
  if (record.owner.clientId !== clientId) {
    throw new GinkoError('GRANT_DENIED', `该标签属于其他客户端，不能${action}`, { tabId, action })
  }
}

export function openInOtherIdentity(ctx: Context, url: string, fromSessionId: string): void {
  const windows = ctx.windowManager
  const windowId =
    windows.windowIdShowingSession(fromSessionId) ?? windows.focusedWindowId() ?? windows.listWindowIds()[0]
  if (windowId === undefined || windowId === null) return
  const state = windows.windows.get(windowId)
  if (!state) return
  const candidates = ctx.core.store
    .listSessions()
    .filter((session) => session.id !== fromSessionId)
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
  if (candidates.length === 0) {
    void windows.createWindow().then((createdWindowId) => {
      ctx.core.runHuman('tab_open', { url, activate: true }, createdWindowId)
    })
    return
  }
  const items = candidates.slice(0, 12).map((session) => ({
    label: `${session.name}`,
    click: () => {
      void (async () => {
        const targetWindowId = windows.windowIdShowingSession(session.id) ?? (await windows.createWindow(session.id))
        ctx.core.runHuman('tab_open', { sessionId: session.id, url, activate: true }, targetWindowId)
      })()
    },
  }))
  Menu.buildFromTemplate(items).popup({ window: state.host.window as unknown as BrowserWindow })
}

async function openTabAs(
  ctx: Context,
  clientId: string,
  windowId: string,
  input: CommandInput<'tab_open'>,
  callerPackageId?: string,
): Promise<{ tabId: string }> {
  const host = ctx.sessionHost
  const windows = ctx.windowManager
  const windowState = windowId === '' ? undefined : windows.windows.get(windowId)
  const sessionId = input.sessionId ?? (windowState !== undefined ? requireActiveSessionId(windowState) : undefined)
  if (sessionId === undefined) throw new GinkoError('INVALID_INPUT', '缺少 sessionId')
  await host.ensurePartition(host.sessions.get(sessionId))
  const runtime = host.sessionRuntime.ensure(sessionId)
  const url = input.url ?? 'about:blank'
  if (url !== 'about:blank' && !isAllowedNavigationUrl(url)) {
    throw new GinkoError('INVALID_INPUT', `仅允许 http/https 导航：${url}`)
  }
  const isHumanBrowseCaller = clientId === 'human' || callerPackageId !== undefined || clientId.startsWith('plugin_ui:')
  if (!isHumanBrowseCaller) {
    const render = input.render ?? 'visible'
    const showing = windows.windowIdShowingSession(sessionId)
    const tab = runtime.openClientTab(sessionId, clientId, {
      url,
      render,
      activate: render === 'visible' && input.activate === true && showing !== null,
      deferNavigate: true,
    })
    try {
      // 首次导航前先同步附加 CDP 与受控策略（I18 / fail-closed），防首跳 POST 或策略竞态绕过。
      await host.ensureCdp(tab.tabId, runtime.webContentsFor(tab.tabId), true)
      await host.setControlledPolicy(tab.tabId, true)
    } catch (error) {
      host.tabs.closeClientTab(tab.tabId, clientId)
      runtime.closeClientTabView(tab.tabId)
      host.tabGuard.disposeTab(tab.tabId)
      throw error
    }
    if (render === 'visible' && showing === null && tab.view !== null) {
      host.keepalive?.park(tab.view)
      host.tabs.setMount(tab.tabId, 'parked_keepalive')
    }
    if (url !== '' && url !== 'about:blank') runtime.navigateEntry(tab, url)
    windows.broadcastAll()
    return { tabId: tab.tabId }
  }
  if (input.render === 'background') {
    throw new GinkoError('INVALID_INPUT', '人或插件工作台不存在后台标签（human/plugin_ui × background 非法）')
  }
  const showing = windows.windowIdShowingSession(sessionId)
  if (showing === null && windowState === undefined) {
    throw new GinkoError('INVALID_INPUT', '无人窗口时不能打开人的可见标签')
  }
  const tab = runtime.openTab(sessionId, url, { activate: input.activate !== false })
  if (showing !== null)
    host.sessionRuntime.acquireActiveView(sessionId, windows.boundHost(windows.requireWindow(showing)))
  windows.broadcastAll()
  return { tabId: tab.tabId }
}

async function activateTabAs(ctx: Context, clientId: string, windowId: string, tabId: string): Promise<{ ok: true }> {
  requireClientMayOperateTab(ctx, clientId, tabId, '激活')
  const found = ctx.sessionHost.requireFoundTab(tabId)
  assertCanActivateTab(found.entry.render)
  const showing = ctx.windowManager.windowIdShowingSession(found.sessionId)
  if (showing !== null) {
    const state = ctx.windowManager.requireWindow(showing)
    ctx.sessionHost.sessionRuntime.acquireActiveView(found.sessionId, ctx.windowManager.boundHost(state))
  }
  found.runtime.activateTab(tabId)
  notifyTabChanged(ctx, found.windowId ?? (windowId === '' ? null : windowId))
  return { ok: true }
}

export function bindTabCommands(ctx: Context): void {
  const host = ctx.sessionHost
  const windows = ctx.windowManager
  ctx.capabilities.bind('tab_list', (input, invocation) => {
    if (typeof input.sessionId !== 'string' || input.sessionId === '') {
      throw new GinkoError('INVALID_INPUT', '缺少 sessionId')
    }
    host.sessions.get(input.sessionId)
    const runtime = host.sessionRuntime.get(input.sessionId) ?? host.sessionRuntime.ensure(input.sessionId)
    const clientNameOf = (id: string): string => ctx.core.pairing.get(id)?.displayName ?? id
    const humanTabs = runtime.summaries(input.sessionId).map((tab) => {
      try {
        return enrichHumanTabSummary(tab, host.tabs.get(tab.tabId), clientNameOf)
      } catch {
        return tab
      }
    })
    if (invocation.clientId === 'human') return { tabs: humanTabs }
    const activeTabId =
      typeof runtime.getActiveEntry === 'function'
        ? (runtime.getActiveEntry()?.tabId ?? null)
        : (runtime.activeTabId ?? null)
    const ownClientTabs = runtime
      .listClientTabs(input.sessionId)
      .filter((entry) => entry.owner !== 'human' && entry.owner.clientId === invocation.clientId)
      .map((entry) => ({
        tabId: entry.tabId,
        sessionId: entry.sessionId,
        title: entry.title === '' ? '新标签页' : entry.title,
        url: entry.url,
        loading: entry.loading,
        pinned: false,
        muted: false,
        audible: false,
        crashed: entry.crashed,
        active: entry.render !== 'background' && entry.tabId === activeTabId,
        zoomFactor: entry.zoomFactor,
      }))
    return { tabs: [...humanTabs, ...ownClientTabs] }
  })
  ctx.capabilities.bind('tab_open', (input, invocation) =>
    openTabAs(ctx, invocation.clientId, invocation.windowId, input, invocation.callerPackageId),
  )
  ctx.capabilities.bind('tab_close', async (input, invocation) => {
    if (!host.tabs.has(input.tabId)) {
      const residual = host.findTab(input.tabId)
      if (residual !== null && residual.entry.owner !== 'human') {
        if (invocation.clientId !== 'human' && residual.entry.owner.clientId !== invocation.clientId) {
          throw new GinkoError('GRANT_DENIED', '该标签属于其他客户端，不能关闭', { tabId: input.tabId, action: '关闭' })
        }
        residual.runtime.closeClientTabView(input.tabId)
        ctx.emit('ginko:tab/changed', residual.sessionId, input.tabId)
        windows.broadcastAll()
      }
      return { ok: true }
    }
    requireClientMayOperateTab(ctx, invocation.clientId, input.tabId, '关闭')
    const found = host.requireFoundTab(input.tabId)
    ctx.writeGateSource.supersedeForTab(input.tabId)
    ctx.windowManager.decisions.supersedeByScope({ tabId: input.tabId }, 'tab_closed')
    const record = host.tabs.get(input.tabId)
    const lend = record.lend
    if (
      lend !== undefined &&
      (lend.status === 'active' || lend.status === 'suspended' || lend.status === 'reclaiming')
    ) {
      await host.reclaimTab(invocation.windowId, input.tabId, 'menu')
    } else if (lend !== undefined && lend.status === 'requested') {
      host.tabs.finishReclaim(input.tabId)
    }
    if (record.owner !== 'human') {
      const cdp = host.tabGuard.cdp(input.tabId)
      cdp?.beginDrain()
      const settled = cdp !== undefined ? await host.tabGuard.waitForPendingWrites(cdp) : true
      try {
        if (settled) host.tabGuard.disposeTab(input.tabId)
        if (host.tabs.has(input.tabId)) {
          host.tabs.closeClientTab(input.tabId, record.owner.clientId)
        }
      } finally {
        found.runtime.closeClientTabView(input.tabId)
        if (!settled) host.tabGuard.disposeTab(input.tabId)
      }
      ctx.emit('ginko:tab/changed', found.sessionId, input.tabId)
      windows.broadcastAll()
      windows.maybeQuitWhenIdle()
      return { ok: true }
    }
    found.runtime.closeTab(input.tabId)
    host.tabGuard.disposeTab(input.tabId)
    ctx.emit('ginko:tab/changed', found.sessionId, input.tabId)
    notifyTabChanged(ctx, found.windowId)
    windows.maybeQuitWhenIdle()
    return { ok: true }
  })
  ctx.capabilities.bind('tab_activate', (input, invocation) =>
    activateTabAs(ctx, invocation.clientId, invocation.windowId, input.tabId),
  )
  ctx.capabilities.bind('tab_togglePin', (input, invocation) => {
    const pinned = windowRuntime(ctx, windows.requireWindow(invocation.windowId)).togglePin(input.tabId)
    windows.broadcast(invocation.windowId)
    return { pinned }
  })
  ctx.capabilities.bind('tab_toggleMute', (input, invocation) => {
    const muted = windowRuntime(ctx, windows.requireWindow(invocation.windowId)).toggleMute(input.tabId)
    windows.broadcast(invocation.windowId)
    return { muted }
  })
  ctx.capabilities.bind('tab_reorder', (input, invocation) => {
    windowRuntime(ctx, windows.requireWindow(invocation.windowId)).reorderTab(input.tabId, input.toIndex)
    windows.broadcast(invocation.windowId)
    return { ok: true }
  })
  ctx.capabilities.bind('tab_closeOthers', async (input, invocation) => {
    const runtime = windowRuntime(ctx, windows.requireWindow(invocation.windowId))
    const keep = runtime.getEntry(input.tabId)
    for (const entry of runtime.listForSession(keep.sessionId)) {
      if (entry.tabId === input.tabId) continue
      const lend = host.tabs.get(entry.tabId).lend
      if (
        lend !== undefined &&
        (lend.status === 'active' || lend.status === 'suspended' || lend.status === 'reclaiming')
      ) {
        await host.reclaimTab(invocation.windowId, entry.tabId, 'menu')
      } else if (lend !== undefined && lend.status === 'requested') {
        host.tabs.finishReclaim(entry.tabId)
      }
    }
    runtime.closeOthers(input.tabId)
    windows.broadcast(invocation.windowId)
    return { ok: true }
  })
  ctx.capabilities.bind('tab_activateIndex', async (input, invocation) => {
    const state = windows.requireWindow(invocation.windowId)
    const tabs = windowRuntime(ctx, state).summaries(requireActiveSessionId(state))
    const target = input.index < 0 ? tabs[tabs.length - 1] : tabs[input.index]
    if (target === undefined) return { tabId: null }
    await activateTabAs(ctx, 'human', invocation.windowId, target.tabId)
    return { tabId: target.tabId }
  })
  ctx.capabilities.bind('tab_cycle', async (input, invocation) => {
    const state = windows.requireWindow(invocation.windowId)
    const tabs = windowRuntime(ctx, state).summaries(requireActiveSessionId(state))
    if (tabs.length <= 1) return { tabId: tabs[0]?.tabId ?? null }
    const activeIndex = tabs.findIndex((tab: TabSummary) => tab.active)
    const nextIndex = ((activeIndex < 0 ? 0 : activeIndex) + input.step + tabs.length) % tabs.length
    const target = tabs[nextIndex]
    if (target === undefined) return { tabId: null }
    await activateTabAs(ctx, 'human', invocation.windowId, target.tabId)
    return { tabId: target.tabId }
  })
  ctx.shellUi.handle('tab_showMenu', async (input, invocation) => {
    const state = windows.requireWindow(invocation.windowId)
    const entry = windowRuntime(ctx, state).getEntry(input.tabId)
    const { tabId } = input
    const run = (id: string, payload: unknown) => ctx.core.runHuman(id, payload, invocation.windowId)
    const lend = host.tabs.get(tabId).lend
    const canLend =
      entry.owner === 'human' &&
      entry.render === 'visible' &&
      (!lend || lend.status === 'returned' || lend.status === 'expired')
    const pairings = canLend ? ctx.core.pairing.list().filter((p) => p.revokedAt === null) : []
    const lendSub: Electron.MenuItemConstructorOptions[] =
      pairings.length > 0
        ? pairings.map((p) => ({ label: p.displayName, click: () => run('tab_lend', { tabId, clientId: p.clientId }) }))
        : [{ label: '暂无已配对客户端', enabled: false }]
    const lendSection: Electron.MenuItemConstructorOptions[] = canLend
      ? [{ type: 'separator' }, { label: '交给 Agent', submenu: lendSub }]
      : []
    Menu.buildFromTemplate([
      { label: entry.pinned ? '取消固定标签' : '固定标签', click: () => run('tab_togglePin', { tabId }) },
      { label: entry.muted ? '取消静音' : '静音标签', click: () => run('tab_toggleMute', { tabId }) },
      { type: 'separator' },
      { label: '复制标签', click: () => run('tab_open', { url: entry.url, activate: true }) },
      { label: '关闭其他标签', click: () => run('tab_closeOthers', { tabId }) },
      ...lendSection,
      { type: 'separator' },
      {
        label: '恢复刚关闭的标签',
        accelerator: 'CmdOrCtrl+Shift+T',
        click: () => run('tab_restoreRecentlyClosed', {}),
      },
      { type: 'separator' },
      { label: '关闭标签', accelerator: 'CmdOrCtrl+W', click: () => run('tab_close', { tabId }) },
    ]).popup({ window: state.host.window as unknown as BrowserWindow })
    return { ok: true }
  })
  ctx.capabilities.bind('tab_restoreRecentlyClosed', (_input, invocation) => {
    const state = windows.requireWindow(invocation.windowId)
    const tabId = windowRuntime(ctx, state).restoreRecentlyClosed(requireActiveSessionId(state))
    windows.broadcast(invocation.windowId)
    return { tabId }
  })
}
