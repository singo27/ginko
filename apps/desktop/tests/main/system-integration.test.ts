/** 托盘菜单模型、启动参数、深度链接冷启动、OS 协议注册、AUMID 与打包配置一致。 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '../../src/main/bedrock/api'
import type { UiCommand } from '@ginko/desktop-contracts'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    setAsDefaultProtocolClient: vi.fn(() => true),
    quit: vi.fn(),
    isPackaged: false,
    getAppPath: () => '/tmp/ginko-test',
  },
  Menu: { buildFromTemplate: vi.fn(() => ({})) },
  nativeImage: { createFromPath: vi.fn(() => ({ isEmpty: () => true, setTemplateImage: vi.fn() })) },
  Tray: vi.fn(),
}))

import {
  extractPackageDeepLinkFromArgv,
  installSystemIntegration,
  registerGinkoProtocolClient,
} from '../../src/main/system-integration'
import { APP_USER_MODEL_ID, parseLaunchCommand } from '../../src/main/system-integration/launch-command'
import { buildTrayMenuModel, identityMenuLabel } from '../../src/main/system-integration/menu-model'

const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), '../..')

afterEach(() => {
  delete process.env['GINKO_SELF_TEST']
  vi.clearAllMocks()
})

describe('托盘菜单模型', () => {
  const sessions = [
    { id: 'b', name: 'B 店', lastUsedAt: 10 },
    { id: 'a', name: 'A 店', lastUsedAt: 30 },
    { id: 'c', name: 'C 店', lastUsedAt: 20 },
  ]

  it('身份按 lastUsedAt 倒序，已打开窗口标注「已打开」', () => {
    const model = buildTrayMenuModel({
      sessions,
      openSessionIds: new Set(['a', 'c']),
      closeBehavior: 'tray',
      trayAvailable: true,
    })
    expect(model.identities.map((item) => item.sessionId)).toEqual(['a', 'c', 'b'])
    expect(identityMenuLabel(model.identities[0]!)).toBe('A 店（已打开）')
    expect(identityMenuLabel(model.identities[2]!)).toBe('B 店')
    expect(model.showAllLabel).toBe('显示所有窗口')
    expect(model.quitLabel).toBe('退出 Ginko')
  })

  it('A/B 单选勾选关闭行为；托盘不可用时禁用 A', () => {
    const tray = buildTrayMenuModel({
      sessions: [],
      openSessionIds: new Set(),
      closeBehavior: 'tray',
      trayAvailable: true,
    })
    expect(tray.closeBehaviorOptions[0]).toMatchObject({ id: 'tray', checked: true, enabled: true })
    expect(tray.closeBehaviorOptions[1]).toMatchObject({ id: 'quit', checked: false, enabled: true })

    const quit = buildTrayMenuModel({
      sessions: [],
      openSessionIds: new Set(),
      closeBehavior: 'quit',
      trayAvailable: false,
    })
    expect(quit.closeBehaviorOptions[0]).toMatchObject({ id: 'tray', checked: false, enabled: false })
    expect(quit.closeBehaviorOptions[1]).toMatchObject({ id: 'quit', checked: true, enabled: true })
  })
})

describe('启动参数', () => {
  it('设置优先于新建窗口', () => {
    expect(parseLaunchCommand(['electron', '.'])).toBe('none')
    expect(parseLaunchCommand(['ginko', '--ginko-new-window'])).toBe('new-window')
    expect(parseLaunchCommand(['ginko', '--ginko-open-settings'])).toBe('open-settings')
    expect(parseLaunchCommand(['ginko', '--ginko-new-window', '--ginko-open-settings'])).toBe('open-settings')
  })
})

describe('APP_USER_MODEL_ID 与三平台 ginko:// 协议打包声明', () => {
  it('与三平台打包脚本 appId 一致，托盘图标走 extraResources，且均声明 ginko 协议', () => {
    expect(APP_USER_MODEL_ID).toBe('com.ginko.browser')
    const staging = readFileSync(join(desktopRoot, 'scripts', 'package-staging.mjs'), 'utf8')
    expect(staging).toContain("to: 'tray-icon.png'")
    for (const file of ['package-linux.mjs', 'package-win.mjs', 'package-mac.mjs']) {
      const source = readFileSync(join(desktopRoot, 'scripts', file), 'utf8')
      expect(source).toContain(`appId: '${APP_USER_MODEL_ID}'`)
      expect(source).toContain('trayIconExtraResource')
      expect(source).toContain("schemes: ['ginko']")
    }
    const winSource = readFileSync(join(desktopRoot, 'scripts', 'package-win.mjs'), 'utf8')
    expect(winSource).toContain('Software\\\\Classes\\\\ginko')
    const linuxSource = readFileSync(join(desktopRoot, 'scripts', 'package-linux.mjs'), 'utf8')
    expect(linuxSource).toContain('MimeType=x-scheme-handler/ginko;')
  })
})

describe('ginko:// 深度链接冷启动解析与 OS 协议注册', () => {
  it('extractPackageDeepLinkFromArgv 仅接受合法白名单安装深链并忽略恶意入参', () => {
    expect(extractPackageDeepLinkFromArgv(['ginko', 'ginko://pkg/install?id=alpha'])).toEqual({
      action: 'install',
      packageId: 'alpha',
    })
    expect(
      extractPackageDeepLinkFromArgv(['ginko', 'GINKO://pkg/install?id=alpha&version=1.4.0&url=https://evil.test']),
    ).toEqual({
      action: 'install',
      packageId: 'alpha',
      version: '1.4.0',
    })
    expect(extractPackageDeepLinkFromArgv(['ginko', 'ginko://pkg/install?id=../evil'])).toBeNull()
    expect(extractPackageDeepLinkFromArgv(['ginko', 'ginko://unknown/path?id=alpha'])).toBeNull()
  })

  it('handleLaunchArgv 派发冷启动 ginko://pkg/install 并防止重复处理', () => {
    process.env['GINKO_SELF_TEST'] = '1'
    const commands: Array<{ windowId: string; command: UiCommand }> = []
    const showMostRecentWindow = vi.fn()
    const ctx = {
      windowManager: {
        windows: new Map([['win-1', {}]]),
        focusedWindowId: () => 'win-1',
        listWindowIds: () => ['win-1'],
        showMostRecentWindow,
        sendUiCommand: (windowId: string, command: UiCommand) => commands.push({ windowId, command }),
      },
    } as unknown as Context

    const integration = installSystemIntegration(ctx)
    integration.handleLaunchArgv(['ginko', 'ginko://pkg/install?id=alpha&version=1.4.0'])
    // 重复调用冷启动参数不得二次派发
    integration.handleLaunchArgv(['ginko', 'ginko://pkg/install?id=alpha&version=1.4.0'])

    expect(showMostRecentWindow).toHaveBeenCalledTimes(1)
    expect(commands).toEqual([
      { windowId: 'win-1', command: { type: 'open-package-install', packageId: 'alpha', version: '1.4.0' } },
    ])
  })

  it('冷启动无已打开窗口时自动建窗再派发 open-package-install', async () => {
    process.env['GINKO_SELF_TEST'] = '1'
    const commands: Array<{ windowId: string; command: UiCommand }> = []
    const createWindow = vi.fn(async () => 'win-created')
    const ctx = {
      windowManager: {
        windows: new Map(),
        focusedWindowId: () => null,
        listWindowIds: () => [],
        createWindow,
        showMostRecentWindow: vi.fn(),
        sendUiCommand: (windowId: string, command: UiCommand) => commands.push({ windowId, command }),
      },
    } as unknown as Context

    const integration = installSystemIntegration(ctx)
    integration.handleLaunchArgv(['ginko', 'ginko://pkg/install?id=alpha'])
    await vi.waitFor(() => expect(commands).toHaveLength(1))

    expect(createWindow).toHaveBeenCalledTimes(1)
    expect(commands).toEqual([
      { windowId: 'win-created', command: { type: 'open-package-install', packageId: 'alpha' } },
    ])
  })

  it('registerGinkoProtocolClient 区分开发态/打包态参数、skip 门控且异常不阻断启动', () => {
    const setAsDefaultProtocolClient = vi.fn(() => true)
    expect(registerGinkoProtocolClient({ appLike: { setAsDefaultProtocolClient }, skip: true })).toBe(false)
    expect(setAsDefaultProtocolClient).not.toHaveBeenCalled()

    expect(
      registerGinkoProtocolClient({
        appLike: { setAsDefaultProtocolClient },
        defaultApp: false,
      }),
    ).toBe(true)
    expect(setAsDefaultProtocolClient).toHaveBeenLastCalledWith('ginko')

    expect(
      registerGinkoProtocolClient({
        appLike: { setAsDefaultProtocolClient },
        defaultApp: true,
        execPath: '/usr/bin/electron',
        argv: ['/usr/bin/electron', 'dist/electron/main.cjs'],
      }),
    ).toBe(true)
    expect(setAsDefaultProtocolClient).toHaveBeenLastCalledWith('ginko', '/usr/bin/electron', [
      resolve('dist/electron/main.cjs'),
    ])

    const onWarning = vi.fn()
    const failing = vi.fn(() => {
      throw new Error('registry denied')
    })
    expect(
      registerGinkoProtocolClient({
        appLike: { setAsDefaultProtocolClient: failing },
        defaultApp: false,
        onWarning,
      }),
    ).toBe(false)
    expect(onWarning).toHaveBeenCalledTimes(1)
  })
})
