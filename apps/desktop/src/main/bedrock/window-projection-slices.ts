/**
 * 投影切片组装辅助（从 `projection-composer.ts` 拆出，零循环依赖）。
 */
import type { Context } from '@ginko/cordis'
import type { Session } from '@ginko/browser-core'
import type { AgentTabSummary, SessionSummary, TabSummary } from '@ginko/desktop-contracts'
import type { SessionTabRuntime } from '../session-runtime'
import type { ProjectionDomainCache } from './projection-cache'
import { listSessionsOf } from './session-host-queries'
import { enrichHumanTabSummary } from './tab-summary'
import type { SessionSummarySliceFn } from './types'

export function buildHumanTabSummariesOf(
  ctx: Context,
  sessionId: string | null,
  runtime: SessionTabRuntime | null | undefined,
): TabSummary[] {
  if (!sessionId || runtime === null || runtime === undefined) return []
  const core = ctx.core
  const host = ctx.sessionHost
  return runtime.summaries(sessionId).map((tab) => {
    try {
      const enriched = enrichHumanTabSummary(
        tab,
        host.tabs.get(tab.tabId),
        (id) => core.pairing.get(id)?.displayName ?? id,
      )
      const action = host.getAgentAction(tab.tabId)
      return action !== undefined && core.clock.now() - action.at < 15_000
        ? { ...enriched, agentAction: action.action }
        : enriched
    } catch {
      return tab
    }
  })
}

export function buildAgentTabSummariesOf(
  ctx: Context,
  sessionId: string | null,
  runtime: SessionTabRuntime | null | undefined,
): AgentTabSummary[] {
  if (!sessionId || runtime === null || runtime === undefined) return []
  const core = ctx.core
  const host = ctx.sessionHost
  return runtime
    .listClientTabs(sessionId)
    .filter((e) => host.tabs.has(e.tabId))
    .map((entry) => {
      const clientId = entry.owner === 'human' ? 'human' : entry.owner.clientId
      const action = host.getAgentAction(entry.tabId)
      return {
        tabId: entry.tabId,
        sessionId: entry.sessionId,
        clientId,
        clientName: core.pairing.get(clientId)?.displayName ?? clientId,
        render: entry.render,
        title: entry.title === '' ? '新标签页' : entry.title,
        url: entry.url,
        loading: entry.loading,
        active: runtime.getActiveEntry()?.tabId === entry.tabId,
        needsHuman: entry.needsHuman,
        ...(action !== undefined && core.clock.now() - action.at < 15_000 ? { agentAction: action.action } : {}),
      }
    })
}

export function composeSessionSummariesOf(
  ctx: Context,
  cache: ProjectionDomainCache,
  sessionSlices: readonly SessionSummarySliceFn[],
  sessionSliceEpoch: number,
): SessionSummary[] {
  const canPreload = ctx.sessionHost.proxyBlocked instanceof Set
  const rawSessions = canPreload ? cache.listSessions(ctx.core.store, sessionSliceEpoch) : null
  if (sessionSlices.length === 0) {
    return rawSessions !== null ? listSessionsOf(ctx.sessionHost, ctx, rawSessions) : ctx.sessionHost.listSessions()
  }
  const records = rawSessions ?? cache.listSessions(ctx.core.store, sessionSliceEpoch)
  const sessionsById = new Map<string, Session>(records.map((record) => [record.id, record]))
  let sessions =
    rawSessions !== null ? listSessionsOf(ctx.sessionHost, ctx, rawSessions) : ctx.sessionHost.listSessions()
  for (const slice of sessionSlices) {
    sessions = sessions.map((summary) => {
      const record = sessionsById.get(summary.id) ?? ctx.core.store.getSession(summary.id)
      if (record === null) return summary
      try {
        return slice(record, summary)
      } catch (error) {
        ctx.core.onWarning('session 投影切片执行失败（已隔离）', {
          sessionId: summary.id,
          error: error instanceof Error ? error.message : String(error),
        })
        return summary
      }
    })
  }
  return sessions
}
