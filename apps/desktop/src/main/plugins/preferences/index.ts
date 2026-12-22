/**
 * Tier B `preferences`：主题 / 缩放 / 设置 / 默认浏览器 / 站点数据（6 条能力）。
 */
import { app, nativeTheme } from 'electron'
import type { Context, Plugin } from '@ginko/cordis'
import {
  GinkoError,
  SOFTWARE_PROXY_SETTING_KEY,
  isAllowedNavigationUrl,
  normalizeSoftwareProxy,
  resolveSessionUserAgent,
  tryNormalizeOrigin,
} from '@ginko/browser-core'
import {
  THEME_PREFERENCE_SETTING_KEY,
  isAddressBarPinKey,
  isShellTransparency,
  normalizeAddressBarPins,
  normalizeShellTransparency,
  normalizeUiScale,
  type AddressBarPins,
  type CloseBehavior,
  type CommandName,
  type ShellPreferences,
  type ShellTransparency,
  type ThemePreference,
} from '@ginko/contracts'
import { HOME_URL_MAX_CHARS } from '../../bedrock/api'
import { logRecord } from '../../diagnostics'

export const PREFERENCES_CAPABILITIES: readonly CommandName[] = [
  'ui_setThemePreference',
  'ui_setScale',
  'settings_get',
  'settings_update',
  'app_setDefaultBrowser',
  'app_clearSiteData',
]

const UI_SCALE_TIMEOUT_MS = 300

function requireSessionId(input: { sessionId?: string }): string {
  if (typeof input.sessionId !== 'string' || input.sessionId === '') {
    throw new GinkoError('INVALID_INPUT', '缺少 sessionId')
  }
  return input.sessionId
}

function isDefaultBrowser(): boolean {
  if (typeof app?.isDefaultProtocolClient !== 'function') return false
  return app.isDefaultProtocolClient('https') || app.isDefaultProtocolClient('http')
}

function setUiScale(ctx: Context, scale: ReturnType<typeof normalizeUiScale>): void {
  const windows = ctx.windowManager
  for (const [windowId, state] of windows.windows) {
    state.pendingUiScale = scale
    state.host.applyUiScale(scale)
    const existing = windows.uiScaleTimers.get(windowId)
    if (existing !== undefined) clearTimeout(existing)
    const timer = setTimeout(() => {
      windows.uiScaleTimers.delete(windowId)
      const current = windows.windows.get(windowId)
      if (current === undefined || current.pendingUiScale === null) return
      const previousScale = current.uiScale
      const nextScale = current.pendingUiScale
      if (current.contentRect !== null && previousScale > 0 && previousScale !== nextScale) {
        const ratio = nextScale / previousScale
        const rect = current.contentRect
        current.contentRect = {
          x: Math.round(rect.x * ratio),
          y: Math.round(rect.y * ratio),
          width: Math.round(rect.width * ratio),
          height: Math.round(rect.height * ratio),
        }
      }
      current.uiScale = nextScale
      current.pendingUiScale = null
      ctx.core.logger?.write(
        logRecord(
          {
            level: 'warn',
            subsystem: 'window.runtime',
            event: 'ui-scale.timeout',
            msg: '界面缩放切换未在 300ms 内收到新度量，已用旧内容矩形落地',
            data: { scale },
          },
          { windowId },
        ),
      )
      windows.applyPlan(windowId)
      windows.broadcast(windowId)
    }, UI_SCALE_TIMEOUT_MS)
    timer.unref?.()
    windows.uiScaleTimers.set(windowId, timer)
  }
  windows.broadcastAll()
}

function reapplyDefaultUserAgents(ctx: Context, hideClientToken: boolean): void {
  const host = ctx.sessionHost
  if (host?.electronSessions === undefined || host.partitions === undefined) return
  for (const [sessionId, electronSession] of host.electronSessions.entries()) {
    let session: { userAgent?: string } | null = null
    try {
      session = host.sessions.get(sessionId)
    } catch {
      session = null
    }
    if (session === null) continue
    if (typeof session.userAgent === 'string' && session.userAgent.trim() !== '') continue
    const native = host.partitions.getNativeUserAgent(sessionId)
    if (native === null) continue
    const applied = resolveSessionUserAgent(undefined, native, { hideClientToken })
    if (applied === '') continue
    electronSession.setUserAgent(applied)
    host.sessionRuntime?.get(sessionId)?.applyUserAgentForSession(sessionId, applied)
  }
}

async function updateSettings(
  ctx: Context,
  patch: {
    bookmarkBarVisible?: boolean
    defaultBookmarkScope?: 'global' | 'session'
    addressBarPins?: Partial<AddressBarPins>
    searchEngineTemplate?: string
    homeUrl?: string
    shellTransparency?: ShellTransparency
    closeBehavior?: CloseBehavior
    hideClientUserAgent?: boolean
    softwareProxy?: unknown
  },
): Promise<{ ok: true }> {
  const next: ShellPreferences = { ...ctx.projection.getPreferences() }
  if (patch.bookmarkBarVisible !== undefined) {
    if (typeof patch.bookmarkBarVisible !== 'boolean') {
      throw new GinkoError('INVALID_INPUT', 'bookmarkBarVisible 必须是布尔值')
    }
    next.bookmarkBarVisible = patch.bookmarkBarVisible
  }
  if (patch.defaultBookmarkScope !== undefined) {
    if (patch.defaultBookmarkScope !== 'global' && patch.defaultBookmarkScope !== 'session') {
      throw new GinkoError('INVALID_INPUT', 'defaultBookmarkScope 必须是 global 或 session')
    }
    next.defaultBookmarkScope = patch.defaultBookmarkScope
  }
  if (patch.addressBarPins !== undefined) {
    if (
      typeof patch.addressBarPins !== 'object' ||
      patch.addressBarPins === null ||
      Array.isArray(patch.addressBarPins)
    ) {
      throw new GinkoError('INVALID_INPUT', 'addressBarPins 必须是对象')
    }
    const merged: AddressBarPins = normalizeAddressBarPins(next.addressBarPins)
    for (const [key, value] of Object.entries(patch.addressBarPins)) {
      if (!isAddressBarPinKey(key)) {
        throw new GinkoError('INVALID_INPUT', `未知地址栏工具键：${key}`)
      }
      if (typeof value !== 'boolean') {
        throw new GinkoError('INVALID_INPUT', `addressBarPins.${key} 必须是布尔值`)
      }
      merged[key] = value
    }
    next.addressBarPins = merged
  }
  if (patch.searchEngineTemplate !== undefined) {
    const template = patch.searchEngineTemplate
    if (
      typeof template !== 'string' ||
      !template.startsWith('https://') ||
      !template.includes('%s') ||
      template.length > 512
    ) {
      throw new GinkoError('INVALID_INPUT', 'searchEngineTemplate 必须是包含 %s 的 https 模板')
    }
    next.searchEngineTemplate = template
  }
  if (patch.homeUrl !== undefined) {
    const homeUrl = patch.homeUrl
    if (typeof homeUrl !== 'string') throw new GinkoError('INVALID_INPUT', 'homeUrl 必须是字符串')
    const trimmed = homeUrl.trim()
    if (trimmed !== '' && (trimmed.length > HOME_URL_MAX_CHARS || !isAllowedNavigationUrl(trimmed))) {
      throw new GinkoError('INVALID_INPUT', 'homeUrl 必须留空或为 http(s) 开头的完整网址')
    }
    next.homeUrl = trimmed
  }
  if (patch.shellTransparency !== undefined) {
    if (!isShellTransparency(patch.shellTransparency)) {
      throw new GinkoError('INVALID_INPUT', 'shellTransparency 必须是 opaque、low、medium 或 high')
    }
    next.shellTransparency = patch.shellTransparency
  }
  if (patch.closeBehavior !== undefined) {
    if (patch.closeBehavior !== 'tray' && patch.closeBehavior !== 'quit') {
      throw new GinkoError('INVALID_INPUT', 'closeBehavior 必须是 tray 或 quit')
    }
    next.closeBehavior = patch.closeBehavior
  }
  if (patch.hideClientUserAgent !== undefined) {
    if (typeof patch.hideClientUserAgent !== 'boolean') {
      throw new GinkoError('INVALID_INPUT', 'hideClientUserAgent 必须是布尔值')
    }
    next.hideClientUserAgent = patch.hideClientUserAgent
  }
  ctx.core.store.setSetting('preferences', next, ctx.core.clock.now())
  if (patch.hideClientUserAgent !== undefined) {
    reapplyDefaultUserAgents(ctx, patch.hideClientUserAgent)
  }
  if (patch.softwareProxy !== undefined) {
    const software = normalizeSoftwareProxy(patch.softwareProxy)
    ctx.core.store.setSetting(SOFTWARE_PROXY_SETTING_KEY, software, ctx.core.clock.now())
    ctx.emit('ginko:proxy/profiles-changed')
  }
  ctx.core.onAudit({ type: 'settings_updated', keys: Object.keys(patch) })
  if (patch.closeBehavior !== undefined) {
    ctx.emit('ginko:app/close-behavior-changed', next.closeBehavior)
  }
  ctx.windowManager.broadcastAll()
  return { ok: true }
}

export const preferencesPlugin: Plugin = {
  name: 'preferences',
  inject: ['core', 'capabilities', 'sessionHost', 'windowManager', 'projection'],
  apply(ctx: Context) {
    let defaultBrowserPrompted = false
    ctx.windowManager.applyThemeSource(ctx.projection.storedThemePreference())
    ctx.projection.contributeApp(() => ({
      isDefaultBrowser: isDefaultBrowser(),
      defaultBrowserPrompted,
    }))
    ctx.effect(() => {
      if (typeof nativeTheme?.on !== 'function') return () => {}
      const onUpdated = (): void => {
        if (ctx.projection.storedThemePreference() !== 'system') return
        ctx.windowManager.applyThemeSource('system')
        ctx.windowManager.broadcastAll()
      }
      nativeTheme.on('updated', onUpdated)
      return () => {
        nativeTheme.off('updated', onUpdated)
        for (const timer of ctx.windowManager.uiScaleTimers.values()) clearTimeout(timer)
        ctx.windowManager.uiScaleTimers.clear()
      }
    }, 'nativeTheme.updated')

    ctx.capabilities.bind('ui_setThemePreference', async (input) => {
      const preference: ThemePreference = input.preference
      if (preference !== 'system' && preference !== 'dark' && preference !== 'light') {
        throw new GinkoError('INVALID_INPUT', '未知主题偏好')
      }
      ctx.core.store.setSetting(THEME_PREFERENCE_SETTING_KEY, preference, ctx.core.clock.now())
      ctx.windowManager.applyThemeSource(preference)
      ctx.windowManager.broadcastAll()
      return { ok: true }
    })
    ctx.capabilities.bind('ui_setScale', (input) => {
      const scale = normalizeUiScale(input?.scale)
      ctx.core.store.setSetting('ui.scale', scale, ctx.core.clock.now())
      setUiScale(ctx, scale)
      return { ok: true, scale }
    })
    ctx.capabilities.bind('settings_get', () => {
      const prefs = ctx.projection.getPreferences()
      const limits = ctx.sessionHost.tabs.limitsSnapshot
      return {
        searchEngineTemplate: prefs.searchEngineTemplate,
        themePreference: prefs.themePreference,
        shellTransparency: normalizeShellTransparency(prefs.shellTransparency),
        bookmarkBarVisible: prefs.bookmarkBarVisible,
        defaultBookmarkScope: prefs.defaultBookmarkScope ?? 'global',
        addressBarPins: normalizeAddressBarPins(prefs.addressBarPins),
        homeUrl: prefs.homeUrl,
        closeBehavior: prefs.closeBehavior,
        hideClientUserAgent: prefs.hideClientUserAgent === true,
        maxVisibleTabsPerSession: limits.MAX_VISIBLE_TABS_PER_SESSION,
        maxBackgroundTabsGlobal: limits.MAX_BACKGROUND_TABS_GLOBAL,
        softwareProxy: normalizeSoftwareProxy(ctx.core.store.getSetting(SOFTWARE_PROXY_SETTING_KEY)),
      }
    })
    ctx.capabilities.bind('settings_update', (input) => updateSettings(ctx, input.patch))
    ctx.capabilities.bind('app_setDefaultBrowser', async (input) => {
      const protocols = ['http', 'https'] as const
      if (input.enable) {
        for (const protocol of protocols) app.setAsDefaultProtocolClient(protocol)
      } else {
        for (const protocol of protocols) app.removeAsDefaultProtocolClient(protocol)
      }
      defaultBrowserPrompted = true
      ctx.windowManager.broadcastAll()
      return { isDefault: isDefaultBrowser() }
    })
    ctx.capabilities.bind('app_clearSiteData', async (input) => {
      const sessionId = requireSessionId(input)
      ctx.sessionHost.sessions.get(sessionId)
      const normalized = tryNormalizeOrigin(input.origin)
      if (normalized === null) throw new GinkoError('INVALID_INPUT', '站点 origin 必须是合法的 http(s) 地址')
      const electronSession = ctx.sessionHost.electronSessions.get(sessionId)
      if (electronSession === undefined) throw new GinkoError('STAGE_UNAVAILABLE', `分区未挂载：${sessionId}`)
      await electronSession.clearStorageData({ origin: normalized })
      await electronSession.clearCache()
      ctx.core.onAudit({ type: 'site_data_cleared', sessionId, origin: normalized })
      ctx.windowManager.broadcastSession(sessionId)
      return { ok: true }
    })
  },
}
