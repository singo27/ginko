/**
 * 浏览器底层密码记忆、自动填充与设置管理接线（`window-ui` 核心层）。
 *
 * 纪律（security.md S1 / I16 / I20）：
 * - 全部 7 条能力均为 `human-only`，MCP 工具面物理不存在；
 * - 仅未借出的人类可见标签 ① 响应页面表单事件与自动填充；借出/受控/切标签/切身份立即失效清理。
 */
import type { WebContents } from 'electron'
import type { Context } from '../../bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import { PasswordBridge } from '../../../adapters/electron/password-bridge'
import { runSystemEventFrame } from '../../event/cause'
import { PasswordRuntime, type PasswordTabTarget } from '../../password-runtime'
import { setBaseFocus } from '../../window-focus'

function resolvePasswordTarget(ctx: Context, webContentsId: number): PasswordTabTarget | null {
  for (const runtime of ctx.sessionHost.sessionRuntime.allRuntimes()) {
    for (const entry of runtime.list()) {
      let target: WebContents
      try {
        target = runtime.webContentsFor(entry.tabId)
      } catch {
        continue
      }
      if (target.id !== webContentsId) continue
      const windowId = ctx.windowManager.windowIdShowingSession(entry.sessionId)
      const activeInWindow = windowId !== null && runtime.activeTabId === entry.tabId
      let zoomFactor = entry.zoomFactor
      if (typeof target.getZoomFactor === 'function') {
        try {
          const liveZoom = target.getZoomFactor()
          if (Number.isFinite(liveZoom) && liveZoom > 0) zoomFactor = liveZoom
        } catch {
          // 保留 entry.zoomFactor
        }
      }
      return {
        tabId: entry.tabId,
        sessionId: entry.sessionId,
        windowId,
        owner: entry.owner,
        controlled: ctx.sessionHost.isControlledWebContents(webContentsId),
        activeInWindow,
        zoomFactor,
      }
    }
  }
  return null
}

function activeSessionIdOf(ctx: Context, windowId: string): string | null {
  return ctx.windowManager.windows.get(windowId)?.sessionId ?? null
}

export function bindPasswords(ctx: Context): void {
  const windows = ctx.windowManager
  const vault = ctx.core.passwords
  let bridge: PasswordBridge | null = null

  const runtime = new PasswordRuntime({
    vault,
    clock: ctx.core.clock,
    resolveTarget: (webContentsId) => resolvePasswordTarget(ctx, webContentsId),
    getSessionName: (sessionId) => {
      try {
        return ctx.sessionHost.sessions.get(sessionId).name
      } catch {
        return undefined
      }
    },
    getWindowPageRect: (windowId) => windows.windows.get(windowId)?.contentRect ?? null,
    getWindowUiScale: (windowId) => windows.windows.get(windowId)?.uiScale ?? 1,
    openSurface: (windowId, request) => {
      try {
        const winState = windows.windows.get(windowId)
        if (
          request.content.key === 'password-autofill' &&
          winState !== undefined &&
          winState.viewMode.kind === 'browse'
        ) {
          // 用户在页面输入框内触发聚焦时同步将窗口基焦点归位到 page，防止旧的 chrome 基焦点把焦点抢回地址栏导致闪烁
          setBaseFocus(winState, winState.host?.shieldTab ? 'shield' : 'page')
        }
        if (request.band === 'float' && request.parentId === undefined) {
          windows.surfaces.closeDisjointFloats(windowId, request)
        }
        return windows.surfaces.open(windowId, request)
      } catch {
        return null
      }
    },
    closeSurface: (windowId, surfaceId) => {
      windows.surfaces.close(windowId, surfaceId)
    },
    sendCommand: (webContentsId, frameTreeNodeId, command) => {
      bridge?.sendCommand(webContentsId, frameTreeNodeId, command)
    },
  })

  bridge = new PasswordBridge((webContentsId, frameTreeNodeId, event) =>
    runSystemEventFrame('password-probe', {}, () => runtime.handlePageEvent(webContentsId, frameTreeNodeId, event)),
  )

  ctx.effect(() => {
    bridge?.start()
    const offSurfaceClose = windows.surfaces.onDidClose((surface, reason) => {
      if (surface.content.key === 'password-save' || surface.content.key === 'password-autofill') {
        runtime.onSurfaceClosed(surface.surfaceId, reason)
      }
    })
    const offTabNav = ctx.on('ginko:tab/did-navigate', (sessionId, tabId, _url, _title, isTopLevel) => {
      if (!isTopLevel) return
      const windowId = windows.windowIdShowingSession(sessionId)
      void runtime.onTabNavigated(tabId, windowId).catch(() => {
        // 单个标签导航后保存提示检查异常不得击穿主进程
      })
    })
    const offTabActivated = ctx.on('ginko:tab/activated', (windowId, tabId) => {
      runtime.onTabActivated(windowId, tabId)
    })
    const offTabChanged = ctx.on('ginko:tab/changed', (sessionId) => {
      const liveHumanTabs = new Set<string>()
      for (const tab of ctx.sessionHost.tabs.listBySession(sessionId)) {
        if (tab.owner === 'human' && tab.lend?.status !== 'active' && tab.lend?.status !== 'reclaiming') {
          liveHumanTabs.add(tab.tabId)
        }
      }
      runtime.reconcileSessionTabs(sessionId, liveHumanTabs)
    })
    const offSessionDeleted = ctx.on('ginko:session/deleted', (sessionId) => {
      runtime.reconcileSessionTabs(sessionId, new Set())
    })
    const offSessionSwitch = ctx.on('ginko:window/session-switched', (windowId) => {
      runtime.onWindowSessionSwitched(windowId)
    })
    const offWindowClosed = ctx.on('ginko:window/closed', (windowId) => {
      runtime.onWindowClosed(windowId)
    })
    return () => {
      offSurfaceClose()
      offTabNav()
      offTabActivated()
      offTabChanged()
      offSessionDeleted()
      offSessionSwitch()
      offWindowClosed()
      bridge?.dispose()
      runtime.dispose()
    }
  })

  ctx.capabilities.bind('password_list', async (input, invocation) => {
    const scope = input.scope ?? 'all'
    const sessionId =
      scope === 'global'
        ? null
        : input.sessionId !== undefined
          ? input.sessionId
          : activeSessionIdOf(ctx, invocation.windowId)
    return vault.list({
      scope,
      sessionId,
      ...(input.query !== undefined ? { query: input.query } : {}),
    })
  })

  ctx.capabilities.bind('password_save', async (input, invocation) => {
    const scope = input.scope
    const sessionId = scope === 'global' ? null : (input.sessionId ?? activeSessionIdOf(ctx, invocation.windowId))
    if (scope === 'session' && sessionId === null) {
      throw new GinkoError('INVALID_INPUT', '当前窗口没有活跃身份，无法保存身份专属密码')
    }
    return vault.save({
      scope,
      sessionId,
      origin: input.origin,
      username: input.username,
      password: input.password,
    })
  })

  ctx.capabilities.bind('password_update', async (input, invocation) => {
    const nextScope = input.scope
    const nextSessionId =
      nextScope === 'global'
        ? null
        : input.sessionId !== undefined
          ? input.sessionId
          : nextScope === 'session'
            ? activeSessionIdOf(ctx, invocation.windowId)
            : undefined
    const item = await vault.update(input.credentialId, {
      ...(input.origin !== undefined ? { origin: input.origin } : {}),
      ...(input.username !== undefined ? { username: input.username } : {}),
      ...(input.password !== undefined ? { password: input.password } : {}),
      ...(nextScope !== undefined ? { scope: nextScope } : {}),
      ...(nextSessionId !== undefined ? { sessionId: nextSessionId } : {}),
    })
    return { item }
  })

  ctx.capabilities.bind('password_remove', async (input) => {
    const deleted = vault.remove(input.credentialId)
    if (!deleted) throw new GinkoError('NOT_FOUND', `密码记录不存在：${input.credentialId}`)
    return { ok: true }
  })

  ctx.capabilities.bind('password_reveal', async (input) => {
    const revealed = await vault.reveal(input.credentialId)
    return { password: revealed.password }
  })

  ctx.capabilities.bind('password_resolvePrompt', async (input, invocation) => {
    const result = await runtime.resolvePrompt(invocation.windowId, input)
    return { ok: true, saved: result.saved }
  })

  ctx.capabilities.bind('password_applyAutofill', async (input, invocation) => {
    await runtime.applyAutofill(invocation.windowId, input.requestId, input.credentialId)
    return { ok: true }
  })
}
