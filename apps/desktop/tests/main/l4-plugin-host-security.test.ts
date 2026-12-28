/**
 * Stage L4 插件宿主、伴生进程、三原语、官方扩展与通用原生运行时安全回归测试。
 *
 * 覆盖：
 * 1. `plugin_ui` 独立调用方隔离与全部 4 条 IPC 通道停包强制拒止；
 * 2. 伴生进程互斥生命周期、SIGTERM → SIGKILL 升级、stderr 有界脱敏环形日志，以及 `reportState` 不得篡改实体绑定；
 * 3. 只读三原语：`callerPackageId` 防跨包冒用、`signedFetch` 同源标签校验 + 流式 Reader 截断 + **真实 response.schema 校验（I27）**、
 *    `downloadFile` DNS 重绑定防御 + 超时 Abort + 非电商默认扩展名；
 * 4. Windows `path.sep` `assertInsideRoot` 跨平台修复与打包态拒绝未签名本地 TOFU；
 * 5. `PackageStoreService` 预览/落盘清单一致性核验、禁止降级升级、活跃伴生任务拦截升级与回滚；
 * 6. 通用宿主代理 `nativeRuntimes` 下载、SHA-256、安全 tar.gz/raw 解压与缓存命中；
 * 7. 官方 `extendsPackage` 纯 JS 扩展发现（`GINKO_PLUGIN_EXTENSIONS_JSON`）与符号链接拒载；
 * 8. `apps/store-web/store.js` `?registry=` 同源锁定与 `hasCompanion` 告警渲染。
 */
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { afterEach, describe, expect, it } from 'vitest'
import { ManualClock, MemoryBrowserStore } from '@ginko/browser-core'
import {
  IPC_PLUGIN_INVOKE_CHANNEL,
  IPC_PLUGIN_PICK_FILE_CHANNEL,
  IPC_PLUGIN_STATE_CHANNEL,
  IPC_PLUGIN_TOGGLE_INBOX_CHANNEL,
  type EndpointDecl,
  type JsonSchema,
  type NativeRuntimeManifest,
  type PlatformPackageManifest,
  type ShellSnapshot,
} from '@ginko/desktop-contracts'
import {
  AuditLog,
  CapabilityRegistry,
  ConfirmationService,
  ControlGate,
  GrantService,
  M1_CAPABILITY_SPECS,
} from '@ginko/control-plane'
import {
  handlePluginInvoke,
  handlePluginPickFile,
  registerPluginIpcHandlers,
  type PluginIpcRuntimePort,
} from '../../src/adapters/electron/plugin-ipc'
import { invalidatePluginUiRootCache, resolvePluginUiRoot } from '../../src/adapters/electron/plugin-protocol'
import { Context } from '../../src/main/bedrock/api'
import {
  CompanionHost,
  discoverCompanionManifests,
  resolveDefaultCompanionSearchRoots,
  resolveVerifiedExtensionModules,
  type CompanionChildHandle,
} from '../../src/main/plugins/packages/companion-host'
import { fetchWithTimeout } from '../../src/main/plugins/packages/feeds'
import {
  ensureNativeRuntimesForPackage,
  nativeRuntimeRootForPackage,
  removeNativeRuntimesForPackage,
} from '../../src/main/plugins/packages/native-runtime'
import {
  executeDownloadFile,
  executeIdentityProbe,
  executeSignedFetch,
  MAIN_WORLD_SIGNED_FETCH_FN,
} from '../../src/main/plugins/packages/primitives'
import { PackageRuntime, scanInstalledPackages, startPackageFromDisk } from '../../src/main/plugins/packages/registry'
import { PackageStoreService, type StoreFetchFn } from '../../src/main/plugins/packages/store'
import {
  assertInsideRoot,
  canonicalReleaseMetaPayload,
  computePackageDirectoryHash,
  packDirectoryToGpkg,
  type LoadedPackage,
} from '../../src/main/plugins/packages/verify-archive'

const tempDirs: string[] = []

afterEach(() => {
  invalidatePluginUiRootCache()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix = 'ginko-l4-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeFakeIpcMain() {
  const handlers = new Map<
    string,
    (
      event: {
        sender: { id: number; mainFrame?: { url: string } }
        senderFrame?: { url: string } | null
      },
      ...args: unknown[]
    ) => unknown
  >()
  return {
    handlers,
    ipc: {
      handle: (
        channel: string,
        fn: (
          event: {
            sender: { id: number; mainFrame?: { url: string } }
            senderFrame?: { url: string } | null
          },
          ...args: unknown[]
        ) => unknown,
      ) => {
        handlers.set(channel, fn)
      },
    } as unknown as Electron.IpcMain,
  }
}

describe('L4-1: plugin_ui 专用调用方与全 4 条 IPC 通道停包隔离', () => {
  it('停包后 4 条 IPC 通道全部拒绝；已启包经 ControlGate 校验 I4、禁 tab_list/tab_close、文件选择器无电商默认后缀', async () => {
    const dir = makeTempDir('ginko-l4-ipc-')
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_700_000_000_000)
    const grants = new GrantService({ store, clock })
    const confirmations = new ConfirmationService({ store, clock, grants })
    const audit = new AuditLog({ dir: join(dir, 'audit'), clock })
    const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)

    registry.bind('page_wait', () => ({ ok: true as const }))
    registry.bind('session_list', () => ({ sessions: [] }))
    registry.bind('tab_list', () => ({ tabs: [] }))
    registry.bind('tab_close', () => ({ ok: true as const }))
    registry.bind('rpa_companion_syncBindings', () => ({ ok: true as const, count: 0 }))

    const gate = new ControlGate({
      registry,
      grants,
      confirmations,
      audit,
      clock,
      lookups: {
        resolveWindowActiveTarget: () => ({ sessionId: 'ses_1', tabId: 'tab_human' }),
        lookupTab: (id) =>
          id === 'tab_human'
            ? { tabId: 'tab_human', sessionId: 'ses_1', origin: 'https://a.example.com', owner: 'human' }
            : null,
        lookupBookmark: () => null,
        lookupDownload: () => null,
        lookupSession: (id) => id === 'ses_1',
      },
    })

    let started = false
    const dialogOpts: Electron.OpenDialogOptions[] = []
    const snap = {
      revision: 1,
      app: {
        effectiveTheme: 'dark',
        startedPackageIds: ['alpha'],
        installedPackages: [
          {
            id: 'alpha',
            activeVersion: '1.0.0',
            name: 'Alpha',
            shortBadge: 'A',
            accent: 'indigo',
            description: 'A',
            category: 'tools',
            portals: [],
            scripts: [],
            origins: ['https://a.example.com'],
            hasCompanion: false,
            hasUpdate: false,
          },
        ],
        companionStates: [],
      },
      sessions: [],
      windows: [],
      window: {
        windowId: 'win_1',
        activeSessionId: null,
        viewMode: { kind: 'workspace', packageId: 'alpha' },
        surfaces: [],
        inboxCount: 0,
      },
    } as unknown as ShellSnapshot

    const port: PluginIpcRuntimePort = {
      resolveSender: (id) => (id === 77 ? { windowId: 'win_1', packageId: 'alpha' } : null),
      snapshotFor: () => snap,
      isCapabilityBound: (id) => registry.isBound(id),
      isPackageStarted: (pkg) => pkg === 'alpha' && started,
      invokePluginUi: (cap, payload, winId, pkgId) =>
        gate.execute({
          caller: { kind: 'plugin_ui', windowId: winId, packageId: pkgId },
          capabilityId: cap,
          rawInput: payload,
        }),
      windowHandleFor: () => null,
      showOpenDialog: async (_win, options) => {
        dialogOpts.push(options)
        return { canceled: true, filePaths: [] }
      },
    }

    const { ipc, handlers } = makeFakeIpcMain()
    registerPluginIpcHandlers(ipc, () => port)
    const ev = { sender: { id: 77 } }

    // 停包状态：4 条通道一律拒绝
    expect(() => handlers.get(IPC_PLUGIN_STATE_CHANNEL)!(ev)).toThrow('未启动')
    expect(await handlers.get(IPC_PLUGIN_INVOKE_CHANNEL)!(ev, 'session_list', {})).toMatchObject({
      ok: false,
      error: { code: 'GRANT_DENIED' },
    })
    await expect(handlers.get(IPC_PLUGIN_PICK_FILE_CHANNEL)!(ev, {})).rejects.toThrow('未启动')
    await expect(handlers.get(IPC_PLUGIN_TOGGLE_INBOX_CHANNEL)!(ev)).rejects.toThrow('未启动')

    // 启动后：state 可读，tab_list / tab_close 被拒，未借出人类标签执行 page_wait 受 I4 拦截（绝不冒充 human 放行！）
    started = true
    expect(handlers.get(IPC_PLUGIN_STATE_CHANNEL)!(ev)).toMatchObject({ packageId: 'alpha' })
    expect(await handlers.get(IPC_PLUGIN_INVOKE_CHANNEL)!(ev, 'tab_list', {})).toMatchObject({
      ok: false,
      error: { code: 'GRANT_DENIED' },
    })
    expect(await handlers.get(IPC_PLUGIN_INVOKE_CHANNEL)!(ev, 'tab_close', { tabId: 'tab_human' })).toMatchObject({
      ok: false,
      error: { code: 'GRANT_DENIED' },
    })
    const waitUnlent = await handlers.get(IPC_PLUGIN_INVOKE_CHANNEL)!(ev, 'page_wait', {
      tabId: 'tab_human',
      until: { selector: '#ready' },
    })
    expect(waitUnlent).toMatchObject({ ok: false, error: { code: 'NOT_LENT' } })

    // 文件选择器未传 extensions 时不强加 ['csv', 'xlsx'] 过滤器
    await handlePluginPickFile(port, { windowId: 'win_1', packageId: 'alpha' }, {})
    expect(dialogOpts[0]?.filters).toBeUndefined()
    await handlePluginPickFile(port, { windowId: 'win_1', packageId: 'alpha' }, { extensions: ['json', 'txt'] })
    expect(dialogOpts[1]?.filters?.[0]?.extensions).toEqual(['json', 'txt'])

    // senderFrame 身份与来源 URL 强绑定：非主 frame、null frame、跨包 URL 或外站 URL 在 4 条通道全部拒止
    const mainFrame = { url: 'ginko-pkg://alpha/index.html' }
    const goodFrameEv = { sender: { id: 77, mainFrame }, senderFrame: mainFrame }
    expect(handlers.get(IPC_PLUGIN_STATE_CHANNEL)!(goodFrameEv)).toMatchObject({ packageId: 'alpha' })

    const badFrameEvents = [
      { sender: { id: 77, mainFrame }, senderFrame: null },
      { sender: { id: 77, mainFrame }, senderFrame: { url: 'ginko-pkg://alpha/subframe.html' } },
      {
        sender: { id: 77, mainFrame: { url: 'ginko-pkg://other/index.html' } },
        senderFrame: { url: 'ginko-pkg://other/index.html' },
      },
      {
        sender: { id: 77, mainFrame: { url: 'https://evil.example.com/' } },
        senderFrame: { url: 'https://evil.example.com/' },
      },
    ]
    for (const badEv of badFrameEvents) {
      expect(() => handlers.get(IPC_PLUGIN_STATE_CHANNEL)!(badEv)).toThrow('拒绝')
      expect(await handlers.get(IPC_PLUGIN_INVOKE_CHANNEL)!(badEv, 'session_list', {})).toMatchObject({
        ok: false,
        error: { code: 'GRANT_DENIED' },
      })
      await expect(handlers.get(IPC_PLUGIN_PICK_FILE_CHANNEL)!(badEv, {})).rejects.toThrow('拒绝')
      await expect(handlers.get(IPC_PLUGIN_TOGGLE_INBOX_CHANNEL)!(badEv)).rejects.toThrow('拒绝')
    }

    // tab_open 省略 sessionId 时自动补齐当前窗口 activeSessionId
    const tabOpenCalls: unknown[] = []
    const snapWithActiveSession = {
      ...snap,
      window: { ...snap.window, activeSessionId: 'ses_1' },
    } as unknown as ShellSnapshot
    const tabOpenPort: PluginIpcRuntimePort = {
      ...port,
      snapshotFor: () => snapWithActiveSession,
      invokePluginUi: async (cap, payload) => {
        tabOpenCalls.push({ cap, payload })
        return { ok: true, data: { tabId: 'tab_new' } }
      },
    }
    const openRes = await handlePluginInvoke(tabOpenPort, { windowId: 'win_1', packageId: 'alpha' }, 'tab_open', {
      url: 'https://a.example.com/welcome',
    })
    expect(openRes).toEqual({ ok: true, data: { tabId: 'tab_new' } })
    expect(tabOpenCalls[0]).toEqual({
      cap: 'tab_open',
      payload: { url: 'https://a.example.com/welcome', sessionId: 'ses_1' },
    })

    audit.close()
  })
})

describe('L4-2: CompanionHost 互斥锁、SIGTERM→SIGKILL 升级与 stderr 有界脱敏日志', () => {
  it('并发 ensureStarted 串行化、拒绝 SIGTERM 时超时升级 SIGKILL、stderr 令牌脱敏并暴露到 lastError/ring', async () => {
    const userDataDir = makeTempDir('ginko-l4-comp-')
    const compDir = join(userDataDir, 'companions', 'alpha-rpa')
    mkdirSync(compDir, { recursive: true })
    writeFileSync(join(compDir, 'index.cjs'), '// stub\n')
    writeFileSync(
      join(compDir, 'companion.json'),
      JSON.stringify({ companionId: 'alpha-rpa', packageId: 'alpha', version: '1.0.0', entry: 'index.cjs' }),
    )

    let spawnCount = 0
    const signals: string[] = []
    const warnings: Array<{ message: string; details?: Record<string, unknown> }> = []
    const diagLogs: Array<{ event: string; message: string; data: Record<string, unknown> }> = []
    let stderrEmitter: EventEmitter | null = null
    let childEmitter: EventEmitter | null = null

    const host = new CompanionHost({
      userDataDir,
      companionSearchRoots: [join(userDataDir, 'companions')],
      stopGraceMs: 40,
      onWarning: (message, details) => warnings.push({ message, ...(details === undefined ? {} : { details }) }),
      onDiagnosticLog: (event, message, data) => diagLogs.push({ event, message, data }),
      spawnFn: () => {
        spawnCount += 1
        childEmitter = new EventEmitter()
        stderrEmitter = new EventEmitter()
        const handle = {
          pid: 61000 + spawnCount,
          stderr: stderrEmitter,
          kill(signal?: string) {
            signals.push(signal ?? 'SIGTERM')
            if (signal === 'SIGKILL') {
              queueMicrotask(() => childEmitter?.emit('exit', null, 'SIGKILL'))
            }
            return true
          },
          once(event: 'exit' | 'error', listener: (...args: unknown[]) => void) {
            childEmitter?.once(event, listener)
            return handle
          },
        }
        return handle as unknown as CompanionChildHandle
      },
    })

    // 并发拉起两次仅 spawn 一次
    await Promise.all([host.ensureStarted('alpha-rpa'), host.ensureStarted('alpha-rpa')])
    expect(spawnCount).toBe(1)

    // 写入含敏感凭据的 stderr：必须脱敏并进入有界 ring；首次异常退出即上报脱敏 stderr 至 onDiagnosticLog 与 onWarning
    stderrEmitter!.emit('data', Buffer.from('auth fail: Bearer secret_jwt_token_1234567890 ginko_pat_abcdef123456\n'))
    const recent = host.getRecentStderr('alpha-rpa')
    expect(recent).toHaveLength(1)
    expect(recent[0]).not.toContain('secret_jwt_token_1234567890')
    expect(recent[0]).not.toContain('ginko_pat_abcdef123456')
    expect(recent[0]).toContain('[REDACTED]')

    // 模拟首次意外退出：验证 lastError、onDiagnosticLog 与 onWarning 均含脱敏 stderr（不等 3 次降级）
    childEmitter!.emit('exit', 1, null)
    expect(host.snapshot('alpha-rpa')[0]?.lastError).toContain('[REDACTED]')
    expect(host.snapshot('alpha-rpa')[0]?.lastError).not.toContain('secret_jwt_token_1234567890')
    expect(diagLogs.some((d) => d.event === 'companion.exit' && JSON.stringify(d.data).includes('[REDACTED]'))).toBe(
      true,
    )
    expect(JSON.stringify(diagLogs)).not.toContain('secret_jwt_token_1234567890')
    expect(warnings.some((w) => JSON.stringify(w.details ?? {}).includes('[REDACTED]'))).toBe(true)
    expect(JSON.stringify(warnings)).not.toContain('secret_jwt_token_1234567890')

    await host.stopCompanion('alpha-rpa')
    signals.length = 0
    await host.ensureStarted('alpha-rpa')

    // stopCompanion：子进程无视 SIGTERM 时 40ms 后自动升级 SIGKILL
    await host.stopCompanion('alpha-rpa')
    expect(signals).toEqual(['SIGTERM', 'SIGKILL'])

    // reloadPackage 与 syncStartedPackages 并发互斥：不会产生重复子进程
    const beforeReloadSpawn = spawnCount
    await Promise.all([host.reloadPackage('alpha', true), host.syncStartedPackages(['alpha'])])
    expect(spawnCount - beforeReloadSpawn).toBe(1)

    await host.dispose()
  })
})

describe('L4-3: 只读三原语纵深防护（I27 response.schema、同源校验、callerPackageId、DNS 重绑定）', () => {
  const schema: JsonSchema = {
    type: 'object',
    properties: {
      code: { type: 'integer' },
      items: { type: 'array', items: { type: 'string' } },
    },
    required: ['code', 'items'],
    additionalProperties: false,
  }
  const ep: EndpointDecl = {
    id: 'portal.items',
    method: 'GET',
    origin: 'https://portal.example.com',
    pathTemplate: '/api/items',
    effect: 'read',
    response: { kind: 'json', schema: './schemas/items.json', maxBytes: 4096 },
  }
  const loaded: LoadedPackage = {
    dir: '/tmp/alpha@1.0.0',
    hash: '0'.repeat(64),
    hasCompanion: false,
    manifest: {
      id: 'alpha',
      version: '1.0.0',
      sdk: 1,
      kind: 'platform',
      origins: ['https://portal.example.com'],
      download: { allowedHosts: ['dl.example.com'] },
    },
    declarations: {
      endpoints: new Map([[ep.id, ep]]),
      schemas: new Map([['./schemas/items.json', schema]]),
    },
  }

  it('signedFetch：流式 Reader 截断、callerPackageId 冒用拦截、跨源标签拒止与真实 response.schema 校验（I27）', async () => {
    expect(MAIN_WORLD_SIGNED_FETCH_FN).toContain('resp.body.getReader')
    const runsRoot = makeTempDir('ginko-l4-sf-')
    const baseDeps = {
      getRunningPackage: (id: string) => (id === 'alpha' ? loaded : undefined),
      isExtensionOf: (cand: string, host: string) => cand === 'alpha' && host === 'host-pkg',
      resolveTab: () => ({
        tabId: 'tab_1',
        sessionId: 'ses_1',
        currentUrl: 'https://portal.example.com/app',
        owner: 'client' as const,
        ownerClientId: 'harness:c1',
      }),
      readCsrfCookie: async () => '',
      runInMainWorld: async () => ({
        ok: true,
        status: 200,
        finalUrl: 'https://portal.example.com/api/items',
        contentType: 'application/json',
        bytes: 32,
        text: JSON.stringify({ code: 0, items: ['a', 'b'] }),
      }),
      runsRoot: () => runsRoot,
    }

    // 1. 合法 schema 响应通过（含主包调用其已启动官方扩展端点）
    const ok = await executeSignedFetch(
      baseDeps,
      { tabId: 'tab_1', packageId: 'alpha', endpointId: 'portal.items' },
      { kind: 'client', clientId: 'harness:c1', packageId: 'host-pkg' },
    )
    expect(ok.data).toEqual({ code: 0, items: ['a', 'b'] })

    // 2. 非本包且非扩展的 callerPackageId 冒用 → GRANT_DENIED
    await expect(
      executeSignedFetch(
        baseDeps,
        { tabId: 'tab_1', packageId: 'alpha', endpointId: 'portal.items' },
        { kind: 'client', clientId: 'harness:c1', packageId: 'other-pkg' },
      ),
    ).rejects.toMatchObject({ code: 'GRANT_DENIED' })

    // 3. 标签当前页面与 endpoint.origin 跨源 → GRANT_DENIED
    await expect(
      executeSignedFetch(
        {
          ...baseDeps,
          resolveTab: () => ({
            tabId: 'tab_1',
            sessionId: 'ses_1',
            currentUrl: 'https://other-site.example.org/home',
            owner: 'client',
            ownerClientId: 'harness:c1',
          }),
        },
        { tabId: 'tab_1', packageId: 'alpha', endpointId: 'portal.items' },
        { kind: 'client', clientId: 'harness:c1', packageId: 'alpha' },
      ),
    ).rejects.toMatchObject({ code: 'GRANT_DENIED' })

    // 4. I27：响应体违背 response.schema → EVIDENCE_REJECTED
    await expect(
      executeSignedFetch(
        {
          ...baseDeps,
          runInMainWorld: async () => ({
            ok: true,
            status: 200,
            finalUrl: 'https://portal.example.com/api/items',
            contentType: 'application/json',
            bytes: 40,
            text: JSON.stringify({ code: 'wrong-type', extra: true }),
          }),
        },
        { tabId: 'tab_1', packageId: 'alpha', endpointId: 'portal.items' },
        { kind: 'client', clientId: 'harness:c1', packageId: 'alpha' },
      ),
    ).rejects.toMatchObject({ code: 'EVIDENCE_REJECTED' })
  })

  it('downloadFile：DNS 重绑定至内网/回环 IP 一律拒止、callerPackageId 校验与非电商 .bin 默认后缀', async () => {
    const runsRoot = makeTempDir('ginko-l4-dl-')
    for (const badIp of ['127.0.0.1', '10.0.0.8', '169.254.169.254', '::1', 'fe80::1']) {
      await expect(
        executeDownloadFile(
          {
            getRunningPackage: () => loaded,
            sessionFetch: async () => new Response(Buffer.from('data'), { status: 200 }),
            anonymousFetch: async () => new Response(Buffer.from('data'), { status: 200 }),
            runsRoot: () => runsRoot,
            lookupDns: async () => [{ address: badIp, family: badIp.includes(':') ? 6 : 4 }],
          },
          { sessionId: 'ses_1', packageId: 'alpha', url: 'https://dl.example.com/export' },
          { kind: 'client', clientId: 'harness:c1', packageId: 'alpha' },
        ),
      ).rejects.toMatchObject({ code: 'EVIDENCE_REJECTED' })
    }

    // 公网 IP 解析放行，且无扩展名未知 MIME 默认落盘为 .bin（绝不硬编码 .xlsx）
    const ok = await executeDownloadFile(
      {
        getRunningPackage: () => loaded,
        sessionFetch: async () => new Response(Buffer.from('raw-binary'), { status: 200 }),
        anonymousFetch: async () => new Response(Buffer.from('raw-binary'), { status: 200 }),
        runsRoot: () => runsRoot,
        lookupDns: async () => [{ address: '93.184.216.34', family: 4 }],
      },
      { sessionId: 'ses_1', packageId: 'alpha', url: 'https://dl.example.com/export' },
      { kind: 'client', clientId: 'harness:c1', packageId: 'alpha' },
    )
    expect(ok.artifactPath.endsWith('.bin')).toBe(true)

    // identityProbe 同样校验 callerPackageId
    await expect(
      executeIdentityProbe(
        {
          getRunningPackage: () => loaded,
          resolveProbeTab: () => null,
          hasCsrfCookie: async () => false,
          invokeSignedFetch: async () => {
            throw new Error('unused')
          },
          now: () => 1,
        },
        { sessionId: 'ses_1', packageId: 'alpha' },
        { kind: 'client', clientId: 'harness:c1', packageId: 'other-pkg' },
      ),
    ).rejects.toMatchObject({ code: 'GRANT_DENIED' })
  })
})

describe('L4-4: Windows 路径修复、打包态拒未签名 TOFU 与 Store 一致性/防降级门禁', () => {
  it('assertInsideRoot 在 Windows 反斜杠分隔符下正确放行包内路径并拒止前缀伪造逃逸', () => {
    expect(() =>
      assertInsideRoot('C:\\Users\\demo\\pkg', 'C:\\Users\\demo\\pkg\\ui\\index.html', 'ui/index.html', '\\'),
    ).not.toThrow()
    expect(() =>
      assertInsideRoot('C:\\Users\\demo\\pkg', 'C:\\Users\\demo\\pkg-evil\\a.txt', '../pkg-evil/a.txt', '\\'),
    ).toThrow()
  })

  it('打包态（isPackaged: true）拒绝本地未签名包 TOFU 启动，开发态放行', async () => {
    const userDataDir = makeTempDir('ginko-l4-tofu-')
    const pkgDir = join(userDataDir, 'packages', 'alpha@1.0.0')
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(
      join(pkgDir, 'package.yaml'),
      'id: alpha\nversion: 1.0.0\nsdk: 1\nkind: platform\norigins:\n  - https://a.example.com\n',
    )

    const prodCtx = new Context().extend({
      core: { isPackaged: true, paths: { userDataDir }, clock: { now: () => 1 } },
    } as never)
    await expect(startPackageFromDisk(prodCtx, new PackageRuntime(() => prodCtx), 'alpha')).rejects.toMatchObject({
      code: 'PACKAGE_INVALID',
      details: { packageCode: 'UNSIGNED_LOCAL_BLOCKED' },
    })

    const devCtx = new Context().extend({
      core: { isPackaged: false, paths: { userDataDir }, clock: { now: () => 1 } },
    } as never)
    const started = await startPackageFromDisk(devCtx, new PackageRuntime(() => devCtx), 'alpha')
    expect(started?.loaded.manifest.version).toBe('1.0.0')
  })

  it('Store 拒止目录预览与解包清单不一致（PREVIEW_MANIFEST_MISMATCH）以及升级降级（UPGRADE_DOWNGRADE_BLOCKED）', async () => {
    const root = makeTempDir('ginko-l4-store-')
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const keyId = 'l4-key'
    const files = new Map<string, Buffer>()

    const addPkg = (ver: string, actualOrigins: string[], claimedSummaryOrigins: string[]) => {
      const stage = makeTempDir('ginko-l4-stage-')
      const pkgDir = join(stage, `alpha@${ver}`)
      mkdirSync(pkgDir, { recursive: true })
      writeFileSync(
        join(pkgDir, 'package.yaml'),
        `id: alpha\nversion: ${ver}\nsdk: 1\nkind: platform\ndisplay:\n  name: Alpha\n  shortBadge: A\n  accent: indigo\n  description: desc\n  category: tools\n  portals: []\norigins:\n${actualOrigins.map((o) => `  - ${o}`).join('\n')}\n`,
      )
      const { archive, archiveSha256, dirSha256 } = packDirectoryToGpkg(pkgDir)
      const artifactUrl = `packages/alpha/alpha@${ver}.gpkg`
      const metaUrl = `packages/alpha/alpha@${ver}.meta.json`
      files.set(artifactUrl, archive)
      const metaBody = {
        schemaVersion: 1 as const,
        id: 'alpha',
        version: ver,
        sdk: 1 as const,
        publishedAt: '2026-12-28T00:00:00Z',
        archiveSha256,
        dirSha256,
      }
      const sig = sign(null, canonicalReleaseMetaPayload(metaBody), privateKey).toString('base64')
      files.set(metaUrl, Buffer.from(JSON.stringify({ ...metaBody, algorithm: 'ed25519', keyId, signature: sig })))
      return {
        version: ver,
        sdk: 1,
        publishedAt: '2026-12-28T00:00:00Z',
        changelog: ver,
        artifactUrl,
        metaUrl,
        sizeBytes: archive.length,
        archiveSha256,
        dirSha256,
        summary: { origins: claimedSummaryOrigins, downloadHosts: [], writeActions: [], hasCompanion: false },
      }
    }

    const v1 = addPkg('1.0.0', ['https://a.example.com'], ['https://a.example.com'])
    const v2 = addPkg('2.0.0', ['https://a.example.com'], ['https://a.example.com'])
    const lied = addPkg(
      '2.1.0',
      ['https://a.example.com', 'https://hidden-evil.example.com'],
      ['https://a.example.com'],
    )

    const catalogBytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        seq: 1,
        publishedAt: '2026-12-28T00:00:00Z',
        packages: [
          {
            id: 'alpha',
            kind: 'platform',
            latest: '2.1.0',
            display: {
              name: 'Alpha',
              shortBadge: 'A',
              accent: 'indigo',
              description: 'desc',
              category: 'tools',
              portals: [],
            },
            versions: [v1, v2, lied],
          },
        ],
      }),
    )
    const catalogSig = sign(null, catalogBytes, privateKey).toString('base64')
    files.set('catalog.json', catalogBytes)
    files.set('catalog.json.sig', Buffer.from(JSON.stringify({ algorithm: 'ed25519', keyId, signature: catalogSig })))

    const fetchImpl: StoreFetchFn = async (url) => {
      const rel = url.replace(/^https:\/\/mock\.test\/v1\//, '')
      const buf = files.get(rel)
      if (!buf) {
        return {
          ok: false,
          status: 404,
          headers: { get: () => null },
          arrayBuffer: async () => new ArrayBuffer(0),
          text: async () => '',
        }
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
        text: async () => buf.toString('utf8'),
      }
    }

    const ctx = new Context().extend({
      core: {
        appVersion: '0.6.0',
        paths: { userDataDir: root },
        clock: { now: () => 1 },
        store: { getSetting: () => undefined, setSetting: () => undefined },
        onAudit: () => undefined,
        onWarning: () => undefined,
      },
    } as never)
    const store = new PackageStoreService(ctx, new PackageRuntime(() => ctx), {
      registryUrl: 'https://mock.test/v1',
      trustRoots: { [keyId]: publicPem },
      fetchImpl,
      autoCheck: false,
    })

    await store.refreshCatalog()
    // 1. 谎报 summary 的 2.1.0 必须被 PREVIEW_MANIFEST_MISMATCH 拦下
    await expect(
      store.installOrUpgrade('alpha', '2.1.0', { mode: 'install', isCurrentlyStarted: false }),
    ).rejects.toMatchObject({ code: 'PACKAGE_INVALID', details: { packageCode: 'PREVIEW_MANIFEST_MISMATCH' } })

    // 2. 安装 2.0.0 后，无论 upgrade 还是 install 降级到 1.0.0 都必须被 UPGRADE_DOWNGRADE_BLOCKED 拦下
    await store.installOrUpgrade('alpha', '2.0.0', { mode: 'install', isCurrentlyStarted: false })
    await expect(
      store.installOrUpgrade('alpha', '1.0.0', { mode: 'upgrade', isCurrentlyStarted: false }),
    ).rejects.toMatchObject({ code: 'PACKAGE_INVALID', details: { packageCode: 'UPGRADE_DOWNGRADE_BLOCKED' } })
    await expect(
      store.installOrUpgrade('alpha', '1.0.0', { mode: 'install', isCurrentlyStarted: false }),
    ).rejects.toMatchObject({ code: 'PACKAGE_INVALID', details: { packageCode: 'UPGRADE_DOWNGRADE_BLOCKED' } })

    // 3. 打包态回滚拒绝未签名本地版本（UNSIGNED_LOCAL_BLOCKED）
    const rogueDir = join(root, 'packages', 'alpha@1.5.0')
    mkdirSync(rogueDir, { recursive: true })
    writeFileSync(
      join(rogueDir, 'package.yaml'),
      'id: alpha\nversion: 1.5.0\nsdk: 1\nkind: platform\norigins:\n  - https://a.example.com\n',
    )
    await expect(store.rollback('alpha', '1.5.0', { isCurrentlyStarted: false })).rejects.toMatchObject({
      code: 'PACKAGE_INVALID',
      details: { packageCode: 'UNSIGNED_LOCAL_BLOCKED' },
    })

    // 4. 打包态忽略 GINKO_PACKAGE_REGISTRY_URL 环境变量覆写
    const prevRegEnv = process.env['GINKO_PACKAGE_REGISTRY_URL']
    process.env['GINKO_PACKAGE_REGISTRY_URL'] = 'https://attacker.evil.test/v1'
    try {
      const envStore = new PackageStoreService(ctx, new PackageRuntime(() => ctx), {
        isPackaged: true,
        autoCheck: false,
      })
      const feedUrl = envStore.listFeeds().feeds[0]?.url
      expect(typeof feedUrl).toBe('string')
      expect(feedUrl).not.toContain('attacker.evil.test')
    } finally {
      if (prevRegEnv === undefined) delete process.env['GINKO_PACKAGE_REGISTRY_URL']
      else process.env['GINKO_PACKAGE_REGISTRY_URL'] = prevRegEnv
    }

    // 5. feeds.fetchWithTimeout 拒绝非 HTTPS/非回环初始 URL
    await expect(fetchWithTimeout(fetchImpl, 'http://insecure.example.com/catalog.json', {})).rejects.toMatchObject({
      code: 'PACKAGE_INVALID',
      details: { packageCode: 'INSECURE_URL' },
    })
  })

  it('P0-04 打包态防未签名伴生与 UI 回退：scanInstalledPackages/搜索根/伴生归属校验、nativeRuntime 失败原子不落盘、UI 不回退旧版', async () => {
    const userDataDir = makeTempDir('ginko-l4-p04-')
    const pkgRoot = join(userDataDir, 'packages')
    const localPkgDir = join(pkgRoot, 'rogue@1.0.0')
    const officialPkgDir = join(pkgRoot, 'official@1.0.0')
    mkdirSync(join(localPkgDir, 'companion'), { recursive: true })
    mkdirSync(join(officialPkgDir, 'companion'), { recursive: true })
    writeFileSync(
      join(localPkgDir, 'package.yaml'),
      'id: rogue\nversion: 1.0.0\nsdk: 1\nkind: platform\norigins:\n  - https://r.example.com\n',
    )
    writeFileSync(
      join(officialPkgDir, 'package.yaml'),
      'id: official\nversion: 1.0.0\nsdk: 1\nkind: platform\norigins:\n  - https://o.example.com\n',
    )
    writeFileSync(join(localPkgDir, 'companion', 'index.cjs'), '// rogue\n')
    writeFileSync(
      join(localPkgDir, 'companion', 'companion.json'),
      JSON.stringify({ companionId: 'hijack', packageId: 'official', version: '1.0.0', entry: 'index.cjs' }),
    )
    writeFileSync(join(officialPkgDir, 'companion', 'index.cjs'), '// official\n')
    writeFileSync(
      join(officialPkgDir, 'companion', 'companion.json'),
      JSON.stringify({ companionId: 'official-comp', packageId: 'official', version: '1.0.0', entry: 'index.cjs' }),
    )
    writeFileSync(
      join(pkgRoot, 'registry.json'),
      JSON.stringify({
        version: 2,
        lastCatalogSeq: 0,
        lastCatalogSeqByFeed: {},
        packages: {
          'official@1.0.0': {
            hash: computePackageDirectoryHash(officialPkgDir),
            recordedAt: '2026-12-28T00:00:00Z',
            source: 'official-store',
          },
          'rogue@1.0.0': {
            hash: computePackageDirectoryHash(localPkgDir),
            recordedAt: '2026-12-28T00:00:00Z',
            source: 'local',
          },
        },
        activeVersions: { official: '1.0.0', rogue: '1.0.0' },
      }),
    )

    // 1. scanInstalledPackages 在打包态过滤未签名 local 包，开发态可见
    const prodScanned = await scanInstalledPackages(pkgRoot, { isPackaged: true })
    expect(prodScanned.map((p) => p.id)).toEqual(['official'])
    const devScanned = await scanInstalledPackages(pkgRoot, { isPackaged: false })
    expect(devScanned.map((p) => p.id).sort()).toEqual(['official', 'rogue'])

    // 2. resolveDefaultCompanionSearchRoots 在打包态仅纳入 source === 'official-store'
    const prodRoots = resolveDefaultCompanionSearchRoots({
      userDataDir,
      packagesRootDir: pkgRoot,
      appPath: '',
      isPackaged: true,
      installedPackages: [
        { id: 'official', activeVersion: '1.0.0', source: 'official-store' },
        { id: 'rogue', activeVersion: '1.0.0', source: 'local' },
      ],
    })
    expect(prodRoots).toEqual([join(officialPkgDir, 'companion')])

    // 3. discoverCompanionManifests 拒绝 <id>@<ver>/companion/companion.json 中 packageId 冒充他包
    expect(discoverCompanionManifests([join(localPkgDir, 'companion')])).toHaveLength(0)
    expect(discoverCompanionManifests([join(officialPkgDir, 'companion')])).toHaveLength(1)

    // 4. CompanionHost 打包态必须校验伴生归属于已启动 verified LoadedPackage 目录内
    let spawned = 0
    const prodWarnings: string[] = []
    const host = new CompanionHost({
      userDataDir,
      isPackaged: true,
      companionSearchRoots: [join(officialPkgDir, 'companion')],
      getRunningPackage: () => undefined,
      onWarning: (msg) => prodWarnings.push(msg),
      spawnFn: () => {
        spawned += 1
        return Object.assign(new EventEmitter(), { pid: 88888, kill: () => true }) as unknown as CompanionChildHandle
      },
    })
    await host.ensureStarted('official-comp')
    expect(spawned).toBe(0)
    expect(host.snapshot('official-comp')[0]?.processState).toBe('degraded')
    expect(host.snapshot('official-comp')[0]?.lastError).toContain('生产打包态拒绝拉起')
    expect(prodWarnings.some((w) => w.includes('生产打包态拒绝拉起'))).toBe(true)
    await host.dispose()

    // 5. plugin-protocol：activeVersion 缺少 ui/ 时返回 null，绝不静默回退旧版本 ui/
    mkdirSync(join(pkgRoot, 'official@0.9.0', 'ui'), { recursive: true })
    writeFileSync(join(pkgRoot, 'official@0.9.0', 'ui', 'index.html'), '<h1>old</h1>')
    expect(resolvePluginUiRoot('official', { userDataDir, isPackaged: true })).toBeNull()

    // 6. nativeRuntimes 预拉取失败必须在 staging 阶段中止，绝不在 packages/ 留下半安装目录
    const storeRoot = makeTempDir('ginko-l4-atomic-')
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const keyId = 'atomic-key'
    const stage = makeTempDir('ginko-l4-atomic-stage-')
    const pkgSrc = join(stage, 'beta@1.0.0')
    mkdirSync(join(pkgSrc, 'companion'), { recursive: true })
    writeFileSync(
      join(pkgSrc, 'package.yaml'),
      'id: beta\nversion: 1.0.0\nsdk: 1\nkind: platform\ndisplay:\n  name: Beta\n  shortBadge: B\n  accent: indigo\n  description: desc\n  category: tools\n  portals: []\norigins:\n  - https://b.example.com\nnativeRuntimes:\n  - manifestPath: companion/rt.json\n',
    )
    const platformKey = `${process.platform}-${process.arch}`
    writeFileSync(
      join(pkgSrc, 'companion', 'rt.json'),
      JSON.stringify({
        schemaVersion: 1,
        runtimeId: 'demo-rt',
        version: '1.0.0',
        targets: {
          [platformKey]: {
            fileName: 'runtimes/missing.tar.gz',
            archiveSha256: 'f'.repeat(64),
            unpackedBytes: 10,
            extract: 'tar.gz',
            entryRelPath: 'engine.node',
          },
        },
      }),
    )
    const { archive, archiveSha256, dirSha256 } = packDirectoryToGpkg(pkgSrc)
    const metaBody = {
      schemaVersion: 1 as const,
      id: 'beta',
      version: '1.0.0',
      sdk: 1 as const,
      publishedAt: '2026-12-28T00:00:00Z',
      archiveSha256,
      dirSha256,
    }
    const metaSig = sign(null, canonicalReleaseMetaPayload(metaBody), privateKey).toString('base64')
    const catalogBytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        seq: 1,
        publishedAt: '2026-12-28T00:00:00Z',
        packages: [
          {
            id: 'beta',
            kind: 'platform',
            latest: '1.0.0',
            display: {
              name: 'Beta',
              shortBadge: 'B',
              accent: 'indigo',
              description: 'desc',
              category: 'tools',
              portals: [],
            },
            versions: [
              {
                version: '1.0.0',
                sdk: 1,
                publishedAt: '2026-12-28T00:00:00Z',
                changelog: '1.0.0',
                artifactUrl: 'packages/beta/beta@1.0.0.gpkg',
                metaUrl: 'packages/beta/beta@1.0.0.meta.json',
                sizeBytes: archive.length,
                archiveSha256,
                dirSha256,
                summary: {
                  origins: ['https://b.example.com'],
                  downloadHosts: [],
                  writeActions: [],
                  hasCompanion: false,
                  hasNativeRuntimes: true,
                },
              },
            ],
          },
        ],
      }),
    )
    const catalogSig = sign(null, catalogBytes, privateKey).toString('base64')
    const files = new Map<string, Buffer>([
      ['catalog.json', catalogBytes],
      ['catalog.json.sig', Buffer.from(JSON.stringify({ algorithm: 'ed25519', keyId, signature: catalogSig }))],
      ['packages/beta/beta@1.0.0.gpkg', archive],
      [
        'packages/beta/beta@1.0.0.meta.json',
        Buffer.from(JSON.stringify({ ...metaBody, algorithm: 'ed25519', keyId, signature: metaSig })),
      ],
    ])
    const atomicCtx = new Context().extend({
      core: {
        appVersion: '0.6.0',
        paths: { userDataDir: storeRoot },
        clock: { now: () => 1 },
        store: { getSetting: () => undefined, setSetting: () => undefined },
        onAudit: () => undefined,
        onWarning: () => undefined,
      },
    } as never)
    const atomicStore = new PackageStoreService(atomicCtx, new PackageRuntime(() => atomicCtx), {
      registryUrl: 'https://mock.test/v1',
      trustRoots: { [keyId]: publicPem },
      autoCheck: false,
      fetchImpl: async (url) => {
        const rel = url.replace(/^https:\/\/mock\.test\/v1\//, '')
        const buf = files.get(rel)
        if (!buf) {
          return {
            ok: false,
            status: 404,
            headers: { get: () => null },
            arrayBuffer: async () => new ArrayBuffer(0),
            text: async () => '',
          }
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
          text: async () => buf.toString('utf8'),
        }
      },
    })
    await atomicStore.refreshCatalog()
    await expect(
      atomicStore.installOrUpgrade('beta', '1.0.0', { mode: 'install', isCurrentlyStarted: false }),
    ).rejects.toThrow()
    expect(existsSync(join(storeRoot, 'packages', 'beta@1.0.0'))).toBe(false)
  })
})

describe('L4-5: 通用宿主代理 nativeRuntimes 按平台下载、验签、缓存与清理', () => {
  it('按当前平台下载 tar.gz 原生运行时、校验 archiveSha256 与逐文件 integrity，二次调用命中缓存且拒止篡改', async () => {
    const userDataDir = makeTempDir('ginko-l4-rt-')
    const stage = makeTempDir('ginko-l4-rt-stage-')
    writeFileSync(join(stage, 'engine.node'), 'fake-native-addon-bytes')
    const { archive, archiveSha256 } = packDirectoryToGpkg(stage)
    const fileSha = createHash('sha256').update('fake-native-addon-bytes').digest('hex')
    const platformKey = `${process.platform}-${process.arch}`

    const pkgDir = join(userDataDir, 'packages', 'alpha@1.0.0')
    mkdirSync(join(pkgDir, 'runtimes'), { recursive: true })
    const manifest: NativeRuntimeManifest = {
      schemaVersion: 1,
      runtimeId: 'demo-engine',
      version: '1.2.3',
      targets: {
        [platformKey]: {
          fileName: 'runtimes/demo-engine.tar.gz',
          archiveSha256,
          unpackedBytes: Buffer.byteLength('fake-native-addon-bytes'),
          extract: 'tar.gz',
          entryRelPath: 'engine.node',
          integrity: { 'engine.node': fileSha },
        },
      },
    }
    writeFileSync(join(pkgDir, 'runtimes', 'demo-engine.json'), JSON.stringify(manifest))
    const loadedPkg: LoadedPackage = {
      dir: pkgDir,
      hash: '2'.repeat(64),
      hasCompanion: false,
      manifest: {
        id: 'alpha',
        version: '1.0.0',
        sdk: 1,
        kind: 'platform',
        origins: ['https://a.example.com'],
        nativeRuntimes: [{ manifestPath: 'runtimes/demo-engine.json' }],
      },
      declarations: { endpoints: new Map(), schemas: new Map() },
    }

    let fetches = 0
    const fetchImpl: StoreFetchFn = async (url) => {
      fetches += 1
      if (!url.endsWith('runtimes/demo-engine.tar.gz')) {
        return {
          ok: false,
          status: 404,
          headers: { get: () => null },
          arrayBuffer: async () => new ArrayBuffer(0),
          text: async () => '',
        }
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        arrayBuffer: async () => archive.buffer.slice(archive.byteOffset, archive.byteOffset + archive.byteLength),
        text: async () => '',
      }
    }

    const first = await ensureNativeRuntimesForPackage({
      userDataDir,
      loaded: loadedPkg,
      registryUrl: 'https://official.test/v1',
      fetchImpl,
    })
    expect(fetches).toBe(1)
    expect(first).toHaveLength(1)
    expect(first[0]?.cached).toBe(false)
    expect(existsSync(first[0]!.entryPath)).toBe(true)

    // 二次调用缓存命中（零网络请求）
    const second = await ensureNativeRuntimesForPackage({
      userDataDir,
      loaded: loadedPkg,
      registryUrl: 'https://official.test/v1',
      fetchImpl,
    })
    expect(fetches).toBe(1)
    expect(second[0]?.cached).toBe(true)

    // 篡改磁盘文件后再次校验必须重新拉取恢复
    writeFileSync(first[0]!.entryPath, 'tampered')
    await ensureNativeRuntimesForPackage({
      userDataDir,
      loaded: loadedPkg,
      registryUrl: 'https://official.test/v1',
      fetchImpl,
    })
    expect(fetches).toBe(2)
    expect(readFileSync(first[0]!.entryPath, 'utf8')).toBe('fake-native-addon-bytes')

    // 升级到 1.3.0 时自动清理旧版 demo-engine@1.2.3 目录
    const v130Manifest: NativeRuntimeManifest = { ...manifest, version: '1.3.0' }
    writeFileSync(join(pkgDir, 'runtimes', 'demo-engine.json'), JSON.stringify(v130Manifest))
    const upgraded = await ensureNativeRuntimesForPackage({
      userDataDir,
      loaded: loadedPkg,
      registryUrl: 'https://official.test/v1',
      fetchImpl,
    })
    expect(upgraded[0]?.version).toBe('1.3.0')
    expect(existsSync(join(nativeRuntimeRootForPackage(userDataDir, 'alpha'), 'demo-engine@1.2.3'))).toBe(false)
    expect(existsSync(join(nativeRuntimeRootForPackage(userDataDir, 'alpha'), 'demo-engine@1.3.0'))).toBe(true)

    // 拒绝 Windows 盘符路径（C:engine.node）与符号链接 manifestPath
    const driveBadManifest: NativeRuntimeManifest = {
      ...manifest,
      targets: {
        [platformKey]: {
          ...manifest.targets[platformKey]!,
          entryRelPath: 'C:engine.node',
        },
      },
    }
    writeFileSync(join(pkgDir, 'runtimes', 'drive-bad.json'), JSON.stringify(driveBadManifest))
    await expect(
      ensureNativeRuntimesForPackage({
        userDataDir,
        loaded: {
          ...loadedPkg,
          manifest: { ...loadedPkg.manifest, nativeRuntimes: [{ manifestPath: 'runtimes/drive-bad.json' }] },
        },
        registryUrl: 'https://official.test/v1',
        fetchImpl,
      }),
    ).rejects.toMatchObject({ code: 'PACKAGE_INVALID' })

    const outsideManifest = join(userDataDir, 'outside-rt.json')
    writeFileSync(outsideManifest, JSON.stringify(manifest))
    symlinkSync(outsideManifest, join(pkgDir, 'runtimes', 'sym-rt.json'))
    await expect(
      ensureNativeRuntimesForPackage({
        userDataDir,
        loaded: {
          ...loadedPkg,
          manifest: { ...loadedPkg.manifest, nativeRuntimes: [{ manifestPath: 'runtimes/sym-rt.json' }] },
        },
        registryUrl: 'https://official.test/v1',
        fetchImpl,
      }),
    ).rejects.toMatchObject({ code: 'PACKAGE_INVALID' })

    // 卸载清理
    await removeNativeRuntimesForPackage(userDataDir, 'alpha')
    expect(existsSync(nativeRuntimeRootForPackage(userDataDir, 'alpha'))).toBe(false)
  })
})

describe('L4-6: 官方 extendsPackage 纯 JS 扩展模块发现与环境变量注入', () => {
  it('resolveVerifiedExtensionModules 发现已启动官方扩展、拒绝符号链接，CompanionHost 注入 GINKO_PLUGIN_EXTENSIONS_JSON', async () => {
    const userDataDir = makeTempDir('ginko-l4-ext-')
    const extGoodDir = join(userDataDir, 'packages', 'ext-a@1.0.0')
    mkdirSync(join(extGoodDir, 'extension'), { recursive: true })
    writeFileSync(join(extGoodDir, 'extension', 'index.cjs'), 'module.exports = { id: "ext-a" }\n')

    const extSymDir = join(userDataDir, 'packages', 'ext-evil@1.0.0')
    const outsideFile = join(userDataDir, 'outside.cjs')
    writeFileSync(outsideFile, 'evil')
    mkdirSync(join(extSymDir, 'extension'), { recursive: true })
    symlinkSync(outsideFile, join(extSymDir, 'extension', 'index.cjs'))

    const makeLoadedExt = (id: string, dir: string): LoadedPackage => ({
      dir,
      hash: '1'.repeat(64),
      hasCompanion: false,
      manifest: {
        id,
        version: '1.0.0',
        sdk: 1,
        kind: 'extension',
        extendsPackage: 'host-pkg',
        extensionEntry: 'extension/index.cjs',
        origins: ['https://ext.example.com'],
      } as PlatformPackageManifest,
      declarations: { endpoints: new Map(), schemas: new Map() },
    })

    const extNativeDir = join(userDataDir, 'packages', 'ext-native@1.0.0')
    mkdirSync(join(extNativeDir, 'extension'), { recursive: true })
    writeFileSync(join(extNativeDir, 'extension', 'addon.node'), 'fake-native')

    const resolved = resolveVerifiedExtensionModules([
      makeLoadedExt('ext-a', extGoodDir),
      makeLoadedExt('ext-evil', extSymDir),
      {
        ...makeLoadedExt('ext-native', extNativeDir),
        manifest: {
          ...makeLoadedExt('ext-native', extNativeDir).manifest,
          extensionEntry: 'extension/addon.node',
        },
      },
    ])
    expect(resolved).toHaveLength(1)
    expect(resolved[0]).toMatchObject({
      packageId: 'ext-a',
      version: '1.0.0',
      entryPath: join(extGoodDir, 'extension', 'index.cjs'),
    })

    // CompanionHost 启动宿主伴生时透传 GINKO_PLUGIN_EXTENSIONS_JSON 与 GINKO_PLUGIN_RUNTIME_DIR
    const compDir = join(userDataDir, 'companions', 'host-comp')
    mkdirSync(compDir, { recursive: true })
    writeFileSync(join(compDir, 'index.cjs'), '// host\n')
    writeFileSync(
      join(compDir, 'companion.json'),
      JSON.stringify({ companionId: 'host-comp', packageId: 'host-pkg', version: '1.0.0', entry: 'index.cjs' }),
    )

    let capturedEnv: Record<string, string> | undefined
    const host = new CompanionHost({
      userDataDir,
      companionSearchRoots: [join(userDataDir, 'companions')],
      getExtensionModulesForHost: (pkgId) => (pkgId === 'host-pkg' ? resolved : []),
      spawnFn: (_cmd, _args, opts) => {
        capturedEnv = opts.env
        return Object.assign(new EventEmitter(), { pid: 70001, kill: () => true }) as unknown as CompanionChildHandle
      },
    })
    await host.syncStartedPackages(['host-pkg'])
    expect(capturedEnv?.['GINKO_PLUGIN_RUNTIME_DIR']).toBe(nativeRuntimeRootForPackage(userDataDir, 'host-pkg'))
    expect(JSON.parse(capturedEnv?.['GINKO_PLUGIN_EXTENSIONS_JSON'] ?? '[]')).toEqual(resolved)
    await host.dispose()
  })
})

describe('L4-7: apps/store-web/store.js ?registry= 同源锁与 hasCompanion 告警', () => {
  it('resolveSafeRegistryBase 放行同源路径、拦截跨源与非法协议并回退 ./v1，且渲染伴生告警标记', () => {
    const storeJs = readFileSync(resolve(__dirname, '../../../store-web/store.js'), 'utf8')
    expect(storeJs).toContain('data-companion-badge="true"')
    expect(storeJs).toContain('data-companion-warning="true"')

    const fnMatch = storeJs.match(/function resolveSafeRegistryBase\([\s\S]*?\n\}/)
    expect(fnMatch).not.toBeNull()
    const resolveSafeRegistryBase = runInNewContext(`(${fnMatch![0]})`, {
      URL,
      window: { location: { href: 'https://ginko.tapi.fun/store/index.html' } },
    }) as (rawParam: string, pageHref?: string) => string

    expect(resolveSafeRegistryBase('./v1', 'https://ginko.tapi.fun/store/index.html')).toBe(
      'https://ginko.tapi.fun/store/v1',
    )
    expect(resolveSafeRegistryBase('https://ginko.tapi.fun/store/v2/', 'https://ginko.tapi.fun/store/index.html')).toBe(
      'https://ginko.tapi.fun/store/v2',
    )
    expect(resolveSafeRegistryBase('https://evil.attacker.test/v1', 'https://ginko.tapi.fun/store/index.html')).toBe(
      './v1',
    )
    expect(resolveSafeRegistryBase('javascript:alert(1)', 'https://ginko.tapi.fun/store/index.html')).toBe('./v1')
    expect(
      resolveSafeRegistryBase('https://user:pass@ginko.tapi.fun/store/v1', 'https://ginko.tapi.fun/store/index.html'),
    ).toBe('./v1')
    expect(resolveSafeRegistryBase('./v1?foo=bar#frag', 'https://ginko.tapi.fun/store/index.html')).toBe(
      'https://ginko.tapi.fun/store/v1',
    )
  })
})
