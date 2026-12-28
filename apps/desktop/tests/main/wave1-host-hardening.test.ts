/**
 * 第 1 刀宿主与隔离回归测试（A2 / A3 / I10 / I21 / P0-7）：
 * - A2：`WindowManager.useMirrorStateResolver` 卸载时正确回滚（绕过 traceable proxy 陷阱）；
 * - A3：optional 插件 `ginko:*` 监听者同步 throw 被隔离，不击穿 Bedrock / 后续监听者；
 * - I21：`data.bindings` 落库后 `sessionHost.sessions.isBound()` 为真且锁死 `page_evaluate`；
 * - P0-7：仓库示例插件源 `examples/hello-plugin/hello@1.0.0` 通过目录加载、manifest 与哈希校验。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ManualClock, MemoryBrowserStore, createDefaultSessionPolicy, newId } from '@ginko/browser-core'
import { createBedrockContext } from '../../src/main/bedrock/context'
import { SessionPartitionHost } from '../../src/adapters/partition'
import { ChromeImporter } from '../../src/adapters/electron/chrome-import'
import { computePackageDirectoryHash, loadPackageDirectory } from '../../src/main/plugins/packages/verify-archive'

vi.mock('electron', () => {
  const nativeTheme = {
    shouldUseDarkColors: false,
    themeSource: 'system' as string,
    on: () => nativeTheme,
    off: () => nativeTheme,
  }
  const ipcBus = {
    on: () => ipcBus,
    off: () => ipcBus,
    once: () => ipcBus,
    removeListener: () => ipcBus,
    handle: () => {},
    removeHandler: () => {},
  }
  return {
    app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', setName: () => {} },
    ipcMain: ipcBus,
    nativeTheme,
    nativeImage: { createEmpty: () => ({ isEmpty: () => true }) },
    Menu: { buildFromTemplate: () => ({ popup: () => {} }) },
    clipboard: { readText: () => '', writeText: () => {} },
  }
})

const cleanupDirs: string[] = []
afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanupDirs.push(dir)
  return dir
}

describe('Wave 1 宿主隔离、I21 与官方包落盘回归', () => {
  it('A2 + A3 + I21：mirrorSlot 正确回滚、ginko:* 异常隔离、真实绑定锁死 page_evaluate', async () => {
    const dir = makeTempDir('ginko-wave1-host-')
    const clock = new ManualClock(1_700_000_000_000)
    const store = new MemoryBrowserStore()
    const warnings: string[] = []
    const partitions = new SessionPartitionHost({
      sessionDataDir: dir,
      factory: { fromPath: () => ({}) as never },
      isPermissionAllowed: () => false,
    })
    const handle = createBedrockContext({
      store,
      clock,
      partitions,
      paths: {
        userDataDir: dir,
        sessionDataDir: dir,
        shellEntry: { type: 'file', path: join(dir, 'index.html') },
        preloadPath: join(dir, 'preload.cjs'),
        mcpSocketPath: '',
        mcpBridgePath: '',
      },
      bootFlags: { lastRunClean: true, bookmarksTreeUpgraded: false },
      chromeImporter: new ChromeImporter({ store, clock }),
      onWarning: (msg) => warnings.push(msg),
    })

    // A2：useMirrorStateResolver 卸载后必须回滚回 null
    const resolver = () => 'tab_mirror_1'
    const disposeResolver = handle.windowManager.useMirrorStateResolver(resolver)
    expect(handle.windowManager.mirroringTabId('win_1')).toBe('tab_mirror_1')
    disposeResolver()
    expect(handle.windowManager.mirroringTabId('win_1')).toBeNull()

    // A3：optional 插件 ginko:* 监听者抛错不得打断后续监听者或击穿 emit 调用方
    const secondListener = vi.fn()
    handle.ctx.on('ginko:app/before-quit', () => {
      throw new Error('optional boom')
    })
    handle.ctx.on('ginko:app/before-quit', secondListener)
    expect(() => handle.ctx.emit('ginko:app/before-quit')).not.toThrow()
    expect(secondListener).toHaveBeenCalledTimes(1)
    expect(warnings.some((m) => m.includes('ginko:app/before-quit'))).toBe(true)

    // I21：写入 app_settings['data.bindings'] 后 isBound 为真，session_update 开启 evaluate 被拒绝
    const sesId = newId('ses', clock.now())
    const created = handle.sessionHost.sessions.create(
      {
        name: '店铺A',
        color: 'indigo',
        proxy: { mode: 'direct' },
        storagePath: join(dir, 'Partitions', 'session', sesId),
      },
      { id: sesId },
    )
    expect(handle.sessionHost.sessions.isBound(created.id)).toBe(false)
    store.setSetting(
      'data.bindings',
      [
        {
          bindingId: 'bind_1',
          entityRef: 'workspace.shop:shp_01',
          platform: 'alpha',
          platformShopId: 'shp_01',
          displayName: '测试店',
          sessionId: created.id,
          createdAt: clock.now(),
        },
      ],
      clock.now(),
    )
    expect(handle.sessionHost.sessions.isBound(created.id)).toBe(true)
    expect(() =>
      handle.sessionHost.sessions.update(created.id, {
        policy: { ...createDefaultSessionPolicy(), evaluate: true },
      }),
    ).toThrow(/绑定/)
  })

  it('P0-7：examples/hello-plugin/hello@1.0.0 通过目录加载、display 校验与整目录哈希一致性校验', async () => {
    const pkgDir = resolve(__dirname, '../../../../examples/hello-plugin/hello@1.0.0')
    const loaded = await loadPackageDirectory(pkgDir)
    expect(loaded.manifest.id).toBe('hello')
    expect(loaded.manifest.version).toBe('1.0.0')
    expect(loaded.manifest.display?.name).toBe('示例工作台')
    expect(loaded.hash).toBe(computePackageDirectoryHash(pkgDir))
  })
})
