/**
 * Stage L3 综合回归套件（覆盖 Wave A / B / C 全部关键收口与安全修复）：
 * - Wave A：update-check 官方源默认强制验签 + assets[] URL/SHA-256 绑定防篡改；
 * - Wave B：Streamable HTTP GET /mcp 真实 SSE `notifications/tools/list_changed` 推送、
 *   legacy vs modern 协议版本字段门控、`confirmation_execute` 服务端冻结续跑、
 *   Pairing 60s last_seen_at 节流、配对吊销关闭客户端 ②/③ 标签、
 *   `ginko mcp setup <agent>` 干跑/`--yes` 0600 落盘/拒 symlink/零明文回显、`buildAiSetupPrompt` 零明文令牌、
 *   `router-skill.ts` 拒绝 symlink 覆盖；
 * - Wave C：2 渲染器（chrome/overlay）与 `shell-ipc` 绕过 ControlGate、omnibox 零全量快照重建、
 *   `uiScale` `scaleEpoch` 竞态过滤与非反向超时回退、`history-reload` 投递到 overlay、
 *   渲染器崩溃指数退避与稳定期计数复位。
 */
import { generateKeyPairSync, sign } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { request as httpRequest, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ManualClock,
  MemoryBrowserStore,
  newId,
  SessionRegistry,
  TabLeaseManager,
  TabRegistry,
} from '@ginko/browser-core'
import {
  AuditLog,
  CapabilityRegistry,
  ConfirmationService,
  ControlGate,
  GrantService,
  M1_CAPABILITY_SPECS,
  PairingService,
} from '@ginko/control-plane'
import type { Outbound } from '@ginko/desktop-contracts'

const electronMockState = vi.hoisted(() => ({
  isPackaged: false,
  lastMenuTemplate: [] as Array<{ label?: string; click?: () => void }>,
}))

vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return electronMockState.isPackaged
    },
    getPath: () => '/tmp/ginko-l3-test',
  },
  Menu: {
    buildFromTemplate: (template: Array<{ label?: string; click?: () => void }>) => {
      electronMockState.lastMenuTemplate = template
      return { popup: vi.fn() }
    },
  },
  dialog: {
    showSaveDialog: async () => ({ canceled: true }),
  },
}))

import { isSilentTestWindowMode } from '../../src/adapters/electron/window-host-layers'
import { McpHttpTransport } from '../../src/adapters/mcp/http-transport'
import { McpServer } from '../../src/adapters/mcp/mcp-server'
import { runGinkoCli } from '../../src/mcp/ginko-cli'
import { syncRouterSkillTargets } from '../../src/mcp/router-skill'
import { Context } from '../../src/main/bedrock/container'
import { ShellUiRouterService } from '../../src/main/bedrock/shell-ipc'
import { broadcastOverlaySurfaces } from '../../src/main/bedrock/window-manager-broadcast'
import { bindBookmarkRecords } from '../../src/main/plugins/bookmarks/records'
import { bindBookmarkTree } from '../../src/main/plugins/bookmarks/tree'
import { executeConfirmation } from '../../src/main/plugins/control-mcp/confirmations'
import { revokePairing } from '../../src/main/plugins/control-mcp/pairing'
import { SkillCatalog } from '../../src/main/plugins/control-mcp/skills'
import { canonicalReleaseUpdatePayload, checkHostAppUpdate } from '../../src/main/plugins/diagnostics/update-check'
import { setUiScale } from '../../src/main/plugins/preferences/helpers'
import { bindSessionCommands } from '../../src/main/plugins/sessions/session-commands'
import { bindDevToolsCommands } from '../../src/main/plugins/tabs-navigation/devtools'
import { bindPageNavWait } from '../../src/main/plugins/tabs-navigation/page-nav-wait'
import { bindTabCommands } from '../../src/main/plugins/tabs-navigation/tab-commands'
import { bindChrome } from '../../src/main/plugins/window-ui/chrome'
import { bindSurfaces } from '../../src/main/plugins/window-ui/surfaces'
import { SurfaceManager } from '../../src/main/surface-model'
import { buildAiSetupPrompt } from '../../src/shell/composables/usePairing'

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  electronMockState.isPackaged = false
  electronMockState.lastMenuTemplate = []
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    await fn?.()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function sendJsonPost(
  port: number,
  body: Record<string, unknown>,
  headers: Record<string, string>,
): Promise<{ statusCode: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () =>
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        )
      },
    )
    req.on('error', reject)
    req.end(JSON.stringify(body))
  })
}

describe('Stage L3 Wave A：更新清单 assets 签名绑定与官方源 fail-closed', () => {
  it('Ed25519 签名覆盖 assets[] 下载地址与 sha256，篡改任一资产即拒绝', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const payload = {
      latestVersion: '0.6.0',
      releaseUrl: 'https://ginko.tapi.fun/releases/v0.6.0',
      publishedAt: '2026-12-28T00:00:00.000Z',
      notes: 'L3 release',
      assets: [
        {
          platform: 'linux' as const,
          arch: 'x64' as const,
          file: 'Ginko-0.6.0.AppImage',
          url: 'https://ginko.tapi.fun/releases/0.6.0/Ginko-0.6.0.AppImage',
          sha256: 'a'.repeat(64),
        },
      ],
    }
    const sig = sign(null, canonicalReleaseUpdatePayload(payload), privateKey).toString('base64')
    let remoteBody: Record<string, unknown> = {
      ...payload,
      signature: { algorithm: 'ed25519', keyId: 'rel-2026', signature: sig },
    }
    const ok = await checkHostAppUpdate(
      '0.5.0',
      {},
      {
        updateEndpointUrl: 'https://ginko.tapi.fun/releases/latest.json',
        trustRoots: { 'rel-2026': publicPem },
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => remoteBody }),
      },
    )
    expect(ok.updateAvailable).toBe(true)
    expect(ok.latestVersion).toBe('0.6.0')

    // 篡改 asset 下载地址（保持版本号与签名不变）→ 必须验签失败
    remoteBody = {
      ...payload,
      assets: [
        {
          platform: 'linux',
          arch: 'x64',
          file: 'Ginko-0.6.0.AppImage',
          url: 'https://evil.example.com/malware.AppImage',
          sha256: 'a'.repeat(64),
        },
      ],
      signature: { algorithm: 'ed25519', keyId: 'rel-2026', signature: sig },
    }
    await expect(
      checkHostAppUpdate(
        '0.5.0',
        {},
        {
          updateEndpointUrl: 'https://ginko.tapi.fun/releases/latest.json',
          trustRoots: { 'rel-2026': publicPem },
          fetchImpl: async () => ({ ok: true, status: 200, json: async () => remoteBody }),
        },
      ),
    ).rejects.toMatchObject({
      code: 'PACKAGE_INVALID',
      details: { reason: 'update_signature_invalid' },
    })
  })
})

describe('Stage L3 Wave B：Streamable HTTP SSE、协议代次门控、confirmation_execute 与 CLI setup', () => {
  it('GET /mcp 开启真实 SSE 流并推送 notifications/tools/list_changed；modern discover 与 legacy initialize 字段按协商版本门控', async () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_700_000_000_000)
    const audit = new AuditLog({ dir: join(makeTempDir('l3-sse-'), 'audit'), clock })
    const pairing = new PairingService({ store, clock })
    const grants = new GrantService({ store, clock })
    const confirmations = new ConfirmationService({ store, clock, grants, audit })
    const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)
    registry.bind('session_list', () => ({ sessions: [] }))
    const gate = new ControlGate({
      registry,
      grants,
      confirmations,
      audit,
      clock,
      store,
      lookups: {
        resolveWindowActiveTarget: () => ({ sessionId: null, tabId: null }),
        lookupTab: () => null,
        lookupBookmark: () => null,
        lookupDownload: () => null,
        lookupSession: () => false,
        windowIdForSession: () => null,
      },
    })
    const server = new McpServer({
      socketPath: '',
      http: { enabled: true, preferredPort: 0 },
      registry,
      pairing,
      grants,
      gate,
      version: '0.6.0',
    })
    await server.start()
    cleanups.push(() => server.stop())
    const port = server.httpPort!
    const { token } = pairing.create({ displayName: 'SSE Client', harnessKind: 'claude-code' })
    const auth = { Authorization: `Bearer ${token}` }

    // 1. Modern server/discover 会话：tools/list 携带 modern-only 字段（resultType / ttlMs / cacheScope）
    const disc = await sendJsonPost(port, { jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} }, auth)
    expect(disc.statusCode).toBe(200)
    const modernSessionId = String(disc.headers['mcp-session-id'])
    const modernList = await sendJsonPost(
      port,
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { ...auth, 'Mcp-Session-Id': modernSessionId },
    )
    const modernResult = (JSON.parse(modernList.body) as { result: Record<string, unknown> }).result
    expect(modernResult['resultType']).toBe('complete')
    expect(modernResult['ttlMs']).toBe(0)
    expect(modernResult['cacheScope']).toBe('private')

    // 2. Legacy initialize 会话：tools/list 严格省略 modern-only 字段
    const init = await sendJsonPost(
      port,
      { jsonrpc: '2.0', id: 3, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
      auth,
    )
    const legacySessionId = String(init.headers['mcp-session-id'])
    const legacyList = await sendJsonPost(
      port,
      { jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} },
      { ...auth, 'Mcp-Session-Id': legacySessionId },
    )
    const legacyResult = (JSON.parse(legacyList.body) as { result: Record<string, unknown> }).result
    expect(legacyResult['resultType']).toBeUndefined()
    expect(legacyResult['ttlMs']).toBeUndefined()
    expect(legacyResult['cacheScope']).toBeUndefined()

    // 3. GET /mcp 携带 Accept: text/event-stream + Mcp-Session-Id → 收到实时 tools/list_changed 推送
    const sseReceived = await new Promise<string>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port,
          path: '/mcp',
          method: 'GET',
          headers: { ...auth, Accept: 'text/event-stream', 'Mcp-Session-Id': modernSessionId },
        },
        (res) => {
          expect(res.statusCode).toBe(200)
          expect(String(res.headers['content-type'])).toContain('text/event-stream')
          let buf = ''
          res.setEncoding('utf8')
          res.on('data', (chunk: string) => {
            buf += chunk
            if (buf.includes('notifications/tools/list_changed')) {
              req.destroy()
              resolve(buf)
            }
          })
          // 触发一次 tools/list_changed 通知
          setTimeout(() => server.notifyToolsListChanged(), 20)
        },
      )
      req.on('error', (err) => {
        if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err)
      })
      req.end()
    })
    expect(sseReceived).toContain('event: message')
    expect(sseReceived).toContain('"method":"notifications/tools/list_changed"')
  })

  it('confirmation_execute 直接按服务端冻结参数续跑（approved_once / approved_grant），防重放并拦截越权', async () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_700_000_000_000)
    const audit = new AuditLog({ dir: join(makeTempDir('l3-conf-exec-'), 'audit'), clock })
    const grants = new GrantService({ store, clock })
    const confirmations = new ConfirmationService({ store, clock, grants, audit })
    const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)
    const executedUrls: string[] = []
    registry.bind('tab_open', (input) => {
      executedUrls.push(String(input.url ?? ''))
      return { tabId: `tab_${executedUrls.length}` }
    })
    const gate = new ControlGate({
      registry,
      grants,
      confirmations,
      audit,
      clock,
      store,
      lookups: {
        resolveWindowActiveTarget: () => ({ sessionId: 'ses_1', tabId: null }),
        lookupTab: () => null,
        lookupBookmark: () => null,
        lookupDownload: () => null,
        lookupSession: (id) => id === 'ses_1',
        windowIdForSession: () => 'win_1',
      },
    })
    const ctx = new Context()
    const fakeCore = {
      confirmations,
      controlGate: gate,
      pairing: { get: () => null },
      clock,
      onAudit: vi.fn(),
    }
    ctx.provide('core', fakeCore as never)
    ctx.provide('capabilities', {
      bind: (id: string, fn: never) => registry.bind(id as never, fn),
      register: (def: never) => registry.register(def),
    } as never)
    ctx.provide('windowManager', { broadcastAll: vi.fn() } as never)
    ctx.provide('writeGateSource', {
      hasPendingCard: () => false,
      approveCard: () => false,
      denyCard: vi.fn(),
    } as never)
    registry.bind('confirmation_execute', (input, inv) =>
      executeConfirmation(ctx, inv.clientId, input.confirmationId, inv.signal),
    )

    // 1. 客户端首次调用 tab_open（无授权）→ 触发 CONFIRMATION_REQUIRED 并冻结参数
    const first = await gate.execute({
      caller: { kind: 'client', clientId: 'harness:c1', displayName: 'Client 1' },
      capabilityId: 'tab_open',
      rawInput: { sessionId: 'ses_1', url: 'https://example.com/frozen' },
    })
    expect(first.ok).toBe(false)
    if (first.ok) throw new Error('expected confirmation required')
    expect(first.error.code).toBe('CONFIRMATION_REQUIRED')
    const confId = String((first.error.details as { confirmationId?: string })?.confirmationId)
    expect(confId).toBeTruthy()

    // 2. 人批准（once）→ 另一客户端尝试越权续跑被 NOT_FOUND（防枚举）
    confirmations.approve(confId, 'once')
    const otherClient = await gate.execute({
      caller: { kind: 'client', clientId: 'harness:evil', displayName: 'Evil' },
      capabilityId: 'confirmation_execute',
      rawInput: { confirmationId: confId },
    })
    expect(otherClient.ok).toBe(false)
    if (!otherClient.ok) expect(otherClient.error.code).toBe('NOT_FOUND')

    // 3. 原客户端仅凭 confirmationId 续跑成功（零参数复述）
    const continued = await gate.execute({
      caller: { kind: 'client', clientId: 'harness:c1', displayName: 'Client 1' },
      capabilityId: 'confirmation_execute',
      rawInput: { confirmationId: confId },
    })
    expect(continued.ok).toBe(true)
    if (continued.ok) {
      expect(continued.data).toEqual({
        ok: true,
        capability: 'tab_open',
        result: { tabId: 'tab_1' },
      })
    }
    expect(executedUrls).toEqual(['https://example.com/frozen'])

    // 4. 二次消费必须返回 CONFIRMATION_ALREADY_CONSUMED
    const replay = await gate.execute({
      caller: { kind: 'client', clientId: 'harness:c1', displayName: 'Client 1' },
      capabilityId: 'confirmation_execute',
      rawInput: { confirmationId: confId },
    })
    expect(replay.ok).toBe(false)
    if (!replay.ok) expect(replay.error.code).toBe('CONFIRMATION_ALREADY_CONSUMED')
  })

  it('PairingService.authenticate 节流 last_seen_at（60s）；revokePairing 关闭客户端全部 ②/③ 标签', async () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_700_000_000_000)
    const markSpy = vi.spyOn(store, 'markPairingSeen')
    const pairing = new PairingService({ store, clock })
    const created = pairing.create({ displayName: 'Throttle Agent', harnessKind: 'generic' })

    // 同一 60s 窗口内连续认证 5 次 → 仅首次落库
    for (let i = 0; i < 5; i += 1) {
      expect(pairing.authenticate(created.token)?.clientId).toBe(created.pairing.clientId)
      clock.advance(5_000)
    }
    expect(markSpy).toHaveBeenCalledTimes(1)

    // 跨过 60s 后再次认证 → 落库第 2 次
    clock.advance(60_000)
    expect(pairing.authenticate(created.token)?.clientId).toBe(created.pairing.clientId)
    expect(markSpy).toHaveBeenCalledTimes(2)

    // revokePairing 必须清理该客户端名下所有 ②/③ 标签
    const closedTabs: string[] = []
    const disposedTabs: string[] = []
    const supersededTabs: string[] = []
    const ctx = new Context()
    ctx.provide('core', {
      pairing,
      grants: { revokeAllForClient: vi.fn(() => 0), listForClient: () => [] },
      confirmations: { listPending: () => [], reject: vi.fn() },
      paths: { mcpHttpPort: null },
      onAudit: vi.fn(),
    } as never)
    const runtimeStub = {
      list: () => [
        {
          tabId: 'tab_client_bg',
          sessionId: 'ses_1',
          owner: { clientId: created.pairing.clientId },
          render: 'background',
        },
        { tabId: 'tab_human', sessionId: 'ses_1', owner: 'human', render: 'visible' },
      ],
      closeTab: (tabId: string) => closedTabs.push(`rt:${tabId}`),
    }
    ctx.provide('sessionHost', {
      tabs: {
        list: () => [],
        closeClientTab: (tabId: string) => closedTabs.push(`reg:${tabId}`),
      },
      sessionRuntime: {
        allRuntimes: () => [runtimeStub],
        get: () => runtimeStub,
      },
      tabGuard: { disposeTab: (tabId: string) => disposedTabs.push(tabId) },
    } as never)
    ctx.provide('windowManager', { broadcastAll: vi.fn() } as never)
    ctx.provide('writeGateSource', { supersedeForTab: (tabId: string) => supersededTabs.push(tabId) } as never)
    const disconnected: string[] = []
    const fakeMcp = { disconnectClient: (cid: string) => disconnected.push(cid), stop: async () => {} }

    await revokePairing(ctx, fakeMcp, created.pairing.clientId)
    expect(disconnected).toEqual([created.pairing.clientId])
    expect(closedTabs).toContain('rt:tab_client_bg')
    expect(disposedTabs).toEqual(['tab_client_bg'])
    expect(supersededTabs).toEqual(['tab_client_bg'])
  })

  it('ginko mcp setup 支持干跑与 --yes 0600 合并写入、零明文令牌回显、拒绝 symlink；buildAiSetupPrompt 零明文令牌', async () => {
    const fakeHome = makeTempDir('l3-cli-home-')
    const fakeToken = 'ginko_pat_secret_token_never_echo_123456'
    const outDry: string[] = []
    const errDry: string[] = []

    // 1. 默认干跑不写盘，且 stdout 绝不回显明文令牌
    const dryCode = await runGinkoCli(['mcp', 'setup', 'claude-code', '--url', 'http://127.0.0.1:47821/mcp'], {
      homeDir: fakeHome,
      env: { GINKO_PAIRING_TOKEN: fakeToken },
      stdout: (line) => outDry.push(line),
      stderr: (line) => errDry.push(line),
    })
    expect(dryCode).toBe(0)
    expect(outDry.join('\n')).not.toContain(fakeToken)

    // 2. --yes 安全合并已有配置并设为 0600，同时不回显明文令牌
    const configPath = join(fakeHome, '.claude.json')
    writeFileSync(configPath, JSON.stringify({ mcpServers: { existing: { url: 'http://127.0.0.1:9999' } } }), 'utf8')
    const outYes: string[] = []
    const yesCode = await runGinkoCli(
      ['mcp', 'setup', 'claude-code', '--url', 'http://127.0.0.1:47821/mcp', '--yes', '--skip-skill'],
      {
        homeDir: fakeHome,
        env: { GINKO_PAIRING_TOKEN: fakeToken },
        stdout: (line) => outYes.push(line),
        stderr: (line) => errDry.push(line),
      },
    )
    expect(yesCode).toBe(0)
    expect(outYes.join('\n')).not.toContain(fakeToken)
    const merged = JSON.parse(readFileSync(configPath, 'utf8')) as {
      mcpServers: Record<string, { url?: string; headers?: Record<string, string> }>
    }
    expect(merged.mcpServers['existing']?.url).toBe('http://127.0.0.1:9999')
    expect(merged.mcpServers['ginko']?.url).toBe('http://127.0.0.1:47821/mcp')
    expect(merged.mcpServers['ginko']?.headers?.['Authorization']).toBe(`Bearer ${fakeToken}`)
    if (process.platform !== 'win32') {
      expect(statSync(configPath).mode & 0o777).toBe(0o600)
    }

    // 3. symlink 目标配置文件必须拒绝覆盖（返回非 0）
    const linkHome = makeTempDir('l3-cli-symlink-')
    const outsideTarget = join(linkHome, 'outside.json')
    writeFileSync(outsideTarget, '{"untouched":true}', 'utf8')
    symlinkSync(outsideTarget, join(linkHome, '.claude.json'))
    const errSym: string[] = []
    const symCode = await runGinkoCli(
      ['mcp', 'setup', 'claude-code', '--url', 'http://127.0.0.1:47821/mcp', '--yes', '--skip-skill'],
      {
        homeDir: linkHome,
        env: { GINKO_PAIRING_TOKEN: fakeToken },
        stdout: () => {},
        stderr: (line) => errSym.push(line),
      },
    )
    expect(symCode).toBe(1)
    expect(readFileSync(outsideTarget, 'utf8')).toBe('{"untouched":true}')

    // 4. router-skill.ts 拒绝 symlink 覆盖（即使 force=true）
    const skillHome = makeTempDir('l3-skill-symlink-')
    mkdirSync(join(skillHome, '.claude', 'skills', 'ginko'), { recursive: true })
    const secretFile = join(skillHome, 'secret.txt')
    writeFileSync(secretFile, 'DO_NOT_OVERWRITE', 'utf8')
    symlinkSync(secretFile, join(skillHome, '.claude', 'skills', 'ginko', 'SKILL.md'))
    const skillSync = syncRouterSkillTargets(['claude-code'], { homeDir: skillHome, force: true })
    expect(skillSync.results[0]?.outcome).toBe('error')
    expect(readFileSync(secretFile, 'utf8')).toBe('DO_NOT_OVERWRITE')

    // 5. buildAiSetupPrompt 绝不把 Bearer 明文令牌拼入聊天提示词
    const prompt = buildAiSetupPrompt('http://127.0.0.1:47821/mcp', 'claude-code')
    expect(prompt).toContain('ginko mcp setup claude-code --yes')
    expect(prompt).not.toContain('Authorization: Bearer')
  })
})

describe('Stage L3 Wave C：shell-ipc、omnibox 零全量快照、uiScale 竞态与回退、overlay history-reload', () => {
  it('shell-ipc 强制 viewKind 白名单；omnibox_sync 连续按键零 buildSnapshot 重建', async () => {
    const clock = new ManualClock(1_700_000_000_000)
    const ctx = new Context()
    const shellUi = new ShellUiRouterService(ctx)
    ctx.provideScoped('shellUi', shellUi, (scope) => shellUi.bindFor(scope))

    const sent: Array<{ viewKind: string; outbound: Outbound }> = []
    const buildSnapshot = vi.fn(() => {
      throw new Error('omnibox_sync 不得触发 buildSnapshot')
    })
    const surfaces = new SurfaceManager({
      clock,
      onChanged: () => {
        throw new Error('omnibox_sync / ui_moveSurface 不得触发全窗 onChanged 广播')
      },
    })
    const winState = {
      sessionId: 'ses_1',
      uiScale: 1,
      pendingUiScale: null,
      scaleEpoch: 0,
      contentRect: { x: 240, y: 80, width: 1040, height: 780 },
      planGeneration: 1,
      record: { focus: ['page'] },
      host: {
        windowId: 'win_1',
        isClosed: false,
        shieldTab: null,
        window: { getContentBounds: () => ({ x: 0, y: 0, width: 1280, height: 860 }) },
        generationOf: () => 1,
        getSurfacePlaneBounds: () => ({ x: 240, y: 50, width: 520, height: 220 }),
        applyViewPlan: vi.fn(),
        sendOutbound: (viewKind: string, outbound: Outbound) => sent.push({ viewKind, outbound }),
      },
    }
    const wm = {
      windows: new Map([['win_1', winState]]),
      viewBindings: new Map([
        [1, { windowId: 'win_1', viewKind: 'chrome', generation: 1, hello: true }],
        [2, { windowId: 'win_1', viewKind: 'overlay', generation: 1, hello: true }],
      ]),
      surfaces,
      notices: { count: () => 0, expandedCount: () => 0, list: () => [] },
      effectiveTheme: 'dark' as const,
      requireWindow: () => winState,
      applyPlan: vi.fn(() => ({
        layers: [],
        overlay: { rect: { x: 240, y: 50, width: 520, height: 220 }, catcher: null, order: [], surfaceRects: {} },
        notice: { rect: null, visible: false },
      })),
      broadcast: vi.fn(),
      broadcastOverlaySurfaces: (wid: string) => broadcastOverlaySurfaces(wm as never, ctx, wid),
      closeOutsideSurfaces: vi.fn(),
    }
    ctx.provide('core', { quitting: false } as never)
    ctx.provide('capabilities', { bind: vi.fn() } as never)
    ctx.provide('windowManager', wm as never)
    ctx.provide('sessionHost', { handleShieldInput: vi.fn() } as never)
    ctx.provide('projection', { buildSnapshot } as never)
    bindSurfaces(ctx)

    // 1. overlay 视图尝试调用 chrome 独占的 omnibox_sync → GRANT_DENIED
    const denied = await shellUi.dispatch('omnibox_sync', {}, 'win_1', 'overlay')
    expect(denied.ok).toBe(false)
    if (!denied.ok) expect(denied.error.code).toBe('GRANT_DENIED')

    // 2. chrome 连续 3 次按键 omnibox_sync → 原地复用 surfaceId，仅推 overlay-surfaces，零 buildSnapshot、零 chrome IPC
    const r1 = await shellUi.dispatch(
      'omnibox_sync',
      {
        origin: { x: 250, y: 50 },
        size: { width: 500, height: 120 },
        props: { sessionId: 'ses_1', activeIndex: 0, items: [] },
      },
      'win_1',
      'chrome',
    )
    const r2 = await shellUi.dispatch(
      'omnibox_sync',
      {
        origin: { x: 250, y: 50 },
        size: { width: 500, height: 180 },
        props: { sessionId: 'ses_1', activeIndex: 1, items: [] },
      },
      'win_1',
      'chrome',
    )
    expect(r1.ok && r2.ok).toBe(true)
    if (r1.ok && r2.ok) {
      expect((r2.data as { surfaceId: string }).surfaceId).toBe((r1.data as { surfaceId: string }).surfaceId)
    }
    expect(buildSnapshot).not.toHaveBeenCalled()
    expect(wm.broadcast).not.toHaveBeenCalled()
    expect(sent.every((entry) => entry.viewKind === 'overlay' && entry.outbound.t === 'overlay-surfaces')).toBe(true)
    expect(sent).toHaveLength(2)

    // 3. omnibox_close 静默关闭并仅推 overlay-surfaces
    const closed = await shellUi.dispatch('omnibox_close', {}, 'win_1', 'chrome')
    expect(closed.ok).toBe(true)
    expect(surfaces.list('win_1')).toHaveLength(0)
    expect(sent).toHaveLength(3)
    expect(sent[2]?.outbound.t).toBe('overlay-surfaces')
  })

  it('uiScale 忽略旧 scaleEpoch 竞态上报，且 300ms 超时回退按窗口边界收缩内容矩形（绝不溢出）', async () => {
    vi.useFakeTimers()
    const ctx = new Context()
    const shellUi = new ShellUiRouterService(ctx)
    ctx.provideScoped('shellUi', shellUi, (scope) => shellUi.bindFor(scope))

    const appliedScales: Array<{ scale: number; epoch?: number }> = []
    const winState = {
      sessionId: 'ses_1',
      viewMode: { kind: 'browse' as const },
      contentRect: { x: 240, y: 80, width: 1032, height: 772 },
      uiScale: 1,
      pendingUiScale: null as number | null,
      scaleEpoch: 0,
      viewportBridging: false,
      record: { lifecycle: 'visible' as const, focus: ['page'] },
      host: {
        windowId: 'win_1',
        isClosed: false,
        window: {
          isVisible: () => true,
          getContentBounds: () => ({ x: 0, y: 0, width: 1280, height: 860 }),
        },
        applyUiScale: (scale: number, epoch?: number) => appliedScales.push({ scale, epoch }),
        noteLifecycle: vi.fn(),
        maybeReveal: vi.fn(),
        updateWindowControls: vi.fn(),
      },
    }
    const wm = {
      windows: new Map([['win_1', winState]]),
      viewBindings: new Map(),
      uiScaleTimers: new Map<string, NodeJS.Timeout>(),
      surfaces: { list: () => [] },
      applyPlan: vi.fn(),
      broadcast: vi.fn(),
      broadcastAll: vi.fn(),
      requireWindow: () => winState,
      mirroringTabId: () => null,
    }
    ctx.provide('core', { store: { getSetting: () => undefined } } as never)
    ctx.provide('capabilities', { bind: vi.fn() } as never)
    ctx.provide('windowManager', wm as never)
    ctx.provide('sessionHost', {} as never)
    bindChrome(ctx)

    // 1. 放大到 1.25：scaleEpoch 递增至 1
    setUiScale(ctx, 1.25)
    expect(winState.scaleEpoch).toBe(1)
    expect(winState.pendingUiScale).toBe(1.25)
    expect(appliedScales).toEqual([{ scale: 1.25, epoch: 1 }])

    // 2. 收到缩放前遗留的旧 scaleEpoch=0 视口度量 → 必须丢弃，不得用 1.25 乘旧 CSS 矩形！
    const staleRes = await shellUi.dispatch(
      'layout_reportViewport',
      { rect: { x: 240, y: 80, width: 1032, height: 772 }, scaleEpoch: 0 },
      'win_1',
      'chrome',
    )
    expect(staleRes.ok).toBe(true)
    expect(winState.pendingUiScale).toBe(1.25)
    expect(winState.contentRect).toEqual({ x: 240, y: 80, width: 1032, height: 772 })

    // 3. 超过 300ms 未收到新度量 → 超时回退按窗口边界收缩（绝不把 width 乘大到 1290 溢出 1280！）
    await vi.advanceTimersByTimeAsync(310)
    expect(winState.uiScale).toBe(1.25)
    expect(winState.pendingUiScale).toBeNull()
    expect(winState.contentRect).toEqual({
      x: 300,
      y: 100,
      width: 970,
      height: 750,
    })
    expect(winState.contentRect.x + winState.contentRect.width).toBeLessThanOrEqual(1280)
    expect(winState.contentRect.y + winState.contentRect.height).toBeLessThanOrEqual(860)
  })
})

describe('Stage L3 缺陷加固回归（plugin_ui tab_open / bookmark_manage / revokePairing / HTTP 并发与背压 / CLI / shell-ipc）', () => {
  it('plugin_ui 调用 tab_open 走人类可见标签 ① 路径（零 CDP / 零 setControlledPolicy / 拒 background）；普通 Agent 仍走受控客户端标签', async () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_700_000_000_000)
    const sessionDataDir = makeTempDir('l3-sessions-')
    const sessions = new SessionRegistry({ store, clock, sessionDataDir })
    const session = sessions.create(
      { name: '工作身份', storagePath: join(sessionDataDir, 'Partitions', 'session', 'ses_work') },
      { id: 'ses_work' },
    )
    const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)
    const openedHuman: Array<{ sessionId: string; url: string; activate?: boolean }> = []
    const openedClient: Array<{ sessionId: string; clientId: string; url: string }> = []
    const ensureCdp = vi.fn(async () => {})
    const setControlledPolicy = vi.fn(async () => {})
    const park = vi.fn()
    const acquireActiveView = vi.fn()

    const runtimeStub = {
      openTab: (sid: string, url: string, opts?: { activate?: boolean }) => {
        openedHuman.push({ sessionId: sid, url, activate: opts?.activate })
        return { tabId: `tab_h_${openedHuman.length}` }
      },
      openClientTab: (sid: string, cid: string, opts: { url: string }) => {
        openedClient.push({ sessionId: sid, clientId: cid, url: opts.url })
        return { tabId: `tab_c_${openedClient.length}`, view: {} }
      },
      webContentsFor: () => ({ id: 99 }),
      navigateEntry: vi.fn(),
      closeClientTabView: vi.fn(),
    }
    const ctx = new Context()
    const shellUi = new ShellUiRouterService(ctx)
    ctx.provideScoped('shellUi', shellUi, (scope) => shellUi.bindFor(scope))
    ctx.provide('capabilities', { bind: (id: string, fn: never) => registry.bind(id as never, fn) } as never)
    ctx.provide('core', { store, pairing: { get: () => null }, runHuman: vi.fn() } as never)
    ctx.provide('writeGateSource', { supersedeForTab: vi.fn() } as never)
    ctx.provide('sessionHost', {
      sessions,
      ensurePartition: async () => {},
      sessionRuntime: {
        ensure: () => runtimeStub,
        get: () => runtimeStub,
        acquireActiveView,
      },
      ensureCdp,
      setControlledPolicy,
      keepalive: { park },
      tabs: { has: () => false, closeClientTab: vi.fn(), setMount: vi.fn() },
      tabGuard: { disposeTab: vi.fn() },
    } as never)
    ctx.provide('windowManager', {
      windows: new Map([['win_1', { sessionId: session.id }]]),
      windowIdShowingSession: () => 'win_1',
      requireWindow: () => ({ sessionId: session.id }),
      boundHost: () => ({}),
      broadcastAll: vi.fn(),
      broadcast: vi.fn(),
      decisions: { supersedeByScope: vi.fn() },
    } as never)

    bindTabCommands(ctx)

    // 1. plugin_ui 经宿主签认 callerPackageId 调用 tab_open → 走人类可见标签 ①，绝不附着 CDP / 受控策略
    const pluginRes = await registry.invoke(
      'tab_open',
      { sessionId: session.id, url: 'https://portal.example.com/login', activate: true },
      { clientId: 'plugin_ui:demo', windowId: 'win_1', callerPackageId: 'demo' },
    )
    expect(pluginRes.ok).toBe(true)
    expect(openedHuman).toEqual([{ sessionId: session.id, url: 'https://portal.example.com/login', activate: true }])
    expect(openedClient).toEqual([])
    expect(ensureCdp).not.toHaveBeenCalled()
    expect(setControlledPolicy).not.toHaveBeenCalled()
    expect(park).not.toHaveBeenCalled()

    // 2. plugin_ui 禁止 render=background
    const pluginBg = await registry.invoke(
      'tab_open',
      { sessionId: session.id, url: 'https://portal.example.com', render: 'background' },
      { clientId: 'plugin_ui:demo', windowId: 'win_1', callerPackageId: 'demo' },
    )
    expect(pluginBg.ok).toBe(false)
    if (!pluginBg.ok) expect(pluginBg.error.code).toBe('INVALID_INPUT')

    // 3. 普通 MCP 客户端仍走受控客户端标签 ② 并附着 CDP 与受控策略
    const agentRes = await registry.invoke(
      'tab_open',
      { sessionId: session.id, url: 'https://agent.example.com' },
      { clientId: 'harness:agent1', windowId: '' },
    )
    expect(agentRes.ok).toBe(true)
    expect(openedClient).toHaveLength(1)
    expect(ensureCdp).toHaveBeenCalledTimes(1)
    expect(setControlledPolicy).toHaveBeenCalledWith('tab_c_1', true)
  })

  it('revokePairing 对真实 TabRegistry 与 TabLeaseManager 撤销租约、注销客户端标签并调 closeClientTabView（非 closeTab）', async () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_700_000_000_000)
    const pairing = new PairingService({ store, clock })
    const created = pairing.create({ displayName: 'Client Tabs', harnessKind: 'codex' })
    const clientId = created.pairing.clientId
    const sessionDataDir = makeTempDir('l3-revoke-sessions-')
    const sessions = new SessionRegistry({ store, clock, sessionDataDir })
    const revSessionId = newId('ses', clock.now())
    sessions.create(
      { name: '工作身份', storagePath: join(sessionDataDir, 'Partitions', 'session', revSessionId) },
      { id: revSessionId },
    )
    const leases = new TabLeaseManager({ clock })
    const tabs = new TabRegistry({ store, clock, leases })
    const clientTab = tabs.openClientTab(revSessionId, clientId, { url: 'https://example.com', render: 'visible' })
    const humanTab = tabs.openHumanTab(revSessionId, { url: 'https://example.com' })
    leases.acquire(clientTab.tabId, clientId)
    expect(tabs.has(clientTab.tabId)).toBe(true)
    expect(leases.current(clientTab.tabId)).not.toBeNull()

    const closeTabSpy = vi.fn(() => {
      throw new Error('客户端标签严禁调用 human 专用 closeTab()')
    })
    const closeClientTabViewSpy = vi.fn()
    const disposeTabSpy = vi.fn()
    const beginDrainSpy = vi.fn()
    const supersedeDecisionSpy = vi.fn()

    const runtimeStub = {
      list: () => [
        { tabId: clientTab.tabId, sessionId: revSessionId, owner: { clientId }, render: 'visible' },
        { tabId: humanTab.tabId, sessionId: revSessionId, owner: 'human', render: 'visible' },
      ],
      closeTab: closeTabSpy,
      closeClientTabView: closeClientTabViewSpy,
    }
    const ctx = new Context()
    ctx.provide('core', {
      pairing,
      grants: { listForClient: () => [] },
      confirmations: { listPending: () => [] },
      onAudit: vi.fn(),
    } as never)
    ctx.provide('sessionHost', {
      tabs,
      leases,
      sessionRuntime: { allRuntimes: () => [runtimeStub] },
      tabGuard: {
        cdp: () => ({ beginDrain: beginDrainSpy }),
        disposeTab: disposeTabSpy,
      },
    } as never)
    ctx.provide('windowManager', {
      broadcastAll: vi.fn(),
      decisions: { supersedeByScope: supersedeDecisionSpy },
    } as never)
    ctx.provide('writeGateSource', { supersedeForTab: vi.fn() } as never)

    await revokePairing(ctx, { disconnectClient: vi.fn(), stop: async () => {} }, clientId)

    expect(tabs.has(clientTab.tabId)).toBe(false)
    expect(tabs.has(humanTab.tabId)).toBe(true)
    expect(leases.current(clientTab.tabId)).toBeNull()
    expect(closeTabSpy).not.toHaveBeenCalled()
    expect(closeClientTabViewSpy).toHaveBeenCalledWith(clientTab.tabId)
    expect(beginDrainSpy).toHaveBeenCalledTimes(1)
    expect(disposeTabSpy).toHaveBeenCalledWith(clientTab.tabId)
    expect(supersedeDecisionSpy).toHaveBeenCalledWith({ tabId: clientTab.tabId }, 'pairing_revoked')
  })

  it('bookmark_manage 覆盖 5 动作并拒诱饵参数；page_navigate(back/reload) 拒诱饵 url；SkillCatalog 不推荐 mcpHidden 工具', async () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_700_000_000_000)
    const sessionDataDir = makeTempDir('l3-bm-sessions-')
    const sessions = new SessionRegistry({ store, clock, sessionDataDir })
    const s1 = sessions.create(
      { name: '身份 A', storagePath: join(sessionDataDir, 'Partitions', 'session', 'ses_bm_a') },
      { id: 'ses_bm_a' },
    )
    const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)
    const ctx = new Context()
    const shellUi = new ShellUiRouterService(ctx)
    ctx.provideScoped('shellUi', shellUi, (scope) => shellUi.bindFor(scope))
    ctx.provide('core', { store, clock, onAudit: vi.fn() } as never)
    ctx.provide('capabilities', { bind: (id: string, fn: never) => registry.bind(id as never, fn) } as never)
    ctx.provide('sessionHost', {
      sessions,
      findTab: (tabId: string) =>
        tabId === 'tab_1'
          ? {
              sessionId: s1.id,
              windowId: 'win_1',
              runtime: {
                webContentsFor: () => ({ getURL: () => 'https://example.com', getTitle: () => 'Example' }),
                reloadTab: vi.fn(),
                goBackTab: vi.fn(() => ({ url: 'https://prev.example.com', title: 'Prev' })),
                goForwardTab: vi.fn(() => ({ url: 'https://next.example.com', title: 'Next' })),
              },
            }
          : null,
      tabs: { get: () => ({ owner: 'human' }) },
      leases: { acquire: vi.fn(), verify: vi.fn(), release: vi.fn() },
    } as never)
    ctx.provide('windowManager', {
      windows: new Map([['win_1', { sessionId: s1.id, uiScale: 1 }]]),
      windowIdShowingSession: () => 'win_1',
      broadcast: vi.fn(),
      broadcastAll: vi.fn(),
    } as never)

    const notify = vi.fn()
    bindBookmarkTree(ctx, notify)
    bindBookmarkRecords(ctx, notify)
    bindPageNavWait(ctx)

    // 1. bookmark_manage 5 个动作完整闭环
    const folder = await registry.invoke(
      'bookmark_manage',
      { action: 'createFolder', scope: 'session', sessionId: s1.id, root: 'toolbar', title: '工作' },
      { clientId: 'human', windowId: 'win_1' },
    )
    expect(folder.ok).toBe(true)
    const folderId = folder.ok ? (folder.data as { node: { bookmarkId: string } }).node.bookmarkId : ''

    const added = await registry.invoke(
      'bookmark_manage',
      {
        action: 'add',
        scope: 'session',
        sessionId: s1.id,
        parentId: folderId,
        root: 'toolbar',
        title: '文档',
        url: 'https://docs.example.com',
      },
      { clientId: 'human', windowId: 'win_1' },
    )
    expect(added.ok).toBe(true)
    const bookmarkId = added.ok ? (added.data as { bookmark: { bookmarkId: string } }).bookmark.bookmarkId : ''

    // 诱饵 bookmarkId 混入 action=add 必须被拒绝
    const decoyAdd = await registry.invoke(
      'bookmark_manage',
      {
        action: 'add',
        bookmarkId,
        scope: 'session',
        sessionId: s1.id,
        title: '诱饵',
        url: 'https://evil.example.com',
      },
      { clientId: 'human', windowId: 'win_1' },
    )
    expect(decoyAdd.ok).toBe(false)
    if (!decoyAdd.ok) expect(decoyAdd.error.code).toBe('INVALID_INPUT')

    // update + 诱饵 targetScope 拒绝
    const decoyUpdate = await registry.invoke(
      'bookmark_manage',
      { action: 'update', bookmarkId, title: '改名', targetScope: 'global' },
      { clientId: 'human', windowId: 'win_1' },
    )
    expect(decoyUpdate.ok).toBe(false)
    if (!decoyUpdate.ok) expect(decoyUpdate.error.code).toBe('INVALID_INPUT')

    const updated = await registry.invoke(
      'bookmark_manage',
      { action: 'update', bookmarkId, title: '新文档标题' },
      { clientId: 'human', windowId: 'win_1' },
    )
    expect(updated.ok).toBe(true)
    if (updated.ok) expect((updated.data as { node: { title: string } }).node.title).toBe('新文档标题')

    const moved = await registry.invoke(
      'bookmark_manage',
      { action: 'move', bookmarkId, parentId: '', root: 'other', position: 0 },
      { clientId: 'human', windowId: 'win_1' },
    )
    expect(moved.ok).toBe(true)
    if (moved.ok) expect((moved.data as { node: { root: string } }).node.root).toBe('other')

    const removed = await registry.invoke(
      'bookmark_manage',
      { action: 'remove', bookmarkId },
      { clientId: 'human', windowId: 'win_1' },
    )
    expect(removed.ok).toBe(true)
    expect(store.getBookmarkNode(bookmarkId)).toBeNull()

    // 2. page_navigate(action=back/reload) 携带诱饵 url 必须拒绝
    for (const action of ['back', 'forward', 'reload'] as const) {
      const bad = await registry.invoke(
        'page_navigate',
        { tabId: 'tab_1', action, url: 'https://allowed.example.com' },
        { clientId: 'human', windowId: 'win_1' },
      )
      expect(bad.ok).toBe(false)
      if (!bad.ok) expect(bad.error.code).toBe('INVALID_INPUT')
    }

    // 3. SkillCatalog 中 ginko/human-handoff 不包含已隐藏的 session_status，且包含 confirmation_execute
    const catalog = new SkillCatalog()
    const handoff = catalog.getSkill('ginko/human-handoff')
    expect(handoff?.tools).not.toContain('session_status')
    expect(handoff?.tools).toContain('confirmation_execute')
    expect(handoff?.tools).toContain('ginko_overview')
  })

  it('Streamable HTTP 读请求体前占位防慢速大包并发绕过、无状态请求保守按 legacy 返回、SSE 背压超 64KiB 即关流', async () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_700_000_000_000)
    const audit = new AuditLog({ dir: join(makeTempDir('l3-http-hardening-'), 'audit'), clock })
    const pairing = new PairingService({ store, clock })
    const grants = new GrantService({ store, clock })
    const confirmations = new ConfirmationService({ store, clock, grants, audit })
    const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)
    registry.bind('session_list', () => ({ sessions: [] }))
    const gate = new ControlGate({
      registry,
      grants,
      confirmations,
      audit,
      clock,
      store,
      lookups: {
        resolveWindowActiveTarget: () => ({ sessionId: null, tabId: null }),
        lookupTab: () => null,
        lookupBookmark: () => null,
        lookupDownload: () => null,
        lookupSession: () => false,
        windowIdForSession: () => null,
      },
    })
    const server = new McpServer({
      socketPath: '',
      http: { enabled: true, preferredPort: 0 },
      registry,
      pairing,
      grants,
      gate,
      version: '0.6.0',
    })
    await server.start()
    cleanups.push(() => server.stop())
    const port = server.httpPort!
    const created = pairing.create({ displayName: 'Slow Client', harnessKind: 'generic' })
    const auth = { Authorization: `Bearer ${created.token}` }

    // 1. 无状态 HTTP（无 Mcp-Session-Id、未协商 server/discover）不得泄漏 modern 扩展字段
    const stateless = await sendJsonPost(port, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, auth)
    expect(stateless.statusCode).toBe(200)
    const statelessResult = (JSON.parse(stateless.body) as { result: Record<string, unknown> }).result
    expect(statelessResult['resultType']).toBeUndefined()
    expect(statelessResult['ttlMs']).toBeUndefined()
    expect(statelessResult['cacheScope']).toBeUndefined()

    // 2. 8 个慢速上传 POST（只发头与首字节，未 end）即刻占满无状态并发槽，第 9 个立刻 429
    const slowReqs: ReturnType<typeof httpRequest>[] = []
    for (let i = 0; i < 8; i += 1) {
      const req = httpRequest({
        host: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Transfer-Encoding': 'chunked',
          ...auth,
        },
      })
      req.on('error', () => {})
      req.write('{')
      slowReqs.push(req)
    }
    cleanups.push(() => {
      for (const r of slowReqs) r.destroy()
    })
    // 等待 8 个慢速请求进入服务器并被 pre-body 占位
    await new Promise((resolve) => setTimeout(resolve, 60))

    const ninth = await sendJsonPost(port, { jsonrpc: '2.0', id: 2, method: 'ping', params: {} }, auth)
    expect(ninth.statusCode).toBe(429)

    // 吊销客户端会立即中止慢速请求体并释放并发槽
    pairing.revoke(created.pairing.clientId)
    server.disconnectClient(created.pairing.clientId)
    for (const r of slowReqs) r.destroy()

    // 3. SSE 背压保护：writableLength 超过 64 KiB 时 notifyAll 立即关停并移除滞后流
    const transport = new McpHttpTransport({
      preferredPort: 0,
      maxBodyBytes: 1024 * 1024,
      pairing,
      dispatchRpc: async () => null,
      hasTasksForConnection: () => false,
    })
    const destroySpy = vi.fn()
    const fakeRes = {
      writableEnded: false,
      destroyed: false,
      writableLength: 70 * 1024,
      write: vi.fn(() => false),
      end: vi.fn(),
      destroy: destroySpy,
    } as unknown as ServerResponse
    const fakeTimer = setInterval(() => {}, 60_000)
    fakeTimer.unref?.()
    ;(
      transport as unknown as {
        sseStreams: Set<{
          sessionId: string
          clientId: string
          res: ServerResponse
          heartbeat: ReturnType<typeof setInterval>
        }>
      }
    ).sseStreams.add({
      sessionId: 'mcp_lag',
      clientId: 'cli_lag',
      res: fakeRes,
      heartbeat: fakeTimer,
    })
    expect(transport.sseStreamCount).toBe(1)
    transport.notifyAll({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
    expect(transport.sseStreamCount).toBe(0)
    expect(destroySpy).toHaveBeenCalledTimes(1)
  })

  it('ginko mcp setup 与 router-skill 拒绝祖先目录符号链接、非法端口 URL，原子写不留临时文件', async () => {
    const fakeToken = 'ginko_pat_atomic_test_token_987654'

    // 1. 祖先目录符号链接攻击（.gemini -> outside）对 antigravity setup 与 router-skill 均被拒绝
    const symHome = makeTempDir('l3-ancestor-sym-')
    const outsideDir = makeTempDir('l3-outside-target-')
    symlinkSync(outsideDir, join(symHome, '.gemini'))
    const setupErr: string[] = []
    const setupCode = await runGinkoCli(
      ['mcp', 'setup', 'antigravity', '--url', 'http://127.0.0.1:47821/mcp', '--yes', '--skip-skill'],
      {
        homeDir: symHome,
        env: { GINKO_PAIRING_TOKEN: fakeToken },
        stdout: () => {},
        stderr: (line) => setupErr.push(line),
      },
    )
    expect(setupCode).toBe(1)
    expect(readdirSync(outsideDir)).toEqual([])

    const skillRes = syncRouterSkillTargets(['antigravity'], { homeDir: symHome, force: true })
    expect(skillRes.results[0]?.outcome).toBe('error')
    expect(readdirSync(outsideDir)).toEqual([])

    // 2. 非法端口 / 查询参数 URL 必须拒绝
    const urlHome = makeTempDir('l3-bad-url-')
    for (const badUrl of [
      'http://127.0.0.1:0/mcp',
      'http://127.0.0.1:99999/mcp',
      'http://127.0.0.1:47821/mcp?x=1',
      'http://user:pass@127.0.0.1:47821/mcp',
    ]) {
      const code = await runGinkoCli(['mcp', 'setup', 'codex', '--url', badUrl, '--yes', '--skip-skill'], {
        homeDir: urlHome,
        env: { GINKO_PAIRING_TOKEN: fakeToken },
        stdout: () => {},
        stderr: () => {},
      })
      expect(code, badUrl).toBe(1)
    }

    // 3. 合法写入原子落盘后同目录无 .tmp-* 残留
    const okHome = makeTempDir('l3-atomic-ok-')
    const okCode = await runGinkoCli(['mcp', 'setup', 'codex', '--url', 'http://127.0.0.1:47821/mcp', '--yes'], {
      homeDir: okHome,
      env: { GINKO_PAIRING_TOKEN: fakeToken },
      stdout: () => {},
      stderr: () => {},
    })
    expect(okCode).toBe(0)
    expect(readdirSync(join(okHome, '.codex')).some((name) => name.includes('.tmp-'))).toBe(false)
    expect(readdirSync(join(okHome, '.codex', 'skills', 'ginko')).some((name) => name.includes('.tmp-'))).toBe(false)
  })

  it('生产打包态关闭 isSilentTestWindowMode；mount.ts 无静态 self-test 导入', () => {
    const prevSelfTest = process.env.GINKO_SELF_TEST
    try {
      process.env.GINKO_SELF_TEST = '1'
      electronMockState.isPackaged = false
      expect(isSilentTestWindowMode()).toBe(true)
      electronMockState.isPackaged = true
      expect(isSilentTestWindowMode()).toBe(false)
    } finally {
      if (prevSelfTest === undefined) delete process.env.GINKO_SELF_TEST
      else process.env.GINKO_SELF_TEST = prevSelfTest
    }
    const mountSource = readFileSync(join(process.cwd(), 'src', 'main', 'plugins', 'mount.ts'), 'utf8')
    expect(mountSource).not.toMatch(/import\s+.*from\s+['"]\.\/self-test['"]/)
    expect(mountSource).toContain('SELF_TEST_COMPILED_IN')
  })

  it('shell-ipc 边界加固：devtools_resize 仅 chrome 可调且防抖持久化；chrome/surfaces 拒缺 scaleEpoch 与非有限数值；session_showMenu 编辑身份载荷正确', async () => {
    vi.useFakeTimers()
    const ctx = new Context()
    const shellUi = new ShellUiRouterService(ctx)
    ctx.provideScoped('shellUi', shellUi, (scope) => shellUi.bindFor(scope))

    const persisted: unknown[] = []
    const runHumanCalls: Array<{ op: string; payload: unknown }> = []
    const winState = {
      sessionId: 'ses_1',
      viewMode: { kind: 'browse' as const },
      contentRect: { x: 240, y: 80, width: 1000, height: 700 },
      uiScale: 1,
      pendingUiScale: 1.25 as number | null,
      scaleEpoch: 2,
      viewportBridging: false,
      devTools: { openTabId: 'tab_1', dock: 'right' as const, sizePx: 420, openGen: 1 },
      record: { lifecycle: 'visible' as const, focus: ['page'] },
      host: {
        windowId: 'win_1',
        isClosed: false,
        window: { isVisible: () => true, getContentBounds: () => ({ x: 0, y: 0, width: 1280, height: 860 }) },
        noteLifecycle: vi.fn(),
        maybeReveal: vi.fn(),
        updateWindowControls: vi.fn(),
      },
    }
    const wm = {
      windows: new Map([['win_1', winState]]),
      uiScaleTimers: new Map<string, NodeJS.Timeout>(),
      surfaces: { list: () => [], reportMetricsQuiet: vi.fn(), moveQuiet: vi.fn() },
      applyPlan: vi.fn(),
      broadcast: vi.fn(),
      scheduleBroadcast: vi.fn(),
      broadcastOverlaySurfaces: vi.fn(),
      requireWindow: () => winState,
      mirroringTabId: () => null,
    }
    const sessions = {
      get: () => ({ id: 'ses_1', name: '主力', pinned: false }),
      listOrdered: () => [{ id: 'ses_1', name: '主力', pinned: false }],
    }
    ctx.provide('core', {
      clock: new ManualClock(1_700_000_000_000),
      store: { setSetting: (k: string, v: unknown) => persisted.push({ k, v }), getSetting: () => undefined },
      runHuman: (op: string, payload: unknown) => runHumanCalls.push({ op, payload }),
    } as never)
    ctx.provide('capabilities', { bind: vi.fn() } as never)
    ctx.provide('windowManager', wm as never)
    ctx.provide('sessionHost', { sessions, findTab: () => null, handleShieldInput: vi.fn() } as never)

    bindChrome(ctx)
    bindSurfaces(ctx)
    bindDevToolsCommands(ctx)
    bindSessionCommands(ctx)

    // 1. pendingUiScale 挂起期间省略 scaleEpoch 必须丢弃，不得误将旧 CSS 矩形乘新倍率
    const missingEpoch = await shellUi.dispatch(
      'layout_reportViewport',
      { rect: { x: 240, y: 80, width: 1000, height: 700 } },
      'win_1',
      'chrome',
    )
    expect(missingEpoch.ok).toBe(true)
    expect(winState.pendingUiScale).toBe(1.25)

    // 2. 非有限 rect / delta / intrinsicSize 必须报 INVALID_INPUT
    winState.pendingUiScale = null
    const nanRect = await shellUi.dispatch(
      'layout_reportViewport',
      { rect: { x: Number.NaN, y: 0, width: 100, height: 100 }, scaleEpoch: 2 },
      'win_1',
      'chrome',
    )
    expect(nanRect.ok).toBe(false)
    const nanDelta = await shellUi.dispatch(
      'ui_moveSurface',
      { surfaceId: 'surf_1', delta: { x: Number.POSITIVE_INFINITY, y: 0 } },
      'win_1',
      'overlay',
    )
    expect(nanDelta.ok).toBe(false)
    const negMetrics = await shellUi.dispatch(
      'ui_reportSurfaceMetrics',
      { surfaceId: 'surf_1', intrinsicSize: { width: -10, height: 100 } },
      'win_1',
      'overlay',
    )
    expect(negMetrics.ok).toBe(false)

    // 3. devtools_resize 拒绝 overlay，允许 chrome 且拖拽中防抖落盘、commit 立即落盘
    const overlayDenied = await shellUi.dispatch('devtools_resize', { sizePx: 500 }, 'win_1', 'overlay')
    expect(overlayDenied.ok).toBe(false)
    if (!overlayDenied.ok) expect(overlayDenied.error.code).toBe('GRANT_DENIED')

    const dragRes = await shellUi.dispatch('devtools_resize', { sizePx: 520 }, 'win_1', 'chrome')
    expect(dragRes.ok).toBe(true)
    expect(winState.devTools.sizePx).toBe(520)
    expect(persisted).toHaveLength(0)
    expect(wm.scheduleBroadcast).toHaveBeenCalledTimes(1)

    const commitRes = await shellUi.dispatch('devtools_resize', { sizePx: 560, commit: true }, 'win_1', 'chrome')
    expect(commitRes.ok).toBe(true)
    expect(persisted).toHaveLength(1)
    expect(wm.broadcast).toHaveBeenCalledWith('win_1')

    // 4. session_showMenu 点击「编辑身份…」必须以 `{ surface: ... }` 合法结构调用 ui_openSurface
    const menuRes = await shellUi.dispatch('session_showMenu', { sessionId: 'ses_1' }, 'win_1', 'chrome')
    expect(menuRes.ok).toBe(true)
    const editItem = electronMockState.lastMenuTemplate.find((item) => item.label === '编辑身份…')
    expect(editItem?.click).toBeTypeOf('function')
    editItem?.click?.()
    expect(runHumanCalls).toContainEqual({
      op: 'ui_openSurface',
      payload: {
        surface: { band: 'modal', content: { key: 'identity-editor', props: { mode: 'edit', sessionId: 'ses_1' } } },
      },
    })
  })
})
