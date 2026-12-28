/**
 * 通用会话实体锁表 `pkg.entityBindings`（守 `I21` / `I2`）与伴生动态 `<packageId>_*` 工具网关注册转发单测。
 */
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FiberState } from '../../src/main/bedrock/api'
import { ManualClock, MemoryBrowserStore } from '@ginko/browser-core'
import type { CompanionDynamicToolSpec } from '@ginko/desktop-contracts'
import { SessionPartitionHost, type ElectronSessionLike } from '../../src/adapters/partition'
import { createBedrockContext, type BedrockHandle } from '../../src/main/bedrock/context'
import { mountHostPlugins } from '../../src/main/plugins/mount'
import { CompanionHost } from '../../src/main/plugins/packages/companion-host'
import {
  PKG_ENTITY_BINDINGS_SETTING_KEY,
  readAllEntityBindings,
  syncPackageEntityBindings,
} from '../../src/main/plugins/packages/entity-bindings'

vi.mock('electron', () => {
  const nativeTheme = {
    shouldUseDarkColors: false,
    themeSource: 'system',
    on: () => nativeTheme,
    off: () => nativeTheme,
  }
  class DummyView {
    webContents = {
      setWindowOpenHandler: () => {},
      setBackgroundThrottling: () => {},
      send: () => {},
    }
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
    app: {
      getPath: (name: string) => `/tmp/ginko-electron-mock/${name}`,
      isDefaultProtocolClient: () => false,
      setAsDefaultProtocolClient: () => true,
      removeAsDefaultProtocolClient: () => true,
    },
    ipcMain: ipcBus,
    ipcRenderer: ipcBus,
    globalShortcut: { register: () => true, unregister: () => {}, unregisterAll: () => {} },
    safeStorage: {
      isAsyncEncryptionAvailable: async () => false,
      encryptStringAsync: async (v: string) => Buffer.from(v),
      decryptStringAsync: async () => ({ result: '', shouldReEncrypt: false }),
    },
    nativeTheme,
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    Menu: { buildFromTemplate: () => ({ popup: () => {}, closePopup: () => {} }) },
    shell: { openPath: async () => '', showItemInFolder: () => {} },
    nativeImage: {
      createFromBuffer: () => ({
        isEmpty: () => true,
        toPNG: () => Buffer.alloc(0),
        getSize: () => ({ width: 0, height: 0 }),
        getScaleFactors: () => [1],
        toBitmap: () => Buffer.alloc(0),
      }),
    },
    clipboard: { writeText: () => {}, readText: () => '' },
    screen: {
      getPrimaryDisplay: () => ({
        workArea: { x: 0, y: 0, width: 1920, height: 1080 },
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      }),
      getAllDisplays: () => [],
    },
    BrowserWindow: DummyView,
    WebContentsView: DummyView,
    BaseWindow: DummyView,
  }
})

class FakeElectronSession extends EventEmitter implements ElectronSessionLike {
  constructor(private readonly storagePath: string) {
    super()
  }
  getStoragePath(): string {
    return this.storagePath
  }
  async setProxy(): Promise<void> {}
  async closeAllConnections(): Promise<void> {}
  async clearData(): Promise<void> {}
  async clearAuthCache(): Promise<void> {}
  getUserAgent(): string {
    return 'Mozilla/5.0'
  }
  setUserAgent(): void {}
  setPermissionRequestHandler(): void {}
  setPermissionCheckHandler(): void {}
}

const tempDirs: string[] = []
const disposes: Array<() => Promise<void>> = []

afterEach(async () => {
  while (disposes.length > 0) {
    const fn = disposes.pop()
    if (fn !== undefined) await fn().catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

async function createMountedHost(): Promise<{ handle: BedrockHandle; root: string }> {
  const root = mkdtempSync(join(tmpdir(), 'ginko-entity-dyn-'))
  tempDirs.push(root)
  const store = new MemoryBrowserStore()
  const clock = new ManualClock(1_765_500_000_000)
  const partitions = new SessionPartitionHost({
    sessionDataDir: root,
    factory: { fromPath: (p) => new FakeElectronSession(p) },
    isPermissionAllowed: () => false,
  })
  const handle = createBedrockContext({
    store,
    clock,
    partitions,
    paths: {
      userDataDir: root,
      sessionDataDir: root,
      shellEntry: { type: 'file', path: join(root, 'index.html') },
      preloadPath: join(root, 'preload.js'),
      mcpSocketPath: '',
      mcpBridgePath: join(root, 'mcp.js'),
      trayIconPath: join(root, 'icon.png'),
    },
    bootFlags: { lastRunClean: true, bookmarksTreeUpgraded: false },
    chromeImporter: {
      importBookmarks: async () => ({
        kind: 'bookmarks',
        ok: false,
        imported: 0,
        duplicates: 0,
        skipped: 0,
        messages: [],
      }),
      importHistory: async () => ({ kind: 'history', ok: false, imported: 0, duplicates: 0, skipped: 0, messages: [] }),
    },
    auditDir: join(root, 'audit'),
  })
  const mounted = await mountHostPlugins(handle.ctx)
  disposes.push(async () => {
    handle.core.quitting = true
    if (mounted.hostFiber.state !== FiberState.DISPOSED) await mounted.hostFiber.dispose()
  })
  return { handle, root }
}

describe('通用会话实体锁表 pkg.entityBindings（守 I21 + 多会话解析 + 旧表升级）', () => {
  it('同步实体绑定前先关闭 evaluate 并落审计 evaluate_locked_by_binding，多会话反查与会话删除清理生效', async () => {
    const { handle } = await createMountedHost()
    const sPrimary = await handle.sessionHost.createSessionInternal({ name: '甲工作台会话' })
    const sAd = await handle.sessionHost.createSessionInternal({ name: '甲投放会话' })

    // 绑店前人为开启 evaluate
    handle.sessionHost.sessions.update(sPrimary.id, {
      policy: { ...sPrimary.policy, evaluate: true },
    })
    handle.sessionHost.sessions.update(sAd.id, {
      policy: { ...sAd.policy, evaluate: true },
    })
    expect(handle.sessionHost.sessions.get(sPrimary.id).policy.evaluate).toBe(true)

    let changedCount = 0
    handle.ctx.on('ginko:packages/bindings-changed', () => {
      changedCount += 1
    })

    syncPackageEntityBindings(handle.ctx, 'alpha', [
      {
        entityRef: 'workspace.shop:shp_01',
        primarySessionId: sPrimary.id,
        sessionIds: [sPrimary.id, sAd.id],
      },
    ])

    // I21：两个会话的 evaluate 均已被强制锁死为 false 且 isBound 为 true，无法再开启
    expect(handle.sessionHost.sessions.get(sPrimary.id).policy.evaluate).toBe(false)
    expect(handle.sessionHost.sessions.get(sAd.id).policy.evaluate).toBe(false)
    expect(handle.sessionHost.sessions.isBound(sPrimary.id)).toBe(true)
    expect(handle.sessionHost.sessions.isBound(sAd.id)).toBe(true)
    expect(() =>
      handle.sessionHost.sessions.update(sPrimary.id, {
        policy: { ...handle.sessionHost.sessions.get(sPrimary.id).policy, evaluate: true },
      }),
    ).toThrow()
    expect(handle.core.recentAuditTypes.filter((t) => t === 'evaluate_locked_by_binding')).toHaveLength(2)
    expect(changedCount).toBe(1)

    // EntityResolver 多会话反查
    expect(handle.ctx.entityResolvers.lookupEntity('workspace.shop:shp_01')).toEqual({
      sessionId: sPrimary.id,
      sessionIds: [sPrimary.id, sAd.id],
      packageId: 'alpha',
    })

    // 删除附会话自动从 sessionIds 剔除；删除主会话自动移除整条绑定
    await handle.ctx.serial('ginko:session/will-delete', sAd.id)
    expect(handle.ctx.entityResolvers.lookupEntity('workspace.shop:shp_01')?.sessionIds).toEqual([sPrimary.id])
    expect(handle.sessionHost.sessions.isBound(sAd.id)).toBe(false)

    await handle.ctx.serial('ginko:session/will-delete', sPrimary.id)
    expect(handle.ctx.entityResolvers.lookupEntity('workspace.shop:shp_01')).toBeNull()
  })

  it('首次读取 pkg.entityBindings 为空时无缝从旧 data.bindings 升级迁移', async () => {
    const { handle } = await createMountedHost()
    handle.core.store.setSetting(
      'data.bindings',
      [
        {
          bindingId: 'bind_legacy_1',
          entityRef: 'workspace.shop:shp_legacy',
          platform: 'alpha',
          platformShopId: 'shp_legacy',
          displayName: '旧版旗舰店',
          sessionId: 'ses_shop',
          adAccounts: [{ advertiserId: 'adv_1', sessionId: 'ses_ads', displayName: '甲投放1', addedAt: 100 }],
          createdAt: 12345,
        },
      ],
      12345,
    )

    const migrated = readAllEntityBindings(handle.ctx)
    expect(migrated).toEqual([
      {
        packageId: 'alpha',
        entityRef: 'workspace.shop:shp_legacy',
        primarySessionId: 'ses_shop',
        sessionIds: ['ses_shop', 'ses_ads'],
        updatedAt: 12345,
      },
    ])
    expect(handle.core.store.getSetting(PKG_ENTITY_BINDINGS_SETTING_KEY)).toEqual(migrated)
  })
})

describe('伴生动态 <packageId>_* 工具注册、ControlGate 预检/转发与生命周期清理', () => {
  it('校验 <packageId>_* 前缀防覆盖内置能力，转发 data.write precheck/execute 并在停伴生时彻底卸载', async () => {
    const { handle, root } = await createMountedHost()
    const sPrimary = await handle.sessionHost.createSessionInternal({ name: '主店身份' })
    const compDir = join(root, 'installed-pkg', 'alpha@1.0.0', 'companion')
    mkdirSync(compDir, { recursive: true })
    writeFileSync(join(compDir, 'index.cjs'), '// companion\n')
    writeFileSync(
      join(compDir, 'companion.json'),
      JSON.stringify({ companionId: 'alpha-rpa', packageId: 'alpha', version: '1.0.0', entry: 'index.cjs' }),
    )

    const invokedRequests: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = []
    const spawnedEnvs: Array<Record<string, string>> = []
    const warnings: string[] = []

    const host = new CompanionHost({
      userDataDir: root,
      companionSearchRoots: [join(root, 'installed-pkg')],
      registerCapability: (def) => handle.ctx.capabilities.register(def),
      hasRegisteredCapability: (id) => handle.core.registry.has(id),
      onEntityBindingsReport: (pkgId, bindings) => syncPackageEntityBindings(handle.ctx, pkgId, bindings),
      onWarning: (msg) => warnings.push(msg),
      spawnFn: (_cmd, _args, opts) => {
        spawnedEnvs.push(opts.env)
        return {
          pid: 43210,
          kill: () => true,
          once: () => undefined,
        }
      },
      fetchFn: async (_url, init) => {
        const parsedBody = JSON.parse(init.body) as Record<string, unknown>
        invokedRequests.push({ headers: init.headers, body: parsedBody })
        if (parsedBody['toolId'] === 'alpha_query') {
          if ((parsedBody['input'] as { fail?: boolean })?.fail === true) {
            return {
              ok: false,
              status: 400,
              json: async () => ({
                ok: false,
                error: { code: 'HEALTH_BLOCKED', message: '缺少成本覆盖', details: { day: '2026-07-01' } },
              }),
            }
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, data: { rows: [{ gmv: 12800 }] } }),
          }
        }
        if (parsedBody['toolId'] === 'alpha_import_file' && parsedBody['phase'] === 'precheck') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              data: {
                targetSummary: '示例甲旗舰店（shp_01）',
                impactSummary: '覆盖 2026-07-01..07-03 共 120 行',
                details: { entityRef: 'workspace.shop:shp_01' },
              },
            }),
          }
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, data: { status: 'completed', importId: 'imp_1' } }),
        }
      },
    })
    disposes.push(() => host.dispose())

    await host.syncStartedPackages(['alpha'])
    expect(spawnedEnvs).toHaveLength(1)
    expect(spawnedEnvs[0]?.['GINKO_PACKAGE_ID']).toBe('alpha')
    expect(spawnedEnvs[0]?.['GINKO_PLUGIN_DATA_DIR']).toBe(join(root, 'plugin-data', 'alpha'))

    const dynamicTools: CompanionDynamicToolSpec[] = [
      {
        id: 'alpha_query',
        tier: 'read',
        description: '示例甲经营指标查询',
        targetKind: 'entity',
        auditFields: ['entityRef'],
        inputSchema: {
          type: 'object',
          properties: {
            entityRef: { type: 'string' },
            fail: { type: 'boolean' },
          },
          required: ['entityRef'],
          additionalProperties: false,
        },
      },
      {
        id: 'alpha_import_file',
        tier: 'data.write',
        description: '导入示例甲导出报表',
        targetKind: 'entity',
        taskSupport: 'optional',
        auditFields: ['entityRef'],
        inputSchema: {
          type: 'object',
          properties: {
            entityRef: { type: 'string' },
            path: { type: 'string' },
          },
          required: ['entityRef', 'path'],
          additionalProperties: false,
        },
      },
      // 越权工具（前缀非 alpha. 与试图冒充静态能力）：必须被拒绝
      {
        id: 'mentor.hijack',
        tier: 'read',
        description: '跨包伪造工具',
        targetKind: 'none',
        inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
      },
      {
        id: 'session_list',
        tier: 'read',
        description: '覆盖内置能力',
        targetKind: 'none',
        inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
      },
    ]

    host.reportState(undefined, {
      companionId: 'alpha-rpa',
      packageId: 'alpha',
      version: '1.0.0',
      heartbeatAt: 1_765_500_000_000,
      controlEndpoint: 'http://127.0.0.1:48999/control',
      plans: [],
      entityBindings: [
        { entityRef: 'workspace.shop:shp_01', primarySessionId: sPrimary.id, sessionIds: [sPrimary.id] },
      ],
      tools: dynamicTools,
    })

    expect(host.snapshot('alpha-rpa')[0]?.registeredTools).toEqual(['alpha_query', 'alpha_import_file'])
    expect(handle.core.registry.isBound('mentor.hijack')).toBe(false)
    expect(warnings.length).toBe(2)

    // 1. 人侧调用动态 read 工具 → 经 ControlGate 转发并携带 x-ginko-control-secret
    const queryOk = await handle.core.controlGate.execute({
      caller: { kind: 'human', windowId: 'win_1', viewKind: 'chrome' },
      capabilityId: 'alpha_query',
      rawInput: { entityRef: 'workspace.shop:shp_01' },
    })
    expect(queryOk).toEqual({ ok: true, data: { rows: [{ gmv: 12800 }] } })
    expect(invokedRequests[0]?.headers['x-ginko-control-secret']).toBeTruthy()
    expect(invokedRequests[0]?.body).toMatchObject({
      kind: 'tool_invoke',
      toolId: 'alpha_query',
      caller: { kind: 'human' },
      phase: 'execute',
    })

    // 2. 伴生返回 { ok: false, error } → 映射为 GinkoError 错误信封
    const queryErr = await handle.core.controlGate.execute({
      caller: { kind: 'human', windowId: 'win_1', viewKind: 'chrome' },
      capabilityId: 'alpha_query',
      rawInput: { entityRef: 'workspace.shop:shp_01', fail: true },
    })
    expect(queryErr).toMatchObject({
      ok: false,
      error: { code: 'HEALTH_BLOCKED', message: '缺少成本覆盖', details: { day: '2026-07-01' } },
    })

    // 3. Harness 无授权调用动态 data.write 工具 → 触发伴生 precheck 并在收件箱生成带摘要的确认卡
    const paired = handle.core.pairing.create({ displayName: 'Harness', harnessKind: 'generic' })
    const importAsk = await handle.core.controlGate.execute({
      caller: { kind: 'client', clientId: paired.pairing.clientId, displayName: 'Harness' },
      capabilityId: 'alpha_import_file',
      rawInput: { entityRef: 'workspace.shop:shp_01', path: '/tmp/order.csv' },
    })
    expect(importAsk.ok).toBe(false)
    if (!importAsk.ok) {
      expect(importAsk.error.code).toBe('CONFIRMATION_REQUIRED')
      expect(importAsk.error.details?.['precheck']).toMatchObject({
        summary: '示例甲旗舰店（shp_01） · 覆盖 2026-07-01..07-03 共 120 行',
      })
      const confId = importAsk.error.details?.['confirmationId'] as string
      handle.core.confirmations.approve(confId, 'once')
      const importExec = await handle.core.controlGate.execute({
        caller: { kind: 'client', clientId: paired.pairing.clientId, displayName: 'Harness' },
        capabilityId: 'alpha_import_file',
        rawInput: { entityRef: 'workspace.shop:shp_01', path: '/tmp/order.csv' },
        confirmationId: confId,
      })
      expect(importExec).toEqual({ ok: true, data: { status: 'completed', importId: 'imp_1' } })
    }

    // 4. 停止伴生后，动态工具立即从 CapabilityRegistry 彻底卸载
    await host.stopCompanion('alpha-rpa')
    expect(handle.core.registry.has('alpha_query')).toBe(false)
    expect(handle.core.registry.has('alpha_import_file')).toBe(false)
    expect(host.snapshot('alpha-rpa')[0]?.registeredTools).toEqual([])
  })
})
