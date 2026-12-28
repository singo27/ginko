/**
 * 原生应用菜单、全局快捷键与 macOS `open-url`：业务动作经 ControlGate；
 * 紧急收回直连 Bedrock `sessionHost.reclaimFocusedWindowTab`（`docs/design/architecture.md` §1）。
 */
import { app, Menu } from 'electron'
import { parsePackageDeepLink, type ErrorPayloadView, type UiCommand, type ViewKind } from '@ginko/desktop-contracts'
import type { ControlGate } from '@ginko/control-plane'
import { runSystemEventFrame } from './event/cause'
import type { SessionHostService, WindowManagerService } from './bedrock/types-host'

export type MenuRuntime = {
  windowManager: Pick<WindowManagerService, 'focusedWindowId' | 'snapshotFor' | 'sendUiCommand'> &
    Partial<Pick<WindowManagerService, 'showMostRecentWindow' | 'windows' | 'shellWebContentsFor'>>
  sessionHost: Pick<SessionHostService, 'reclaimFocusedWindowTab'>
  controlGate: Pick<ControlGate, 'execute'>
}

export type MenuHost = {
  getRuntime: () => MenuRuntime | null
}

type HumanInvokeEnvelope = { ok: true; data: unknown } | { ok: false; error: ErrorPayloadView }

function notReadyEnvelope(): HumanInvokeEnvelope {
  return {
    ok: false,
    error: {
      code: 'NOT_FOUND',
      message: '应用尚未就绪',
      retryable: false,
      nextAction: 'check the capability channel and sending window',
    },
  }
}

/** 人（壳层 / 原生菜单 / 全局快捷键）的统一能力入口：全部委托 `ControlGate`。 */
export async function invokeHumanCapability(
  host: MenuHost,
  capabilityId: string,
  payload: unknown,
  windowId: string,
  viewKind: ViewKind = 'chrome',
): Promise<HumanInvokeEnvelope> {
  const runtime = host.getRuntime()
  if (runtime === null) return notReadyEnvelope()
  return runtime.controlGate.execute({
    caller: { kind: 'human', windowId, viewKind },
    capabilityId,
    rawInput: payload,
  })
}

/** 原生菜单 / 全局快捷键统一走能力闸门（失败只记日志，不弹原生框）。 */
export function menuInvoke(host: MenuHost, capabilityId: string, payload: unknown): void {
  const windowId = focusedWindowId(host)
  if (windowId === null) return
  void invokeHumanCapability(host, capabilityId, payload, windowId).then((result) => {
    if (!result.ok) {
      console.error('[menu]', capabilityId, result.error.code, result.error.message)
    }
  })
}

function focusedWindowId(host: MenuHost): string | null {
  return host.getRuntime()?.windowManager.focusedWindowId() ?? null
}

function sendUiCommandToFocused(host: MenuHost, type: UiCommand['type']): void {
  const runtime = host.getRuntime()
  const windowId = focusedWindowId(host)
  if (windowId === null || runtime === null) return
  runtime.windowManager.sendUiCommand(windowId, { type } as UiCommand)
}

/** 紧急收回：同步直连 Bedrock，禁止绕行 `tab_reclaim` 能力。 */
export function reclaimFocusedTab(host: MenuHost, reason: 'shortcut' | 'menu' = 'shortcut'): void {
  host.getRuntime()?.sessionHost.reclaimFocusedWindowTab(reason)
}

/** macOS / 协议深链：优先识别白名单 `ginko://pkg/install`（零信任网页入参，仅传 id/version）；余走 `nav_go`。 */
export function handleOpenUrl(host: MenuHost, url: string): void {
  runSystemEventFrame('open-url', {}, () => {
    const deepLink = parsePackageDeepLink(url)
    if (deepLink !== null) {
      const runtime = host.getRuntime()
      if (runtime === null) return
      runtime.windowManager.showMostRecentWindow?.()
      const windowId =
        runtime.windowManager.focusedWindowId() ?? runtime.windowManager.windows?.keys().next().value ?? null
      if (windowId !== null) {
        runtime.windowManager.sendUiCommand(windowId, {
          type: 'open-package-install',
          packageId: deepLink.packageId,
          ...(deepLink.version === undefined ? {} : { version: deepLink.version }),
        })
      }
      return
    }
    menuInvoke(host, 'nav_go', { input: url })
  })
}

/** 原生菜单 + 全局快捷键（browser-shell §2.4 全表的第一批：M1a 常用动作）。 */
export function buildApplicationMenu(host: MenuHost): void {
  const mac = process.platform === 'darwin'

  const template: Electron.MenuItemConstructorOptions[] = [
    ...(mac
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' as const },
              { type: 'separator' as const },
              { role: 'hide' as const },
              { role: 'hideOthers' as const },
              { role: 'unhide' as const },
              { type: 'separator' as const },
              { role: 'quit' as const },
            ],
          },
        ]
      : []),
    {
      label: '文件',
      submenu: [
        {
          label: '新建标签',
          accelerator: 'CmdOrCtrl+T',
          click: () => menuInvoke(host, 'tab_open', {}),
        },
        {
          label: '新建身份…',
          accelerator: 'CmdOrCtrl+Shift+N',
          click: () => sendUiCommandToFocused(host, 'open-identity-switcher'),
        },
        {
          label: '切换身份…',
          accelerator: 'CmdOrCtrl+K',
          click: () => sendUiCommandToFocused(host, 'open-identity-switcher'),
        },
        {
          label: '聚焦地址栏',
          accelerator: 'CmdOrCtrl+L',
          click: () => sendUiCommandToFocused(host, 'focus-address-bar'),
        },
        ...Array.from({ length: 8 }, (_, index) => ({
          label: `第 ${index + 1} 个标签`,
          accelerator: `CmdOrCtrl+${index + 1}`,
          visible: false,
          click: () => menuInvoke(host, 'tab_activateIndex', { index }),
        })),
        {
          label: '最后一个标签',
          accelerator: 'CmdOrCtrl+9',
          visible: false,
          click: () => menuInvoke(host, 'tab_activateIndex', { index: -1 }),
        },
        {
          label: '下一个标签',
          accelerator: 'Ctrl+Tab',
          visible: false,
          click: () => menuInvoke(host, 'tab_cycle', { step: 1 }),
        },
        {
          label: '上一个标签',
          accelerator: 'Ctrl+Shift+Tab',
          visible: false,
          click: () => menuInvoke(host, 'tab_cycle', { step: -1 }),
        },
        { type: 'separator' },
        {
          label: '关闭标签',
          accelerator: 'CmdOrCtrl+W',
          // 走壳层 UiCommand：无激活标签时安静忽略，且不会与下面 `role: close` 抢同一加速键。
          click: () => sendUiCommandToFocused(host, 'close-tab'),
        },
        {
          label: '恢复刚关闭的标签',
          accelerator: 'CmdOrCtrl+Shift+T',
          click: () => menuInvoke(host, 'tab_restoreRecentlyClosed', {}),
        },
        { type: 'separator' },
        // `role: close` 默认也吃 Cmd/Ctrl+W（与「关闭标签」重复）；改成 Cmd/Ctrl+Shift+W 关窗。
        { role: 'close', accelerator: 'CmdOrCtrl+Shift+W' },
        ...(!mac ? [{ type: 'separator' as const }, { role: 'quit' as const, label: '退出 Ginko' }] : []),
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
        { type: 'separator' },
        {
          label: '页内查找',
          accelerator: 'CmdOrCtrl+F',
          click: () => sendUiCommandToFocused(host, 'open-find'),
        },
        {
          label: '查找下一个',
          accelerator: 'CmdOrCtrl+G',
          click: () => sendUiCommandToFocused(host, 'find-next'),
        },
        {
          label: '查找上一个',
          accelerator: 'CmdOrCtrl+Shift+G',
          click: () => sendUiCommandToFocused(host, 'find-prev'),
        },
      ],
    },
    {
      label: '显示',
      submenu: [
        {
          label: '刷新',
          accelerator: 'CmdOrCtrl+R',
          click: () => menuInvoke(host, 'nav_reload', {}),
        },
        {
          label: '折叠 / 展开侧边栏',
          accelerator: 'CmdOrCtrl+B',
          click: () => sendUiCommandToFocused(host, 'toggle-sidebar'),
        },
        {
          label: '紧急收回控制权',
          accelerator: 'CmdOrCtrl+Shift+Backspace',
          click: () => reclaimFocusedTab(host, 'menu'),
        },
        {
          label: '强制刷新',
          accelerator: 'CmdOrCtrl+Shift+R',
          click: () => menuInvoke(host, 'nav_reload', { ignoreCache: true }),
        },
        { type: 'separator' },
        {
          label: '放大',
          accelerator: 'CmdOrCtrl+Plus',
          click: () => menuInvoke(host, 'nav_zoom', { action: 'in' }),
        },
        {
          label: '缩小',
          accelerator: 'CmdOrCtrl+-',
          click: () => menuInvoke(host, 'nav_zoom', { action: 'out' }),
        },
        {
          label: '实际大小',
          accelerator: 'CmdOrCtrl+0',
          click: () => menuInvoke(host, 'nav_zoom', { action: 'reset' }),
        },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { type: 'separator' },
        {
          label: '开发者工具',
          accelerator: mac ? 'Cmd+Alt+I' : 'Ctrl+Shift+I',
          click: () => menuInvoke(host, 'devtools_toggle', {}),
        },
        {
          label: '检查元素',
          accelerator: mac ? 'Cmd+Shift+C' : 'Ctrl+Shift+C',
          click: () => menuInvoke(host, 'devtools_inspect', {}),
        },
        ...(!app.isPackaged && process.env.GINKO_DEV === '1'
          ? [
              {
                label: '调试壳层界面（开发）',
                accelerator: mac ? 'Cmd+Alt+Shift+I' : 'Ctrl+Shift+Alt+I',
                click: () => {
                  const windowId = focusedWindowId(host)
                  if (windowId === null) return
                  const shellWc = host.getRuntime()?.windowManager.shellWebContentsFor?.(windowId)
                  if (shellWc !== null && shellWc !== undefined && !shellWc.isDestroyed()) {
                    if (shellWc.isDevToolsOpened()) shellWc.closeDevTools()
                    else shellWc.openDevTools({ mode: 'detach' })
                  }
                },
              },
            ]
          : []),
      ],
    },
    {
      label: '历史',
      submenu: [
        {
          label: '后退',
          accelerator: mac ? 'Cmd+[' : 'Alt+Left',
          click: () => menuInvoke(host, 'nav_back', {}),
        },
        {
          label: '前进',
          accelerator: mac ? 'Cmd+]' : 'Alt+Right',
          click: () => menuInvoke(host, 'nav_forward', {}),
        },
        { type: 'separator' },
        {
          label: '显示全部历史…',
          // Windows 的 Ctrl+Y 是「重做」；Chrome 在 Windows 用 Ctrl+H、macOS 用 Cmd+Y。
          accelerator: mac ? 'Cmd+Y' : 'Ctrl+H',
          click: () => sendUiCommandToFocused(host, 'open-history-page'),
        },
      ],
    },
    {
      label: '下载',
      submenu: [
        {
          label: '显示全部下载…',
          accelerator: mac ? 'Cmd+Shift+J' : 'Ctrl+J',
          click: () => sendUiCommandToFocused(host, 'open-downloads-page'),
        },
      ],
    },
    {
      label: '书签',
      submenu: [
        {
          label: '收藏当前页',
          accelerator: 'CmdOrCtrl+D',
          click: () => {
            const windowId = focusedWindowId(host)
            if (windowId === null) return
            const snapshot = host.getRuntime()?.windowManager.snapshotFor(windowId)
            const active = snapshot?.window.tabs.find((tab) => tab.tabId === snapshot.window.activeTabId)
            // 起始页 / 内部页没有 http(s) 地址：静默忽略，避免记一条注定失败的菜单错误。
            if (active && /^https?:/i.test(active.url)) {
              const scope = snapshot?.app.preferences.defaultBookmarkScope ?? 'global'
              menuInvoke(host, 'bookmark_add', { scope, title: active.title, url: active.url })
            }
          },
        },
        {
          label: '显示书签栏',
          accelerator: 'CmdOrCtrl+Shift+B',
          click: () => sendUiCommandToFocused(host, 'toggle-bookmark-bar'),
        },
        { type: 'separator' },
        {
          label: '书签管理器…',
          accelerator: mac ? 'Cmd+Option+B' : 'Ctrl+Shift+O',
          click: () => sendUiCommandToFocused(host, 'open-bookmarks-page'),
        },
      ],
    },
    {
      label: '窗口',
      submenu: [{ role: 'minimize' }, { role: 'zoom' }, ...(mac ? [{ role: 'front' as const }] : [])],
    },
    {
      label: '帮助',
      submenu: [
        { label: '从 Chrome 迁移…', click: () => sendUiCommandToFocused(host, 'open-migration') },
        {
          label: '设置…',
          accelerator: 'CmdOrCtrl+,',
          click: () => sendUiCommandToFocused(host, 'open-settings'),
        },
      ],
    },
  ]

  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}
