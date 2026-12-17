/**
 * Tier B `history`：会话隔离浏览历史落库与 search / clear / remove（3 条能力）。
 */
import type { Context, Plugin } from '@ginko/cordis'
import { GinkoError } from '@ginko/browser-core'
import type { CommandName } from '@ginko/contracts'
import { applyHistoryNavigation, applyHistoryTitle, type LastVisit } from '../../session-runtime/history-visit'

export const HISTORY_CAPABILITIES: readonly CommandName[] = ['history.search', 'history.clear', 'history.remove']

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

    ctx.capabilities.bind('history.search', (input) => {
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
    ctx.capabilities.bind('history.clear', async (input) => {
      const sessionId = requireSessionId(input)
      ctx.sessionHost.sessions.get(sessionId)
      const deletedCount = ctx.core.store.clearHistory(sessionId, input.fromTs)
      ctx.core.onAudit({ type: 'history_cleared', sessionId, deletedCount })
      broadcastSession(ctx, sessionId)
      return { deletedCount }
    })
    ctx.capabilities.bind('history.remove', async (input) => {
      const sessionId = requireSessionId(input)
      ctx.sessionHost.sessions.get(sessionId)
      if (!ctx.core.store.deleteHistoryEntry(input.entryId, sessionId)) {
        throw new GinkoError('NOT_FOUND', `历史记录不存在：${input.entryId}`)
      }
      ctx.core.onAudit({ type: 'history_entry_removed', sessionId, entryId: input.entryId })
      broadcastSession(ctx, sessionId)
      return { ok: true }
    })
  },
}
