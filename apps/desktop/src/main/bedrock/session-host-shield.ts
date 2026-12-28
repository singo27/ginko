/**
 * Bedrock 拦截层（Shield）生命周期、输入处理与状态同步（从 `session-host-reclaim` 拆出以守 400 行上限）。
 */
import type { Context } from './container'
import { ownerClientId } from '@ginko/browser-core'
import { logRecord } from '../diagnostics'
import { setBaseFocus } from '../window-focus'
import type { SessionHostService, ShieldInputResult } from './types'

export function handleShieldInput(
  host: SessionHostService,
  ctx: Context,
  windowId: string,
  kind: 'pointerdown' | 'keydown',
  at: number = Date.now(),
  options?: { immediate?: boolean },
): ShieldInputResult {
  const state = ctx.windowManager.windows.get(windowId)
  const tabId = state?.host.shieldTab ?? null
  if (state === undefined || tabId === null) return { action: 'proceed' }
  if (kind === 'pointerdown' && options?.immediate !== true && state.host.consumeActivationGrace(at)) {
    let clientName: string | undefined
    try {
      const record = host.tabs.get(tabId)
      const clientId = ownerClientId(record.owner) ?? record.lend?.clientId
      clientName = clientId === undefined ? undefined : (ctx.core.pairing.get(clientId)?.displayName ?? undefined)
    } catch {
      // 标签已销毁
    }
    ctx.core.logger?.write(
      logRecord(
        {
          level: 'info',
          subsystem: 'tab.runtime',
          event: 'shield.activation-grace',
          msg: '窗口激活首击：仅提示',
          data: { kind },
        },
        { windowId, tabId },
      ),
    )
    try {
      state.host.shieldWebContents?.send('ginko:shield-hint', { clientName })
    } catch {
      // shield 已销毁
    }
    return clientName === undefined ? { action: 'hint' } : { action: 'hint', clientName }
  }
  ctx.core.onAudit({ type: 'shield_input', tabId, kind })
  try {
    const record = host.tabs.get(tabId)
    if (record.owner !== 'human') {
      void host.takeOverTab(windowId, tabId).catch((error: unknown) => ctx.windowManager.reportError(windowId, error))
      return { action: 'proceed' }
    }
  } catch {
    // 交给下方收回兜底
  }
  void host.reclaimTab(windowId, tabId, 'human_input').catch((error: unknown) => {
    ctx.windowManager.reportError(windowId, error)
  })
  return { action: 'proceed' }
}

export function handleActiveTabChanged(host: SessionHostService, ctx: Context, windowId: string, tabId: string): void {
  const state = ctx.windowManager.windows.get(windowId)
  if (state === undefined) return
  const hadShield = state.host.shieldTab !== null
  if (hadShield && state.host.shieldTab !== tabId) state.host.detachShield()
  const record = host.tabs.get(tabId)
  const needsShield = record.lend?.status === 'active' || (record.owner !== 'human' && record.render === 'visible')
  if (needsShield) {
    attachShieldFor(host, ctx, windowId, tabId)
    setBaseFocus(state, 'shield')
    pushShieldState(host, ctx, windowId)
  } else if (hadShield || state.record?.focus[0] === 'shield') {
    if (state.record !== undefined) setBaseFocus(state, 'page')
  }
  ctx.windowManager.applyPlan(windowId)
}

export function attachShieldFor(host: SessionHostService, ctx: Context, windowId: string, tabId: string): void {
  const state = ctx.windowManager.windows.get(windowId)
  if (state === undefined || state.sessionId === null) return
  const record = host.tabs.get(tabId)
  if (record.sessionId !== state.sessionId) return
  if (host.sessionRuntime.get(state.sessionId)?.getActiveEntry()?.tabId !== tabId) return
  state.host.attachShield(tabId)
  pushShieldState(host, ctx, windowId)
}

export function pushShieldState(host: SessionHostService, ctx: Context, windowId: string): void {
  const state = ctx.windowManager.windows.get(windowId)
  const tabId = state?.host.shieldTab ?? null
  if (state === undefined || tabId === null) return
  let clientName = '客户端'
  try {
    const record = host.tabs.get(tabId)
    const clientId = ownerClientId(record.owner) ?? record.lend?.clientId
    clientName = clientId === undefined ? clientName : (ctx.core.pairing.get(clientId)?.displayName ?? clientName)
  } catch {
    // 标签已销毁
  }
  const action = host.getAgentAction(tabId)?.action ?? '操作中'
  try {
    if (typeof state.host.updateShieldState === 'function') {
      state.host.updateShieldState({ clientName, action, visible: true })
    } else {
      state.host.shieldWebContents?.send('ginko:shield-state', { clientName, action, visible: true })
    }
  } catch {
    // shield 已销毁
  }
}
