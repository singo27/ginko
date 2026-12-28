/**
 * 设备权限裁决（Tier A，2 条能力）：本次运行 / 仅这次 / 5 分钟拒绝 TTL。
 */
import type { Context, Plugin } from '../../bedrock/api'
import { GinkoError, type PermissionKind } from '@ginko/browser-core'
import type { CommandName, DecisionResolution, DevicePermissionKind } from '@ginko/desktop-contracts'
import { PERMISSION_PROMPT_TIMEOUT_MS } from '../../../adapters/partition'
import { permissionLabel } from '../../bedrock/api'
import { runSystemEventFrame } from '../../event/cause'

export const PERMISSIONS_CAPABILITIES = [
  'permission_list',
  'permission_revoke',
] as const satisfies readonly CommandName[]

export const PERMISSION_DENIAL_TTL_MS = 5 * 60_000

function permissionKey(sessionId: string, origin: string, permission: PermissionKind): string {
  return `${sessionId}|${origin}|${permission}`
}

function isPermissionDenied(denials: Map<string, number>, key: string): boolean {
  const until = denials.get(key)
  if (until === undefined) return false
  if (until <= Date.now()) {
    denials.delete(key)
    return false
  }
  return true
}

function clearKeysWithPrefix(target: Set<string> | Map<string, number>, prefix: string): void {
  if (target instanceof Set) {
    for (const key of [...target]) {
      if (key.startsWith(prefix)) target.delete(key)
    }
    return
  }
  for (const key of [...target.keys()]) {
    if (key.startsWith(prefix)) target.delete(key)
  }
}

function hasKeyWithPrefix(target: ReadonlySet<string>, prefix: string): boolean {
  for (const key of target) {
    if (key.startsWith(prefix)) return true
  }
  return false
}

function isControlledPermissionContext(ctx: Context, sessionId: string, webContentsId: number | undefined): boolean {
  if (webContentsId !== undefined) return ctx.sessionHost.isControlledWebContents(webContentsId)
  const tabs = ctx.sessionHost.tabs?.list?.(sessionId)
  if (!Array.isArray(tabs)) return false
  return tabs.some((tab) => tab.owner !== 'human' || tab.lend?.status === 'active')
}

function resolvePermissionSessionId(ctx: Context, requested?: string): string {
  if (typeof requested === 'string' && requested !== '') {
    ctx.sessionHost.sessions.get(requested)
    return requested
  }
  const windowId = ctx.windowManager.focusedWindowId()
  const sessionId = windowId === null ? null : (ctx.windowManager.windows.get(windowId)?.sessionId ?? null)
  if (sessionId === null) throw new GinkoError('INVALID_INPUT', '缺少 sessionId（当前没有活动身份）')
  return sessionId
}

async function requestPermission(
  ctx: Context,
  grants: Set<string>,
  onceGrants: Set<string>,
  denials: Map<string, number>,
  args: { sessionId: string; origin: string; permission: PermissionKind; webContentsId?: number },
): Promise<boolean> {
  const key = permissionKey(args.sessionId, args.origin, args.permission)
  if (isControlledPermissionContext(ctx, args.sessionId, args.webContentsId)) return false
  if (grants.has(key)) return true
  if (isPermissionDenied(denials, key)) return false
  const windowId =
    (args.webContentsId !== undefined ? ctx.windowManager.windowIdForWebContents(args.webContentsId) : null) ??
    ctx.windowManager.windowIdShowingSession(args.sessionId) ??
    ctx.windowManager.focusedWindowId()
  if (windowId === null) return false
  return await new Promise<boolean>((resolve) => {
    runSystemEventFrame('requestPermission', { sessionId: args.sessionId, windowId }, () => {
      ctx.windowManager.openDecision(
        windowId,
        {
          band: 'modal',
          content: { key: 'decision' },
          decision: {
            kind: 'security',
            title: '网站请求使用设备权限',
            message: `${args.origin} 请求${permissionLabel(args.permission)}`,
            detail: '默认拒绝；只在你信任该站点时放行。选择「始终允许」会写入当前身份策略，随时可在站点权限面板撤销。',
            actions: [
              { id: 'allow-once', label: '仅这次允许', tone: 'primary' },
              { id: 'allow-run', label: '本次运行允许', tone: 'default' },
              { id: 'allow-always', label: '此身份对此站点始终允许', tone: 'default' },
              { id: 'deny', label: '拒绝', tone: 'danger', isDefault: true },
            ],
            timeoutMs: PERMISSION_PROMPT_TIMEOUT_MS - 5_000,
          },
        },
        (resolution: DecisionResolution) => {
          if (resolution.actionId === 'allow-once') {
            onceGrants.add(key)
            resolve(true)
          } else if (resolution.actionId === 'allow-run') {
            grants.add(key)
            resolve(true)
          } else if (resolution.actionId === 'allow-always') {
            ctx.sessionHost.persistDevicePermission(args.sessionId, args.origin, args.permission)
            grants.add(key)
            resolve(true)
          } else if (resolution.actionId === 'deny') {
            denials.set(key, Date.now() + PERMISSION_DENIAL_TTL_MS)
            resolve(false)
          } else {
            resolve(false)
          }
        },
        {
          capability: 'permission',
          tier: 'system',
          paramsRedacted: { origin: args.origin, permission: args.permission },
        },
      )
    })
  })
}

export const permissionsPlugin: Plugin = {
  name: 'permissions',
  inject: ['core', 'capabilities', 'sessionHost', 'windowManager', 'permissionBroker'],
  apply(ctx: Context) {
    const permissionGrants = new Set<string>()
    const permissionOnceGrants = new Set<string>()
    const permissionDenials = new Map<string, number>()

    ctx.permissionBroker.useProvider({
      check: ({ sessionId, origin, permission, webContentsId }) => {
        // I10 / S4：受控标签（②③ / 借出 ①）及存在受控标签时的无 webContents 上下文绝不静默继承人已放行的设备权限。
        if (isControlledPermissionContext(ctx, sessionId, webContentsId)) return false
        const key = permissionKey(sessionId, origin, permission)
        if (permissionGrants.has(key) || permissionOnceGrants.has(key)) return true
        const record = ctx.core.store.getSession(sessionId)
        if (!record) return false
        const allowed = record.policy.devicePermissions[origin]
        return allowed !== undefined && allowed.includes(permission)
      },
      request: (args) => requestPermission(ctx, permissionGrants, permissionOnceGrants, permissionDenials, args),
    })

    ctx.on('ginko:tab/did-navigate', (sessionId, _tabId, _url, _title, isTopLevel) => {
      if (isTopLevel) clearKeysWithPrefix(permissionOnceGrants, `${sessionId}|`)
    })
    ctx.on('ginko:session/will-delete', (sessionId) => {
      const prefix = `${sessionId}|`
      clearKeysWithPrefix(permissionGrants, prefix)
      clearKeysWithPrefix(permissionOnceGrants, prefix)
      clearKeysWithPrefix(permissionDenials, prefix)
    })

    ctx.capabilities.bind('permission_list', (input) => {
      const sessionId = resolvePermissionSessionId(ctx, input.sessionId)
      const session = ctx.sessionHost.sessions.get(sessionId)
      return {
        grants: Object.entries(session.policy.devicePermissions)
          .map(([origin, permissions]) => ({ origin, permissions: [...permissions] }))
          .sort((left, right) => (left.origin < right.origin ? -1 : left.origin > right.origin ? 1 : 0)),
      }
    })
    ctx.capabilities.bind('permission_revoke', (input) => {
      const sessionId = resolvePermissionSessionId(ctx, input.sessionId)
      const session = ctx.sessionHost.sessions.get(sessionId)
      const current = session.policy.devicePermissions
      const originPrefix = `${sessionId}|${input.origin}|`
      const exactKey =
        input.permission !== undefined ? permissionKey(sessionId, input.origin, input.permission) : undefined
      const hasPersistedOrigin = input.origin in current
      const hasPersisted =
        hasPersistedOrigin &&
        (input.permission === undefined || (current[input.origin] ?? []).includes(input.permission))
      const hasInMemory =
        exactKey !== undefined
          ? permissionGrants.has(exactKey) || permissionOnceGrants.has(exactKey)
          : hasKeyWithPrefix(permissionGrants, originPrefix) || hasKeyWithPrefix(permissionOnceGrants, originPrefix)
      if (!hasPersisted && !hasInMemory) {
        throw new GinkoError('NOT_FOUND', `该站点没有已授权的设备权限：${input.origin}`)
      }
      if (hasPersisted) {
        const next: Record<string, DevicePermissionKind[]> = { ...current }
        if (input.permission === undefined) {
          delete next[input.origin]
        } else {
          const remaining = (current[input.origin] ?? []).filter((item) => item !== input.permission)
          if (remaining.length > 0) next[input.origin] = remaining
          else delete next[input.origin]
        }
        ctx.sessionHost.sessions.update(sessionId, { policy: { ...session.policy, devicePermissions: next } })
      }
      if (exactKey !== undefined) {
        permissionGrants.delete(exactKey)
        permissionOnceGrants.delete(exactKey)
        permissionDenials.delete(exactKey)
      } else {
        clearKeysWithPrefix(permissionGrants, originPrefix)
        clearKeysWithPrefix(permissionOnceGrants, originPrefix)
        clearKeysWithPrefix(permissionDenials, originPrefix)
      }
      ctx.core.onAudit({
        type: 'permission_revoked',
        sessionId,
        origin: input.origin,
        permission: input.permission ?? 'all',
      })
      ctx.windowManager.broadcastAll()
      return { ok: true }
    })
  },
}
