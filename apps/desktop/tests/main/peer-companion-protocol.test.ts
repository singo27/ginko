/**
 * Phase P1 双向跨包伴生协议（`peerExports`/`peerAccess`）完整单测（`docs/specs/0033` §3）。
 *
 * 覆盖：
 * 1. 双向 `peerAccess.tools ∩ peerExports.tools` 交集、`trustPolicy` 强制与停包即时吊销（fail-closed）；
 * 2. `scopeTag` / `bindingScopes` 实体绑定域隔离与无 `scopeTag` 拒匹配；
 * 3. 动态工具转发注入宿主签认 `caller: { kind: 'peer_companion', clientId, peerPackageId }` 与 `ControlGate` 免卡审计；
 * 4. `rpa_companion_control(action: 'invoke_action', sessionId)` 纯内存瞬时单会话只读 Grant、`finally` 必吊销与 ≤1MiB `data` 校验；
 * 5. `rpa_companion_reportState` 有界 `meta`（≤4KiB 清洗，超限 fail-closed）；
 * 6. `CompanionHost` 拓扑序启动、环检测拒启、按包注 `GINKO_PACKAGE_REGISTRY_URL`（零 Token 泄漏）、`bindings-changed` 异步推 `sync_bindings` 与关联伴生活跃任务停/卸守卫；
 * 7. `plugin-ipc.ts` `peerPackages` 投影、关联伴生控制/查询、`tab_open` origins 合并与 `PLATFORM_PRIMITIVES` 严锁本包。
 */
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FiberState } from '../../src/main/bedrock/api'
import { ManualClock, MemoryBrowserStore } from '@ginko/browser-core'
import type {
  CompanionDynamicToolSpec,
  PackageFeedTrustMode,
  PlatformPackageManifest,
  ShellSnapshot,
} from '@ginko/desktop-contracts'
import {
  buildPluginHostState,
  handlePluginInvoke,
  type PluginIpcRuntimePort,
} from '../../src/adapters/electron/plugin-ipc'
import { SessionPartitionHost, type ElectronSessionLike } from '../../src/adapters/partition'
import { createBedrockContext, type BedrockHandle } from '../../src/main/bedrock/context'
import { BUILTIN_PLUGINS, mountHostPlugins } from '../../src/main/plugins/mount'
import {
  bindCompanionCapabilities,
  ensureCompanionCollectGrantForBindings,
} from '../../src/main/plugins/packages/companion-capabilities'
import {
  EPHEMERAL_INVOKE_ACTION_CAPABILITIES,
  INVOKE_ACTION_MAX_TIMEOUT_MS,
  sanitizeRegistryUrlForChild,
  sortPackagesByPeerDependency,
} from '../../src/main/plugins/packages/companion-control'
import { CompanionHost, type CompanionChildHandle } from '../../src/main/plugins/packages/companion-host'
import {
  installPackageEntityBindings,
  PKG_ENTITY_BINDINGS_SETTING_KEY,
} from '../../src/main/plugins/packages/entity-bindings'
import type { LoadedPackage } from '../../src/main/plugins/packages/loader'
import { PackageRuntime } from '../../src/main/plugins/packages/runtime'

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

async function createHost(options: { mountPackages?: boolean } = {}): Promise<{ handle: BedrockHandle; root: string }> {
  const root = mkdtempSync(join(tmpdir(), 'ginko-peer-test-'))
  tempDirs.push(root)
  const store = new MemoryBrowserStore()
  const clock = new ManualClock(1_765_600_000_000)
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
  const mounted = await mountHostPlugins(handle.ctx, {
    ...(options.mountPackages === false ? { entries: BUILTIN_PLUGINS.filter((entry) => entry.id !== 'packages') } : {}),
  })
  disposes.push(async () => {
    handle.core.quitting = true
    if (mounted.hostFiber.state !== FiberState.DISPOSED) await mounted.hostFiber.dispose()
  })
  return { handle, root }
}

function makeLoaded(manifest: PlatformPackageManifest): LoadedPackage {
  return {
    dir: `/tmp/${manifest.id}@${manifest.version}`,
    hash: 'a'.repeat(64),
    manifest,
  }
}

function makeBaseManifest(id: string, extra: Partial<PlatformPackageManifest> = {}): PlatformPackageManifest {
  return {
    id,
    version: '1.0.0',
    sdk: 1,
    kind: 'platform',
    origins: [`https://${id}.example.com`],
    components: [
      {
        id: 'platform-core',
        kind: 'platform',
        activation: 'required',
        requires: [],
        provides: [`platform:${id}`],
      },
    ],
    ...extra,
  }
}

function writeCompanionFixture(root: string, packageId: string, companionId: string): void {
  const dir = join(root, 'companions', companionId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'index.mjs'), '// peer companion\n')
  writeFileSync(
    join(dir, 'companion.json'),
    JSON.stringify({ companionId, packageId, version: '1.0.0', entry: 'index.mjs' }),
  )
}

function makeFakeChild(): CompanionChildHandle {
  return {
    pid: 12345,
    kill: () => true,
    once: () => undefined,
  }
}

describe('双向 peerExports ∩ peerAccess 交集、trustPolicy、scopeTag 隔离与停包即时吊销', () => {
  it('按双向交集授 peer Grant 与 scopeTag 过滤后的最小采集 Grant；trustPolicy/停包严格 fail-closed', async () => {
    const { handle } = await createHost()
    const runtime = new PackageRuntime(handle.ctx)
    const sA = await handle.sessionHost.createSessionInternal({ name: '域A身份' })
    const sB = await handle.sessionHost.createSessionInternal({ name: '域B身份' })
    const sUntagged = await handle.sessionHost.createSessionInternal({ name: '无标签身份' })

    // 写入含 scopeTag 与无 scopeTag 的目标包绑定记录
    handle.core.store.setSetting(
      PKG_ENTITY_BINDINGS_SETTING_KEY,
      [
        {
          packageId: 'core-host',
          entityRef: 'workspace.ent:a',
          primarySessionId: sA.id,
          sessionIds: [sA.id],
          scopeTag: 'scope-a',
          updatedAt: 100,
        },
        {
          packageId: 'core-host',
          entityRef: 'workspace.ent:b',
          primarySessionId: sB.id,
          sessionIds: [sB.id],
          scopeTag: 'scope-b',
          updatedAt: 100,
        },
        {
          packageId: 'core-host',
          entityRef: 'workspace.ent:untagged',
          primarySessionId: sUntagged.id,
          sessionIds: [sUntagged.id],
          updatedAt: 100,
        },
      ],
      100,
    )

    const targetLoaded = makeLoaded(
      makeBaseManifest('core-host', {
        origins: ['https://host.example.com'],
        peerExports: {
          tools: ['core-host_list', 'core-host_import', 'core-host_only_target'],
          allowShareEntityBindings: true,
          trustPolicy: 'official',
        },
      }),
    )
    const peerLoaded = makeLoaded(
      makeBaseManifest('peer-sync', {
        origins: ['https://peer.example.com'],
        peerAccess: {
          targetPackageId: 'core-host',
          tools: ['core-host_list', 'core-host_import', 'core-host_not_exported'],
          shareEntityBindings: true,
          bindingScopes: ['scope-a'],
        },
      }),
    )
    expect((await runtime.start(targetLoaded)).ok).toBe(true)
    expect((await runtime.start(peerLoaded)).ok).toBe(true)

    const paired = handle.core.pairing.create({ displayName: 'PeerSync', harnessKind: 'companion' })
    const clientId = paired.pairing.clientId
    const trustModes = new Map<string, PackageFeedTrustMode>([
      ['core-host', 'official'],
      ['peer-sync', 'custom-key'],
    ])

    // 1) custom-key 调用方对抗 trustPolicy: 'official' → fail-closed，零 peer Grant 与零 collect Grant
    ensureCompanionCollectGrantForBindings(handle.ctx, runtime, clientId, 'peer-sync', undefined, true, (id) =>
      trustModes.get(id),
    )
    expect(handle.core.grants.listForClient(clientId)).toHaveLength(0)

    // 2) 切换为 official 信任根 → 精确交集 + 仅 scope-a 匹配（scope-b 与无 scopeTag 均被隔离）
    trustModes.set('peer-sync', 'official')
    ensureCompanionCollectGrantForBindings(handle.ctx, runtime, clientId, 'peer-sync', undefined, true, (id) =>
      trustModes.get(id),
    )
    const grants = handle.core.grants.listForClient(clientId)
    const peerGrant = grants.find((g) => g.source === 'peer')
    const collectGrant = grants.find((g) => g.source === 'template')
    expect(peerGrant).toBeDefined()
    expect(peerGrant?.capabilities).toEqual(['core-host_list', 'core-host_import'])
    expect(peerGrant?.scope.sessions).toEqual([sA.id])
    expect(peerGrant?.scope.entities).toEqual(['workspace.ent:a'])
    expect(collectGrant).toBeDefined()
    expect(collectGrant?.scope.sessions).toEqual([sA.id])
    expect(collectGrant?.scope.entities).toEqual(['workspace.ent:a'])
    expect(collectGrant?.scope.origins).toEqual(['https://peer.example.com'])

    // 3) 停掉目标主包 → 立即吊销 peer Grant 与共享采集 Grant（fail-closed）
    await runtime.stop('core-host')
    ensureCompanionCollectGrantForBindings(handle.ctx, runtime, clientId, 'peer-sync', undefined, true, (id) =>
      trustModes.get(id),
    )
    expect(handle.core.grants.listForClient(clientId)).toHaveLength(0)

    // 4) 目标主包改为 trustPolicy: 'any' 且 allowShareEntityBindings: false → custom-key 仅获工具交集、不共享绑定
    const targetAny = makeLoaded(
      makeBaseManifest('core-host', {
        version: '1.0.1',
        origins: ['https://host.example.com'],
        peerExports: {
          tools: ['core-host_list'],
          allowShareEntityBindings: false,
          trustPolicy: 'any',
        },
      }),
    )
    expect((await runtime.start(targetAny)).ok).toBe(true)
    trustModes.set('peer-sync', 'custom-key')
    ensureCompanionCollectGrantForBindings(handle.ctx, runtime, clientId, 'peer-sync', undefined, true, (id) =>
      trustModes.get(id),
    )
    const afterAny = handle.core.grants.listForClient(clientId)
    expect(afterAny.find((g) => g.source === 'peer')?.capabilities).toEqual(['core-host_list'])
    expect(afterAny.find((g) => g.source === 'peer')?.scope.sessions).toEqual([])
    expect(afterAny.find((g) => g.source === 'template')).toBeUndefined()
  })
})

describe('peer_companion 宿主签认转发、invoke_action 瞬时只读租约、meta 与拓扑/推送/活跃任务守卫', () => {
  it('转发跨包动态工具注入 host-attested peer_companion caller，外部客户端仍为 client；invoke_action 瞬时只读租约绝不落盘且 finally 必吊销', async () => {
    const { handle, root } = await createHost({ mountPackages: false })
    installPackageEntityBindings(handle.ctx)
    const runtime = new PackageRuntime(handle.ctx)
    const sBound = await handle.sessionHost.createSessionInternal({ name: '已绑身份' })
    const sUnbound = await handle.sessionHost.createSessionInternal({ name: '未绑探测身份' })
    const sOther = await handle.sessionHost.createSessionInternal({ name: '无关身份' })

    const targetLoaded = makeLoaded(
      makeBaseManifest('host-data', {
        origins: ['https://host.example.com'],
        peerExports: {
          tools: ['host-data_import'],
          allowShareEntityBindings: true,
          trustPolicy: 'official',
        },
      }),
    )
    const peerLoaded = makeLoaded(
      makeBaseManifest('peer-rpa', {
        origins: ['https://peer.example.com'],
        peerAccess: {
          targetPackageId: 'host-data',
          tools: ['host-data_import'],
          shareEntityBindings: true,
          bindingScopes: ['scope-x'],
        },
      }),
    )
    expect((await runtime.start(targetLoaded)).ok).toBe(true)
    expect((await runtime.start(peerLoaded)).ok).toBe(true)

    writeCompanionFixture(root, 'host-data', 'host-comp')
    writeCompanionFixture(root, 'peer-rpa', 'peer-comp')

    const spawnOrder: string[] = []
    const spawnedEnvs = new Map<string, Record<string, string>>()
    const receivedByHost: Array<Record<string, unknown>> = []
    const receivedByPeer: Array<Record<string, unknown>> = []
    let invokeActionHook: (() => Promise<void>) | undefined
    let invokeActionMode: 'ok' | 'throw' | 'oversized' = 'ok'

    const host = new CompanionHost({
      userDataDir: root,
      companionSearchRoots: [join(root, 'companions')],
      registerCapability: (def) => handle.ctx.capabilities.register(def),
      hasRegisteredCapability: (id) => handle.core.registry.has(id),
      getPeerTargetPackageId: (pkgId) => runtime.getRunning(pkgId)?.manifest.peerAccess?.targetPackageId,
      getPackageRegistryUrl: (pkgId) =>
        pkgId === 'peer-rpa' ? 'https://user:secret@private.feed.example/v1/' : 'https://public.feed.example/v1/',
      issuePairingToken: async (manifest) => {
        const created = handle.core.pairing.create({
          displayName: manifest.companionId,
          harnessKind: 'companion',
        })
        handle.core.grants.createCompanionHeartbeatGrant(created.pairing.clientId)
        return { clientId: created.pairing.clientId, token: created.token }
      },
      revokePairingToken: (cid) => {
        for (const g of handle.core.grants.listForClient(cid)) handle.core.grants.revoke(g.id)
      },
      spawnFn: (_cmd, _args, opts) => {
        const pkgId = opts.env['GINKO_PACKAGE_ID']!
        spawnOrder.push(pkgId)
        spawnedEnvs.set(pkgId, opts.env)
        return makeFakeChild()
      },
      fetchFn: async (url, init) => {
        const body = JSON.parse(init.body) as Record<string, unknown>
        if (url.includes(':48101')) {
          receivedByHost.push(body)
          return { ok: true, status: 200, json: async () => ({ ok: true, data: { imported: true } }) }
        }
        receivedByPeer.push(body)
        if (body['action'] === 'invoke_action') {
          if (invokeActionHook !== undefined) await invokeActionHook()
          if (invokeActionMode === 'throw') return { ok: false, status: 500, json: async () => ({}) }
          if (invokeActionMode === 'oversized') {
            return {
              ok: true,
              status: 200,
              json: async () => ({ accepted: true, data: { blob: 'x'.repeat(1_200_000) } }),
            }
          }
          return { ok: true, status: 200, json: async () => ({ accepted: true, data: { accounts: ['sub_1'] } }) }
        }
        return { ok: true, status: 200, json: async () => ({ accepted: true }) }
      },
    })
    disposes.push(() => host.dispose())

    // 绑定能力桥（覆写默认 packages 插件的 rpa_companion_* 以测试本隔离 host/runtime 实例）
    bindCompanionCapabilities(handle.ctx, runtime, host, { getPackageTrustMode: () => 'official' })

    // 1) 拓扑启动：传入 ['peer-rpa', 'host-data'] 必须先启 host-data 再启 peer-rpa；并按包注源地址且剥离凭据
    await host.syncStartedPackages(['peer-rpa', 'host-data'])
    expect(spawnOrder).toEqual(['host-data', 'peer-rpa'])
    expect(spawnedEnvs.get('host-data')?.['GINKO_PACKAGE_REGISTRY_URL']).toBe('https://public.feed.example/v1')
    expect(spawnedEnvs.get('peer-rpa')?.['GINKO_PACKAGE_REGISTRY_URL']).toBe('https://private.feed.example/v1')
    expect(JSON.stringify(spawnedEnvs.get('peer-rpa'))).not.toContain('secret')

    const hostIdentity = host.getManagedIdentity('host-comp')!
    const peerIdentity = host.getManagedIdentity('peer-comp')!

    // 上报动态工具与带敏感键的有界 meta
    const importTool: CompanionDynamicToolSpec = {
      id: 'host-data_import',
      tier: 'data.write',
      description: '跨包导入数据',
      targetKind: 'entity',
      auditFields: ['entityRef'],
      inputSchema: {
        type: 'object',
        properties: { entityRef: { type: 'string' } },
        required: ['entityRef'],
        additionalProperties: false,
      },
    }
    host.reportState(hostIdentity.clientId, {
      companionId: 'host-comp',
      packageId: 'host-data',
      version: '1.0.0',
      heartbeatAt: 1_765_600_000_000,
      controlEndpoint: 'http://127.0.0.1:48101/control',
      plans: [],
      tools: [importTool],
    })
    host.reportState(peerIdentity.clientId, {
      companionId: 'peer-comp',
      packageId: 'peer-rpa',
      version: '1.0.0',
      heartbeatAt: 1_765_600_000_000,
      controlEndpoint: 'http://127.0.0.1:48102/control',
      plans: [
        {
          planId: 'plan_peer_1',
          entityRef: 'workspace.ent:x1',
          sessionId: sBound.id,
          schedule: '0 8 * * *',
          status: 'running',
          pendingDays: [],
        },
      ],
      meta: { supportsProbe: true, token: 'must-be-stripped', cookie: 'strip-me' },
    })
    expect(host.snapshot('peer-comp')[0]?.meta).toEqual({ supportsProbe: true })

    // 超 4KiB meta fail-closed 丢弃
    host.reportState(peerIdentity.clientId, {
      companionId: 'peer-comp',
      packageId: 'peer-rpa',
      version: '1.0.0',
      heartbeatAt: 1_765_600_000_000,
      controlEndpoint: 'http://127.0.0.1:48102/control',
      plans: [
        {
          planId: 'plan_peer_1',
          entityRef: 'workspace.ent:x1',
          sessionId: sBound.id,
          schedule: '0 8 * * *',
          status: 'running',
          pendingDays: [],
        },
      ],
      meta: { huge: 'a'.repeat(5000) },
    })
    expect(host.snapshot('peer-comp')[0]?.meta).toBeUndefined()

    // 2) 停/卸主包前检查关联伴生活跃任务（fail-closed CAPACITY）
    expect(host.getActiveTasksForPackage('host-data')).toEqual([
      { companionId: 'peer-comp', planId: 'plan_peer_1', entityRef: 'workspace.ent:x1' },
    ])
    expect(() => host.assertNoActiveTasksForPackage('host-data', '停止')).toThrow(/ACTIVE_TASK_RUNNING|正在执行/)
    await expect(host.stopForPackage('host-data', { checkActiveTasks: true })).rejects.toMatchObject({
      code: 'CAPACITY',
    })

    // 3) bindings-changed 自动对账 peer Grant 并异步推 sync_bindings（仅含匹配 scope-x 的绑定）
    handle.core.store.setSetting(
      PKG_ENTITY_BINDINGS_SETTING_KEY,
      [
        {
          packageId: 'host-data',
          entityRef: 'workspace.ent:x1',
          primarySessionId: sBound.id,
          sessionIds: [sBound.id],
          scopeTag: 'scope-x',
          updatedAt: 200,
        },
        {
          packageId: 'host-data',
          entityRef: 'workspace.ent:other',
          primarySessionId: sOther.id,
          sessionIds: [sOther.id],
          scopeTag: 'scope-other',
          updatedAt: 200,
        },
      ],
      200,
    )
    handle.ctx.emit('ginko:packages/bindings-changed')
    await vi.waitFor(() => expect(receivedByPeer.some((b) => b['action'] === 'sync_bindings')).toBe(true))
    const syncPush = receivedByPeer.find((b) => b['action'] === 'sync_bindings')
    expect(syncPush?.['payload']).toEqual({
      targetPackageId: 'host-data',
      bindings: [{ entityRef: 'workspace.ent:x1', sessionIds: [sBound.id], scopeTag: 'scope-x' }],
    })

    // 4) peer 伴生通过 ControlGate 调用主包 data.write 动态工具：免确认卡直通 + 宿主签认 peer_companion
    const peerCallRes = await handle.core.controlGate.execute({
      caller: {
        kind: 'client',
        clientId: peerIdentity.clientId!,
        displayName: 'peer-comp',
        clientRole: 'companion',
      },
      capabilityId: 'host-data_import',
      rawInput: { entityRef: 'workspace.ent:x1' },
    })
    expect(peerCallRes).toEqual({ ok: true, data: { imported: true } })
    expect(receivedByHost[0]?.['caller']).toEqual({
      kind: 'peer_companion',
      clientId: peerIdentity.clientId,
      peerPackageId: 'peer-rpa',
    })

    // 外部客户端调用仍要求确认卡，且确认后转发的 caller 是 client（绝非 peer_companion）
    const extPaired = handle.core.pairing.create({ displayName: 'External', harnessKind: 'generic' })
    const extAsk = await handle.core.controlGate.execute({
      caller: { kind: 'client', clientId: extPaired.pairing.clientId, displayName: 'External' },
      capabilityId: 'host-data_import',
      rawInput: { entityRef: 'workspace.ent:x1' },
    })
    expect(extAsk.ok).toBe(false)
    if (!extAsk.ok) {
      expect(extAsk.error.code).toBe('CONFIRMATION_REQUIRED')
      const confId = extAsk.error.details?.['confirmationId'] as string
      handle.core.confirmations.approve(confId, 'once')
      const extOk = await handle.core.controlGate.execute({
        caller: { kind: 'client', clientId: extPaired.pairing.clientId, displayName: 'External' },
        capabilityId: 'host-data_import',
        rawInput: { entityRef: 'workspace.ent:x1' },
        confirmationId: confId,
      })
      expect(extOk).toEqual({ ok: true, data: { imported: true } })
      expect(receivedByHost[receivedByHost.length - 1]?.['caller']).toEqual({
        kind: 'client',
        clientId: extPaired.pairing.clientId,
      })
    }

    // 5) invoke_action(sessionId): 调用期间存在纯内存瞬时单会话只读 Grant（零写/零 page_act/零 page_evaluate/未落盘），finally 必吊销
    let capturedDuringInvoke: ReturnType<typeof handle.core.grants.listForClient> = []
    let persistedDuringInvokeCount = -1
    invokeActionHook = async () => {
      capturedDuringInvoke = handle.core.grants.listForClient(peerIdentity.clientId!)
      persistedDuringInvokeCount = handle.core.store
        .listGrants(peerIdentity.clientId!)
        .filter((g) => g.id.startsWith('grant_ephemeral_')).length
    }
    const invokeOk = await handle.core.controlGate.execute({
      caller: { kind: 'human', windowId: 'win_1', viewKind: 'chrome' },
      capabilityId: 'rpa_companion_control',
      rawInput: {
        companionId: 'peer-comp',
        action: 'invoke_action',
        sessionId: sUnbound.id,
        payload: { op: 'probe_accounts' },
      },
    })
    expect(invokeOk).toEqual({
      ok: true,
      data: {
        ok: true,
        companionId: 'peer-comp',
        action: 'invoke_action',
        accepted: true,
        data: { accounts: ['sub_1'] },
      },
    })
    const ephem = capturedDuringInvoke.find((g) => g.id.startsWith('grant_ephemeral_'))
    expect(ephem).toBeDefined()
    expect(ephem?.scope.sessions).toEqual([sUnbound.id])
    expect(ephem?.scope.origins).toEqual(['https://peer.example.com'])
    expect(ephem?.capabilities).toEqual([...EPHEMERAL_INVOKE_ACTION_CAPABILITIES])
    expect(ephem?.capabilities).not.toContain('page_act')
    expect(ephem?.capabilities).not.toContain('page_evaluate')
    expect(ephem?.capabilities).not.toContain('platform_downloadFile')
    expect(ephem!.expiresAt! - ephem!.createdAt).toBeLessThanOrEqual(INVOKE_ACTION_MAX_TIMEOUT_MS)
    // 绝不持久化到 store
    expect(persistedDuringInvokeCount).toBe(0)
    // 调用结束后已彻底吊销
    expect(
      handle.core.grants.listForClient(peerIdentity.clientId!).some((g) => g.id.startsWith('grant_ephemeral_')),
    ).toBe(false)
    // POST 请求体含顶层 sessionId
    const invokeReq = receivedByPeer.find((b) => b['action'] === 'invoke_action')
    expect(invokeReq?.['sessionId']).toBe(sUnbound.id)

    // 失败场景（HTTP 500）下 finally 仍必吊销瞬时 Grant
    invokeActionMode = 'throw'
    const invokeErr = await handle.core.controlGate.execute({
      caller: { kind: 'human', windowId: 'win_1', viewKind: 'chrome' },
      capabilityId: 'rpa_companion_control',
      rawInput: { companionId: 'peer-comp', action: 'invoke_action', sessionId: sUnbound.id },
    })
    expect(invokeErr.ok).toBe(false)
    expect(
      handle.core.grants.listForClient(peerIdentity.clientId!).some((g) => g.id.startsWith('grant_ephemeral_')),
    ).toBe(false)

    // 超 1MiB 返回 data 必须 fail-closed EVIDENCE_REJECTED 且 finally 吊销
    invokeActionMode = 'oversized'
    const invokeOversized = await handle.core.controlGate.execute({
      caller: { kind: 'human', windowId: 'win_1', viewKind: 'chrome' },
      capabilityId: 'rpa_companion_control',
      rawInput: { companionId: 'peer-comp', action: 'invoke_action', sessionId: sUnbound.id },
    })
    expect(invokeOversized.ok).toBe(false)
    if (!invokeOversized.ok) expect(invokeOversized.error.code).toBe('EVIDENCE_REJECTED')
    expect(
      handle.core.grants.listForClient(peerIdentity.clientId!).some((g) => g.id.startsWith('grant_ephemeral_')),
    ).toBe(false)
  })

  it('拓扑排序检测循环依赖 fail-closed 拒绝启动涉环伴生并清洗源地址凭据', async () => {
    expect(
      sortPackagesByPeerDependency(['c', 'b', 'a'], (id) => (id === 'c' ? 'b' : id === 'b' ? 'a' : undefined)),
    ).toEqual({ ordered: ['a', 'b', 'c'], cycleIds: [] })

    expect(
      sortPackagesByPeerDependency(['a', 'b', 'ok'], (id) => (id === 'a' ? 'b' : id === 'b' ? 'a' : undefined)),
    ).toEqual({ ordered: ['ok'], cycleIds: ['a', 'b'] })

    expect(sanitizeRegistryUrlForChild('https://tok:pw@feed.example.com/v1/')).toBe('https://feed.example.com/v1')
    expect(sanitizeRegistryUrlForChild('file:///etc/passwd')).toBeNull()

    const root = mkdtempSync(join(tmpdir(), 'ginko-peer-cycle-'))
    tempDirs.push(root)
    writeCompanionFixture(root, 'pkg-a', 'comp-a')
    writeCompanionFixture(root, 'pkg-b', 'comp-b')
    writeCompanionFixture(root, 'pkg-ok', 'comp-ok')
    const spawned: string[] = []
    const warnings: string[] = []
    const host = new CompanionHost({
      userDataDir: root,
      companionSearchRoots: [join(root, 'companions')],
      getPeerTargetPackageId: (id) => (id === 'pkg-a' ? 'pkg-b' : id === 'pkg-b' ? 'pkg-a' : undefined),
      onWarning: (msg) => warnings.push(msg),
      spawnFn: (_cmd, _args, opts) => {
        spawned.push(opts.env['GINKO_PACKAGE_ID']!)
        return makeFakeChild()
      },
    })
    disposes.push(() => host.dispose())
    await host.syncStartedPackages(['pkg-a', 'pkg-b', 'pkg-ok'])
    expect(spawned).toEqual(['pkg-ok'])
    expect(warnings.some((w) => w.includes('依赖环'))).toBe(true)
  })
})

describe('plugin-ipc.ts 双向跨包 peerPackages 投影、控制放行、tab_open 合并与 PLATFORM_PRIMITIVES 隔离', () => {
  function makePeerSnapshot(overrides?: Partial<ShellSnapshot['app']>): ShellSnapshot {
    return {
      revision: 1,
      app: {
        name: 'Ginko',
        version: '0.4.3',
        platform: 'linux',
        effectiveTheme: 'dark',
        isDefaultBrowser: false,
        defaultBrowserPrompted: true,
        preferences: {
          themePreference: 'dark',
          uiScale: 1,
          bookmarkBarVisible: false,
          defaultBookmarkScope: 'global',
          defaultSearchEngine: 'bing',
          closeBehavior: 'quit',
          addressBarPins: [],
        },
        startedPackageIds: ['host-app', 'peer-official', 'peer-custom'],
        installedPackages: [
          {
            id: 'host-app',
            version: 'host-app@1.0.0',
            activeVersion: '1.0.0',
            availableLocalVersions: ['1.0.0'],
            hash: 'a'.repeat(64),
            source: 'official-store',
            trustMode: 'official',
            installedAt: '2026-12-25T00:00:00Z',
            name: '主工作台',
            shortBadge: '主',
            accent: 'indigo',
            badgeClass: 'shell-package-badge-indigo',
            description: '主工作台',
            category: 'tools',
            portals: [{ name: '主入口', desc: '主后台', url: 'https://host.example.com' }],
            scripts: [],
            origins: ['https://host.example.com'],
            permissions: [],
            peerExports: {
              tools: ['host-app_import'],
              allowShareEntityBindings: true,
              trustPolicy: 'official',
            },
            hasUpdate: false,
          },
          {
            id: 'peer-official',
            version: 'peer-official@1.0.0',
            activeVersion: '1.0.0',
            availableLocalVersions: ['1.0.0'],
            hash: 'b'.repeat(64),
            source: 'official-store',
            trustMode: 'official',
            installedAt: '2026-12-25T00:00:00Z',
            name: '官方伴生',
            shortBadge: '伴',
            accent: 'emerald',
            badgeClass: 'shell-package-badge-emerald',
            description: '官方采集伴生',
            category: 'tools',
            portals: [{ name: '伴生后台', desc: '扩展入口', url: 'https://peer-off.example.com' }],
            scripts: [],
            origins: ['https://peer-off.example.com'],
            platforms: [{ id: 'portal-a', label: '门户 A' }],
            permissions: [],
            peerAccess: {
              targetPackageId: 'host-app',
              tools: ['host-app_import'],
              shareEntityBindings: true,
            },
            hasUpdate: false,
          },
          {
            id: 'peer-custom',
            version: 'peer-custom@1.0.0',
            activeVersion: '1.0.0',
            availableLocalVersions: ['1.0.0'],
            hash: 'c'.repeat(64),
            source: 'official-store',
            trustMode: 'custom-key',
            installedAt: '2026-12-25T00:00:00Z',
            name: '自定义源伴生',
            shortBadge: '自',
            accent: 'amber',
            badgeClass: 'shell-package-badge-amber',
            description: '未通过 official 策略的伴生',
            category: 'tools',
            portals: [],
            scripts: [],
            origins: ['https://peer-custom.example.com'],
            permissions: [],
            peerAccess: {
              targetPackageId: 'host-app',
              tools: ['host-app_import'],
              shareEntityBindings: true,
            },
            hasUpdate: false,
          },
        ],
        companionStates: [
          {
            companionId: 'host-rpa',
            packageId: 'host-app',
            version: '1.0.0',
            processState: 'running',
            online: true,
            heartbeatAt: 1000,
            restarts: 0,
            plans: [],
          },
          {
            companionId: 'peer-off-rpa',
            packageId: 'peer-official',
            version: '1.0.0',
            processState: 'running',
            online: true,
            heartbeatAt: 1000,
            restarts: 0,
            plans: [],
            meta: { mode: 'fast-probe' },
          },
          {
            companionId: 'peer-custom-rpa',
            packageId: 'peer-custom',
            version: '1.0.0',
            processState: 'running',
            online: true,
            heartbeatAt: 1000,
            restarts: 0,
            plans: [],
          },
        ],
        mcpSocketPath: '',
        mcpBridgePath: '',
        lastRunClean: true,
        trayAvailable: false,
        ...overrides,
      },
      sessions: [],
      windows: [],
      window: {
        windowId: 'win_1',
        activeSessionId: null,
        tabs: [],
        activeTabId: null,
        maxVisibleTabsPerSession: 50,
        activeTabBookmarked: false,
        viewMode: { kind: 'workspace', packageId: 'host-app', panel: 'overview' },
        surfaces: [],
        loading: false,
        canGoBack: false,
        canGoForward: false,
        find: { open: false, query: '', matches: 0, activeMatchOrdinal: 0 },
        agentTabs: [],
        downloads: [],
        bookmarksRevision: 0,
        mirroringTabId: null,
        inboxCount: 0,
        runningCount: 0,
        decisions: [],
      },
    }
  }

  it('投影已启动且过 trustPolicy 的 peerPackages，放行 rpa_companion_control/status、合并 tab_open origins，并严锁 PLATFORM_PRIMITIVES', async () => {
    const snap = makePeerSnapshot()
    const state = buildPluginHostState(snap, 'host-app')
    expect(state.peerPackages).toHaveLength(1)
    expect(state.peerPackages?.[0]).toEqual({
      packageId: 'peer-official',
      display: {
        name: '官方伴生',
        shortBadge: '伴',
        portals: [{ name: '伴生后台', desc: '扩展入口', url: 'https://peer-off.example.com' }],
      },
      origins: ['https://peer-off.example.com'],
      platforms: [{ id: 'portal-a', label: '门户 A' }],
      companion: expect.objectContaining({ companionId: 'peer-off-rpa', meta: { mode: 'fast-probe' } }),
    })

    const port: PluginIpcRuntimePort = {
      resolveSender: () => ({ windowId: 'win_1', packageId: 'host-app' }),
      snapshotFor: () => snap,
      isCapabilityBound: () => true,
      isPackageStarted: (id) => (snap.app.startedPackageIds ?? []).includes(id),
      invokeHuman: async (cap, payload) => {
        if (cap === 'rpa_companion_status') {
          return { ok: true, data: { companions: snap.app.companionStates } }
        }
        return { ok: true, data: { cap, payload } }
      },
      windowHandleFor: () => null,
    }
    const binding = { windowId: 'win_1', packageId: 'host-app' }

    // 1) 放行已授权运行中伴生的 rpa_companion_control & rpa_companion_status；拒绝未过 trustPolicy 的 custom-key 伴生
    const ctrlOk = await handlePluginInvoke(port, binding, 'rpa_companion_control', {
      companionId: 'peer-off-rpa',
      action: 'invoke_action',
      sessionId: 'ses_1',
    })
    expect(ctrlOk.ok).toBe(true)

    const ctrlDenied = await handlePluginInvoke(port, binding, 'rpa_companion_control', {
      companionId: 'peer-custom-rpa',
      action: 'run_now',
    })
    expect(ctrlDenied.ok).toBe(false)
    if (!ctrlDenied.ok) expect(ctrlDenied.error.code).toBe('GRANT_DENIED')

    const statusAll = await handlePluginInvoke(port, binding, 'rpa_companion_status', {})
    expect(statusAll.ok).toBe(true)
    if (statusAll.ok) {
      const comps = (statusAll.data as { companions: Array<{ companionId: string }> }).companions
      expect(comps.map((c) => c.companionId)).toEqual(['host-rpa', 'peer-off-rpa'])
    }

    // 2) tab_open 合并授权伴生包 origins，拒绝未授权自定义源伴生 origins
    const tabPeerOk = await handlePluginInvoke(port, binding, 'tab_open', {
      sessionId: 'ses_1',
      url: 'https://peer-off.example.com/workbench',
    })
    expect(tabPeerOk.ok).toBe(true)

    const tabCustomDenied = await handlePluginInvoke(port, binding, 'tab_open', {
      sessionId: 'ses_1',
      url: 'https://peer-custom.example.com/workbench',
    })
    expect(tabCustomDenied.ok).toBe(false)
    if (!tabCustomDenied.ok) expect(tabCustomDenied.error.code).toBe('GRANT_DENIED')

    // 3) PLATFORM_PRIMITIVES 严锁 input.packageId === packageId（禁止跨包调用）
    for (const primitive of ['platform_identityProbe', 'platform_signedFetch', 'platform_downloadFile']) {
      const crossRes = await handlePluginInvoke(port, binding, primitive, {
        packageId: 'peer-official',
        sessionId: 'ses_1',
      })
      expect(crossRes.ok).toBe(false)
      if (!crossRes.ok) expect(crossRes.error.code).toBe('GRANT_DENIED')
    }
  })
})

describe('packages 插件 pkg_feed_* human-only 能力接线校验', () => {
  it('挂载 packagesPlugin 后 5 条 pkg_feed_* 能力均已绑定，仅人侧可调，外部客户端一律 GRANT_DENIED', async () => {
    const { handle } = await createHost()
    const feedCaps = [
      'pkg_feed_list',
      'pkg_feed_add',
      'pkg_feed_update',
      'pkg_feed_remove',
      'pkg_feed_reset_official',
    ] as const
    for (const cap of feedCaps) {
      expect(handle.core.registry.isBound(cap)).toBe(true)
    }

    const humanList = await handle.core.controlGate.execute({
      caller: { kind: 'human', windowId: 'win_1', viewKind: 'chrome' },
      capabilityId: 'pkg_feed_list',
      rawInput: {},
    })
    expect(humanList.ok).toBe(true)
    if (humanList.ok) {
      const data = humanList.data as { feeds: Array<{ id: string; builtin?: boolean }> }
      expect(data.feeds.some((f) => f.id === 'official-public' && f.builtin === true)).toBe(true)
    }

    const extPaired = handle.core.pairing.create({ displayName: 'External', harnessKind: 'generic' })
    const extDenied = await handle.core.controlGate.execute({
      caller: { kind: 'client', clientId: extPaired.pairing.clientId, displayName: 'External' },
      capabilityId: 'pkg_feed_list',
      rawInput: {},
    })
    expect(extDenied.ok).toBe(false)
    if (!extDenied.ok) expect(extDenied.error.code).toBe('GRANT_DENIED')
  })
})
