/**
 * Tier B `diagnostics`：渲染错误上报、诊断查询/导出、审计时间线与按需客户端更新检查（5 条能力）。
 */
import { app, dialog, type BrowserWindow } from 'electron'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Context, PluginObject } from '../../bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import type { CommandName } from '@ginko/desktop-contracts'
import { logRecord, maskSensitiveText } from '../../diagnostics'
import { checkHostAppUpdate, type DiagnosticsUpdateConfig } from './update-check'

export type { DiagnosticsUpdateConfig } from './update-check'

export const DIAGNOSTICS_CAPABILITIES: readonly CommandName[] = [
  'shell_reportError',
  'diagnostic_query',
  'diagnostic_export',
  'app_checkUpdate',
  'audit_list',
  'audit_clearResultUnknown',
]

function downloadsDirectory(ctx: Context): string {
  return typeof app?.getPath === 'function' ? app.getPath('downloads') : join(ctx.core.paths.userDataDir, 'downloads')
}

export const diagnosticsPlugin: PluginObject<DiagnosticsUpdateConfig | undefined> = {
  name: 'diagnostics',
  inject: ['core', 'capabilities', 'windowManager'],
  apply(ctx: Context, config) {
    ctx.capabilities.bind('shell_reportError', (input, inv) => {
      ctx.core.logger?.write(
        logRecord(
          {
            level: input.level,
            subsystem: 'shell.renderer',
            event: `renderer.${input.event.slice(0, 64)}`,
            msg: input.message.slice(0, 512),
            ...(input.stack !== undefined ? { data: { stack: input.stack.slice(0, 2_000) } } : {}),
          },
          { windowId: inv.windowId },
        ),
      )
      return { ok: true }
    })
    ctx.capabilities.bind('diagnostic_query', async (input) => {
      if (ctx.core.diagnostics === undefined) return { records: [], hasMore: false, total: 0 }
      return ctx.core.diagnostics.queryAsync(input)
    })
    ctx.capabilities.bind('diagnostic_export', async (_input, inv) => {
      const service = ctx.core.diagnostics
      if (service === undefined) throw new GinkoError('STAGE_UNAVAILABLE', '诊断日志服务未就绪')
      const window = ctx.windowManager.windowHandleFor(inv.windowId)
      const target = await dialog.showSaveDialog(window as unknown as BrowserWindow, {
        title: '导出诊断包',
        defaultPath: join(downloadsDirectory(ctx), `ginko-diagnostics-${Date.now()}.zip`),
        filters: [{ name: 'Zip', extensions: ['zip'] }],
      })
      if (target.canceled || target.filePath === undefined || target.filePath === '') return { ok: false }
      writeFileSync(target.filePath, service.exportPackage())
      ctx.core.logger?.write(
        logRecord(
          { level: 'info', subsystem: 'app.boot', event: 'diagnostic.exported', msg: '诊断包已导出' },
          { windowId: inv.windowId },
        ),
      )
      return { ok: true, path: target.filePath }
    })
    ctx.capabilities.bind('app_checkUpdate', async (input) =>
      checkHostAppUpdate(ctx.core.appVersion, input, {
        ...(ctx.core.isPackaged === undefined ? {} : { isPackaged: ctx.core.isPackaged }),
        ...config,
      }),
    )
    ctx.capabilities.bind('audit_list', async (input) => {
      const page = ctx.core.auditLog.readPage(input.limit, {
        ...(input.beforeSeq !== undefined ? { beforeSeq: input.beforeSeq } : {}),
        ...(input.tier !== undefined ? { tier: input.tier } : {}),
      })
      return {
        lines: page.lines.map((line) => ({
          auditId: line.auditId,
          auditSeq: line.auditSeq,
          phase: line.phase,
          ts: line.ts,
          clientId: line.clientId,
          capability: line.capability,
          tier: line.tier,
          resultCode: line.resultCode,
          resultState: line.resultState,
          paramsRedacted: line.paramsRedacted,
          ...(line.traceId !== undefined ? { traceId: line.traceId } : {}),
          ...(line.callId !== undefined ? { callId: line.callId } : {}),
          ...(line.decisionId !== undefined ? { decisionId: line.decisionId } : {}),
        })),
        hasMore: page.hasMore,
        ...(page.nextBeforeSeq !== undefined ? { nextBeforeSeq: page.nextBeforeSeq } : {}),
      }
    })
    ctx.capabilities.bind('audit_clearResultUnknown', (input) => {
      const cleared = ctx.core.controlGate.clearResultUnknownBlock(input.clientId, input.tabId)
      const redactedReason = input.reason !== undefined ? maskSensitiveText(input.reason).slice(0, 200) : undefined
      ctx.core.auditLog.appendEvent({
        clientId: 'human',
        capability: 'event.audit_result_unknown_cleared',
        tier: 'human-only',
        sessionId: null,
        tabId: input.tabId ?? null,
        paramsRedacted: {
          targetClientId: input.clientId,
          ...(input.tabId !== undefined ? { targetTabId: input.tabId } : {}),
          cleared,
          ...(redactedReason !== undefined ? { reason: redactedReason, reasonLength: input.reason!.length } : {}),
        },
        authBasis: 'human',
      })
      return { ok: true, cleared }
    })
  },
}
