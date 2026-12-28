/**
 * Stage L2 桌面端回归测试：
 * 1. 基于 Electron `session.webRequest` 的快速取消写闸门（组合在 S3 导航白名单之后、零 60s 挂起、
 *    覆盖 Worker/Service Worker 与 WebSocket、一次性 pass 消费与在途写锁释放）；
 * 2. 平台包启动自动挂载 `endpoints.yaml` 写规则、停包自动清理；
 * 3. `download_list` 对 MCP 剥离本地 `savePath`、对人保留；
 * 4. `audit_clearResultUnknown` 仅人可调且落盘审计；
 * 5. 诊断脱敏覆盖行中令牌与 `err.message`，且诊断 ZIP 含真实脱敏 settings。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ManualClock, MemoryBrowserStore, createDefaultSessionPolicy, newId } from '@ginko/browser-core'
import type { PlatformPackageManifest } from '@ginko/desktop-contracts'
import { ChromeImporter } from '../../src/adapters/electron/chrome-import'
import { SessionPartitionHost, type BeforeRequestDetails, type ElectronSessionLike } from '../../src/adapters/partition'
import { bootBedrock } from '../../src/main/bedrock/boot-gate'
import { createBedrockContext } from '../../src/main/bedrock/context'
import { findControlledRequestOwnerOf } from '../../src/main/bedrock/session-host-queries'
import { maskSensitiveText, redactRecord, toErrorSummary } from '../../src/main/diagnostics/redact'
import { approveConfirmation } from '../../src/main/plugins/control-mcp/confirmations'
import { diagnosticsPlugin } from '../../src/main/plugins/diagnostics'
import { downloadsPlugin } from '../../src/main/plugins/downloads'
import { PackageRuntime } from '../../src/main/plugins/packages/registry'
import { writeGatePlugin } from '../../src/main/plugins/write-gate'
import { createWriteGateController, type GatePending } from '../../src/main/plugins/write-gate/resolver'

function parseStoreZip(buf: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>()
  let offset = 0
  while (offset + 30 <= buf.length && buf.readUInt32LE(offset) === 0x04034b50) {
    const compSize = buf.readUInt32LE(offset + 18)
    const nameLen = buf.readUInt16LE(offset + 26)
    const extraLen = buf.readUInt16LE(offset + 28)
    const nameStart = offset + 30
    const name = buf.subarray(nameStart, nameStart + nameLen).toString('utf8')
    const dataStart = nameStart + nameLen + extraLen
    entries.set(name, buf.subarray(dataStart, dataStart + compSize))
    offset = dataStart + compSize
  }
  return entries
}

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
    app: { getPath: () => '/tmp', getVersion: () => '0.6.0-test', setName: () => {} },
    ipcMain: ipcBus,
    nativeTheme,
    nativeImage: { createEmpty: () => ({ isEmpty: () => true }) },
    Menu: { buildFromTemplate: () => ({ popup: () => {} }) },
    clipboard: { readText: () => '', writeText: () => {} },
    shell: { openPath: async () => '', showItemInFolder: () => {} },
    dialog: { showSaveDialog: async () => ({ canceled: true }) },
  }
})

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function createFakeElectronSession(storagePath: string) {
  let beforeRequestListener: ((details: BeforeRequestDetails, cb: (r: { cancel: boolean }) => void) => void) | null =
    null
  let completedListener: ((details: { id: number; webContentsId?: number }) => void) | null = null
  let errorListener: ((details: { id: number; webContentsId?: number; error?: string }) => void) | null = null

  const session: ElectronSessionLike & {
    webRequest: NonNullable<ElectronSessionLike['webRequest']> & {
      onSendHeaders: (fn: unknown) => void
      onCompleted: (fn: typeof completedListener) => void
      onErrorOccurred: (fn: typeof errorListener) => void
    }
  } = {
    getStoragePath: () => storagePath,
    clearData: async () => {},
    clearAuthCache: async () => {},
    setProxy: async () => {},
    setUserAgent: () => {},
    getUserAgent: () => 'Mozilla/5.0 Electron/45',
    setPermissionRequestHandler: () => {},
    setPermissionCheckHandler: () => {},
    webRequest: {
      onBeforeRequest: (_filter, listener) => {
        beforeRequestListener = listener
      },
      onSendHeaders: () => {},
      onCompleted: (listener) => {
        completedListener = listener
      },
      onErrorOccurred: (listener) => {
        errorListener = listener
      },
    },
  }

  return {
    session,
    dispatchBeforeRequest(details: BeforeRequestDetails): { cancel: boolean } {
      if (beforeRequestListener === null) throw new Error('onBeforeRequest not attached')
      let result: { cancel: boolean } | undefined
      beforeRequestListener(details, (r) => {
        result = r
      })
      if (result === undefined) throw new Error('onBeforeRequest did not invoke callback synchronously')
      return result
    },
    dispatchCompleted(id: number, webContentsId?: number): void {
      completedListener?.({ id, ...(webContentsId !== undefined ? { webContentsId } : {}) })
    },
    dispatchError(id: number, error = 'ERR_ABORTED'): void {
      errorListener?.({ id, error })
    },
  }
}

describe('Stage L2: session.webRequest 快速取消写闸门（Worker/SW/WS/路径级/锁周期）', () => {
  it('与 S3 导航白名单无冲突组合：快速 cancel 生成卡、覆盖 Worker 与 WebSocket、批准发放一次性 pass 并在在途期持写锁', async () => {
    const dir = makeTempDir('ginko-l2-wg-')
    const clock = new ManualClock(1_700_000_000_000)
    const store = new MemoryBrowserStore()
    const sesId = newId('ses', 1)
    const fakeSess = createFakeElectronSession(join(dir, 'Partitions', 'session', sesId))
    const partitions = new SessionPartitionHost({
      sessionDataDir: dir,
      factory: { fromPath: () => fakeSess.session },
      isPermissionAllowed: () => false,
    })

    const audits: Array<{ type: string; [key: string]: unknown }> = []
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
        trayIconPath: join(dir, 'tray.png'),
      },
      bootFlags: { lastRunClean: true, bookmarksTreeUpgraded: false },
      chromeImporter: new ChromeImporter({ store, clock }),
      auditDir: join(dir, 'audit'),
      onAudit: (ev) => audits.push(ev),
    })

    const { ctx } = handle
    await ctx.plugin(writeGatePlugin).await()

    // 挂载分区并接入 networkTracker（与生产 session-host-mount 相同）
    const ses = {
      id: sesId,
      name: 'Main',
      color: 'jade' as const,
      platform: 'generic' as const,
      proxy: { mode: 'direct' as const },
      partitionKey: `session:${sesId}`,
      storagePath: join(dir, 'Partitions', 'session', sesId),
      health: 'unknown' as const,
      identityFingerprint: 'generic',
      identityEpoch: 0,
      policy: createDefaultSessionPolicy(),
      createdAt: clock.now(),
      lastUsedAt: clock.now(),
      pinned: false,
      position: 0,
    }
    store.insertSession(ses)
    await partitions.mount(ses)
    handle.sessionHost.tabGuard.trackSession(fakeSess.session as never)

    // 模拟会话内存在一个受控标签（webContentsId=42），另一未借出人标签（webContentsId=99）
    vi.spyOn(handle.sessionHost, 'findControlledRequestOwner').mockImplementation((sid, wcId) => {
      if (sid !== sesId) return null
      if (wcId === 99) return null
      if (wcId === 42) return { tabId: 'tab_ctrl', clientId: 'harness:a', isWorker: false }
      if (wcId === undefined || wcId < 0) return { tabId: 'tab_ctrl', clientId: 'harness:a', isWorker: true }
      return null
    })

    ctx.writeGateSource.addRules([
      {
        capability: 'endpoint:demo.update_price',
        endpointId: 'update_price',
        packageId: 'demo',
        methods: ['POST'],
        originPatterns: ['https://shop.example.com'],
        pathPatterns: ['/api/v1/goods/{id}/price'],
      },
      {
        capability: 'endpoint:demo.ws_block',
        endpointId: 'ws_block',
        packageId: 'demo',
        methods: ['POST'],
        originPatterns: ['https://shop.example.com'],
        pathPatterns: ['/ws/**'],
        wsPolicy: 'deny',
      },
    ])

    // 0) S3 导航白名单依旧生效（未被 WriteGate 覆盖）
    expect(
      fakeSess.dispatchBeforeRequest({
        id: 1,
        method: 'GET',
        url: 'file:///etc/passwd',
        resourceType: 'mainFrame',
        webContentsId: 99,
      }),
    ).toEqual({ cancel: true })

    // 1) 人类未借出标签发起同路径 POST 直接放行
    expect(
      fakeSess.dispatchBeforeRequest({
        id: 2,
        method: 'POST',
        url: 'https://shop.example.com/api/v1/goods/999/price',
        resourceType: 'xhr',
        webContentsId: 99,
      }),
    ).toEqual({ cancel: false })

    // 2) 受控标签路径不匹配规则时放行（只记录 unclassified_non_get）
    expect(
      fakeSess.dispatchBeforeRequest({
        id: 3,
        method: 'POST',
        url: 'https://shop.example.com/api/v1/goods/999/other',
        resourceType: 'xhr',
        webContentsId: 42,
      }),
    ).toEqual({ cancel: false })
    expect(audits.some((a) => a.type === 'unclassified_non_get')).toBe(true)

    // 3) 受控会话内 Service Worker（webContentsId=undefined）命中写路径 → 立即同步 cancel: true 并建确认卡
    expect(
      fakeSess.dispatchBeforeRequest({
        id: 4,
        method: 'POST',
        url: 'https://shop.example.com/api/v1/goods/123/price',
        resourceType: 'other',
      }),
    ).toEqual({ cancel: true })
    const pendingCards = handle.core.confirmations.listPending()
    expect(pendingCards).toHaveLength(1)
    expect(pendingCards[0]?.capability).toBe('endpoint:demo.update_price')
    // 等待人工批准期间不占实体写锁
    expect(handle.core.controlGate.writeLocks.isLocked({ sessionId: sesId }, clock.now())).toBe(false)

    // 4) 受控会话 WebSocket 升级命中 wsPolicy: 'deny' → 立即 cancel: true 并记录 write_gate_ws_blocked
    expect(
      fakeSess.dispatchBeforeRequest({
        id: 5,
        method: 'GET',
        url: 'wss://shop.example.com/ws/bid',
        resourceType: 'webSocket',
        webContentsId: 42,
      }),
    ).toEqual({ cancel: true })
    expect(audits.some((a) => a.type === 'write_gate_ws_blocked' && a.policy === 'deny')).toBe(true)

    // 5) 人工批准确认卡 → 发放一次性 pass → 下一次重试放行并持有写锁 → 并发请求被 busy 拒绝 → onCompleted 释放写锁
    await expect(approveConfirmation(ctx, pendingCards[0]!.id, 'once')).resolves.toEqual({ ok: true })
    expect(
      fakeSess.dispatchBeforeRequest({
        id: 6,
        method: 'POST',
        url: 'https://shop.example.com/api/v1/goods/123/price',
        resourceType: 'xhr',
        webContentsId: 42,
      }),
    ).toEqual({ cancel: false })
    expect(handle.core.controlGate.writeLocks.isLocked({ sessionId: sesId }, clock.now())).toBe(true)

    // 在途期并发写请求直接被写锁拒绝
    expect(
      fakeSess.dispatchBeforeRequest({
        id: 7,
        method: 'POST',
        url: 'https://shop.example.com/api/v1/goods/123/price',
        resourceType: 'xhr',
        webContentsId: 42,
      }),
    ).toEqual({ cancel: true })
    expect(audits.some((a) => a.type === 'write_gate_busy_rejected')).toBe(true)

    // onCompleted 释放写锁；一次性 pass 已耗尽，再次发起需重新确认
    fakeSess.dispatchCompleted(6, 42)
    expect(handle.core.controlGate.writeLocks.isLocked({ sessionId: sesId }, clock.now())).toBe(false)
    expect(
      fakeSess.dispatchBeforeRequest({
        id: 8,
        method: 'POST',
        url: 'https://shop.example.com/api/v1/goods/123/price',
        resourceType: 'xhr',
        webContentsId: 42,
      }),
    ).toEqual({ cancel: true })

    // 显式测试 createWriteGateController 独立释放
    const soloPending: GatePending = new Map()
    const soloCtrl = createWriteGateController(ctx, soloPending)
    soloCtrl.dispose()
    handle.core.auditLog.close()
  })

  it('PackageRuntime 启动包时自动向 ctx.writeGateSource 注册 endpoints.yaml 写规则，停包后自动卸载', async () => {
    const dir = makeTempDir('ginko-l2-pkg-wg-')
    const clock = new ManualClock(1_700_000_000_000)
    const store = new MemoryBrowserStore()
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
        trayIconPath: join(dir, 'tray.png'),
      },
      bootFlags: { lastRunClean: true, bookmarksTreeUpgraded: false },
      chromeImporter: new ChromeImporter({ store, clock }),
      auditDir: join(dir, 'audit'),
    })

    const runtime = new PackageRuntime(() => handle.ctx)
    const manifest: PlatformPackageManifest = {
      id: 'acme',
      version: '1.0.0',
      sdk: 1,
      kind: 'platform',
      origins: ['https://acme.example.com'],
    }
    const startRes = await runtime.start({
      dir,
      manifest,
      hash: 'sha256:abc',
      hasCompanion: false,
      declarations: {
        endpoints: new Map([
          [
            'submit',
            {
              id: 'submit',
              method: 'POST',
              origin: 'https://acme.example.com',
              pathTemplate: '/api/orders/{id}/confirm',
              effect: 'write',
              response: { kind: 'json' },
              gate: { capability: 'endpoint:acme.submit', wsPolicy: 'deny' },
            },
          ],
        ]),
        schemas: new Map(),
      },
    })
    expect(startRes.ok).toBe(true)
    expect(handle.ctx.writeGateSource.getRules()).toHaveLength(1)
    expect(handle.ctx.writeGateSource.getRules()[0]).toMatchObject({
      capability: 'endpoint:acme.submit',
      packageId: 'acme',
      pathPatterns: ['/api/orders/{id}/confirm'],
      wsPolicy: 'deny',
    })

    await runtime.stop('acme')
    expect(handle.ctx.writeGateSource.getRules()).toHaveLength(0)
    handle.core.auditLog.close()
  })
})

describe('Stage L2: download_list 路径脱敏、audit_clearResultUnknown 与诊断日志脱敏/设置导出', () => {
  it('download_list 对 MCP 客户端剥离 savePath，对人保留；audit_clearResultUnknown 仅人可调且落盘审计', async () => {
    const dir = makeTempDir('ginko-l2-dl-audit-')
    const clock = new ManualClock(1_700_000_000_000)
    const store = new MemoryBrowserStore()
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
        trayIconPath: join(dir, 'tray.png'),
      },
      bootFlags: { lastRunClean: true, bookmarksTreeUpgraded: false },
      chromeImporter: new ChromeImporter({ store, clock }),
      auditDir: join(dir, 'audit'),
    })

    await handle.ctx.plugin(downloadsPlugin).await()
    await handle.ctx.plugin(diagnosticsPlugin).await()

    const workSesId = newId('ses', 2)
    const ses = handle.sessionHost.sessions.create(
      {
        name: 'Work',
        color: 'jade',
        proxy: { mode: 'direct' },
        storagePath: join(dir, 'Partitions', 'session', workSesId),
      },
      { id: workSesId },
    )
    store.upsertDownload({
      id: 'dl_1',
      sessionId: ses.id,
      url: 'https://files.example.com/report.csv',
      savePath: '/home/secret-user/Downloads/report.csv',
      state: 'completed',
      receivedBytes: 100,
      totalBytes: 100,
      startedAt: clock.now(),
    })

    handle.core.grants.createAdminPreset({
      clientId: 'harness:mcp',
      scopeKind: 'session',
      depth: 'readonly',
      sessionId: ses.id,
      ttl: '30d',
    })

    const mcpRes = await handle.core.controlGate.execute({
      caller: { kind: 'client', clientId: 'harness:mcp', displayName: 'MCP' },
      capabilityId: 'download_list',
      rawInput: { sessionId: ses.id },
    })
    expect(mcpRes.ok).toBe(true)
    if (mcpRes.ok) {
      const downloads = (mcpRes.data as { downloads: Array<{ fileName: string; savePath?: string }> }).downloads
      expect(downloads[0]?.fileName).toBe('report.csv')
      expect(downloads[0]?.savePath).toBeUndefined()
    }

    const humanRes = await handle.core.controlGate.execute({
      caller: { kind: 'human', windowId: 'win_1', viewKind: 'chrome' },
      capabilityId: 'download_list',
      rawInput: { sessionId: ses.id },
    })
    expect(humanRes.ok).toBe(true)
    if (humanRes.ok) {
      const downloads = (humanRes.data as { downloads: Array<{ savePath?: string }> }).downloads
      expect(downloads[0]?.savePath).toBe('/home/secret-user/Downloads/report.csv')
    }

    // audit_clearResultUnknown 拒绝 MCP 客户端调用，仅人可调且落盘事件审计
    const mcpClear = await handle.core.controlGate.execute({
      caller: { kind: 'client', clientId: 'harness:mcp', displayName: 'MCP' },
      capabilityId: 'audit_clearResultUnknown',
      rawInput: { clientId: 'harness:mcp' },
    })
    expect(mcpClear.ok).toBe(false)
    if (!mcpClear.ok) expect(mcpClear.error.code).toBe('GRANT_DENIED')

    const humanClear = await handle.core.controlGate.execute({
      caller: { kind: 'human', windowId: 'win_1', viewKind: 'chrome' },
      capabilityId: 'audit_clearResultUnknown',
      rawInput: { clientId: 'harness:mcp', reason: 'verified manually' },
    })
    expect(humanClear.ok).toBe(true)
    expect(handle.core.auditLog.readAll().some((l) => l.capability === 'event.audit_result_unknown_cleared')).toBe(true)
    handle.core.auditLog.close()
  })

  it('diagnostics/redact 脱敏 msg 与 err.message 中的行中令牌，bootBedrock 导出 ZIP 含非空脱敏 settings', async () => {
    const rawMsg =
      'auth failed for ginko_pat_AbCdEf1234567890 with Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig123456 and https://alice:s3cr3t@proxy.example.com/a'
    const scrubbed = maskSensitiveText(rawMsg)
    expect(scrubbed).not.toContain('ginko_pat_AbCdEf1234567890')
    expect(scrubbed).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(scrubbed).not.toContain('alice:s3cr3t')
    expect(scrubbed).toContain('[REDACTED]')

    const rec = redactRecord({
      ts: 1,
      level: 'error',
      subsystem: 'mcp.http',
      event: 'auth.fail',
      msg: 'rejected token ginko_pat_SecretToken99999',
      err: toErrorSummary(new Error('header Authorization: Bearer super_secret_token_value')),
    })
    expect(rec.msg).not.toContain('SecretToken99999')
    expect(rec.err?.message).not.toContain('super_secret_token_value')

    const dir = makeTempDir('ginko-l2-boot-diag-')
    const booted = await bootBedrock({
      userDataDir: dir,
      sessionDataDir: dir,
      clock: new ManualClock(1_700_000_000_000),
      sessionFactory: { fromPath: () => ({}) as never },
    })
    booted.store.setSetting('preferences', { theme: 'dark', uiScale: 1 }, 1_700_000_000_000)
    const zip = booted.diagnostics.exportPackage()
    const entries = parseStoreZip(zip)
    const metaRaw = entries.get('meta.json')?.toString('utf8') ?? '{}'
    const meta = JSON.parse(metaRaw) as { settings?: Record<string, unknown> }
    expect(meta.settings?.['preferences']).toEqual({ theme: 'dark', uiScale: 1 })
    expect(meta.settings?.['sessionCount']).toBe(0)
    booted.store.close()
    booted.logger.closeSync()
  })

  it('WriteGate 绕过负例与生命周期闭合：载荷篡改/跨端借票/重试去重/锁竞争保票/requiresWatch 复验/关标签 SW 拦截/审计落链与 reclaim 释锁', async () => {
    const dir = makeTempDir('ginko-l2-wg-hardening-')
    const clock = new ManualClock(1_700_000_000_000)
    const store = new MemoryBrowserStore()
    const sesId = newId('ses', 3)
    const fakeSess = createFakeElectronSession(join(dir, 'Partitions', 'session', sesId))
    const partitions = new SessionPartitionHost({
      sessionDataDir: dir,
      factory: { fromPath: () => fakeSess.session },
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
        trayIconPath: join(dir, 'tray.png'),
      },
      bootFlags: { lastRunClean: true, bookmarksTreeUpgraded: false },
      chromeImporter: new ChromeImporter({ store, clock }),
      auditDir: join(dir, 'audit'),
    })
    const { ctx } = handle
    await ctx.plugin(writeGatePlugin).await()

    const ses = {
      id: sesId,
      name: 'Hardening',
      color: 'jade' as const,
      platform: 'generic' as const,
      proxy: { mode: 'direct' as const },
      partitionKey: `session:${sesId}`,
      storagePath: join(dir, 'Partitions', 'session', sesId),
      health: 'unknown' as const,
      identityFingerprint: 'generic',
      identityEpoch: 0,
      policy: createDefaultSessionPolicy(),
      createdAt: clock.now(),
      lastUsedAt: clock.now(),
      pinned: false,
      position: 0,
    }
    store.insertSession(ses)
    await partitions.mount(ses)
    handle.sessionHost.tabGuard.trackSession(fakeSess.session as never)

    let ownerMode: 'clientA' | 'clientB' | 'tab2' | 'closed' = 'clientA'
    vi.spyOn(handle.sessionHost, 'findControlledRequestOwner').mockImplementation((sid, wcId) => {
      if (sid !== sesId) return null
      if (ownerMode === 'clientB') return { tabId: 'tab_a', clientId: 'harness:b', isWorker: false }
      if (ownerMode === 'tab2') return { tabId: 'tab_b', clientId: 'harness:a', isWorker: false }
      if (ownerMode === 'closed') return { tabId: 'worker:tab_a', clientId: 'harness:a', isWorker: true }
      return { tabId: 'tab_a', clientId: 'harness:a', isWorker: wcId === undefined }
    })

    // 模拟真实窗口最小化对 requiresWatch 的影响
    let minimized = false
    vi.spyOn(handle.windowManager, 'broadcastAll').mockImplementation(() => {})
    handle.windowManager.windows.set('win_watch', {
      host: {
        windowId: 'win_watch',
        window: { isMinimized: () => minimized, isVisible: () => true },
      },
      hiddenByClose: false,
      sessionId: sesId,
      viewMode: { kind: 'browse' },
    } as never)
    vi.spyOn(handle.windowManager, 'windowActiveTarget').mockReturnValue({ sessionId: sesId, tabId: 'tab_a' })

    ctx.writeGateSource.addRules([
      {
        capability: 'endpoint:demo.bid',
        endpointId: 'bid',
        packageId: 'demo',
        methods: ['POST'],
        originPatterns: ['https://ads.example.com'],
        pathPatterns: ['/api/v1/bid'],
        requiresWatch: true,
      },
    ])

    const bodyA = new TextEncoder().encode(JSON.stringify({ bid: 100 }))
    const bodyTampered = new TextEncoder().encode(JSON.stringify({ bid: 99999 }))

    // 1) 同请求连续触发 2 次必须去重为 1 张确认卡（修复 per-request requestId 破坏去重）
    expect(
      fakeSess.dispatchBeforeRequest({
        id: 10,
        method: 'POST',
        url: 'https://ads.example.com/api/v1/bid',
        resourceType: 'fetch',
        webContentsId: 42,
        uploadData: [{ bytes: bodyA }],
      }),
    ).toEqual({ cancel: true })
    expect(
      fakeSess.dispatchBeforeRequest({
        id: 11,
        method: 'POST',
        url: 'https://ads.example.com/api/v1/bid',
        resourceType: 'fetch',
        webContentsId: 42,
        uploadData: [{ bytes: bodyA }],
      }),
    ).toEqual({ cancel: true })
    expect(handle.core.confirmations.listPending()).toHaveLength(1)
    // write_gate_intercepted 必须真正落盘进 AuditLog（进入 PERSISTED_SECURITY_AUDITS）
    expect(handle.core.auditLog.readAll().some((l) => l.capability === 'event.write_gate_intercepted')).toBe(true)

    const cardId = handle.core.confirmations.listPending()[0]!.id

    // 2) 窗口最小化时批准 requiresWatch 卡片必须报 PRESENCE_REQUIRED，且卡片保持 pending
    minimized = true
    await expect(approveConfirmation(ctx, cardId, 'once')).rejects.toMatchObject({ code: 'PRESENCE_REQUIRED' })
    expect(handle.core.confirmations.get(cardId)?.status).toBe('pending')

    // 恢复可见后批准成功，签发一次性 pass
    minimized = false
    await expect(approveConfirmation(ctx, cardId, 'once')).resolves.toEqual({ ok: true })

    // 3) 载荷篡改 / 跨客户端 / 跨标签 / 窗口最小化重试均不得消耗或绕过 pass
    expect(
      fakeSess.dispatchBeforeRequest({
        id: 12,
        method: 'POST',
        url: 'https://ads.example.com/api/v1/bid',
        resourceType: 'fetch',
        webContentsId: 42,
        uploadData: [{ bytes: bodyTampered }],
      }),
    ).toEqual({ cancel: true })
    ownerMode = 'clientB'
    expect(
      fakeSess.dispatchBeforeRequest({
        id: 13,
        method: 'POST',
        url: 'https://ads.example.com/api/v1/bid',
        resourceType: 'fetch',
        webContentsId: 42,
        uploadData: [{ bytes: bodyA }],
      }),
    ).toEqual({ cancel: true })
    ownerMode = 'tab2'
    expect(
      fakeSess.dispatchBeforeRequest({
        id: 14,
        method: 'POST',
        url: 'https://ads.example.com/api/v1/bid',
        resourceType: 'fetch',
        webContentsId: 42,
        uploadData: [{ bytes: bodyA }],
      }),
    ).toEqual({ cancel: true })
    ownerMode = 'clientA'
    minimized = true
    expect(
      fakeSess.dispatchBeforeRequest({
        id: 15,
        method: 'POST',
        url: 'https://ads.example.com/api/v1/bid',
        resourceType: 'fetch',
        webContentsId: 42,
        uploadData: [{ bytes: bodyA }],
      }),
    ).toEqual({ cancel: true })
    minimized = false

    // 4) 外部写锁占用导致 WRITE_LOCK_HELD 时不得误销毁已批准 pass；解锁后原请求可成功放行
    const blockerLock = handle.core.controlGate.writeLocks.acquireOrThrow(
      { sessionId: sesId },
      { capability: 'other', holderId: 'other', now: clock.now() },
    )
    expect(
      fakeSess.dispatchBeforeRequest({
        id: 16,
        method: 'POST',
        url: 'https://ads.example.com/api/v1/bid',
        resourceType: 'fetch',
        webContentsId: 42,
        uploadData: [{ bytes: bodyA }],
      }),
    ).toEqual({ cancel: true })
    blockerLock.release()

    // 5) 解锁后原请求持同一 pass 成功放行并持有写锁；supersedeForTab 立即释放该标签的在途写锁
    expect(
      fakeSess.dispatchBeforeRequest({
        id: 17,
        method: 'POST',
        url: 'https://ads.example.com/api/v1/bid',
        resourceType: 'fetch',
        webContentsId: 42,
        uploadData: [{ bytes: bodyA }],
      }),
    ).toEqual({ cancel: false })
    expect(handle.core.controlGate.writeLocks.isLocked({ sessionId: sesId }, clock.now())).toBe(true)
    ctx.writeGateSource.supersedeForTab('tab_a')
    expect(handle.core.controlGate.writeLocks.isLocked({ sessionId: sesId }, clock.now())).toBe(false)
    handle.core.auditLog.close()
  })

  it('redact 脱敏覆盖 socks5/wss 账密、>512B 长凭据、多段 Cookie 与 toErrorSummary；bootBedrock 导出脱敏 settings 且不静默吞掉 consuming 卡', async () => {
    const longSecret = 'S'.repeat(700)
    const complex = [
      'proxy=socks5://u1:p1@10.0.0.1:1080',
      'ws=wss://u2:p2@ws.example.com/stream',
      `secret="${longSecret}"`,
      'Cookie: sid=abc; token=xyz_secret; theme=dark',
    ].join('\n')
    const masked = maskSensitiveText(complex)
    expect(masked).not.toContain('u1:p1')
    expect(masked).not.toContain('u2:p2')
    expect(masked).not.toContain(longSecret)
    expect(masked).not.toContain('xyz_secret')

    const summary = toErrorSummary(new Error('failed with ginko_pat_DirectLeak999999 and socks5://bob:pw@1.2.3.4:1080'))
    expect(summary.message).not.toContain('DirectLeak999999')
    expect(summary.message).not.toContain('bob:pw')

    const dir = makeTempDir('ginko-l2-boot-redaction-')
    const clock = new ManualClock(1_700_000_000_000)
    const booted1 = await bootBedrock({
      userDataDir: dir,
      sessionDataDir: dir,
      clock,
      sessionFactory: { fromPath: () => ({}) as never },
    })
    booted1.store.setSetting(
      'preferences',
      { homeUrl: 'https://alice:topsecret@portal.example.com/home?token=abc', theme: 'dark' },
      clock.now(),
    )
    booted1.store.setSetting('packages.started', ['hello'], clock.now())
    booted1.store.insertConfirmation({
      id: 'conf_still_consuming',
      clientId: 'harness:boot',
      mode: 'tool_call',
      capability: 'page_act',
      tier: 'act',
      targetJson: '{"sessionId":"ses_1"}',
      paramsHash: 'h',
      frozenParamsJson: '{}',
      paramsRedactedJson: '{}',
      sixElementsJson: '{}',
      status: 'consuming',
      resultingGrantId: null,
      createdAt: clock.now(),
      expiresAt: clock.now() + 60_000,
      consumedAt: clock.now(),
      resolvedAt: null,
      originAuditId: 'aud_boot_1',
    })
    const zip = booted1.diagnostics.exportPackage()
    const entries = parseStoreZip(zip)
    const metaRaw = entries.get('meta.json')?.toString('utf8') ?? '{}'
    expect(metaRaw).not.toContain('topsecret')
    expect(metaRaw).not.toContain('token=abc')
    const meta = JSON.parse(metaRaw) as { settings?: Record<string, unknown> }
    expect(meta.settings?.['packages.started']).toEqual(['hello'])
    booted1.store.close()
    booted1.logger.closeSync()

    // 再次 bootBedrock：绝不静默覆盖 consuming 卡（留给 ConfirmationService.expireAllOnStartup 写 result_unknown 并熔断）
    const booted2 = await bootBedrock({
      userDataDir: dir,
      sessionDataDir: dir,
      clock,
      sessionFactory: { fromPath: () => ({}) as never },
    })
    expect(booted2.store.getConfirmation('conf_still_consuming')?.status).toBe('consuming')
    booted2.store.close()
    booted2.logger.closeSync()
  })

  it('findControlledRequestOwnerOf 拦截关标签后滞留 Service Worker / sendBeacon 及多受控客户端歧义隔离', () => {
    const entries = new Map<
      string,
      {
        tabId: string
        sessionId: string
        owner: 'human' | { clientId: string }
        view?: { webContents: { id: number } }
      }
    >()
    const fakeHost = {
      tabs: {
        has: () => false,
        get: () => {
          throw new Error('no')
        },
      },
      sessionRuntime: {
        get: (sid: string) => (sid === 'ses_1' ? { entries } : null),
        allRuntimes: () => [{ entries }],
      },
    } as never

    // 1) 单受控标签存活：wcId=42 与 SW（undefined）均归属 harness:a
    entries.set('tab_a', {
      tabId: 'tab_a',
      sessionId: 'ses_1',
      owner: { clientId: 'harness:a' },
      view: { webContents: { id: 42 } },
    })
    expect(findControlledRequestOwnerOf(fakeHost, 'ses_1', 42)).toEqual({
      tabId: 'tab_a',
      clientId: 'harness:a',
      isWorker: false,
    })
    expect(findControlledRequestOwnerOf(fakeHost, 'ses_1', undefined)).toEqual({
      tabId: 'tab_a',
      clientId: 'harness:a',
      isWorker: true,
    })

    // 2) 多受控客户端共存：SW 归属返回隔离身份 worker:ambiguous，无法冒领单一客户端凭证
    entries.set('tab_b', {
      tabId: 'tab_b',
      sessionId: 'ses_1',
      owner: { clientId: 'harness:b' },
      view: { webContents: { id: 43 } },
    })
    expect(findControlledRequestOwnerOf(fakeHost, 'ses_1', undefined)).toEqual({
      tabId: 'worker:ambiguous',
      clientId: 'worker:ambiguous',
      isWorker: true,
    })

    // 3) 关闭全部受控标签后：滞留 SW 仍因会话污染 fail-closed 拦截，刚关标签的 sendBeacon（wcId=42）亦被拦截
    entries.clear()
    expect(findControlledRequestOwnerOf(fakeHost, 'ses_1', undefined)).toMatchObject({
      isWorker: true,
      clientId: expect.any(String),
    })
    expect(findControlledRequestOwnerOf(fakeHost, 'ses_1', 42)).toEqual({
      tabId: 'tab_a',
      clientId: 'harness:a',
      isWorker: false,
    })
  })
})
