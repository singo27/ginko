/**
 * 宿主 Cordis 组合与 Seam 可逆性（`docs/design/host-composition.md` / §5.3）。
 *
 * 纯 Node：MemoryBrowserStore + fake SessionPartitionHost，不启动真实 Electron。
 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FiberState, type Plugin } from '../../src/main/bedrock/api'
import { GinkoError, ManualClock, MemoryBrowserStore } from '@ginko/browser-core'
import type { InvokeResult, LogRecord, LogSink } from '@ginko/desktop-contracts'
import { SessionPartitionHost, type ElectronSessionLike } from '../../src/adapters/partition'
import { createBedrockContext, type BedrockHandle } from '../../src/main/bedrock/context'
import {
  BUILTIN_PLUGINS,
  drainFibersQuiescence,
  mountHostPlugins,
  type BuiltinPluginEntry,
  type HostPluginsHandle,
} from '../../src/main/plugins/mount'

vi.mock('electron', () => {
  const nativeTheme = {
    shouldUseDarkColors: false,
    themeSource: 'system' as string,
    on: (_event: string, _listener: () => void) => nativeTheme,
    off: (_event: string, _listener: () => void) => nativeTheme,
  }
  class DummyView {
    webContents = {
      setWindowOpenHandler: () => {},
      setBackgroundThrottling: () => {},
      setFrameRate: () => {},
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
      encryptStringAsync: async (value: string) => Buffer.from(value),
      decryptStringAsync: async () => ({ result: '', shouldReEncrypt: false }),
    },
    nativeTheme,
    dialog: {
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      showSaveDialog: async () => ({ canceled: true }),
    },
    Menu: {
      buildFromTemplate: () => ({ popup: () => {}, closePopup: () => {} }),
    },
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

const HUMAN = { kind: 'human' as const, windowId: 'win_test', viewKind: 'chrome' as const }
const HARNESS = { kind: 'client' as const, clientId: 'harness:1', displayName: 'Test' }
const PROXY_RULES = 'socks5://127.0.0.1:20808'
const TIER_A = BUILTIN_PLUGINS.filter((entry) => entry.required)
const TIER_A_CAPABILITIES = TIER_A.flatMap((entry) => [...entry.ownedCapabilities])

const tempDirs: string[] = []
const pendingDisposes: Array<() => Promise<void>> = []

afterEach(async () => {
  while (pendingDisposes.length > 0) {
    const dispose = pendingDisposes.pop()
    if (dispose !== undefined) await dispose().catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

class FakeElectronSession extends EventEmitter implements ElectronSessionLike {
  readonly storagePath: string
  readonly proxyCalls: unknown[] = []
  readonly setProxy = vi.fn(async (config: unknown) => {
    this.proxyCalls.push(config)
  })
  readonly closeAllConnections = vi.fn(async () => {})

  constructor(storagePath: string) {
    super()
    this.storagePath = storagePath
  }

  getStoragePath(): string {
    return this.storagePath
  }

  async clearData(): Promise<void> {}
  async clearAuthCache(): Promise<void> {}
  getUserAgent(): string {
    return 'Mozilla/5.0 Chrome/140.0.0.0 Electron/45.3.3 Safari/537.36'
  }
  setUserAgent(_userAgent: string): void {}
  setPermissionRequestHandler(_handler: Parameters<ElectronSessionLike['setPermissionRequestHandler']>[0]): void {}
  setPermissionCheckHandler(_handler: Parameters<ElectronSessionLike['setPermissionCheckHandler']>[0]): void {}
}

function fakeDownloadItem(fileName: string) {
  return {
    getFilename: () => fileName,
    getURL: () => `https://cdn.example.com/${fileName}`,
    getTotalBytes: () => 12,
    getReceivedBytes: () => 0,
    setSavePath: vi.fn(),
    cancel: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    on: vi.fn(),
    once: vi.fn(),
  }
}

function unwrap<T>(result: InvokeResult<unknown>): T {
  expect(result.ok, result.ok ? undefined : result.error.message).toBe(true)
  if (!result.ok) throw new Error(result.error.message)
  return result.data as T
}

function expectStageUnavailable(result: InvokeResult<unknown>): void {
  expect(result.ok).toBe(false)
  if (result.ok) throw new Error('预期 STAGE_UNAVAILABLE')
  expect(result.error.code).toBe('STAGE_UNAVAILABLE')
}

function pluginOf(id: string): Plugin {
  const entry = BUILTIN_PLUGINS.find((item) => item.id === id)
  if (entry === undefined) throw new Error(`内置插件不存在：${id}`)
  return entry.plugin
}

function fiberOf(handle: HostPluginsHandle, id: string) {
  const record = handle.mounted.find((item) => item.entry.id === id)
  if (record === undefined) throw new Error(`未挂载插件：${id}`)
  return record.fiber
}

type Harness = {
  handle: BedrockHandle
  fakeSessions: FakeElectronSession[]
}

function createHarness(options?: { mcpSocketPath?: string; logger?: LogSink }): Harness {
  const root = mkdtempSync(join(tmpdir(), 'ginko-cordis-'))
  tempDirs.push(root)
  const fakeSessions: FakeElectronSession[] = []
  const store = new MemoryBrowserStore()
  const clock = new ManualClock(1_700_000_000_000)
  const partitions = new SessionPartitionHost({
    sessionDataDir: root,
    factory: {
      fromPath(path: string) {
        const session = new FakeElectronSession(path)
        fakeSessions.push(session)
        return session
      },
    },
    isPermissionAllowed: () => false,
  })
  const handle = createBedrockContext({
    store,
    clock,
    partitions,
    ...(options?.logger !== undefined ? { logger: options.logger } : {}),
    paths: {
      userDataDir: root,
      sessionDataDir: root,
      shellEntry: { type: 'file', path: join(root, 'index.html') },
      preloadPath: join(root, 'preload.js'),
      mcpSocketPath: options?.mcpSocketPath ?? '',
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
        messages: ['stub'],
      }),
      importHistory: async () => ({
        kind: 'history',
        ok: false,
        imported: 0,
        duplicates: 0,
        skipped: 0,
        messages: ['stub'],
      }),
    },
    auditDir: join(root, 'audit'),
  })
  pendingDisposes.push(async () => {
    handle.core.quitting = true
  })
  return { handle, fakeSessions }
}

async function mountAll(handle: BedrockHandle): Promise<HostPluginsHandle> {
  const mounted = await mountHostPlugins(handle.ctx)
  pendingDisposes.push(async () => {
    if (mounted.hostFiber.state !== FiberState.DISPOSED) await mounted.hostFiber.dispose()
  })
  return mounted
}

async function remountOptional(handle: BedrockHandle, ids: readonly string[]): Promise<void> {
  const fibers = ids.map((id) => handle.ctx.plugin(pluginOf(id)))
  await drainFibersQuiescence(fibers)
  pendingDisposes.push(async () => {
    await Promise.allSettled(fibers.map((fiber) => fiber.dispose()))
  })
}

describe('cordis composition', () => {
  it('16 个常驻插件静默排空后 147 能力全部绑定，dispose 后全部解绑', async () => {
    const { handle } = createHarness()
    const mounted = await mountAll(handle)

    expect(BUILTIN_PLUGINS).toHaveLength(16)
    expect(mounted.failedRequired).toEqual([])
    expect(mounted.degradedOptional).toEqual([])
    expect(mounted.mounted).toHaveLength(16)
    for (const record of mounted.mounted) {
      expect(record.fiber.state, record.entry.id).toBe(FiberState.ACTIVE)
    }
    expect(handle.core.registry.listUnboundIds()).toEqual([])
    expect(handle.core.registry.listUnboundIds()).toHaveLength(0)

    const startPageFiber = fiberOf(mounted, 'start-page')
    await vi.waitFor(() => {
      const service = handle.ctx.get('startPage') ?? startPageFiber.ctx.get('startPage')
      expect(service).toBeDefined()
    })
    const startPage = handle.ctx.get('startPage') ?? startPageFiber.ctx.get('startPage')
    const startUrl = startPage?.urlForSession('ses_unknown') ?? ''
    expect(startUrl.startsWith('http://127.0.0.1:')).toBe(true)
    const live = await fetch(startUrl)
    expect(live.status).toBe(404)

    await mounted.hostFiber.dispose()
    expect(mounted.hostFiber.state).toBe(FiberState.DISPOSED)
    expect(handle.core.registry.listUnboundIds()).toHaveLength(173)
    expect(handle.ctx.get('startPage')).toBeUndefined()
    expect(startPageFiber.ctx.get('startPage')).toBeUndefined()
    await expect(fetch(startUrl)).rejects.toThrow()
  })

  it('required: true 故障进入 failedRequired（抛错或声明能力未绑定）', async () => {
    const throwing: BuiltinPluginEntry = {
      id: 'faulty-required',
      plugin: {
        name: 'faulty-required',
        apply() {
          throw new Error('required plugin exploded')
        },
      },
      required: true,
      ownedCapabilities: [],
    }
    const unbound: BuiltinPluginEntry = {
      id: 'ghost-required',
      plugin: {
        name: 'ghost-required',
        inject: ['core', 'capabilities'],
        apply() {},
      },
      required: true,
      ownedCapabilities: ['bookmark_list'],
    }

    const { handle } = createHarness()
    const mounted = await mountHostPlugins(handle.ctx, { entries: [...TIER_A, throwing, unbound] })
    pendingDisposes.push(async () => {
      if (mounted.hostFiber.state !== FiberState.DISPOSED) await mounted.hostFiber.dispose()
    })

    expect(mounted.failedRequired.map((item) => item.id).sort()).toEqual(['faulty-required', 'ghost-required'])
    expect(mounted.failedRequired.find((item) => item.id === 'faulty-required')?.reason).toMatch(/exploded/)
    expect(mounted.failedRequired.find((item) => item.id === 'ghost-required')?.reason).toMatch(/bookmark_list/)
  })

  it('required: false 隔离降级，7 个 Tier A 能力仍 100% 绑定', async () => {
    const faultyOptional: BuiltinPluginEntry = {
      id: 'faulty-optional',
      plugin: {
        name: 'faulty-optional',
        apply() {
          throw new Error('optional plugin exploded')
        },
      },
      required: false,
      ownedCapabilities: [],
    }

    const { handle } = createHarness()
    const mounted = await mountHostPlugins(handle.ctx, { entries: [...TIER_A, faultyOptional] })
    pendingDisposes.push(async () => {
      if (mounted.hostFiber.state !== FiberState.DISPOSED) await mounted.hostFiber.dispose()
    })

    expect(mounted.failedRequired).toEqual([])
    expect(mounted.degradedOptional).toEqual([
      expect.objectContaining({ id: 'faulty-optional', reason: expect.stringMatching(/exploded/) }),
    ])
    for (const record of mounted.mounted.filter((item) => item.entry.required)) {
      expect(record.fiber.state, record.entry.id).toBe(FiberState.ACTIVE)
    }
    const unboundTierA = TIER_A_CAPABILITIES.filter((id) => !handle.core.registry.isBound(id))
    expect(unboundTierA).toEqual([])

    const listed = await handle.core.controlGate.execute({
      caller: HUMAN,
      capabilityId: 'session_list',
      rawInput: {},
    })
    expect(listed.ok).toBe(true)
  })

  it('动态卸载 bookmarks/downloads/history 后 STAGE_UNAVAILABLE，重装恢复', async () => {
    const { handle, fakeSessions } = createHarness()
    const ctx = handle.ctx
    const gate = handle.core.controlGate
    const mounted = await mountAll(handle)

    const created = unwrap<{ sessionId: string }>(
      await gate.execute({
        caller: HUMAN,
        capabilityId: 'session_create',
        rawInput: { name: '店铺A' },
      }),
    )
    const sessionId = created.sessionId
    const electronSession = fakeSessions[0]
    expect(electronSession).toBeDefined()

    const added = unwrap<{ bookmark: { bookmarkId: string } }>(
      await gate.execute({
        caller: HUMAN,
        capabilityId: 'bookmark_add',
        rawInput: { sessionId, title: 'Shop', url: 'https://shop.example.com/' },
      }),
    )
    const listed = unwrap<{ bookmarks: Array<{ bookmarkId: string }> }>(
      await gate.execute({
        caller: HUMAN,
        capabilityId: 'bookmark_list',
        rawInput: { sessionId },
      }),
    )
    expect(listed.bookmarks).toHaveLength(1)
    expect(ctx.entityResolvers.lookupBookmark(added.bookmark.bookmarkId)).toEqual({
      scope: 'session',
      sessionId,
    })

    ctx.emit('ginko:tab/did-navigate', sessionId, 'tab_1', 'https://shop.example.com/', 'Shop', true)
    expect(handle.core.store.searchHistory({ sessionId })).toHaveLength(1)

    const safeItem = fakeDownloadItem('notes.txt')
    electronSession?.emit('will-download', {}, safeItem)
    expect(safeItem.setSavePath).toHaveBeenCalledTimes(1)
    expect(safeItem.cancel).not.toHaveBeenCalled()
    const downloadRows = handle.core.store.listDownloads(sessionId)
    expect(downloadRows).toHaveLength(1)
    const downloadId = downloadRows[0]?.id
    expect(downloadId).toBeDefined()
    if (downloadId !== undefined) {
      expect(ctx.entityResolvers.lookupDownload(downloadId)).toEqual({ sessionId })
    }

    await fiberOf(mounted, 'bookmarks').dispose()
    await fiberOf(mounted, 'downloads').dispose()
    await fiberOf(mounted, 'history').dispose()

    const auditBefore = handle.core.auditLog.readAll().length
    expectStageUnavailable(
      await gate.execute({
        caller: HARNESS,
        capabilityId: 'bookmark_list',
        rawInput: { sessionId },
      }),
    )
    expectStageUnavailable(
      await gate.execute({
        caller: HARNESS,
        capabilityId: 'bookmark_add',
        rawInput: { sessionId, title: 'X', url: 'https://shop.example.com/x' },
      }),
    )
    expect(handle.core.confirmations.listPending()).toHaveLength(0)
    expect(handle.core.auditLog.readAll()).toHaveLength(auditBefore)
    expect(ctx.entityResolvers.lookupBookmark(added.bookmark.bookmarkId)).toBeNull()
    if (downloadId !== undefined) {
      expect(ctx.entityResolvers.lookupDownload(downloadId)).toBeNull()
    }

    const closedItem = fakeDownloadItem('later.txt')
    electronSession?.emit('will-download', {}, closedItem)
    expect(closedItem.cancel).toHaveBeenCalledTimes(1)
    expect(closedItem.setSavePath).not.toHaveBeenCalled()

    const historyBeforeLeak = handle.core.store.searchHistory({ sessionId }).length
    ctx.emit('ginko:tab/did-navigate', sessionId, 'tab_1', 'https://leaked.example.com/', 'Leaked', true)
    expect(handle.core.store.searchHistory({ sessionId })).toHaveLength(historyBeforeLeak)

    const stillListed = await gate.execute({ caller: HUMAN, capabilityId: 'session_list', rawInput: {} })
    expect(stillListed.ok).toBe(true)
    expect(handle.sessionHost.handleShieldInput('win_missing', 'pointerdown')).toEqual({ action: 'proceed' })
    await expect(handle.sessionHost.reclaimTab('win_missing', 'tab_missing', 'shortcut')).rejects.toBeInstanceOf(
      GinkoError,
    )

    const grantCaps = unwrap<{ capabilities: unknown[] }>(
      await gate.execute({ caller: HARNESS, capabilityId: 'grant_capabilities', rawInput: {} }),
    )
    expect(grantCaps.capabilities.length).toBeGreaterThan(0)

    const pairing = unwrap<{ clientId: string }>(
      await gate.execute({
        caller: HUMAN,
        capabilityId: 'pairing_create',
        rawInput: { displayName: 'Test Harness', harnessKind: 'cursor' },
      }),
    )
    const grant = handle.core.grants.createFromTemplate({
      clientId: pairing.clientId,
      template: 'readonly',
      sessions: [sessionId],
      origins: ['https://shop.example.com'],
    })
    const revoked = await gate.execute({
      caller: { kind: 'client', clientId: pairing.clientId, displayName: 'Test Harness' },
      capabilityId: 'grant_revoke',
      rawInput: { grantId: grant.id },
    })
    expect(revoked.ok).toBe(true)

    await remountOptional(handle, ['bookmarks', 'downloads', 'history'])

    const listedAgain = unwrap<{ bookmarks: unknown[] }>(
      await gate.execute({
        caller: HUMAN,
        capabilityId: 'bookmark_list',
        rawInput: { sessionId },
      }),
    )
    expect(listedAgain.bookmarks).toHaveLength(1)
    expect(ctx.entityResolvers.lookupBookmark(added.bookmark.bookmarkId)).toEqual({
      scope: 'session',
      sessionId,
    })

    ctx.emit('ginko:tab/did-navigate', sessionId, 'tab_2', 'https://recovered.example.com/', 'Recovered', true)
    expect(handle.core.store.searchHistory({ sessionId }).length).toBeGreaterThan(historyBeforeLeak)

    const recoveredItem = fakeDownloadItem('restored.txt')
    electronSession?.emit('will-download', {}, recoveredItem)
    expect(recoveredItem.setSavePath).toHaveBeenCalledTimes(1)
    expect(recoveredItem.cancel).not.toHaveBeenCalled()
  })

  it('proxyResolver Seam 热替换已挂载分区并在卸载时回滚', async () => {
    const { handle, fakeSessions } = createHarness()
    const session = await handle.sessionHost.createSessionInternal({ name: '店铺A', proxy: { mode: 'system' } })
    const fake = fakeSessions[0]
    expect(fake).toBeDefined()
    expect(fake?.proxyCalls[0]).toEqual({ mode: 'system' })
    expect(handle.ctx.proxyResolver.resolve(session)).toEqual({ config: { mode: 'system' }, source: 'system' })

    const mockProxyFiber = handle.ctx.plugin({
      name: 'mock-software-proxy',
      inject: ['proxyResolver'],
      apply(scope) {
        scope.proxyResolver.useProvider({
          resolve: () => ({
            config: { mode: 'fixed_servers', rules: PROXY_RULES },
            source: 'software',
            label: 'node-a',
          }),
        })
      },
    })
    pendingDisposes.push(async () => {
      if (mockProxyFiber.state !== FiberState.DISPOSED) await mockProxyFiber.dispose()
    })
    await drainFibersQuiescence([mockProxyFiber])

    expect(handle.ctx.proxyResolver.resolve(session)).toEqual({
      config: { mode: 'fixed_servers', rules: PROXY_RULES },
      source: 'software',
      label: 'node-a',
    })
    await vi.waitFor(() => {
      expect(fake?.setProxy).toHaveBeenCalledWith({
        mode: 'fixed_servers',
        proxyRules: PROXY_RULES,
        proxyBypassRules: '',
      })
      expect(fake?.closeAllConnections).toHaveBeenCalled()
    })
    const closesAfterSwap = fake?.closeAllConnections.mock.calls.length ?? 0

    await mockProxyFiber.dispose()
    expect(handle.ctx.proxyResolver.resolve(session)).toEqual({ config: { mode: 'system' }, source: 'system' })
    await vi.waitFor(() => {
      expect(fake?.proxyCalls.at(-1)).toEqual({ mode: 'system' })
      expect(fake?.closeAllConnections.mock.calls.length).toBeGreaterThan(closesAfterSwap)
    })
  })

  it.runIf(process.platform !== 'win32')(
    'control-mcp：MCP 轮询 confirmation_status 成功，且在线停机时 onClientDisconnected 不抛未捕获异常',
    async () => {
      const socketDir = mkdtempSync(join(tmpdir(), 'ginko-mcp-shut-'))
      tempDirs.push(socketDir)
      const socketPath = join(socketDir, 'mcp.sock')
      const logs: LogRecord[] = []
      const { handle } = createHarness({
        mcpSocketPath: socketPath,
        logger: { write: (record) => logs.push(record) },
      })
      const mounted = await mountAll(handle)
      const session = await handle.sessionHost.createSessionInternal({ name: '默认身份' })
      const paired = handle.core.pairing.create({ displayName: 'TestHarness', harnessKind: 'generic' })

      const socket = createConnection(socketPath)
      let buffer = ''
      const waiters: Array<(frame: Record<string, unknown>) => void> = []
      const inbox: Array<Record<string, unknown>> = []
      socket.setEncoding('utf8')
      socket.on('data', (chunk: string) => {
        buffer += chunk
        for (;;) {
          const idx = buffer.indexOf('\n')
          if (idx < 0) return
          const line = buffer.slice(0, idx).trim()
          buffer = buffer.slice(idx + 1)
          if (line === '') continue
          const frame = JSON.parse(line) as Record<string, unknown>
          const waiter = waiters.shift()
          if (waiter !== undefined) waiter(frame)
          else inbox.push(frame)
        }
      })
      const nextFrame = (): Promise<Record<string, unknown>> => {
        const ready = inbox.shift()
        if (ready !== undefined) return Promise.resolve(ready)
        return new Promise((resolve) => waiters.push(resolve))
      }
      const send = (payload: Record<string, unknown>): void => {
        socket.write(`${JSON.stringify(payload)}\n`)
      }
      const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
        send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
        const reply = await nextFrame()
        const result = reply.result as { content: Array<{ text: string }>; isError: boolean }
        return { isError: result.isError, body: JSON.parse(result.content[0]?.text ?? '{}') as Record<string, unknown> }
      }

      try {
        await new Promise<void>((resolve, reject) => {
          socket.once('connect', () => resolve())
          socket.once('error', reject)
        })
        send({ type: 'hello', token: paired.token })
        expect(await nextFrame()).toMatchObject({ type: 'hello', ok: true })

        const card = handle.core.confirmations.create({
          clientId: paired.pairing.clientId,
          clientDisplayName: 'TestHarness',
          capability: 'tab_open',
          tier: 'act',
          description: '打开标签页',
          args: { sessionId: session.id, url: 'https://example.com/' },
          target: { sessionId: session.id },
          originAuditId: 'aud_mcp_poll',
        })
        const pollPending = await callTool(1, 'confirmation_status', { confirmationId: card.record.id })
        expect(pollPending.isError).toBe(false)
        expect(pollPending.body).toMatchObject({ ok: true, data: { status: 'pending' } })

        handle.core.confirmations.approve(card.record.id, 'once')
        const pollApproved = await callTool(2, 'confirmation_status', { confirmationId: card.record.id })
        expect(pollApproved.isError).toBe(false)
        expect(pollApproved.body).toMatchObject({ ok: true, data: { status: 'approved_once' } })

        const grantCard = handle.core.confirmations.create({
          clientId: paired.pairing.clientId,
          clientDisplayName: 'TestHarness',
          capability: 'tab_open',
          tier: 'act',
          description: '持久授权',
          args: { sessionId: session.id, url: 'https://example.org/' },
          target: { sessionId: session.id },
          originAuditId: 'aud_mcp_poll_grant',
        })
        handle.core.confirmations.approve(grantCard.record.id, 'forever')
        const pollGrant = await callTool(3, 'confirmation_status', { confirmationId: grantCard.record.id })
        expect(pollGrant.isError).toBe(false)
        expect(pollGrant.body).toMatchObject({ ok: true, data: { status: 'approved_grant' } })

        // 客户端仍在线时执行宿主停机：socket 异步 close 触发 onClientDisconnected 不得抛 inactive context 异常。
        const uncaught: Error[] = []
        const onUncaught = (error: Error) => uncaught.push(error)
        process.on('uncaughtException', onUncaught)
        const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()))
        try {
          await mounted.hostFiber.dispose()
          await closed
          await new Promise((resolve) => setTimeout(resolve, 20))
        } finally {
          process.off('uncaughtException', onUncaught)
        }
        expect(uncaught).toEqual([])
        expect(logs.some((item) => item.event === 'client.disconnected')).toBe(true)
      } finally {
        socket.destroy()
      }
    },
  )
})
