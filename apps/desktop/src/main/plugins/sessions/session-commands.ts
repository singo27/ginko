/**
 * 会话生命周期：列表 / 状态 / 创建更新删除 / 切换；删除时经删除事务吊销 Grant。
 */
import { Menu, type BrowserWindow } from 'electron'
import type { Context } from '../../bedrock/api'
import {
  asGinkoError,
  GinkoError,
  isGinkoError,
  normalizeProxyConfig,
  resolveSessionUserAgent,
  type Session,
} from '@ginko/browser-core'
import type { DecisionResolution } from '@ginko/desktop-contracts'
import { applyProxySinkhole, toElectronProxy } from '../../bedrock/api'
import { inspectSessionExposure } from './inspect-exposure'

async function performDeleteSession(ctx: Context, windowId: string, sessionId: string): Promise<void> {
  const windows = ctx.windowManager
  const host = ctx.sessionHost
  const state = windows.requireWindow(windowId)
  const session = host.sessions.get(sessionId)
  const otherSession = ctx.core.store
    .listSessions()
    .filter((candidate) => candidate.id !== sessionId)
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt)[0]
  await ctx.serial('ginko:session/will-delete', sessionId)
  await host.sessions.deleteSession(sessionId, {
    revokeSessionLeases: (id) => {
      for (const tab of host.tabs.listBySession(id)) host.leases.revoke(tab.tabId)
      host.sessionLocks.revokeSession(id)
    },
    destroySessionTabs: async (id) => {
      const runtime = host.sessionRuntime.get(id)
      if (runtime !== null) {
        for (const entry of runtime.listAllForSession(id)) host.tabGuard.disposeTab(entry.tabId)
      }
      host.sessionRuntime.destroySession(id)
      const electronSession = host.electronSessions.get(id)
      if (electronSession !== undefined) {
        host.tabGuard.untrackSession(electronSession)
      }
      host.electronSessions.delete(id)
    },
    clearPartitionData: async (id) => {
      await host.partitions.destroyPartitionData({ id })
    },
    clearAuthCache: async () => {
      // destroyPartitionData 已同时调用 clearAuthCache；此处保持端口语义完整
    },
    getLiveStoragePath: (id) => host.partitions.getLiveStoragePath(id),
    revokeSessionGrants: (id) => {
      ctx.core.grants.revokeForSession(id)
    },
    onWarning: (message, details) => ctx.core.onWarning(message, details),
  })
  ctx.core.onAudit({ type: 'session_deleted', sessionId, hadAccountHint: session.accountHint !== undefined })
  if (state.sessionId === sessionId) {
    state.sessionId = null
    if (otherSession) await windows.activateSession(state, otherSession.id)
  }
  windows.broadcastAll()
}

export function bindSessionCommands(ctx: Context): void {
  const host = ctx.sessionHost
  const windows = ctx.windowManager
  ctx.capabilities.bind('session_list', () => ({ sessions: host.listSessions() }))
  ctx.capabilities.bind('session_status', (input) => {
    const session = host.sessions.get(input.sessionId)
    const summary = host.listSessions().find((item) => item.id === input.sessionId)
    if (summary === undefined) throw new GinkoError('NOT_FOUND', `会话不存在：${input.sessionId}`)
    const runtime = host.sessionRuntime.get(input.sessionId)
    const tabs = runtime?.tabCounts() ?? { human: 0, clientVisible: 0, clientBackground: 0 }
    const locks = host.sessionLocks.stats(input.sessionId)
    const writeGate = host.getWriteGateStatus(input.sessionId)
    return {
      session: summary,
      locks,
      tabs,
      evaluate: session.policy.evaluate === true,
      writeGate,
    }
  })
  ctx.capabilities.bind('session_setAllowEvaluate', async (input) =>
    host.sessionLocks.withSessionLock(input.sessionId, 'identity', () => {
      if (host.sessions.isBound(input.sessionId)) {
        throw new GinkoError('GRANT_DENIED', '存在业务实体绑定的会话永久禁用 page_evaluate（I21）', {
          sessionId: input.sessionId,
        })
      }
      const session = host.sessions.get(input.sessionId)
      host.sessions.update(input.sessionId, { policy: { ...session.policy, evaluate: input.allow } })
      windows.broadcastAll()
      return { ok: true }
    }),
  )
  ctx.capabilities.bind('session_create', async (input, invocation) => {
    const session = await host.createSessionInternal({
      name: input.name,
      ...(input.color !== undefined ? { color: input.color as Session['color'] } : {}),
      ...(input.accountHint !== undefined ? { accountHint: input.accountHint } : {}),
      ...(input.proxy !== undefined ? { proxy: normalizeProxyConfig(input.proxy) } : {}),
      ...(input.userAgent !== undefined ? { userAgent: input.userAgent } : {}),
    })
    if (invocation.clientId === 'human' && invocation.windowId !== '' && windows.windows.has(invocation.windowId)) {
      await windows.switchSession(invocation.windowId, session.id)
    }
    windows.broadcastAll()
    return { sessionId: session.id }
  })
  ctx.capabilities.bind('session_update', async (input) =>
    host.sessionLocks.withSessionLock(input.sessionId, 'identity', async () => {
      const current = host.sessions.get(input.sessionId)
      const patch = {
        ...(input.patch.name !== undefined ? { name: input.patch.name } : {}),
        ...(input.patch.color !== undefined ? { color: input.patch.color as Session['color'] } : {}),
        ...(input.patch.accountHint !== undefined ? { accountHint: input.patch.accountHint } : {}),
        ...(input.patch.userAgent !== undefined ? { userAgent: input.patch.userAgent } : {}),
        ...(input.patch.proxy !== undefined ? { proxy: normalizeProxyConfig(input.patch.proxy) } : {}),
      }
      const updated = host.sessions.update(input.sessionId, patch)
      ctx.emit('ginko:session/updated', updated, current)
      if (input.patch.proxy !== undefined) {
        const electronSession = host.electronSessions.get(input.sessionId)
        if (electronSession) {
          try {
            const effective = ctx.proxyResolver.resolve(updated)
            await electronSession.setProxy(toElectronProxy(effective.config))
            await electronSession.closeAllConnections()
            host.proxyBlocked.delete(input.sessionId)
            host.sessionRuntime.get(input.sessionId)?.applyWebRtcForSession(input.sessionId, effective.config.mode)
            ctx.core.onAudit({ type: 'session_proxy_changed', sessionId: input.sessionId })
          } catch (error) {
            await applyProxySinkhole(electronSession)
            host.proxyBlocked.add(input.sessionId)
            host.sessionRuntime.get(input.sessionId)?.applyWebRtcForSession(input.sessionId, 'fixed_servers')
            ctx.core.onAudit({ type: 'session_proxy_blocked', sessionId: input.sessionId })
            const safe = isGinkoError(error)
              ? error
              : new GinkoError('STAGE_UNAVAILABLE', '代理应用失败，已阻断该身份', {
                  sessionId: input.sessionId,
                  reason: 'proxy_blocked',
                })
            windows.reportError(windows.focusedWindowId(), safe)
            windows.broadcastAll()
            throw asGinkoError(safe)
          }
        }
      }
      if (input.patch.userAgent !== undefined && current.userAgent !== updated.userAgent) {
        const electronSession = host.electronSessions.get(input.sessionId)
        if (electronSession) {
          const native = host.partitions.getNativeUserAgent(input.sessionId)
          if (native === null) {
            throw new GinkoError('STAGE_UNAVAILABLE', `会话 ${input.sessionId} 缺少挂载时捕获的内置 User-Agent`)
          }
          const applied = resolveSessionUserAgent(updated.userAgent, native, {
            hideClientToken: ctx.projection.getPreferences().hideClientUserAgent === true,
          })
          if (applied === '') {
            throw new GinkoError('STAGE_UNAVAILABLE', `会话 ${input.sessionId} 无法解析默认 User-Agent`)
          }
          electronSession.setUserAgent(applied)
          host.sessionRuntime.get(input.sessionId)?.applyUserAgentForSession(input.sessionId, applied)
        }
      }
      windows.broadcastAll()
      return { ok: true }
    }),
  )
  ctx.capabilities.bind('session_delete', async (input, invocation) => {
    windows.requireWindow(invocation.windowId)
    const session = host.sessions.get(input.sessionId)
    const decisionId = windows.openDecision(
      invocation.windowId,
      {
        band: 'modal',
        content: { key: 'decision' },
        decision: {
          kind: 'security',
          title: '删除身份',
          message: `将删除「${session.name}」及其本地数据。`,
          detail: '这会关闭该身份的全部标签并清除分区数据，无法撤销。',
          actions: [
            { id: 'delete', label: '删除身份', tone: 'danger' },
            { id: 'cancel', label: '取消', tone: 'default', isDefault: true },
          ],
        },
      },
      async (resolution: DecisionResolution) => {
        if (resolution.actionId !== 'delete') return
        await performDeleteSession(ctx, invocation.windowId, input.sessionId)
      },
      { capability: 'session_delete', tier: 'human-only' },
    )
    return { ok: true, pending: true, decisionId }
  })
  ctx.capabilities.bind('session_switch', (input, invocation) =>
    windows.switchSession(invocation.windowId, input.sessionId),
  )
  ctx.capabilities.bind('session_togglePin', (input) => {
    const current = host.sessions.get(input.sessionId)
    const updated = host.sessions.togglePin(input.sessionId)
    ctx.emit('ginko:session/updated', updated, current)
    windows.broadcastAll()
    return { pinned: updated.pinned }
  })
  ctx.capabilities.bind('session_reorder', (input) => {
    const current = host.sessions.get(input.sessionId)
    host.sessions.reorder(input.sessionId, input.toIndex)
    const updated = host.sessions.get(input.sessionId)
    ctx.emit('ginko:session/updated', updated, current)
    windows.broadcastAll()
    return { ok: true }
  })
  ctx.shellUi.handle('session_showMenu', (input, invocation) => {
    const state = windows.requireWindow(invocation.windowId)
    const target = host.sessions.get(input.sessionId)
    const ordered = host.sessions.listOrdered()
    const index = ordered.findIndex((item) => item.id === input.sessionId)
    const canMoveUp = index > 0 && ordered[index - 1]?.pinned === target.pinned
    const canMoveDown = index >= 0 && index < ordered.length - 1 && ordered[index + 1]?.pinned === target.pinned
    const sessionId = input.sessionId
    const windowId = invocation.windowId
    Menu.buildFromTemplate([
      {
        label: target.pinned ? '取消固定' : '固定到顶部',
        click: () => ctx.core.runHuman('session_togglePin', { sessionId }, windowId),
      },
      { type: 'separator' },
      {
        label: '上移',
        enabled: canMoveUp,
        click: () => ctx.core.runHuman('session_reorder', { sessionId, toIndex: index - 1 }, windowId),
      },
      {
        label: '下移',
        enabled: canMoveDown,
        click: () => ctx.core.runHuman('session_reorder', { sessionId, toIndex: index + 1 }, windowId),
      },
      { type: 'separator' },
      {
        label: '在新窗口打开',
        click: () => ctx.core.runHuman('app_newWindow', { sessionId }, windowId),
      },
      {
        label: '编辑身份…',
        click: () =>
          ctx.core.runHuman(
            'ui_openSurface',
            { surface: { band: 'modal', content: { key: 'identity-editor', props: { mode: 'edit', sessionId } } } },
            windowId,
          ),
      },
      { type: 'separator' },
      {
        label: '删除身份…',
        click: () => ctx.core.runHuman('session_delete', { sessionId }, windowId),
      },
    ]).popup({ window: state.host.window as unknown as BrowserWindow })
    return { ok: true }
  })
  ctx.capabilities.bind('session_inspectExposure', (input) =>
    inspectSessionExposure(
      {
        sessions: host.sessions,
        getElectronSession: (sessionId) => host.electronSessions.get(sessionId),
        proxyBlocked: host.proxyBlocked,
        getNativeUserAgent: (sessionId) => host.partitions.getNativeUserAgent(sessionId),
        hideClientUserAgent: ctx.projection.getPreferences().hideClientUserAgent === true,
        getPageRuntime: (sessionId) => host.sessionRuntime.get(sessionId),
        resolveProxy: (session) => ctx.proxyResolver.resolve(session),
        onAudit: (event) => ctx.core.onAudit(event),
      },
      input,
    ),
  )
}
