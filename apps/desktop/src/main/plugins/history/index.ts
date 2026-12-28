/**
 * Tier B `history`：会话隔离浏览历史落库与 search / clear / remove / 原生右键菜单（4 条能力）。
 */
import { clipboard, Menu, type BrowserWindow } from 'electron'
import type { Context, Plugin } from '../../bedrock/api'
import { GinkoError, isAllowedNavigationUrl } from '@ginko/browser-core'
import type { CommandName } from '@ginko/desktop-contracts'
import { applyHistoryNavigation, applyHistoryTitle, type LastVisit } from '../../session-runtime/history-visit'

export const HISTORY_CAPABILITIES: readonly CommandName[] = [
  'history_search',
  'history_clear',
  'history_remove',
  'history_showMenu',
]

function requireSessionId(input: { sessionId?: string }): string {
  if (typeof input.sessionId !== 'string' || input.sessionId === '') {
    throw new GinkoError('INVALID_INPUT', '缺少 sessionId')
  }
  return input.sessionId
}

function broadcastSession(ctx: Context, sessionId: string): void {
  const windowId = ctx.windowManager.windowIdShowingSession(sessionId)
  if (windowId !== null) ctx.windowManager.broadcast(windowId)
  else ctx.windowManager.broadcastAll()
}

export function buildHistoryMenuTemplate(options: {
  url: string
  otherSessions: ReadonlyArray<{ id: string; name: string }>
  actions: {
    openCurrent: () => void
    openNewTab: (background: boolean) => void
    openInOtherSession: (sessionId: string) => void
    copyUrl: () => void
    bookmarkUrl: () => void
    removeEntry: () => void
  }
}): Electron.MenuItemConstructorOptions[] {
  const { url, otherSessions, actions } = options
  const validHttp = isAllowedNavigationUrl(url)
  const items: Electron.MenuItemConstructorOptions[] = [
    { label: '在当前标签打开', enabled: validHttp, click: () => actions.openCurrent() },
    { label: '在新标签页打开', enabled: validHttp, click: () => actions.openNewTab(false) },
    { label: '在后台新标签页打开', enabled: validHttp, click: () => actions.openNewTab(true) },
  ]
  if (otherSessions.length > 0 && validHttp) {
    items.push({
      label: '在其他身份中打开',
      submenu: otherSessions.map((s) => ({
        label: s.name,
        click: () => actions.openInOtherSession(s.id),
      })),
    })
  }
  items.push(
    { type: 'separator' },
    { label: '复制链接地址', enabled: url !== '', click: () => actions.copyUrl() },
    { label: '收藏到书签栏', enabled: validHttp, click: () => actions.bookmarkUrl() },
    { type: 'separator' },
    { label: '删除此条记录', click: () => actions.removeEntry() },
  )
  return items
}

export const historyPlugin: Plugin = {
  name: 'history',
  inject: ['core', 'capabilities', 'sessionHost', 'windowManager'],
  apply(ctx: Context) {
    const lastVisits = new Map<string, LastVisit>()
    const visitSessions = new Map<string, string>()

    ctx.effect(
      () => () => {
        lastVisits.clear()
        visitSessions.clear()
      },
      'history.lastVisits',
    )

    ctx.on('ginko:tab/did-navigate', (sessionId, tabId, url, title, _isTopLevel) => {
      void _isTopLevel
      const startPage = ctx.get('startPage')
      if (startPage?.isStartPageUrl(url) === true || startPage?.isInternalPageUrl(url) === true) return
      try {
        const next = applyHistoryNavigation(ctx.core.store, lastVisits.get(tabId) ?? null, {
          sessionId,
          url,
          title,
          now: ctx.core.clock.now(),
        })
        if (next === null) {
          lastVisits.delete(tabId)
          visitSessions.delete(tabId)
        } else {
          lastVisits.set(tabId, next)
          visitSessions.set(tabId, sessionId)
        }
      } catch {
        // 历史落库失败不得阻断导航
      }
    })

    ctx.on('ginko:tab/title-updated', (_sessionId, tabId, url, title) => {
      try {
        applyHistoryTitle(ctx.core.store, lastVisits.get(tabId) ?? null, url, title)
      } catch {
        // 迟到标题回写失败忽略
      }
    })

    ctx.on('ginko:session/will-delete', (sessionId) => {
      for (const [tabId, owner] of visitSessions) {
        if (owner !== sessionId) continue
        lastVisits.delete(tabId)
        visitSessions.delete(tabId)
      }
    })

    ctx.capabilities.bind('history_search', (input) => {
      const sessionId = requireSessionId(input)
      ctx.sessionHost.sessions.get(sessionId)
      const entries = ctx.core.store.searchHistory({
        sessionId,
        ...(input.query !== undefined ? { query: input.query } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.beforeTs !== undefined ? { beforeTs: input.beforeTs } : {}),
        ...(input.beforeId !== undefined ? { beforeId: input.beforeId } : {}),
      })
      return {
        entries: entries.map((entry) => ({
          id: entry.id,
          url: entry.url,
          title: entry.title,
          visitedAt: entry.visitedAt,
        })),
      }
    })
    ctx.capabilities.bind('history_clear', async (input) => {
      const sessionId = requireSessionId(input)
      ctx.sessionHost.sessions.get(sessionId)
      const deletedCount = ctx.core.store.clearHistory(sessionId, input.fromTs)
      ctx.core.onAudit({ type: 'history_cleared', sessionId, deletedCount })
      broadcastSession(ctx, sessionId)
      return { deletedCount }
    })
    ctx.capabilities.bind('history_remove', async (input) => {
      const sessionId = requireSessionId(input)
      ctx.sessionHost.sessions.get(sessionId)
      if (!ctx.core.store.deleteHistoryEntry(input.entryId, sessionId)) {
        throw new GinkoError('NOT_FOUND', `历史记录不存在：${input.entryId}`)
      }
      ctx.core.onAudit({ type: 'history_entry_removed', sessionId, entryId: input.entryId })
      broadcastSession(ctx, sessionId)
      return { ok: true }
    })
    ctx.capabilities.bind('history_showMenu', (input, invocation) => {
      const windowId = invocation.windowId
      const state = ctx.windowManager.requireWindow(windowId)
      if (state.sessionId === null) throw new GinkoError('INVALID_INPUT', '当前窗口没有活跃身份')
      const sessionId = state.sessionId
      const otherSessions = ctx.core.store
        .listSessions()
        .filter((s) => s.id !== sessionId)
        .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
        .slice(0, 12)
        .map((s) => ({ id: s.id, name: s.name }))
      const run = (id: string, payload: unknown) => ctx.core.runHuman(id, payload, windowId)
      const ensureBrowse = () => {
        if (input.surface === 'popover') run('ui_closeSurface', {})
        if (ctx.windowManager.windows.get(windowId)?.viewMode.kind !== 'browse') {
          run('ui_setViewMode', { mode: { kind: 'browse' } })
        }
      }
      const template = buildHistoryMenuTemplate({
        url: input.url,
        otherSessions,
        actions: {
          openCurrent: () => {
            ensureBrowse()
            run('nav_go', { input: input.url })
          },
          openNewTab: (background) => {
            if (!background) ensureBrowse()
            run('tab_open', { url: input.url, activate: !background })
          },
          openInOtherSession: (targetSessionId) => {
            void (async () => {
              const existingWin = ctx.windowManager.windowIdShowingSession(targetSessionId)
              const targetWin = existingWin ?? (await ctx.windowManager.createWindow(targetSessionId))
              const targetState = ctx.windowManager.windows.get(targetWin)
              if (existingWin !== null) {
                targetState?.host.focus()
              }
              if (targetState !== undefined && targetState.viewMode.kind !== 'browse') {
                await ctx.core.invokeHuman('ui_setViewMode', { mode: { kind: 'browse' } }, targetWin)
              }
              await ctx.core.invokeHuman(
                'tab_open',
                { sessionId: targetSessionId, url: input.url, activate: true },
                targetWin,
              )
            })().catch((error) => {
              ctx.core.onWarning('跨身份打开历史链接失败', {
                targetSessionId,
                error: error instanceof Error ? error.message : String(error),
              })
            })
          },
          copyUrl: () => {
            if (isAllowedNavigationUrl(input.url)) {
              ctx.sessionHost.clipboard.registerCopiedUrl({ url: input.url, fromSessionId: sessionId })
            }
            clipboard.writeText(input.url)
          },
          bookmarkUrl: () => {
            const scope =
              ctx.get('projection')?.getPreferences().defaultBookmarkScope === 'session' ? 'session' : 'global'
            run('bookmark_add', {
              scope,
              ...(scope === 'session' ? { sessionId } : {}),
              root: 'toolbar',
              title: (input.title ?? '').trim() || input.url,
              url: input.url,
            })
            run('notice_raise', { severity: 'info', message: '已收藏到书签栏' })
          },
          removeEntry: () => {
            void ctx.core
              .invokeHuman('history_remove', { entryId: input.entryId, sessionId }, windowId)
              .then((res) => {
                if (res.ok) ctx.windowManager.sendUiCommand(windowId, { type: 'history-reload' })
              })
              .catch((error) => {
                ctx.core.onWarning('删除浏览历史失败', {
                  entryId: input.entryId,
                  error: error instanceof Error ? error.message : String(error),
                })
              })
          },
        },
      })
      Menu.buildFromTemplate(template).popup({ window: state.host.window as unknown as BrowserWindow })
      return { ok: true }
    })
  },
}
