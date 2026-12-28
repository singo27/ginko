/**
 * 按需自测插件：向 `runSelfTest` 暴露受控探针（仅 `GINKO_SELF_TEST=1` 挂载）。
 */
import type { Context, Plugin } from '../../bedrock/api'
import { GinkoError, type ErrorCode } from '@ginko/browser-core'
import type { CommandInput, CommandName, CommandOutput, DiagnosticQueryInput } from '@ginko/desktop-contracts'
import { getWindowHostInspector } from '../../../adapters/electron/window-host'
import type { TestHarnessService } from '../../bedrock/api'

export const SELF_TEST_CAPABILITIES: readonly CommandName[] = []

async function closeAllClientTabs(ctx: Context): Promise<number> {
  let closed = 0
  for (const runtime of ctx.sessionHost.sessionRuntime.allRuntimes()) {
    for (const entry of [...runtime.list()]) {
      const record = ctx.sessionHost.tabs.get(entry.tabId)
      if (record.owner === 'human') continue
      ctx.sessionHost.tabs.closeClientTab(entry.tabId, record.owner.clientId)
      runtime.closeClientTabView(entry.tabId)
      ctx.sessionHost.tabGuard.disposeTab(entry.tabId)
      closed += 1
    }
  }
  if (closed > 0) ctx.windowManager.broadcastAll()
  return closed
}

async function evaluateInTab(ctx: Context, tabId: string, expression: string): Promise<unknown> {
  const found = ctx.sessionHost.findTab(tabId)
  if (found === null) throw new GinkoError('NOT_FOUND', `标签不存在：${tabId}`)
  return found.runtime.webContentsFor(tabId).executeJavaScript(expression)
}

async function invokeAs<C extends CommandName>(
  ctx: Context,
  id: C,
  input: CommandInput<C>,
  clientId: string,
  windowId: string,
): Promise<CommandOutput<C>> {
  const result = await ctx.core.registry.invoke(id, input, { clientId, windowId })
  if (!result.ok) throw new GinkoError(result.error.code as ErrorCode, result.error.message)
  return result.data as CommandOutput<C>
}

function createHarness(ctx: Context): TestHarnessService {
  return {
    windowManager: ctx.windowManager,
    sessionHost: ctx.sessionHost,
    closeAllClientTabs: () => closeAllClientTabs(ctx),
    evaluateInTab: (tabId, expression) => evaluateInTab(ctx, tabId, expression),
    diagnosticQuery: (input: DiagnosticQueryInput) => ctx.core.diagnostics?.query(input) ?? { records: [], total: 0 },
    auditTypes: () => [...ctx.core.recentAuditTypes],
    isCdpAttached: (tabId) => ctx.sessionHost.tabGuard.isCdpAttached(tabId),
    closeWindow: async (windowId) => {
      ctx.windowManager.windowHandleFor(windowId)?.close()
      return { ok: true }
    },
    openTabAs: (clientId, windowId, input) => invokeAs(ctx, 'tab_open', input, clientId, windowId),
    pageSnapshot: (tabId, mode) =>
      invokeAs(
        ctx,
        'page_snapshot',
        { tabId, ...(mode !== undefined ? { mode } : {}) },
        'human',
        ctx.windowManager.focusedWindowId() ?? '',
      ),
    pageRead: (tabId, options) =>
      invokeAs(
        ctx,
        'page_read',
        {
          tabId,
          ...(options?.mode !== undefined ? { mode: options.mode } : {}),
          ...(options?.maxChars !== undefined ? { maxChars: options.maxChars } : {}),
        },
        'human',
        ctx.windowManager.focusedWindowId() ?? '',
      ),
    requestLend: (clientId, windowId, input) => invokeAs(ctx, 'tab_requestLend', input, clientId, windowId),
    approveLend: (windowId, tabId) => invokeAs(ctx, 'tab_approveLend', { tabId }, 'human', windowId),
    pageAct: (clientId, windowId, input) => invokeAs(ctx, 'page_act', input, clientId, windowId),
    reclaimTab: (windowId, tabId, reason = 'human_input') => ctx.sessionHost.reclaimTab(windowId, tabId, reason),
    sandboxFlagsFor: (windowId) =>
      getWindowHostInspector(ctx.windowManager.windows.get(windowId)?.host)?.sandboxFlags() ?? null,
    planTraceFor: (windowId) =>
      getWindowHostInspector(ctx.windowManager.windows.get(windowId)?.host)?.planTrace() ?? [],
    lifecycleTraceFor: (windowId) =>
      getWindowHostInspector(ctx.windowManager.windows.get(windowId)?.host)?.lifecycleTrace() ?? [],
    setWindowFocusState: (windowId, focused) => {
      getWindowHostInspector(ctx.windowManager.windows.get(windowId)?.host)?.setFocusState(focused)
    },
  }
}

export const selfTestPlugin: Plugin = {
  name: 'self-test',
  inject: ['core', 'sessionHost', 'windowManager'],
  provide: ['testHarness'],
  apply(ctx: Context) {
    ctx.provide('testHarness', createHarness(ctx))
  },
}
