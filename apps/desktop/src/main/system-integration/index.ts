/**
 * 系统托盘、JumpList / Dock 菜单与第二实例启动参数（规格 `0010`）。
 */
import { resolve } from 'node:path'
import { app, Menu, nativeImage, Tray } from 'electron'
import type { Context } from '../bedrock/api'
import {
  normalizeCloseBehavior,
  parsePackageDeepLink,
  type CloseBehavior,
  type PackageDeepLink,
} from '@ginko/desktop-contracts'
import { runSystemEventFrame } from '../event/cause'
import { parseLaunchCommand } from './launch-command'
import { buildTrayMenuModel, identityMenuLabel } from './menu-model'
import { applyTaskbarMenu, clearTaskbarMenu } from './taskbar-menu'

export type SystemIntegration = {
  handleSecondInstance(argv: readonly string[]): void
  handleLaunchArgv(argv: readonly string[]): void
  dispose(): void
}

export type RegisterProtocolOptions = {
  appLike?: Pick<typeof app, 'setAsDefaultProtocolClient'>
  defaultApp?: boolean
  execPath?: string
  argv?: readonly string[]
  skip?: boolean
  onWarning?: (message: string, details?: Record<string, unknown>) => void
}

/** 注册 OS 级 `ginko://` 自定义协议；开发态携带入口脚本路径，异常仅告警不阻断启动。 */
export function registerGinkoProtocolClient(options: RegisterProtocolOptions = {}): boolean {
  if (options.skip === true) return false
  const targetApp = options.appLike ?? app
  if (typeof targetApp?.setAsDefaultProtocolClient !== 'function') return false
  const isDefaultApp = options.defaultApp ?? Boolean((process as NodeJS.Process & { defaultApp?: boolean }).defaultApp)
  const execPath = options.execPath ?? process.execPath
  const argv = options.argv ?? process.argv
  try {
    const ok =
      isDefaultApp && argv.length >= 2 && typeof argv[1] === 'string' && argv[1] !== ''
        ? targetApp.setAsDefaultProtocolClient('ginko', execPath, [resolve(argv[1])])
        : targetApp.setAsDefaultProtocolClient('ginko')
    if (!ok) options.onWarning?.('注册 ginko:// 协议处理器未生效（已降级继续启动）')
    return ok
  } catch (error) {
    options.onWarning?.('注册 ginko:// 协议处理器失败（已降级继续启动）', {
      error: error instanceof Error ? error.message : String(error),
    })
    return false
  }
}

/** 从命令行参数提取首个合法的白名单 `ginko://pkg/install` 深度链接（零信任入参）。 */
export function extractPackageDeepLinkFromArgv(argv: readonly string[]): PackageDeepLink | null {
  for (const raw of argv) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!/^ginko:\/\//i.test(trimmed)) continue
    const parsed = parsePackageDeepLink(trimmed)
    if (parsed !== null) return parsed
  }
  return null
}

function skipTrayInstall(): boolean {
  return process.env.GINKO_SELF_TEST === '1' || process.env.GINKO_BENCH === '1'
}

function openSessionIds(ctx: Context): Set<string> {
  const ids = new Set<string>()
  for (const state of ctx.windowManager.windows.values()) {
    if (state.sessionId !== null) ids.add(state.sessionId)
  }
  return ids
}

function humanWindowId(ctx: Context): string | null {
  return (
    ctx.windowManager.focusedWindowId() ??
    ctx.windowManager.listWindowIds?.()[0] ??
    ctx.windowManager.windows?.keys().next().value ??
    null
  )
}

async function openPackageInstall(ctx: Context, deepLink: PackageDeepLink): Promise<void> {
  const command = {
    type: 'open-package-install' as const,
    packageId: deepLink.packageId,
    ...(deepLink.version === undefined ? {} : { version: deepLink.version }),
  }
  if (ctx.windowManager.windows.size === 0) {
    const windowId = await ctx.windowManager.createWindow()
    ctx.windowManager.sendUiCommand(windowId, command)
    return
  }
  ctx.windowManager.showMostRecentWindow()
  const windowId = humanWindowId(ctx)
  if (windowId !== null) ctx.windowManager.sendUiCommand(windowId, command)
}

function restoreOrCreate(ctx: Context): void {
  if (ctx.windowManager.windows.size === 0) {
    void ctx.windowManager.createWindow()
    return
  }
  ctx.windowManager.showMostRecentWindow()
}

async function openSettings(ctx: Context): Promise<void> {
  if (ctx.windowManager.windows.size === 0) {
    const windowId = await ctx.windowManager.createWindow()
    ctx.windowManager.sendUiCommand(windowId, { type: 'open-settings', section: 'system' })
    return
  }
  ctx.windowManager.showMostRecentWindow()
  const windowId = humanWindowId(ctx)
  if (windowId !== null) ctx.windowManager.sendUiCommand(windowId, { type: 'open-settings', section: 'system' })
}

function newWindow(ctx: Context): void {
  const unused = ctx.sessionHost
    .listSessions()
    .find((session) => ctx.windowManager.windowIdShowingSession(session.id) === null)
  if (unused !== undefined) {
    void ctx.windowManager.createWindow(unused.id)
    return
  }
  if (ctx.windowManager.windows.size === 0) {
    void ctx.windowManager.createWindow()
    return
  }
  ctx.windowManager.showMostRecentWindow()
}

function openIdentity(ctx: Context, sessionId: string): void {
  const existing = ctx.windowManager.windowIdShowingSession(sessionId)
  if (existing !== null) {
    ctx.windowManager.showWindow(existing)
    return
  }
  void ctx.windowManager.createWindow(sessionId)
}

function setCloseBehavior(ctx: Context, behavior: CloseBehavior): void {
  const windowId = humanWindowId(ctx) ?? ''
  runSystemEventFrame('tray.close-behavior', {}, () => {
    void ctx.core.controlGate.execute({
      caller: { kind: 'human', windowId, viewKind: 'chrome' },
      capabilityId: 'settings_update',
      rawInput: { patch: { closeBehavior: behavior } },
    })
  })
}

function tryCreateTray(iconPath: string): Tray | null {
  const image = nativeImage.createFromPath(iconPath)
  if (image.isEmpty()) return null
  if (process.platform === 'darwin') image.setTemplateImage(true)
  try {
    return new Tray(image)
  } catch {
    return null
  }
}

function showAllOrCreate(ctx: Context): void {
  if (ctx.windowManager.windows.size === 0) {
    void ctx.windowManager.createWindow()
    return
  }
  ctx.windowManager.showAllWindows()
}

function buildContextMenu(ctx: Context): Electron.Menu {
  const model = buildTrayMenuModel({
    sessions: ctx.sessionHost.listSessions(),
    openSessionIds: openSessionIds(ctx),
    closeBehavior: normalizeCloseBehavior(ctx.projection.getPreferences().closeBehavior),
    trayAvailable: ctx.windowManager.trayAvailable,
  })
  return Menu.buildFromTemplate([
    { label: model.showAllLabel, click: () => showAllOrCreate(ctx) },
    { label: model.newWindowLabel, click: () => newWindow(ctx) },
    {
      label: model.identitiesLabel,
      submenu:
        model.identities.length === 0
          ? [{ label: '（无身份）', enabled: false }]
          : model.identities.map((item) => ({
              label: identityMenuLabel(item),
              click: () => openIdentity(ctx, item.sessionId),
            })),
    },
    { type: 'separator' },
    { label: model.openSettingsLabel, click: () => void openSettings(ctx) },
    {
      label: model.closeBehaviorLabel,
      submenu: model.closeBehaviorOptions.map((option) => ({
        label: option.label,
        type: 'radio' as const,
        checked: option.checked,
        enabled: option.enabled,
        click: () => setCloseBehavior(ctx, option.id),
      })),
    },
    { type: 'separator' },
    { label: model.quitLabel, click: () => app.quit() },
  ])
}

export function installSystemIntegration(ctx: Context): SystemIntegration {
  const disposers: Array<() => void> = []
  let tray: Tray | null = null
  let disposed = false
  let launchArgvHandled = false

  const refreshMenu = (): void => {
    if (disposed || tray === null) return
    tray.setContextMenu(buildContextMenu(ctx))
  }

  const handleSecondInstance = (argv: readonly string[]): void => {
    const deepLink = extractPackageDeepLinkFromArgv(argv)
    if (deepLink !== null) {
      runSystemEventFrame('open-url', {}, () => {
        void openPackageInstall(ctx, deepLink)
      })
      return
    }
    const command = parseLaunchCommand(argv)
    if (command === 'open-settings') {
      void openSettings(ctx)
      return
    }
    if (command === 'new-window') {
      newWindow(ctx)
      return
    }
    restoreOrCreate(ctx)
  }

  const handleLaunchArgv = (argv: readonly string[]): void => {
    if (launchArgvHandled) return
    launchArgvHandled = true
    const deepLink = extractPackageDeepLinkFromArgv(argv)
    if (deepLink !== null) {
      runSystemEventFrame('open-url', {}, () => {
        void openPackageInstall(ctx, deepLink)
      })
      return
    }
    if (parseLaunchCommand(argv) === 'open-settings') void openSettings(ctx)
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    for (const disposeOne of disposers) disposeOne()
    disposers.length = 0
    tray?.destroy()
    tray = null
    ctx.windowManager.trayAvailable = false
    clearTaskbarMenu()
  }

  if (skipTrayInstall()) return { handleSecondInstance, handleLaunchArgv, dispose }

  applyTaskbarMenu({
    newWindow: () => newWindow(ctx),
    showAll: () => showAllOrCreate(ctx),
    openSettings: () => {
      void openSettings(ctx)
    },
  })

  tray = tryCreateTray(ctx.core.paths.trayIconPath)
  if (tray === null) {
    ctx.core.onWarning('系统托盘不可用，关闭窗口将完全退出', { path: ctx.core.paths.trayIconPath })
  } else {
    ctx.windowManager.trayAvailable = true
    tray.setToolTip(ctx.core.isDev === true ? 'Ginko Dev' : 'Ginko')
    refreshMenu()
    // macOS 已由 setContextMenu 自动在左键弹出菜单，再绑 click 会双触发；仅 win32 恢复窗口、linux 弹菜单。
    if (process.platform === 'win32') {
      tray.on('click', () => restoreOrCreate(ctx))
    } else if (process.platform !== 'darwin') {
      tray.on('click', () => tray?.popUpContextMenu())
    }
  }
  ctx.windowManager.broadcastAll()

  disposers.push(
    ctx.on('ginko:window/created', refreshMenu),
    ctx.on('ginko:window/closed', refreshMenu),
    ctx.on('ginko:window/session-switched', refreshMenu),
    ctx.on('ginko:session/created', refreshMenu),
    ctx.on('ginko:session/updated', refreshMenu),
    ctx.on('ginko:session/deleted', refreshMenu),
    ctx.on('ginko:app/close-behavior-changed', refreshMenu),
  )

  return { handleSecondInstance, handleLaunchArgv, dispose }
}
