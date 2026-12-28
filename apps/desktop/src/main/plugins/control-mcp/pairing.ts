/**
 * 配对：列出 / 创建 / 吊销（吊销时断开 MCP 连接），以及启动期历史伴生凭据净化。
 */
import type { Context } from '../../bedrock/api'
import type { PairingRecord } from '@ginko/browser-core'
import type { ExternalHarnessKind } from '@ginko/desktop-contracts'
import { isCompanionPairing } from '@ginko/control-plane'
import type { McpServerService } from '../../bedrock/api'

const COMPANION_HEARTBEAT_CAPABILITY = 'rpa_companion_reportState'

function hasCompanionHeartbeatGrant(ctx: Context, clientId: string): boolean {
  const listGrants = ctx.core.store?.listGrants
  if (typeof listGrants !== 'function') return false
  for (const grant of listGrants.call(ctx.core.store, clientId)) {
    try {
      const caps: unknown = JSON.parse(grant.capabilitiesJson)
      if (Array.isArray(caps) && caps.includes(COMPANION_HEARTBEAT_CAPABILITY)) return true
    } catch {
      // 忽略损坏 JSON
    }
  }
  return false
}

/** 识别伴生凭据（含 0032 之前以 `generic` 落库但持有伴生专属心跳能力的历史凭据）。 */
export function isCompanionOrLegacyPairing(ctx: Context, record: PairingRecord): boolean {
  if (isCompanionPairing(record)) return true
  return record.harnessKind === 'generic' && hasCompanionHeartbeatGrant(ctx, record.clientId)
}

/**
 * 启动期清理孤儿与历史遗留伴生凭据：
 * 伴生进程每次启动都会签发新令牌，因此启动前已存在于存储中的伴生凭据（含老版本以 `generic` 写入的记录）
 * 均为前序进程残留；统一吊销其未失效 Grant 并移除凭据行（只追加审计日志保持完整）。
 */
export function cleanupLegacyCompanionPairings(ctx: Context): number {
  let cleaned = 0
  for (const record of ctx.core.pairing.list()) {
    if (!isCompanionOrLegacyPairing(ctx, record)) continue
    if (record.revokedAt === null) {
      try {
        ctx.core.pairing.revoke(record.clientId)
      } catch {
        // 忽略并发回收
      }
      for (const grant of ctx.core.grants.listForClient(record.clientId)) {
        if (grant.revokedAt === undefined) {
          try {
            ctx.core.grants.revoke(grant.id)
          } catch {
            // 忽略已撤销 Grant
          }
        }
      }
    }
    try {
      ctx.core.pairing.delete(record.clientId)
      cleaned += 1
    } catch {
      // 存储未实现或已删除
    }
  }
  return cleaned
}

export async function listPairings(
  ctx: Context,
): Promise<{ pairings: import('@ginko/desktop-contracts').PairingSummary[] }> {
  return {
    pairings: ctx.core.pairing
      .list()
      .filter((record: PairingRecord) => !isCompanionOrLegacyPairing(ctx, record))
      .map((record: PairingRecord) => ({
        clientId: record.clientId,
        displayName: record.displayName,
        harnessKind: record.harnessKind,
        createdAt: record.createdAt,
        lastSeenAt: record.lastSeenAt,
        revokedAt: record.revokedAt,
      })),
  }
}

export async function createPairing(
  ctx: Context,
  input: {
    displayName: string
    harnessKind: ExternalHarnessKind
  },
): Promise<{ clientId: string; token: string; tokenSha256: string }> {
  const created = ctx.core.pairing.create(input)
  ctx.core.onAudit({ type: 'pairing_created', clientId: created.pairing.clientId })
  ctx.windowManager.broadcastAll()
  return {
    clientId: created.pairing.clientId,
    token: created.token,
    tokenSha256: created.pairing.tokenSha256,
  }
}

export async function revokePairing(
  ctx: Context,
  mcpServer: McpServerService,
  clientId: string,
): Promise<{ ok: true }> {
  ctx.core.pairing.revoke(clientId)
  mcpServer.disconnectClient(clientId)
  // S7：吊销配对立即撤销全部有效 Grant、作废待决/已批未消费确认卡、收回借出标签并关闭该客户端自有 ②/③ 标签。
  for (const grant of ctx.core.grants.listForClient(clientId)) {
    if (grant.revokedAt === undefined) {
      try {
        ctx.core.grants.revoke(grant.id)
      } catch {
        // 已撤销或并发回收
      }
    }
  }
  for (const card of ctx.core.confirmations.listPending()) {
    if (card.clientId === clientId) ctx.core.confirmations.supersede(card.id)
  }
  for (const runtime of ctx.sessionHost.sessionRuntime.allRuntimes()) {
    for (const entry of [...runtime.list()]) {
      if (entry.owner !== 'human' && entry.owner.clientId === clientId) {
        ctx.sessionHost.leases?.revoke?.(entry.tabId)
        ctx.writeGateSource.supersedeForTab(entry.tabId)
        ctx.windowManager.decisions?.supersedeByScope?.({ tabId: entry.tabId }, 'pairing_revoked')
        try {
          ctx.sessionHost.tabGuard.cdp?.(entry.tabId)?.beginDrain?.()
        } catch {
          // 忽略已分离 CDP
        }
        try {
          if (typeof ctx.sessionHost.tabs.has !== 'function' || ctx.sessionHost.tabs.has(entry.tabId)) {
            ctx.sessionHost.tabs.closeClientTab(entry.tabId, clientId)
          }
        } catch {
          // 忽略已注销登记
        }
        try {
          if (typeof runtime.closeClientTabView === 'function') {
            runtime.closeClientTabView(entry.tabId)
          } else {
            runtime.closeTab(entry.tabId)
          }
        } catch {
          // 忽略已关闭视图
        }
        try {
          ctx.sessionHost.tabGuard.disposeTab(entry.tabId)
        } catch {
          // 忽略已分离 CDP
        }
        ctx.emit('ginko:tab/changed', entry.sessionId, entry.tabId)
        continue
      }
      let lend
      try {
        lend = ctx.sessionHost.tabs.get(entry.tabId).lend
      } catch {
        continue
      }
      if (lend === undefined || lend.clientId !== clientId) continue
      if (lend.status === 'active' || lend.status === 'suspended' || lend.status === 'reclaiming') {
        const windowId = ctx.windowManager.windowIdShowingSession(entry.sessionId) ?? ''
        await ctx.sessionHost.reclaimTab(windowId, entry.tabId, 'menu').catch(() => {})
      } else if (lend.status === 'requested') {
        ctx.sessionHost.tabs.finishReclaim(entry.tabId)
      }
    }
  }
  ctx.emit('ginko:pairing/revoked', clientId)
  ctx.core.onAudit({ type: 'pairing_revoked', clientId })
  ctx.windowManager.broadcastAll()
  return { ok: true }
}

/** 彻底删除已吊销的配对凭据（仅允许已吊销项；历史只追加审计日志保持不变）。 */
export async function deletePairing(ctx: Context, clientId: string): Promise<{ ok: true }> {
  ctx.core.pairing.delete(clientId)
  ctx.core.onAudit({ type: 'pairing_deleted', clientId })
  ctx.windowManager.broadcastAll()
  return { ok: true }
}
