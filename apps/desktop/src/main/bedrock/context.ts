/**
 * 根 `HostContainer` 装配：注入 `core`、六大 Seam、`projection` / `sessionHost` / `windowManager`。
 *
 * 可在单测中用 `MemoryBrowserStore` + fake `SessionPartitionHost` 实例化（不走 `bootBedrock`）。
 */
import { HostContainer, type Context } from './container'
import type { BrowserStore, Clock } from '@ginko/browser-core'
import type { InvokeResult, LogSink, ViewKind } from '@ginko/desktop-contracts'
import {
  AuditLog,
  CapabilityRegistry,
  ConfirmationService,
  ControlGate,
  GrantService,
  M1_CAPABILITY_SPECS,
  PairingService,
  assertAllCapabilitySchemas,
} from '@ginko/control-plane'
import { join } from 'node:path'
import type { ChromeImporter } from '../../adapters/electron/chrome-import'
import type { KeepaliveHost } from '../../adapters/electron/keepalive-host'
import type { SessionPartitionHost } from '../../adapters/partition'
import { logRecord } from '../diagnostics'
import type { DiagnosticService } from '../diagnostics/service'
import { PasswordVault } from '../password-vault'
import { ProjectionComposer } from './projection-composer'
import { installSeams } from './seams'
import { SessionHost } from './session-host'
import type { CoreBootFlags, CorePaths, CoreService, PermissionPort } from './types'
import { WindowManager } from './window-manager'

export type CreateBedrockContextDeps = {
  store: BrowserStore
  clock: Clock
  partitions: SessionPartitionHost
  paths: CorePaths
  bootFlags: CoreBootFlags
  logger?: LogSink
  diagnostics?: DiagnosticService
  chromeImporter: ChromeImporter
  passwords?: PasswordVault
  keepalive?: KeepaliveHost
  hmacKey?: Buffer
  appVersion?: string
  isPackaged?: boolean
  isDev?: boolean
  installId?: string
  auditDir?: string
  permissionPort?: PermissionPort
  onAudit?: (event: { type: string; [key: string]: unknown }) => void
  onWarning?: (message: string, details?: Record<string, unknown>) => void
}

export type BedrockHandle = {
  ctx: Context
  core: CoreService
  sessionHost: SessionHost
  windowManager: WindowManager
}

function formatLogArgs(args: unknown[]): string {
  return args
    .map((item) => {
      if (item instanceof Error) return item.message
      if (typeof item === 'string') return item
      try {
        return JSON.stringify(item)
      } catch {
        return String(item)
      }
    })
    .join(' ')
}

/** 必须持久化进只追加审计链的安全/只读事件白名单（I12 / I19）。 */
const PERSISTED_SECURITY_AUDITS = new Set([
  'page_snapshot_read',
  'page_read',
  'page_console_read',
  'page_network_read',
  'page_screenshot_read',
  'page_find_read',
  'page_wait_read',
  'unclassified_non_get',
  'reclaim_stuck',
  'takeover_background_unsettled',
  'lend.cross_origin_reclaimed',
  'window_open_denied',
  'beforeunload_accepted',
  'fullscreen_denied',
  'dialog_dismissed',
  'file_chooser',
  'navigation_blocked',
  'download_blocked_protocol',
  'download_blocked_unlisted_host',
  'session_proxy_blocked',
  'evaluate_locked_by_binding',
  'pairing_revoked',
  'permission_revoked',
  'write_gate_intercepted',
  'write_gate_approved',
  'write_gate_denied',
  'write_gate_pass_consumed',
  'write_gate_busy_rejected',
  'write_gate_ws_blocked',
  'write_gate_watch_required',
  'write_gate_handler_error',
  'write_gate_reused',
  'write_gate_request_completed',
  'write_gate_lock_reclaimed',
  'write_gate_lock_expired',
])

export function createBedrockContext(deps: CreateBedrockContextDeps): BedrockHandle {
  const ctx = new HostContainer()
  const recentAudit: string[] = []
  let auditLogRef: AuditLog | null = null
  const onAudit = (event: { type: string; [key: string]: unknown }): void => {
    recentAudit.push(event.type)
    if (recentAudit.length > 200) recentAudit.shift()
    deps.onAudit?.(event)
    if (auditLogRef !== null && PERSISTED_SECURITY_AUDITS.has(event.type)) {
      try {
        const { type, clientId, sessionId, tabId, ...rest } = event
        auditLogRef.appendEvent({
          clientId: typeof clientId === 'string' ? clientId : 'system',
          capability: `event.${type}`,
          tier: type.endsWith('_read') ? 'read' : 'system',
          sessionId: typeof sessionId === 'string' ? sessionId : null,
          tabId: typeof tabId === 'string' ? tabId : null,
          paramsRedacted: rest,
          authBasis: 'event',
        })
      } catch {
        // 辅助事件落盘失败不反杀主链路（非 read 动作主链路已由 ControlGate 严格 fail-closed）
      }
    }
  }
  const onWarning = (message: string, details?: Record<string, unknown>): void => {
    deps.onWarning?.(message, details)
    try {
      deps.logger?.write(
        logRecord({
          level: 'warn',
          subsystem: 'app.boot',
          event: 'app.warning',
          msg: message,
          ...(details !== undefined ? { data: details } : {}),
        }),
      )
    } catch {
      // 日志失败绝不反向影响业务
    }
  }
  // 内置 ginko:* 内部事件监听者异常隔离，避免 optional 插件抛错打断后续监听者或击穿停机。
  ctx.setEventErrorHandler((name, error) => {
    onWarning(`内部事件监听者异常（已隔离）：${name}`, {
      event: name,
      error: error instanceof Error ? error.message : String(error),
    })
  })

  if (deps.logger !== undefined) {
    const sink = deps.logger
    ctx.logger.exporter({
      export: (message) => {
        const level = message.type === 'error' || message.type === 'warn' ? message.type : 'info'
        sink.write(
          logRecord({
            level,
            subsystem: 'app.boot',
            event: `cordis.${message.type}`,
            msg: formatLogArgs(message.args),
            data: { logger: message.name },
          }),
        )
      },
    })
  }

  assertAllCapabilitySchemas(M1_CAPABILITY_SPECS)
  const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)
  installSeams(ctx, registry)

  let controlGateRef: ControlGate | null = null
  const auditLog = new AuditLog({
    dir: deps.auditDir ?? join(deps.paths.userDataDir, 'audit'),
    clock: deps.clock,
    ...(deps.installId !== undefined ? { installId: deps.installId } : {}),
    onChainBroken: (info) => {
      onWarning('审计链写入或截断回滚失败，已触发全局 result_unknown 熔断', info)
      controlGateRef?.recordResultUnknown({
        clientId: '*',
        capability: 'audit_log',
        reason: `${info.reason}: ${info.cause}`,
      })
    },
  })
  auditLogRef = auditLog
  const pairing = new PairingService({ store: deps.store, clock: deps.clock })
  const grants = new GrantService({ store: deps.store, clock: deps.clock })
  const confirmations = new ConfirmationService({
    store: deps.store,
    clock: deps.clock,
    grants,
    audit: auditLog,
    ...(deps.hmacKey !== undefined ? { hmacKey: deps.hmacKey } : {}),
  })
  const passwords = deps.passwords ?? new PasswordVault({ store: deps.store, clock: deps.clock })

  const sessionHost = new SessionHost(ctx, {
    store: deps.store,
    clock: deps.clock,
    partitions: deps.partitions,
    sessionDataDir: deps.paths.sessionDataDir,
    onAudit,
    onWarning,
    ...(deps.keepalive !== undefined ? { keepalive: deps.keepalive } : {}),
    ...(deps.paths.probePreloadPath !== undefined ? { probePreloadPath: deps.paths.probePreloadPath } : {}),
  })
  new ProjectionComposer(ctx)
  const windowManager = new WindowManager(ctx, {
    clock: deps.clock,
    auditLog,
    confirmations,
    onAudit,
  })
  windowManager.decisions.attachStore(deps.store)

  let quitting = false
  const controlGate = new ControlGate({
    registry,
    grants,
    confirmations,
    audit: auditLog,
    clock: deps.clock,
    store: deps.store,
    lookups: {
      resolveWindowActiveTarget: (windowId) => windowManager.windowActiveTarget(windowId),
      lookupTab: (tabId) => sessionHost.lookupTab(tabId),
      lookupBookmark: (id) => ctx.entityResolvers.lookupBookmark(id),
      lookupDownload: (id) => ctx.entityResolvers.lookupDownload(id),
      lookupEntity: (entityRef) => ctx.entityResolvers.lookupEntity(entityRef),
      lookupSession: (id) => {
        try {
          sessionHost.sessions.get(id)
          return true
        } catch {
          return false
        }
      },
      windowIdForSession: (id) => windowManager.windowIdShowingSession(id),
      isPageEvaluateAllowed: (sessionId) => {
        try {
          const session = sessionHost.sessions.get(sessionId)
          return !sessionHost.sessions.isBound(sessionId) && session.policy.evaluate === true
        } catch {
          return false
        }
      },
      lookupWriteGateStatus: (sessionId) => sessionHost.getWriteGateStatus(sessionId).status,
      lookupConfirmationTraceId: (id) => confirmations.traceIdOf(id) ?? null,
      lookupDecisionTraceId: (id) => windowManager.decisions.getTraceId(id),
      isTargetWatched: (target) => isTargetActivelyWatched(windowManager, target),
      lookupBoundEntitiesForSession: (sessionId) => boundEntityRefsForSession(deps.store, sessionId),
      isProtectedSurface: (windowId, surfaceId) => {
        const surfaces = windowManager.surfaces.list(windowId)
        const target =
          surfaceId !== undefined ? surfaces.find((s) => s.surfaceId === surfaceId) : surfaces[surfaces.length - 1]
        if (target === undefined) return false
        return target.band === 'critical' || target.decisionId !== undefined
      },
      isOwnCompanion: (packageId, companionId) =>
        companionId === packageId ||
        companionId.startsWith(`${packageId}:`) ||
        companionId.startsWith(`${packageId}-`) ||
        companionId.startsWith(`${packageId}_`),
    },
    isTabLentTo: (clientId, tabId) => sessionHost.isTabLentTo(clientId, tabId),
    onExecuted: ({ windowId, capabilityId, caller }) => {
      if (windowId !== null) windowManager.scheduleBroadcast(windowId)
      deps.logger?.write(
        logRecord(
          {
            level: 'info',
            subsystem: 'control.gate',
            event: 'capability.executed',
            msg: '能力执行完成',
            data: { capabilityId, callerKind: caller.kind },
          },
          windowId !== null ? { windowId } : {},
        ),
      )
    },
    onDeferredDecision: (decisionId, auditCtx) => {
      windowManager.decisions.attachIntent(decisionId, auditCtx)
    },
    onConfirmationsChanged: () => windowManager.broadcastAll(),
    onAlert: (info) => {
      onWarning('审计结果落盘失败（result_unknown），已熔断自动重试', info)
      const targetWin = windowManager.focusedWindowId() ?? windowManager.listWindowIds()[0] ?? null
      if (targetWin !== null) {
        windowManager.notices.raise(targetWin, {
          severity: 'error',
          message: `审计落盘失败（${info.capability}），已停止客户端自动重试`,
          ttlMs: 0,
        })
      }
    },
  })
  controlGateRef = controlGate
  confirmations.setOnResultUnknown((info) => controlGate.recordResultUnknown(info))
  windowManager.decisions.setOnResultUnknown((info) => controlGate.recordResultUnknown(info))
  confirmations.expireAllOnStartup()

  // 启动期与周期性执行审计媒体/隔离文件轮转清理（非阻塞）
  ctx.effect(() => {
    const runRotate = (): void => {
      try {
        auditLog.rotate()
      } catch {
        // 媒体轮转失败不影响主链路
      }
    }
    const initTimer = setTimeout(runRotate, 0)
    initTimer.unref?.()
    const dailyTimer = setInterval(runRotate, 24 * 60 * 60 * 1000)
    dailyTimer.unref?.()
    return () => {
      clearTimeout(initTimer)
      clearInterval(dailyTimer)
    }
  }, 'audit.rotate')

  const invokeHuman = (
    capabilityId: string,
    payload: unknown,
    windowId: string,
    viewKind?: ViewKind,
  ): Promise<InvokeResult<unknown>> =>
    controlGate.execute({
      caller: { kind: 'human', windowId, viewKind: viewKind ?? 'chrome' },
      capabilityId,
      rawInput: payload,
    })

  const invokePluginUi = (
    capabilityId: string,
    payload: unknown,
    windowId: string,
    packageId: string,
  ): Promise<InvokeResult<unknown>> =>
    controlGate.execute({
      caller: { kind: 'plugin_ui', windowId, packageId },
      capabilityId,
      rawInput: payload,
    })

  const core: CoreService = {
    store: deps.store,
    clock: deps.clock,
    auditLog,
    registry,
    pairing,
    grants,
    confirmations,
    controlGate,
    chromeImporter: deps.chromeImporter,
    passwords,
    paths: deps.paths,
    bootFlags: deps.bootFlags,
    appVersion: deps.appVersion ?? '0.0.0',
    isPackaged: deps.isPackaged ?? true,
    isDev: deps.isDev === true && deps.isPackaged === false,
    get quitting() {
      return quitting
    },
    set quitting(value: boolean) {
      quitting = value
    },
    get recentAuditTypes() {
      return recentAudit
    },
    onAudit,
    onWarning,
    invokeHuman,
    invokePluginUi,
    runHuman: (capabilityId, payload, windowId) => {
      void invokeHuman(capabilityId, payload, windowId).catch((error) => {
        onWarning('human invoke 失败', { capabilityId, error: error instanceof Error ? error.message : String(error) })
      })
    },
    ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
    ...(deps.diagnostics !== undefined ? { diagnostics: deps.diagnostics } : {}),
  }
  ctx.provide('core', core)

  if (deps.permissionPort !== undefined) {
    deps.permissionPort.check = (args) => ctx.permissionBroker.check(args)
    deps.permissionPort.request = (args) => ctx.permissionBroker.request(args)
  }

  return { ctx, core, sessionHost, windowManager }
}

/** S12：判定目标会话/标签是否处于人工可见激活态或后台镜像观看态（watch-mode）。 */
function isTargetActivelyWatched(
  windowManager: WindowManager,
  target: { sessionId?: string; tabId?: string; entityRef?: string },
): boolean {
  for (const win of windowManager.windows.values()) {
    if (win.hiddenByClose) continue
    const nativeWin = (win.host as { window?: { isMinimized?: () => boolean; isVisible?: () => boolean } }).window
    if (nativeWin !== undefined) {
      if (typeof nativeWin.isMinimized === 'function' && nativeWin.isMinimized()) continue
      if (typeof nativeWin.isVisible === 'function' && !nativeWin.isVisible()) continue
    }
    if (target.tabId !== undefined && windowManager.mirroringTabId(win.host.windowId) === target.tabId) {
      return true
    }
    if (win.viewMode?.kind === 'browse' && target.sessionId !== undefined && win.sessionId === target.sessionId) {
      if (target.tabId === undefined) return true
      const activeTarget = windowManager.windowActiveTarget(win.host.windowId)
      if (activeTarget?.tabId === target.tabId) return true
    }
  }
  return false
}

/** S12：反查会话绑定的全部 `entityRef`（双读 `pkg.entityBindings` 与旧 `data.bindings`），供会话级平台写动作与实体共享互斥写锁。 */
function boundEntityRefsForSession(store: BrowserStore, sessionId: string): string[] {
  const out: string[] = []
  const pushUnique = (ref: string): void => {
    const trimmed = ref.trim()
    if (trimmed !== '' && !out.includes(trimmed)) out.push(trimmed)
  }

  const raw = store.getSetting('pkg.entityBindings')
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
      const rec = item as Record<string, unknown>
      const entityRef = typeof rec['entityRef'] === 'string' ? rec['entityRef'].trim() : ''
      if (entityRef === '') continue
      const primary = typeof rec['primarySessionId'] === 'string' ? rec['primarySessionId'].trim() : ''
      const sessions = Array.isArray(rec['sessionIds'])
        ? rec['sessionIds'].filter((s): s is string => typeof s === 'string')
        : []
      if (primary === sessionId || sessions.includes(sessionId)) {
        pushUnique(entityRef)
      }
    }
  }

  const legacyRaw = store.getSetting('data.bindings')
  if (Array.isArray(legacyRaw)) {
    for (const item of legacyRaw) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
      const rec = item as Record<string, unknown>
      const refCandidate =
        typeof rec['entityRef'] === 'string'
          ? rec['entityRef']
          : typeof rec['shopId'] === 'string'
            ? rec['shopId']
            : typeof rec['id'] === 'string'
              ? rec['id']
              : ''
      if (refCandidate.trim() === '') continue
      const mainSession = typeof rec['sessionId'] === 'string' ? rec['sessionId'].trim() : ''
      const adAccounts = Array.isArray(rec['adAccounts']) ? rec['adAccounts'] : []
      const matchesAd = adAccounts.some(
        (ad) =>
          ad !== null &&
          typeof ad === 'object' &&
          !Array.isArray(ad) &&
          typeof (ad as Record<string, unknown>)['sessionId'] === 'string' &&
          ((ad as Record<string, unknown>)['sessionId'] as string).trim() === sessionId,
      )
      if (mainSession === sessionId || matchesAd) {
        pushUnique(refCandidate)
      }
    }
  }
  return out
}
