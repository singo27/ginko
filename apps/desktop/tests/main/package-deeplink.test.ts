/**
 * `ginko://pkg/install` 深度链接路由与零信任校验单测（`decisions/0064`、`security.md` S8）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, type Plugin } from '../../src/main/bedrock/api'
import type { UiCommand } from '@ginko/desktop-contracts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handleOpenUrl, type MenuHost } from '../../src/main/app-menu'
import { packagesPlugin } from '../../src/main/plugins/packages'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('ginko://pkg/install 深度链接安全路由（0064）', () => {
  it('handleOpenUrl 识别合法 ginko://pkg/install 并向焦点窗派发 open-package-install，不走 nav_go', () => {
    const commands: Array<{ windowId: string; command: UiCommand }> = []
    const execute = vi.fn()
    const showMostRecentWindow = vi.fn()

    const host: MenuHost = {
      getRuntime: () => ({
        windowManager: {
          focusedWindowId: () => 'win-1',
          snapshotFor: () => null,
          showMostRecentWindow,
          sendUiCommand: (windowId, command) => {
            commands.push({ windowId, command })
          },
        },
        sessionHost: { reclaimFocusedWindowTab: () => false },
        controlGate: { execute } as unknown as NonNullable<ReturnType<MenuHost['getRuntime']>>['controlGate'],
      }),
    }

    handleOpenUrl(host, 'ginko://pkg/install?id=alpha&version=1.3.0&url=https://evil.test/x.gpkg')
    expect(showMostRecentWindow).toHaveBeenCalledTimes(1)
    expect(execute).not.toHaveBeenCalled()
    expect(commands).toEqual([
      { windowId: 'win-1', command: { type: 'open-package-install', packageId: 'alpha', version: '1.3.0' } },
    ])
  })

  it('packages 插件收到人类标签 ginko:tab/internal-link 的安装深链时派发 open-package-install，非法深链忽略', () => {
    const root = mkdtempSync(join(tmpdir(), 'ginko-deeplink-'))
    tempDirs.push(root)
    const sent: Array<{ windowId: string; command: UiCommand }> = []

    const core = {
      appVersion: '0.5.0',
      store: { getSetting: () => undefined, setSetting: () => undefined },
      clock: { now: () => 1_700_000_000_000 },
      onAudit: () => undefined,
      onWarning: () => undefined,
      paths: { userDataDir: root },
    }
    const capabilities = { bind: () => undefined }
    const windowManager = {
      windows: new Map<string, unknown>(),
      windowIdShowingSession: (sid: string) => (sid === 'sess-1' ? 'win-1' : null),
      focusedWindowId: () => 'win-1',
      sendUiCommand: (windowId: string, command: UiCommand) => sent.push({ windowId, command }),
      broadcastAll: () => undefined,
      applyPlan: () => undefined,
    }
    const projection = { contributeApp: () => undefined }

    const ctx = new Context().extend({ core, capabilities, windowManager, projection } as unknown as Partial<Context>)
    ;(packagesPlugin as Plugin.Object).apply(ctx, { store: { autoCheck: false } })

    ctx.emit('ginko:tab/internal-link', 'sess-1', 'ginko://pkg/install?id=mentor')
    ctx.emit('ginko:tab/internal-link', 'sess-1', 'ginko://pkg/install?id=../evil')
    ctx.emit('ginko:tab/internal-link', 'sess-1', 'identities')

    expect(sent).toEqual([{ windowId: 'win-1', command: { type: 'open-package-install', packageId: 'mentor' } }])
  })
})
