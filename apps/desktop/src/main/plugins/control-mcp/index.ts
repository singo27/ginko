/**
 * 控制面配对 / 确认卡 / Grant 与本机 MCP Server（Tier A，23 条能力，`provide: mcpServer`）。
 */
import { FiberState, type Context, type Plugin } from '../../bedrock/api'
import { isCompanionPairing } from '@ginko/control-plane'
import type { CommandName } from '@ginko/desktop-contracts'
import { McpServer } from '../../../adapters/mcp/mcp-server'
import { logRecord } from '../../diagnostics'
import type { McpServerService } from '../../bedrock/api'
import { inspectCliPathStatus, installCliPath, resolveCliPathEnv, uninstallCliPath } from './cli-path'
import {
  approveConfirmation,
  confirmationStatus,
  executeConfirmation,
  listConfirmations,
  rejectConfirmation,
} from './confirmations'
import {
  createAdminGrant,
  listAdminGrants,
  listClientGrants,
  listExposedGrantCapabilities,
  requestGrant,
  revokeAdminGrant,
  revokeGrant,
} from './grants'
import { buildMcpHttpStatus, clearMcpRuntimeFile, setMcpHttpPort, syncMcpRuntimeFile } from './http-port'
import { cleanupLegacyCompanionPairings, createPairing, deletePairing, listPairings, revokePairing } from './pairing'
import { applyRouterSkillSync, buildGinkoOverview, getPkgSkill, getRouterSkillSyncStatus, SkillCatalog } from './skills'

export const CONTROL_MCP_CAPABILITIES = [
  'pairing_list',
  'pairing_create',
  'pairing_revoke',
  'pairing_delete',
  'confirmation_list',
  'confirmation_approve',
  'confirmation_reject',
  'confirmation_status',
  'confirmation_execute',
  'grant_list',
  'grant_capabilities',
  'ginko_overview',
  'pkg_skill',
  'grant_request',
  'grant_revoke',
  'grant_admin_list',
  'grant_admin_create',
  'grant_admin_revoke',
  'mcp_setHttpPort',
  'cli_status',
  'cli_installPath',
  'cli_uninstallPath',
  'skill_sync_status',
  'skill_sync_apply',
] as const satisfies readonly CommandName[]

const NOOP_MCP: McpServerService = {
  disconnectClient() {},
  async stop() {},
}

function createMcpServer(ctx: Context, recentActivityAt: Map<string, number>, skillCatalog: SkillCatalog): McpServer {
  // 提前捕获核心服务引用：停机时 socket.destroy() 的异步 close 回调可能在 fiber 进入 UNLOADING/DISPOSED 后触发，
  // 若此时再读取 ctx.core 会触发 Cordis "cannot get required service in inactive context" 未捕获异常。
  const { paths, registry, pairing, grants, controlGate, appVersion, logger, confirmations, clock } = ctx.core
  const isContextActive = (): boolean => ctx.fiber.state === FiberState.ACTIVE || ctx.fiber.state === FiberState.LOADING
  const lastActivityBroadcastAt = new Map<string, number>()

  return new McpServer({
    socketPath: paths.mcpSocketPath,
    ...(paths.mcpHttpPort !== undefined && paths.mcpHttpPort !== null
      ? { http: { enabled: true, preferredPort: paths.mcpHttpPort } }
      : {}),
    registry,
    pairing,
    grants,
    gate: controlGate,
    version: appVersion,
    getInstructions: () => skillCatalog.buildDynamicInstructions(),
    listSkillDocuments: () => skillCatalog.listDocuments(),
    getSkillDocument: (skillId) => skillCatalog.getSkill(skillId),
    getOverviewContext: (clientId) => buildGinkoOverview(ctx, clientId, skillCatalog),
    // 非致命告警落诊断日志：确认卡回收失败不得静默吞错（H4(b)）。
    onWarning: (event, data) => {
      logger?.write(logRecord({ level: 'warn', subsystem: 'mcp.server', event, msg: '确认卡回收失败', data }))
    },
    // Tasks 双模（0013 §3.6）：确认等待在 ConfirmationService，本层只查状态 / 回收过期卡。
    tasks: {
      enabled: true,
      lookupConfirmation: (clientId, confirmationId) => {
        const record = confirmations.get(confirmationId)
        if (record === null || record.clientId !== clientId) return null
        const status: { status: string; errorCode?: string } = { status: record.status }
        if (record.status === 'rejected') status.errorCode = 'GRANT_DENIED'
        if (record.status === 'expired') status.errorCode = 'CONFIRMATION_EXPIRED'
        return status
      },
      rejectConfirmation: async (clientId, confirmationId) => {
        const record = confirmations.get(confirmationId)
        if (record === null || record.clientId !== clientId) return
        // 已批准「仅这次」的卡再走 `reject` 会被 requirePending 挡下（只接受 pending）；
        // 任务取消 / 断连要的是「让它离开 approved_once、不可再被消费」，那是 supersede 的语义。
        if (record.status === 'approved_once') {
          confirmations.supersede(confirmationId)
          return
        }
        if (record.status !== 'pending') return
        if (!isContextActive()) {
          // 宿主停机阶段：不访问已卸载的 windowManager/writeGateSource，直接作废确认卡即可。
          confirmations.supersede(confirmationId)
          return
        }
        try {
          await rejectConfirmation(ctx, confirmationId)
        } catch (error) {
          // 读与 reject 之间卡可能刚好过期 / 被消费：记录后放过，不阻断取消任务本身。
          logger?.write(
            logRecord(
              {
                level: 'warn',
                subsystem: 'mcp.server',
                event: 'confirmation_reject.failed',
                msg: '回收确认卡失败',
                data: { confirmationId, error: error instanceof Error ? error.message : String(error) },
              },
              { clientId },
            ),
          )
        }
      },
    },
    onClientConnected: (clientId) => {
      const now = clock.now()
      recentActivityAt.set(clientId, now)
      lastActivityBroadcastAt.set(clientId, now)
      if (isContextActive()) {
        ctx.emit('ginko:client/connected', clientId)
        ctx.windowManager.broadcastAll()
      }
      logger?.write(
        logRecord(
          { level: 'info', subsystem: 'mcp.server', event: 'client.connected', msg: 'MCP 客户端上线' },
          { clientId },
        ),
      )
    },
    onClientDisconnected: (clientId) => {
      recentActivityAt.delete(clientId)
      lastActivityBroadcastAt.delete(clientId)
      if (isContextActive()) {
        ctx.emit('ginko:client/disconnected', clientId)
        ctx.windowManager.broadcastAll()
      }
      logger?.write(
        logRecord(
          { level: 'info', subsystem: 'mcp.server', event: 'client.disconnected', msg: 'MCP 客户端下线' },
          { clientId },
        ),
      )
    },
    onClientActivity: (clientId) => {
      const now = clock.now()
      recentActivityAt.set(clientId, now)
      const prevBroadcast = lastActivityBroadcastAt.get(clientId) ?? 0
      if (isContextActive() && now - prevBroadcast >= 2_000) {
        lastActivityBroadcastAt.set(clientId, now)
        ctx.windowManager.broadcastAll()
      }
    },
  })
}

const RECENT_ACTIVITY_WINDOW_MS = 5 * 60 * 1_000

export const controlMcpPlugin: Plugin = {
  name: 'control-mcp',
  inject: ['core', 'capabilities', 'sessionHost', 'windowManager', 'writeGateSource', 'projection'],
  provide: ['mcpServer'],
  async apply(ctx: Context) {
    cleanupLegacyCompanionPairings(ctx)
    const recentActivityAt = new Map<string, number>()
    const skillCatalog = new SkillCatalog()
    const shouldStartMcp =
      ctx.core.paths.mcpSocketPath !== '' ||
      (ctx.core.paths.mcpHttpPort !== undefined && ctx.core.paths.mcpHttpPort !== null)
    const realMcpServer = shouldStartMcp ? createMcpServer(ctx, recentActivityAt, skillCatalog) : null
    const syncPackageSkills = (entries: Parameters<SkillCatalog['syncPackageSkills']>[0]): void => {
      const changed = skillCatalog.syncPackageSkills(entries)
      if (!changed) return
      realMcpServer?.notifySkillsListChanged()
      if (ctx.fiber.state === FiberState.ACTIVE || ctx.fiber.state === FiberState.LOADING) {
        ctx.windowManager.broadcastAll()
      }
    }
    const mcpServer: McpServerService =
      realMcpServer !== null
        ? Object.assign(realMcpServer, {
            syncPackageSkills,
            listSkills: () => skillCatalog.listSummaries(),
          })
        : {
            ...NOOP_MCP,
            syncPackageSkills,
            listSkills: () => skillCatalog.listSummaries(),
          }
    ctx.provide('mcpServer', mcpServer)

    ctx.projection.contributeApp(() => {
      const now = ctx.core.clock.now()
      const activeIds = new Set<string>()
      for (const clientId of mcpServer.activeClientIds?.() ?? []) {
        if (!isCompanionPairing(ctx.core.pairing.get(clientId))) activeIds.add(clientId)
      }
      for (const [clientId, ts] of recentActivityAt.entries()) {
        if (now - ts <= RECENT_ACTIVITY_WINDOW_MS) {
          const rec = ctx.core.pairing.get(clientId)
          if (rec !== null && rec.revokedAt === null && !isCompanionPairing(rec)) activeIds.add(clientId)
        } else {
          recentActivityAt.delete(clientId)
        }
      }
      return {
        mcpHttp: buildMcpHttpStatus(ctx, mcpServer),
        activeMcpClientIds: [...activeIds].sort(),
        skills: skillCatalog.listSummaries(),
      }
    })

    ctx.capabilities.bind('pairing_list', () => listPairings(ctx))
    ctx.capabilities.bind('pairing_create', (input) => createPairing(ctx, input))
    ctx.capabilities.bind('pairing_revoke', (input) => {
      recentActivityAt.delete(input.clientId)
      return revokePairing(ctx, mcpServer, input.clientId)
    })
    ctx.capabilities.bind('pairing_delete', (input) => deletePairing(ctx, input.clientId))
    ctx.capabilities.bind('confirmation_list', () => listConfirmations(ctx))
    ctx.capabilities.bind('confirmation_approve', (input) => approveConfirmation(ctx, input.confirmationId, input.mode))
    ctx.capabilities.bind('confirmation_reject', (input) => rejectConfirmation(ctx, input.confirmationId))
    ctx.capabilities.bind('confirmation_status', (input, inv) =>
      confirmationStatus(ctx, inv.clientId, input.confirmationId),
    )
    ctx.capabilities.bind('confirmation_execute', (input, inv) =>
      executeConfirmation(ctx, inv.clientId, input.confirmationId, inv.signal),
    )
    ctx.capabilities.bind('grant_list', (_input, inv) => listClientGrants(ctx, inv.clientId))
    ctx.capabilities.bind('grant_capabilities', (_input, inv) => listExposedGrantCapabilities(ctx, inv.clientId))
    ctx.capabilities.bind('ginko_overview', (_input, inv) => buildGinkoOverview(ctx, inv.clientId, skillCatalog))
    ctx.capabilities.bind('pkg_skill', (input) => getPkgSkill(skillCatalog, input.skillId))
    ctx.capabilities.bind('grant_request', (input, inv) => requestGrant(ctx, inv.clientId, input))
    ctx.capabilities.bind('grant_revoke', (input, inv) => revokeGrant(ctx, inv.clientId, input.grantId))
    ctx.capabilities.bind('grant_admin_list', (input) => listAdminGrants(ctx, input.clientId))
    ctx.capabilities.bind('grant_admin_create', (input) => createAdminGrant(ctx, input))
    ctx.capabilities.bind('grant_admin_revoke', (input) => revokeAdminGrant(ctx, input.grantId))
    ctx.capabilities.bind('mcp_setHttpPort', (input) => setMcpHttpPort(ctx, mcpServer, input.port))
    ctx.capabilities.bind('cli_status', () => ({ cli: inspectCliPathStatus(resolveCliPathEnv(ctx)) }))
    ctx.capabilities.bind('cli_installPath', () => {
      const cli = installCliPath(resolveCliPathEnv(ctx))
      ctx.core.onAudit({ type: 'cli_path_installed', targetPath: cli.targetPath })
      return { cli }
    })
    ctx.capabilities.bind('cli_uninstallPath', () => {
      const cli = uninstallCliPath(resolveCliPathEnv(ctx))
      ctx.core.onAudit({ type: 'cli_path_uninstalled', targetPath: cli.targetPath })
      return { cli }
    })
    ctx.capabilities.bind('skill_sync_status', () => getRouterSkillSyncStatus())
    ctx.capabilities.bind('skill_sync_apply', (input) => applyRouterSkillSync(ctx, input.agentIds))

    if (mcpServer instanceof McpServer) {
      const { paths, logger } = ctx.core
      // A3：必须 await effect，使 mcp 监听失败传播到 fiber.state=FAILED 触发 Tier A fail-fast。
      await ctx.effect(async () => {
        await mcpServer.start()
        paths.mcpHttpUrl = mcpServer.httpUrl
        syncMcpRuntimeFile(ctx, mcpServer)
        if (mcpServer.httpUrl !== '') {
          logger?.write(
            logRecord({
              level: 'info',
              subsystem: 'mcp.server',
              event: 'http.listening',
              msg: 'MCP 本机 Streamable HTTP 已监听',
              data: { url: mcpServer.httpUrl },
            }),
          )
        }
        return async () => {
          paths.mcpHttpUrl = ''
          clearMcpRuntimeFile(paths.userDataDir)
          await mcpServer.stop()
        }
      }, 'mcpServer.start')
    }
  },
}
