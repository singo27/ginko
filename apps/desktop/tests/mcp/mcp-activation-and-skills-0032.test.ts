/**
 * 0032 P0 端到端单测：伴生凭据角色隔离、工具面净化、动态 instructions、
 * 恒放行 `ginko.overview` / `pkg.skill` 热更新，以及起始页未配对入口过滤伴生凭据。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context, type Plugin } from '@ginko/cordis'
import { createSessionRecord, MemoryBrowserStore, systemClock } from '@ginko/browser-core'
import type { InstalledPackageView, PackageSkillEntry, ShellSnapshot } from '@ginko/contracts'
import {
  AuditLog,
  CapabilityRegistry,
  ConfirmationService,
  ControlGate,
  GrantService,
  M1_CAPABILITY_SPECS,
  PairingService,
} from '@ginko/control-plane'
import { McpServer } from '../../src/adapters/mcp/mcp-server'
import { startStartPageServer } from '../../src/adapters/electron/start-page'
import { controlMcpPlugin } from '../../src/main/plugins/control-mcp'
import { listExposedGrantCapabilities, requestGrant } from '../../src/main/plugins/control-mcp/grants'
import { listPairings } from '../../src/main/plugins/control-mcp/pairing'
import { buildGinkoOverview, getPkgSkill, SkillCatalog } from '../../src/main/plugins/control-mcp/skills'
import { createPackageSkillsSyncer, loadPackageSkills } from '../../src/main/plugins/packages/skills-loader'

const HELLO_PACKAGE_DIR = resolve(__dirname, '../../../../examples/hello-plugin/hello@1.0.0')

function postRpc(
  port: number,
  token: string,
  body: Record<string, unknown>,
): Promise<{ statusCode: number; json: Record<string, unknown> }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const payload = JSON.stringify(body)
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        headers: {
          host: `127.0.0.1:${port}`,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          authorization: `Bearer ${token}`,
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          resolvePromise({
            statusCode: res.statusCode ?? 0,
            json: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
          })
        })
      },
    )
    req.on('error', rejectPromise)
    req.end(payload)
  })
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    await fn?.()
  }
})

describe('0032 P0: MCP activation, companion isolation & protocolized skills', () => {
  it('isolates companionOnly tools from external agents, strips description suffix, and serves dynamic skills', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ginko-0032-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    const store = new MemoryBrowserStore()
    const clock = systemClock
    store.insertSession(
      createSessionRecord(
        { name: '工作身份', platform: 'generic', storagePath: join(dir, 'Partitions/ses_work') },
        'ses_work',
        clock.now(),
      ),
    )

    const pairing = new PairingService({ store, clock })
    const grants = new GrantService({ store, clock })
    const confirmations = new ConfirmationService({ store, clock })
    const audit = new AuditLog({ dir: join(dir, 'audit'), clock })
    const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)
    const skillCatalog = new SkillCatalog()

    const fakeCtx = {
      core: { store, clock, pairing, grants, registry, confirmations, auditLog: audit },
      sessionHost: {
        sessions: new Map([['ses_work', {}]]),
        getWriteGateStatus: () => ({ status: 'unprotected' as const }),
        listSessions: () => [
          {
            id: 'ses_work',
            name: '工作身份',
            color: 'indigo',
            platform: 'generic',
            health: 'healthy',
            lastUsedAt: clock.now(),
          },
        ],
      },
      windowManager: { broadcastAll: () => undefined },
    } as unknown as Context

    registry.bind('ginko.overview', (_input, inv) => buildGinkoOverview(fakeCtx, inv.clientId, skillCatalog))
    registry.bind('pkg.skill', (input) => getPkgSkill(skillCatalog, input.skillId))
    registry.bind('grant.capabilities', (_input, inv) => listExposedGrantCapabilities(fakeCtx, inv.clientId))
    registry.bind('grant.request', (input, inv) => requestGrant(fakeCtx, inv.clientId, input))
    registry.bind('rpa.companion.reportState', () => ({ ok: true as const }))

    const gate = new ControlGate({
      registry,
      grants,
      confirmations,
      audit,
      clock,
      lookups: {
        resolveWindowActiveTarget: () => null,
        lookupTab: () => null,
        lookupBookmark: () => null,
        lookupDownload: () => null,
        lookupSession: (id) => id === 'ses_work',
      },
    })

    const server = new McpServer({
      socketPath: join(dir, 'mcp.sock'),
      http: { enabled: true, preferredPort: 0 },
      registry,
      pairing,
      grants,
      gate,
      version: '0.1.1-test',
      getInstructions: () => skillCatalog.buildDynamicInstructions(),
      listSkillDocuments: () => skillCatalog.listDocuments(),
      getSkillDocument: (skillId) => skillCatalog.getSkill(skillId),
      getOverviewContext: (clientId) => buildGinkoOverview(fakeCtx, clientId, skillCatalog),
    })
    await server.start()
    cleanups.push(() => server.stop())
    const port = server.httpPort!

    const external = pairing.create({ displayName: 'Claude Code', harnessKind: 'claude-code' })
    const companion = pairing.create({ displayName: 'Hello Companion', harnessKind: 'companion' })
    grants.createCompanionHeartbeatGrant(companion.pairing.clientId)

    // 1. listPairings 过滤 companion 内部凭据
    const listed = await listPairings(fakeCtx)
    expect(listed.pairings.map((p) => p.clientId)).toEqual([external.pairing.clientId])

    // 2. 外部 Agent tools/list 隐藏 5 个伴生工具、保留 ginko.overview/pkg.skill 且无冗余后缀
    const extToolsRes = await postRpc(port, external.token, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    const extTools = (extToolsRes.json['result'] as { tools: Array<{ name: string; description: string }> }).tools
    expect(extTools).toHaveLength(43)
    for (const hidden of [
      'rpa.companion.reportState',
      'rpa.companion.syncBindings',
      'platform.identityProbe',
      'platform.signedFetch',
      'platform.downloadFile',
    ]) {
      expect(extTools.some((t) => t.name === hidden)).toBe(false)
    }
    expect(extTools.some((t) => t.name === 'ginko.overview')).toBe(true)
    expect(extTools.some((t) => t.name === 'pkg.skill')).toBe(true)
    expect(extTools.every((t) => !t.description.includes('no sessions authorized'))).toBe(true)

    // 3. 伴生凭据仍可见全部 48 工具且可正常调用 rpa.companion.reportState；外部直调被 ControlGate 拒绝
    const compToolsRes = await postRpc(port, companion.token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    })
    const compTools = (compToolsRes.json['result'] as { tools: Array<{ name: string }> }).tools
    expect(compTools).toHaveLength(48)
    expect(compTools.some((t) => t.name === 'rpa.companion.reportState')).toBe(true)

    const reportPayload = {
      companionId: 'hello.companion',
      packageId: 'hello',
      version: '1.0.0',
      heartbeatAt: clock.now(),
      plans: [],
    }
    const extCallHidden = await postRpc(port, external.token, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'rpa.companion.reportState', arguments: reportPayload },
    })
    const extCallErr = JSON.parse(
      ((extCallHidden.json['result'] as { content: Array<{ text: string }> }).content[0] as { text: string }).text,
    ) as { error: { code: string } }
    expect(extCallErr.error.code).toBe('GRANT_DENIED')

    const compCallOk = await postRpc(port, companion.token, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'rpa.companion.reportState', arguments: reportPayload },
    })
    expect((compCallOk.json['result'] as { isError: boolean }).isError).toBe(false)

    // 4. 0 预授下 ginko.overview 与 pkg.skill 恒放行，并随 hello 插件技能热加载/卸载
    const helloSkills = await loadPackageSkills(HELLO_PACKAGE_DIR, 'hello')
    expect(helloSkills.map((s) => s.id)).toEqual(['hello/echo-check'])
    skillCatalog.syncPackageSkills([
      { id: 'hello', name: '示例工作台', version: '1.0.0', summary: '示例插件', skills: helloSkills },
    ])

    const initRes = await postRpc(port, external.token, {
      jsonrpc: '2.0',
      id: 5,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25' },
    })
    const initResult = initRes.json['result'] as {
      instructions: string
      capabilities: {
        tools?: { listChanged?: boolean }
        prompts?: { listChanged?: boolean }
        resources?: { listChanged?: boolean }
      }
    }
    expect(initResult.instructions).toContain('hello/echo-check')
    expect(initResult.instructions).toContain('ginko.overview')
    expect(initResult.capabilities.prompts).toEqual({ listChanged: true })
    expect(initResult.capabilities.resources).toEqual({ listChanged: true })

    // 4a. prompts/list 与 prompts/get（含可选 task 参数）
    const promptsListRes = await postRpc(port, external.token, {
      jsonrpc: '2.0',
      id: 51,
      method: 'prompts/list',
      params: {},
    })
    const prompts = (
      promptsListRes.json['result'] as { prompts: Array<{ name: string; title: string; description: string }> }
    ).prompts
    expect(prompts.map((p) => p.name)).toContain('ginko/multi-account-browse')
    expect(prompts.map((p) => p.name)).toContain('hello/echo-check')

    const promptGetRes = await postRpc(port, external.token, {
      jsonrpc: '2.0',
      id: 52,
      method: 'prompts/get',
      params: { name: 'hello/echo-check', arguments: { task: '核验示例回显' } },
    })
    const promptGetResult = promptGetRes.json['result'] as {
      description: string
      messages: Array<{ role: string; content: { type: string; text: string } }>
    }
    expect(promptGetResult.messages[0]?.role).toBe('user')
    expect(promptGetResult.messages[0]?.content.text).toContain('hello.ping')
    expect(promptGetResult.messages[0]?.content.text).toContain('核验示例回显')

    // 4b. resources/list 与 resources/read（ginko://context、ginko://skills、ginko://skills/hello/echo-check）
    const resListResp = await postRpc(port, external.token, {
      jsonrpc: '2.0',
      id: 53,
      method: 'resources/list',
      params: {},
    })
    const resources = (resListResp.json['result'] as { resources: Array<{ uri: string; mimeType: string }> }).resources
    expect(resources.map((r) => r.uri)).toContain('ginko://context')
    expect(resources.map((r) => r.uri)).toContain('ginko://skills')
    expect(resources.map((r) => r.uri)).toContain('ginko://skills/hello/echo-check')

    const ctxReadResp = await postRpc(port, external.token, {
      jsonrpc: '2.0',
      id: 54,
      method: 'resources/read',
      params: { uri: 'ginko://context' },
    })
    const ctxText = (ctxReadResp.json['result'] as { contents: Array<{ uri: string; mimeType: string; text: string }> })
      .contents[0]!
    expect(ctxText.mimeType).toBe('application/json')
    const ctxParsed = JSON.parse(ctxText.text) as {
      sessions: Array<{ id: string }>
      enabledPackages: Array<{ id: string }>
      skills: Array<{ id: string }>
    }
    expect(ctxParsed.sessions).toHaveLength(1)
    expect(ctxParsed.enabledPackages.map((p) => p.id)).toEqual(['hello'])
    expect(ctxParsed.skills.map((s) => s.id)).toContain('hello/echo-check')

    const skillsReadResp = await postRpc(port, external.token, {
      jsonrpc: '2.0',
      id: 55,
      method: 'resources/read',
      params: { uri: 'ginko://skills' },
    })
    const skillsText = (skillsReadResp.json['result'] as { contents: Array<{ mimeType: string; text: string }> })
      .contents[0]!
    expect(skillsText.mimeType).toBe('application/json')
    const skillsParsed = JSON.parse(skillsText.text) as { skills: Array<{ id: string }> }
    expect(skillsParsed.skills.map((s) => s.id)).toContain('hello/echo-check')
    expect(skillsParsed.skills.map((s) => s.id)).toContain('ginko/multi-account-browse')

    const skillDocReadResp = await postRpc(port, external.token, {
      jsonrpc: '2.0',
      id: 56,
      method: 'resources/read',
      params: { uri: 'ginko://skills/hello/echo-check' },
    })
    const skillDocText = (skillDocReadResp.json['result'] as { contents: Array<{ mimeType: string; text: string }> })
      .contents[0]!
    expect(skillDocText.mimeType).toBe('text/markdown')
    expect(skillDocText.text).toContain('id: hello/echo-check')
    expect(skillDocText.text).toContain('hello.ping')

    const overviewRes = await postRpc(port, external.token, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'ginko.overview', arguments: {} },
    })
    const overviewPayload = JSON.parse(
      ((overviewRes.json['result'] as { content: Array<{ text: string }> }).content[0] as { text: string }).text,
    ) as {
      ok: true
      data: {
        sessions: Array<{ id: string }>
        enabledPackages: Array<{ id: string }>
        skills: Array<{ id: string }>
      }
    }
    expect(overviewPayload.ok).toBe(true)
    const overviewData = overviewPayload.data
    expect(overviewData.sessions).toHaveLength(1)
    expect(overviewData.enabledPackages.map((p) => p.id)).toEqual(['hello'])
    expect(overviewData.skills.map((s) => s.id)).toContain('hello/echo-check')
    expect(overviewData.skills.map((s) => s.id)).toContain('ginko/multi-account-browse')

    const skillRes = await postRpc(port, external.token, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'pkg.skill', arguments: { skillId: 'hello/echo-check' } },
    })
    const skillPayload = JSON.parse(
      ((skillRes.json['result'] as { content: Array<{ text: string }> }).content[0] as { text: string }).text,
    ) as { ok: true; data: { skill: { id: string; body: string } } }
    expect(skillPayload.ok).toBe(true)
    expect(skillPayload.data.skill.id).toBe('hello/echo-check')
    expect(skillPayload.data.skill.body).toContain('hello.ping')

    // 停包卸载后自动消失（pkg.skill 返 NOT_FOUND，prompts/get 与 resources/read 返 -32602）
    skillCatalog.syncPackageSkills([])
    const missingSkillRes = await postRpc(port, external.token, {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'pkg.skill', arguments: { skillId: 'hello/echo-check' } },
    })
    const missingErr = JSON.parse(
      ((missingSkillRes.json['result'] as { content: Array<{ text: string }> }).content[0] as { text: string }).text,
    ) as { error: { code: string } }
    expect(missingErr.error.code).toBe('NOT_FOUND')

    const missingPromptRes = await postRpc(port, external.token, {
      jsonrpc: '2.0',
      id: 81,
      method: 'prompts/get',
      params: { name: 'hello/echo-check' },
    })
    expect((missingPromptRes.json['error'] as { code: number }).code).toBe(-32602)

    const missingResourceRes = await postRpc(port, external.token, {
      jsonrpc: '2.0',
      id: 82,
      method: 'resources/read',
      params: { uri: 'ginko://skills/hello/echo-check' },
    })
    expect((missingResourceRes.json['error'] as { code: number }).code).toBe(-32602)

    // 5. grant.capabilities / grant.request 伴生隔离与 scheduler 拦截
    const extGrantCapsRes = await postRpc(port, external.token, {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'grant.capabilities', arguments: {} },
    })
    const extGrantCaps = JSON.parse(
      ((extGrantCapsRes.json['result'] as { content: Array<{ text: string }> }).content[0] as { text: string }).text,
    ) as { ok: true; data: { capabilities: Array<{ id: string }> } }
    expect(extGrantCaps.ok).toBe(true)
    expect(extGrantCaps.data.capabilities).toHaveLength(43)
    for (const hidden of [
      'rpa.companion.reportState',
      'rpa.companion.syncBindings',
      'platform.identityProbe',
      'platform.signedFetch',
      'platform.downloadFile',
    ]) {
      expect(extGrantCaps.data.capabilities.some((c) => c.id === hidden)).toBe(false)
    }
    expect(listExposedGrantCapabilities(fakeCtx, companion.pairing.clientId).capabilities).toHaveLength(48)

    const extGrantReqRes = await postRpc(port, external.token, {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'grant.request',
        arguments: {
          capabilities: ['rpa.companion.reportState'],
          scope: { sessions: ['ses_work'], origins: ['https://example.com'] },
          reason: 'attempt companion capability',
        },
      },
    })
    const extGrantReqErr = JSON.parse(
      ((extGrantReqRes.json['result'] as { content: Array<{ text: string }> }).content[0] as { text: string }).text,
    ) as { ok: false; error: { code: string } }
    expect(extGrantReqErr.ok).toBe(false)
    expect(extGrantReqErr.error.code).toBe('INVALID_INPUT')
    expect(confirmations.listPending()).toHaveLength(0)

    await expect(
      requestGrant(fakeCtx, external.pairing.clientId, {
        capabilities: ['platform.identityProbe'],
        scope: { sessions: ['ses_work'], origins: ['https://example.com'] },
        reason: 'direct handler guard',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(confirmations.listPending()).toHaveLength(0)

    const schedulerCall = await gate.execute({
      caller: { kind: 'scheduler', planId: 'plan_daily' },
      capabilityId: 'rpa.companion.reportState',
      rawInput: reportPayload,
    })
    expect(schedulerCall.ok).toBe(false)
    if (!schedulerCall.ok) expect(schedulerCall.error.code).toBe('GRANT_DENIED')
  })

  it('ginko.overview reflects allSessions grants with excludeSessions accurately', () => {
    const store = new MemoryBrowserStore()
    const clock = systemClock
    const pairing = new PairingService({ store, clock })
    const grants = new GrantService({ store, clock })
    const catalog = new SkillCatalog()
    const external = pairing.create({ displayName: 'Codex', harnessKind: 'codex' })

    grants.createAdminPreset({
      clientId: external.pairing.clientId,
      scopeKind: 'all_sessions',
      depth: 'readonly',
      excludeSessions: ['ses_private'],
      ttl: '30d',
    })

    const fakeCtx = {
      core: { clock, grants },
      sessionHost: {
        listSessions: () => [
          { id: 'ses_work', name: '工作', health: 'healthy' },
          { id: 'ses_shop', name: '门店', health: 'healthy' },
          { id: 'ses_private', name: '隐私', health: 'healthy' },
        ],
      },
    } as unknown as Context

    const overview = buildGinkoOverview(fakeCtx, external.pairing.clientId, catalog)
    expect(overview.hasAllSessionsGrant).toBe(true)
    expect(overview.hasPluginReadGrant).toBe(true)
    expect(overview.authorizedSessionIds).toEqual(['ses_shop', 'ses_work'])
    expect(overview.excludedSessionIds).toEqual(['ses_private'])

    // 当另一条显式 Grant 覆盖了被排除身份时，excludedSessionIds 不再包含该身份
    grants.createAdminPreset({
      clientId: external.pairing.clientId,
      scopeKind: 'session',
      depth: 'readonly',
      sessionId: 'ses_private',
      ttl: 'today',
    })
    const overviewAfter = buildGinkoOverview(fakeCtx, external.pairing.clientId, catalog)
    expect(overviewAfter.authorizedSessionIds).toEqual(['ses_private', 'ses_shop', 'ses_work'])
    expect(overviewAfter.excludedSessionIds).toBeUndefined()
  })

  it('createPackageSkillsSyncer ignores stale out-of-order async results and warnings', async () => {
    const catalog = new SkillCatalog()
    const warnings: Array<{ msg: string; data: Record<string, unknown> }> = []
    let resolveSlow!: (entries: PackageSkillEntry[]) => void
    let slowWarn!: (msg: string, data: Record<string, unknown>) => void

    const installed: InstalledPackageView[] = [
      {
        id: 'pkg-a',
        name: 'Pkg A',
        activeVersion: '1.0.0',
        installedVersions: ['1.0.0'],
        description: 'A',
      },
    ]

    const fakeCtx = {
      core: {
        paths: { userDataDir: '/tmp/ginko-sync-order' },
        onWarning: (msg: string, data: Record<string, unknown>) => warnings.push({ msg, data }),
      },
      mcpServer: {
        syncPackageSkills: (entries: readonly PackageSkillEntry[]) => catalog.syncPackageSkills(entries),
      },
    } as unknown as Context

    const syncSkills = createPackageSkillsSyncer(
      fakeCtx,
      () => installed,
      () => false,
      undefined,
      (_root, _installed, startedIds, onWarning) => {
        if (startedIds.includes('pkg-a')) {
          slowWarn = onWarning!
          return new Promise<PackageSkillEntry[]>((resolvePromise) => {
            resolveSlow = resolvePromise
          })
        }
        return Promise.resolve([])
      },
    )

    // 先触发慢加载启包 pkg-a，再触发快完成停包空集
    syncSkills(['pkg-a'])
    syncSkills([])
    await Promise.resolve()
    await Promise.resolve()
    expect(catalog.listEnabledPackages()).toEqual([])

    // 迟到的旧代次加载结果与告警必须被丢弃，不得复活技能
    slowWarn('stale warning', { packageId: 'pkg-a' })
    resolveSlow([
      {
        id: 'pkg-a',
        name: 'Pkg A',
        version: '1.0.0',
        summary: 'A',
        skills: [
          {
            id: 'pkg-a/stale',
            name: 'Stale',
            source: 'package',
            packageId: 'pkg-a',
            whenToUse: 'stale',
            tools: ['pkg-a.run'],
            samplePrompts: ['run'],
            body: '# stale',
          },
        ],
      },
    ])
    await new Promise((r) => setTimeout(r, 10))
    expect(catalog.listEnabledPackages()).toEqual([])
    expect(catalog.getSkill('pkg-a/stale')).toBeNull()
    expect(warnings).toEqual([])
  })

  it('activeMcpClientIds projection filters out companion pairings from active connections and recent activity', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ginko-0032-active-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    const store = new MemoryBrowserStore()
    const clock = systemClock
    const pairing = new PairingService({ store, clock })
    const grants = new GrantService({ store, clock })
    const confirmations = new ConfirmationService({ store, clock })
    const audit = new AuditLog({ dir: join(dir, 'audit'), clock })
    const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)
    const gate = new ControlGate({
      registry,
      grants,
      confirmations,
      audit,
      clock,
      lookups: {
        resolveWindowActiveTarget: () => null,
        lookupTab: () => null,
        lookupBookmark: () => null,
        lookupDownload: () => null,
        lookupSession: () => false,
      },
    })

    const projections: Array<() => Partial<ShellSnapshot['app']>> = []
    const rootCtx = new Context()
    rootCtx.provide('core', {
      paths: { userDataDir: dir, mcpSocketPath: join(dir, 'mcp.sock'), mcpHttpPort: 0 },
      registry,
      pairing,
      grants,
      controlGate: gate,
      confirmations,
      auditLog: audit,
      clock,
      appVersion: '0.1.1-test',
      onAudit: () => undefined,
    } as never)
    rootCtx.provide('capabilities', { bind: () => () => undefined } as never)
    rootCtx.provide('sessionHost', {
      sessions: new Map(),
      listSessions: () => [],
      sessionRuntime: { allRuntimes: () => [] },
      getWriteGateStatus: () => ({ status: 'unprotected' as const }),
    } as never)
    let broadcastCount = 0
    rootCtx.provide('windowManager', {
      broadcastAll: () => {
        broadcastCount += 1
      },
      windowIdShowingSession: () => null,
    } as never)
    rootCtx.provide('writeGateSource', {} as never)
    rootCtx.provide('projection', {
      contributeApp: (fn: () => Partial<ShellSnapshot['app']>) => projections.push(fn),
    } as never)

    const fiber = rootCtx.plugin(controlMcpPlugin as Plugin)
    await fiber.await()
    cleanups.push(() => fiber.dispose())

    const ext = pairing.create({ displayName: 'Claude Code', harnessKind: 'claude-code' })
    const comp = pairing.create({ displayName: 'Hello Companion', harnessKind: 'companion' })
    const server = rootCtx.mcpServer as unknown as McpServer
    const port = server.httpPort!

    // 通过真实 HTTP MCP 握手触发 recentActivityAt 与活动会话（包含伴生与外部客户端）
    await postRpc(port, comp.token, { jsonrpc: '2.0', id: 1, method: 'ping', params: {} })
    await postRpc(port, ext.token, { jsonrpc: '2.0', id: 2, method: 'ping', params: {} })

    // 即使 activeClientIds() 也同时返回伴生和外部 clientId，投影也必须过滤掉伴生凭据
    const origActive = server.activeClientIds.bind(server)
    server.activeClientIds = () => [...new Set([...origActive(), comp.pairing.clientId, ext.pairing.clientId])]

    const appSlice = projections[0]!()
    expect(appSlice.activeMcpClientIds).toEqual([ext.pairing.clientId])
    expect(appSlice.skills?.map((s) => s.id)).toContain('ginko/multi-account-browse')

    // 热同步插件技能后：app 投影立即包含新技能且广播壳层刷新，重复同步相同内容不重复广播
    const beforeBroadcast = broadcastCount
    const helloSkills = await loadPackageSkills(HELLO_PACKAGE_DIR, 'hello')
    rootCtx.mcpServer.syncPackageSkills?.([
      { id: 'hello', name: '示例工作台', version: '1.0.0', summary: '示例插件', skills: helloSkills },
    ])
    expect(broadcastCount).toBeGreaterThan(beforeBroadcast)
    expect(projections[0]!().skills?.map((s) => s.id)).toContain('hello/echo-check')
    const afterFirstSync = broadcastCount
    rootCtx.mcpServer.syncPackageSkills?.([
      { id: 'hello', name: '示例工作台', version: '1.0.0', summary: '示例插件', skills: helloSkills },
    ])
    expect(broadcastCount).toBe(afterFirstSync)
  })

  it('shows ginko://pairing hint on start page when only companion pairings exist and hides after external pairing', async () => {
    const store = new MemoryBrowserStore()
    const clock = systemClock
    store.insertSession(
      createSessionRecord(
        { name: '默认身份', platform: 'generic', storagePath: '/tmp/ginko-0032/ses_default' },
        'ses_default',
        clock.now(),
      ),
    )

    const pairing = new PairingService({ store, clock })
    pairing.create({ displayName: 'Companion:hello', harnessKind: 'companion' })

    const startServer = await startStartPageServer({ store, clock, preferSourceAssets: true })
    cleanups.push(() => startServer.close())

    const resBefore = await fetch(startServer.urlForSession('ses_default'))
    const htmlBefore = await resBefore.text()
    expect(htmlBefore).toContain('ginko://pairing')

    pairing.create({ displayName: 'Codex', harnessKind: 'codex' })
    const resAfter = await fetch(startServer.urlForSession('ses_default'))
    const htmlAfter = await resAfter.text()
    expect(htmlAfter).not.toContain('ginko://pairing')
  })
})
