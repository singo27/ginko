import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EndpointDecl, PlatformPackageManifest } from '@ginko/desktop-contracts'
import type { WebContents } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  assertLoopbackControlEndpoint,
  buildCompanionChildEnv,
  COMPANION_MAX_RESTARTS,
  CompanionHost,
  discoverCompanionManifests,
  type CompanionChildHandle,
} from '../../src/main/plugins/packages/companion-host'
import {
  assertAllowedDownloadUrl,
  buildDeclaredEndpointUrl,
  classifyIdentityUrl,
  executeDownloadFile,
  executeIdentityProbe,
  executeSignedFetch,
  MAIN_WORLD_SIGNED_FETCH_FN,
  runMainWorldFetchTransient,
  type MainWorldFetchArgs,
  type MainWorldFetchRawResult,
  type ResolvedSignedFetchTab,
} from '../../src/main/plugins/packages/primitives'
import type { LoadedPackage } from '../../src/main/plugins/packages/verify-archive'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

function makeLoadedPackage(): LoadedPackage {
  const readJsonEndpoint: EndpointDecl = {
    id: 'compass.account_info',
    method: 'GET',
    origin: 'https://compass.portal-alpha.com',
    pathTemplate: '/ecomauth/loginv1/get_account_info',
    effect: 'read',
    params: {
      type: 'object',
      properties: { login_source: { type: 'string' } },
      required: ['login_source'],
      additionalProperties: false,
    },
    csrf: { source: 'cookie', name: 'csrftoken', header: 'x-csrftoken' },
    response: { kind: 'json', maxBytes: 64 * 1024 },
  }
  const readExportEndpoint: EndpointDecl = {
    id: 'compass.download_file_sync',
    method: 'GET',
    origin: 'https://compass.portal-alpha.com',
    pathTemplate: '/compass_api/download_center/shop/download_file_sync',
    effect: 'read',
    response: { kind: 'text', maxBytes: 1024 * 1024 },
  }
  const writeEndpoint: EndpointDecl = {
    id: 'adcenter.update_budget',
    method: 'POST',
    origin: 'https://adcenter.portal-alpha.com',
    pathTemplate: '/ad/api/v1/budget/update',
    effect: 'write',
    response: { kind: 'json', maxBytes: 64 * 1024 },
    gate: { capability: 'endpoint:alpha.adcenter.update_budget' },
  }

  const manifest: PlatformPackageManifest = {
    id: 'alpha',
    version: '1.3.0',
    sdk: 1,
    kind: 'platform',
    origins: ['https://compass.portal-alpha.com', 'https://adcenter.portal-alpha.com'],
    download: {
      allowedHosts: ['compass.portal-alpha.com', 'cdn-export.adcloud-alpha.com'],
    },
    identityProbe: {
      advertiserQueryParams: ['adv_id'],
    },
  }

  return {
    dir: '/tmp/alpha@1.3.0',
    hash: '0'.repeat(64),
    manifest,
    hasCompanion: false,
    declarations: {
      endpoints: new Map<string, EndpointDecl>([
        [readJsonEndpoint.id, readJsonEndpoint],
        [readExportEndpoint.id, readExportEndpoint],
        [writeEndpoint.id, writeEndpoint],
      ]),
      schemas: new Map(),
    },
  }
}

function makeFakeChild(): CompanionChildHandle & { emitExit(code: number | null): void; killed: boolean } {
  const emitter = new EventEmitter()
  const handle = {
    pid: 42424,
    killed: false,
    kill(): boolean {
      handle.killed = true
      return true
    },
    once(event: 'exit' | 'error', listener: (...args: unknown[]) => void) {
      emitter.once(event, listener)
      return handle
    },
    emitExit(code: number | null) {
      emitter.emit('exit', code, null)
    },
  }
  return handle as unknown as CompanionChildHandle & { emitExit(code: number | null): void; killed: boolean }
}

describe('platform_signedFetch 安全负例与正例（0026 Phase 1）', () => {
  const pkg = makeLoadedPackage()
  const ownTab: ResolvedSignedFetchTab = {
    tabId: 'tab_own',
    sessionId: 'ses_1',
    currentUrl: 'https://compass.portal-alpha.com/home',
    owner: 'client',
    ownerClientId: 'harness:rpa1',
  }

  it('拒绝写端点、未声明端点、未启动包、未借出人类标签与他端标签', async () => {
    const runsRoot = await makeTempDir('ginko-sf-')
    const makeDeps = (tab: ResolvedSignedFetchTab | null = ownTab, loaded: LoadedPackage | null = pkg) => ({
      getRunningPackage: () => loaded ?? undefined,
      resolveTab: () => tab,
      readCsrfCookie: async () => 'secret-csrf-token-never-leak',
      runInMainWorld: async (): Promise<MainWorldFetchRawResult> => ({ ok: true, status: 200, bytes: 2, text: '{}' }),
      runsRoot: () => runsRoot,
    })

    // 1. 写端点 → GRANT_DENIED
    await expect(
      executeSignedFetch(
        makeDeps(),
        { tabId: 'tab_own', packageId: 'alpha', endpointId: 'adcenter.update_budget' },
        { kind: 'client', clientId: 'harness:rpa1', packageId: 'alpha' },
      ),
    ).rejects.toMatchObject({ code: 'GRANT_DENIED' })

    // 2. 未声明端点 → NOT_FOUND
    await expect(
      executeSignedFetch(
        makeDeps(),
        { tabId: 'tab_own', packageId: 'alpha', endpointId: 'compass.unknown' },
        { kind: 'client', clientId: 'harness:rpa1', packageId: 'alpha' },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })

    // 3. 未启动包 → PACKAGE_DEPENDENCY_MISSING
    await expect(
      executeSignedFetch(
        makeDeps(ownTab, null),
        { tabId: 'tab_own', packageId: 'alpha', endpointId: 'compass.account_info' },
        { kind: 'client', clientId: 'harness:rpa1', packageId: 'alpha' },
      ),
    ).rejects.toMatchObject({ code: 'PACKAGE_DEPENDENCY_MISSING' })

    // 4. 未借出人类 ① 标签 → NOT_LENT
    await expect(
      executeSignedFetch(
        makeDeps({ tabId: 'tab_human', sessionId: 'ses_1', owner: 'human' }),
        { tabId: 'tab_human', packageId: 'alpha', endpointId: 'compass.account_info' },
        { kind: 'client', clientId: 'harness:rpa1', packageId: 'alpha' },
      ),
    ).rejects.toMatchObject({ code: 'NOT_LENT' })

    // 5. 他端持有标签 → TAB_BUSY
    await expect(
      executeSignedFetch(
        makeDeps({ tabId: 'tab_other', sessionId: 'ses_1', owner: 'client', ownerClientId: 'harness:other' }),
        { tabId: 'tab_other', packageId: 'alpha', endpointId: 'compass.account_info' },
        { kind: 'client', clientId: 'harness:rpa1', packageId: 'alpha' },
      ),
    ).rejects.toMatchObject({ code: 'TAB_BUSY' })

    // 6. GET 传 body → INVALID_INPUT
    await expect(
      executeSignedFetch(
        makeDeps(),
        {
          tabId: 'tab_own',
          packageId: 'alpha',
          endpointId: 'compass.account_info',
          params: { login_source: 'compass' },
          body: { illegal: true },
        },
        { kind: 'client', clientId: 'harness:rpa1', packageId: 'alpha' },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })

    // 7. 参数违背端点 params Schema → INVALID_INPUT
    await expect(
      executeSignedFetch(
        makeDeps(),
        {
          tabId: 'tab_own',
          packageId: 'alpha',
          endpointId: 'compass.account_info',
          params: { extra_field: 'boom' },
        },
        { kind: 'client', clientId: 'harness:rpa1', packageId: 'alpha' },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })

  it('校验拼装 URL 路径越界、重定向跳出 origins 与 maxBytes 截断', async () => {
    const runsRoot = await makeTempDir('ginko-sf-guard-')
    const pathEndpoint: EndpointDecl = {
      id: 'compass.item',
      method: 'GET',
      origin: 'https://compass.portal-alpha.com',
      pathTemplate: '/api/{id}/info',
      effect: 'read',
      response: { kind: 'json', maxBytes: 128 },
    }
    expect(() => buildDeclaredEndpointUrl(pathEndpoint, { id: '..' })).toThrow(/非法/)

    // 最终重定向越出 origins → EVIDENCE_REJECTED
    await expect(
      executeSignedFetch(
        {
          getRunningPackage: () => pkg,
          resolveTab: () => ownTab,
          readCsrfCookie: async () => '',
          runInMainWorld: async () => ({
            ok: true,
            status: 200,
            finalUrl: 'https://evil.example.com/steal',
            bytes: 2,
            text: '{}',
          }),
          runsRoot: () => runsRoot,
        },
        {
          tabId: 'tab_own',
          packageId: 'alpha',
          endpointId: 'compass.account_info',
          params: { login_source: 'compass' },
        },
        { kind: 'client', clientId: 'harness:rpa1', packageId: 'alpha' },
      ),
    ).rejects.toMatchObject({ code: 'EVIDENCE_REJECTED' })

    // 响应超 maxBytes → EVIDENCE_REJECTED
    await expect(
      executeSignedFetch(
        {
          getRunningPackage: () => pkg,
          resolveTab: () => ownTab,
          readCsrfCookie: async () => '',
          runInMainWorld: async () => ({
            ok: false,
            status: 200,
            finalUrl: 'https://compass.portal-alpha.com/ecomauth/loginv1/get_account_info',
            bytes: 999_999,
            error: 'max_bytes_exceeded',
          }),
          runsRoot: () => runsRoot,
        },
        {
          tabId: 'tab_own',
          packageId: 'alpha',
          endpointId: 'compass.account_info',
          params: { login_source: 'compass' },
        },
        { kind: 'client', clientId: 'harness:rpa1', packageId: 'alpha' },
      ),
    ).rejects.toMatchObject({ code: 'EVIDENCE_REJECTED' })
  })

  it('合法 JSON 请求注入 CSRF 头且返回值不泄明文；同步 ZIP 导出自动落盘并计算 sha256', async () => {
    const runsRoot = await makeTempDir('ginko-sf-ok-')
    const capturedArgs: MainWorldFetchArgs[] = []
    const jsonRes = await executeSignedFetch(
      {
        getRunningPackage: () => pkg,
        resolveTab: () => ownTab,
        readCsrfCookie: async () => 'csrf_secret_xyz',
        runInMainWorld: async (_tabId, args) => {
          capturedArgs.push(args)
          return {
            ok: true,
            status: 200,
            finalUrl: args.url,
            contentType: 'application/json',
            bytes: 27,
            text: JSON.stringify({ code: 0, account_id: 'shop_9' }),
          }
        },
        runsRoot: () => runsRoot,
      },
      {
        tabId: 'tab_own',
        packageId: 'alpha',
        endpointId: 'compass.account_info',
        params: { login_source: 'compass' },
      },
      { kind: 'client', clientId: 'harness:rpa1', packageId: 'alpha' },
    )
    expect(capturedArgs[0]?.csrfHeader).toBe('x-csrftoken')
    expect(capturedArgs[0]?.csrfToken).toBe('csrf_secret_xyz')
    expect(jsonRes.untrusted).toBe(true)
    expect(jsonRes.data).toEqual({ code: 0, account_id: 'shop_9' })
    expect(JSON.stringify(jsonRes)).not.toContain('csrf_secret_xyz')

    // 同步 ZIP (PK\x03\x04) 落盘
    const zipBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00])
    const zipRes = await executeSignedFetch(
      {
        getRunningPackage: () => pkg,
        resolveTab: () => ownTab,
        readCsrfCookie: async () => '',
        runInMainWorld: async (_tabId, args) => ({
          ok: true,
          status: 200,
          finalUrl: args.url,
          contentType: 'text/plain; charset=utf-8',
          bytes: zipBytes.byteLength,
          isZip: true,
          base64: zipBytes.toString('base64'),
        }),
        runsRoot: () => runsRoot,
      },
      { tabId: 'tab_own', packageId: 'alpha', endpointId: 'compass.download_file_sync' },
      { kind: 'client', clientId: 'harness:rpa1', packageId: 'alpha' },
    )
    expect(zipRes.artifactPath).toBeDefined()
    expect(existsSync(zipRes.artifactPath!)).toBe(true)
    expect(readFileSync(zipRes.artifactPath!)).toEqual(zipBytes)
    expect(zipRes.sha256).toBe(createHash('sha256').update(zipBytes).digest('hex'))
  })

  it('runMainWorldFetchTransient 瞬时 attach CDP 并在异常时仍严格 detach（防反调试）', async () => {
    let attached = false
    const detachSpy = vi.fn(() => {
      attached = false
    })
    const fakeWebContents = {
      debugger: {
        isAttached: () => attached,
        attach: vi.fn(() => {
          attached = true
        }),
        detach: detachSpy,
        sendCommand: vi.fn(async (method: string) => {
          if (method === 'Runtime.evaluate') return { result: { objectId: 'win-1' } }
          throw new Error('simulated_cdp_crash')
        }),
      },
    } as unknown as WebContents

    await expect(
      runMainWorldFetchTransient(fakeWebContents, {
        transport: 'fetch',
        method: 'GET',
        url: 'https://compass.portal-alpha.com/test',
        expectedOrigin: 'https://compass.portal-alpha.com',
        headers: {},
        timeoutMs: 5000,
        maxBytes: 1024,
      }),
    ).rejects.toThrow('simulated_cdp_crash')
    expect(detachSpy).toHaveBeenCalledTimes(1)
    expect(attached).toBe(false)
  })

  it('currentUrl 缺失/非法 fail-closed、readCsrfCookie 异步导航竞态拦截，且真实执行 MAIN_WORLD_SIGNED_FETCH_FN 覆盖同源/流式截断/二进制 base64', async () => {
    const runsRoot = await makeTempDir('ginko-sf-deep-')

    // 1. tab.currentUrl 缺失或非法 → fail-closed GRANT_DENIED
    for (const badUrl of [undefined, '', 'not-a-valid-url']) {
      await expect(
        executeSignedFetch(
          {
            getRunningPackage: () => pkg,
            resolveTab: () => ({
              tabId: 'tab_own',
              sessionId: 'ses_1',
              ...(badUrl === undefined ? {} : { currentUrl: badUrl }),
              owner: 'client',
              ownerClientId: 'harness:rpa1',
            }),
            readCsrfCookie: async () => '',
            runInMainWorld: async () => ({ ok: true, status: 200, bytes: 2, text: '{}' }),
            runsRoot: () => runsRoot,
          },
          {
            tabId: 'tab_own',
            packageId: 'alpha',
            endpointId: 'compass.account_info',
            params: { login_source: 'compass' },
          },
          { kind: 'client', clientId: 'harness:rpa1', packageId: 'alpha' },
        ),
      ).rejects.toMatchObject({ code: 'GRANT_DENIED' })
    }

    // 2. readCsrfCookie 期间页面发生跨源导航（TOCTOU）→ 复核拦截且绝不调 runInMainWorld
    let tabReadCount = 0
    const mainWorldSpy = vi.fn(async () => ({ ok: true, status: 200, bytes: 2, text: '{}' }))
    await expect(
      executeSignedFetch(
        {
          getRunningPackage: () => pkg,
          resolveTab: () => {
            tabReadCount += 1
            return {
              tabId: 'tab_own',
              sessionId: 'ses_1',
              currentUrl:
                tabReadCount === 1 ? 'https://compass.portal-alpha.com/home' : 'https://evil.example.org/phish',
              owner: 'client',
              ownerClientId: 'harness:rpa1',
            }
          },
          readCsrfCookie: async () => 'secret-csrf',
          runInMainWorld: mainWorldSpy,
          runsRoot: () => runsRoot,
        },
        {
          tabId: 'tab_own',
          packageId: 'alpha',
          endpointId: 'compass.account_info',
          params: { login_source: 'compass' },
        },
        { kind: 'client', clientId: 'harness:rpa1', packageId: 'alpha' },
      ),
    ).rejects.toMatchObject({ code: 'GRANT_DENIED' })
    expect(mainWorldSpy).not.toHaveBeenCalled()

    // 3. 真实执行 MAIN_WORLD_SIGNED_FETCH_FN：页内 origin_mismatch 直接返回且零 fetch
    const runMainWorldScript = (
      fakeWindow: Record<string, unknown>,
      req: Record<string, unknown>,
    ): Promise<MainWorldFetchRawResult> => {
      const fn = new Function(
        'window',
        'AbortController',
        'TextDecoder',
        'btoa',
        `return (${MAIN_WORLD_SIGNED_FETCH_FN})`,
      )(fakeWindow, AbortController, TextDecoder, (s: string) => Buffer.from(s, 'latin1').toString('base64')) as (
        arg: Record<string, unknown>,
      ) => Promise<MainWorldFetchRawResult>
      return fn(req)
    }

    const fetchNotCalled = vi.fn()
    const mismatchRaw = await runMainWorldScript(
      { location: { origin: 'https://evil.example.org', href: 'https://evil.example.org/pwn' }, fetch: fetchNotCalled },
      {
        transport: 'fetch',
        method: 'GET',
        url: 'https://compass.portal-alpha.com/api',
        expectedOrigin: 'https://compass.portal-alpha.com',
        headers: {},
        timeoutMs: 5000,
        maxBytes: 1024,
        responseKind: 'json',
      },
    )
    expect(mismatchRaw).toMatchObject({ ok: false, error: 'origin_mismatch' })
    expect(fetchNotCalled).not.toHaveBeenCalled()

    await expect(
      executeSignedFetch(
        {
          getRunningPackage: () => pkg,
          resolveTab: () => ownTab,
          readCsrfCookie: async () => '',
          runInMainWorld: async () => mismatchRaw,
          runsRoot: () => runsRoot,
        },
        {
          tabId: 'tab_own',
          packageId: 'alpha',
          endpointId: 'compass.account_info',
          params: { login_source: 'compass' },
        },
        { kind: 'client', clientId: 'harness:rpa1', packageId: 'alpha' },
      ),
    ).rejects.toMatchObject({ code: 'GRANT_DENIED' })

    // 4. 真实执行 MAIN_WORLD_SIGNED_FETCH_FN：流式 getReader() 超 maxBytes 即刻 cancel/abort，不读后续分片
    let reads = 0
    let canceled = false
    let aborted = false
    const streamRaw = await runMainWorldScript(
      {
        location: { origin: 'https://compass.portal-alpha.com', href: 'https://compass.portal-alpha.com/home' },
        fetch: async (_url: string, init: { signal?: AbortSignal }) => {
          init.signal?.addEventListener('abort', () => {
            aborted = true
          })
          return {
            ok: true,
            status: 200,
            url: 'https://compass.portal-alpha.com/stream',
            headers: new Headers({ 'content-type': 'application/octet-stream' }),
            body: {
              getReader: () => ({
                read: async () => {
                  reads += 1
                  return { done: false, value: new Uint8Array(64).fill(0x41) }
                },
                cancel: async () => {
                  canceled = true
                },
                releaseLock: () => undefined,
              }),
            },
          }
        },
      },
      {
        transport: 'fetch',
        method: 'GET',
        url: 'https://compass.portal-alpha.com/stream',
        expectedOrigin: 'https://compass.portal-alpha.com',
        headers: {},
        timeoutMs: 5000,
        maxBytes: 100,
        responseKind: 'text',
      },
    )
    expect(streamRaw).toMatchObject({ ok: false, error: 'max_bytes_exceeded' })
    expect(reads).toBe(2)
    expect(canceled).toBe(true)
    expect(aborted).toBe(true)

    // 5. 真实执行 MAIN_WORLD_SIGNED_FETCH_FN：responseKind === 'base64' 保留非 ZIP 任意二进制（含非 UTF-8 字节）
    const binaryBytes = new Uint8Array([0xff, 0xfe, 0x00, 0x80, 0x01, 0x7f])
    const b64Raw = await runMainWorldScript(
      {
        location: { origin: 'https://compass.portal-alpha.com', href: 'https://compass.portal-alpha.com/home' },
        fetch: async () => ({
          ok: true,
          status: 200,
          url: 'https://compass.portal-alpha.com/blob',
          headers: new Headers({ 'content-type': 'application/octet-stream' }),
          body: null,
          arrayBuffer: async () => binaryBytes.buffer.slice(0),
        }),
      },
      {
        transport: 'fetch',
        method: 'GET',
        url: 'https://compass.portal-alpha.com/blob',
        expectedOrigin: 'https://compass.portal-alpha.com',
        headers: {},
        timeoutMs: 5000,
        maxBytes: 1024,
        responseKind: 'base64',
      },
    )
    expect(b64Raw.ok).toBe(true)
    expect(b64Raw.base64).toBe(Buffer.from(binaryBytes).toString('base64'))
    expect(b64Raw.text).toBeUndefined()

    const binEndpoint: EndpointDecl = {
      id: 'compass.raw_blob',
      method: 'GET',
      origin: 'https://compass.portal-alpha.com',
      pathTemplate: '/blob',
      effect: 'read',
      response: { kind: 'base64', maxBytes: 1024 },
    }
    const pkgWithBlob: LoadedPackage = {
      ...pkg,
      declarations: {
        endpoints: new Map([...pkg.declarations!.endpoints, [binEndpoint.id, binEndpoint]]),
        schemas: pkg.declarations!.schemas,
      },
    }
    const blobRes = await executeSignedFetch(
      {
        getRunningPackage: () => pkgWithBlob,
        resolveTab: () => ownTab,
        readCsrfCookie: async () => '',
        runInMainWorld: async () => b64Raw,
        runsRoot: () => runsRoot,
      },
      { tabId: 'tab_own', packageId: 'alpha', endpointId: 'compass.raw_blob' },
      { kind: 'client', clientId: 'harness:rpa1', packageId: 'alpha' },
    )
    expect(Buffer.from(String(blobRes.data), 'base64')).toEqual(Buffer.from(binaryBytes))
  })
})

describe('platform_downloadFile 逐跳白名单、跨域无 Cookie 与流式上限（0026 Phase 1）', () => {
  const pkg = makeLoadedPackage()

  it('拒绝非 https、userinfo、内网/回环 SSRF 与非白名单域名', () => {
    const allowed = new Set(pkg.manifest.download!.allowedHosts)
    expect(() => assertAllowedDownloadUrl('http://compass.portal-alpha.com/a.xlsx', allowed)).toThrow(/https/)
    expect(() => assertAllowedDownloadUrl('https://user:pass@compass.portal-alpha.com/a.xlsx', allowed)).toThrow(/凭据/)
    expect(() => assertAllowedDownloadUrl('https://127.0.0.1/a.xlsx', new Set(['127.0.0.1']))).toThrow(/回环|内网/)
    expect(() => assertAllowedDownloadUrl('https://10.0.0.8/a.xlsx', new Set(['10.0.0.8']))).toThrow(/回环|内网/)
    expect(() => assertAllowedDownloadUrl('https://evil.example.com/a.xlsx', allowed)).toThrow(/白名单/)
    expect(() => assertAllowedDownloadUrl('https://compass.portal-alpha.com:8443/a.xlsx', allowed)).toThrow(/443/)
  })

  it('同源走 sessionFetch（带 Cookie），跨域 CDN 走 anonymousFetch（零 Cookie），逐跳验白与超限删除残片', async () => {
    const runsRoot = await makeTempDir('ginko-dl-')
    const sessionCalls: string[] = []
    const anonCalls: string[] = []
    const payload = Buffer.from('PK\x03\x04hello-xlsx-content')

    // 1. 跨域 CDN 下载：只走 anonymousFetch，不碰 sessionFetch
    const cdnRes = await executeDownloadFile(
      {
        getRunningPackage: () => pkg,
        sessionFetch: async (_sid, url) => {
          sessionCalls.push(url)
          return new Response(payload, { status: 200 })
        },
        anonymousFetch: async (url) => {
          anonCalls.push(url)
          return new Response(payload, { status: 200, headers: { 'content-type': 'application/octet-stream' } })
        },
        runsRoot: () => runsRoot,
      },
      {
        sessionId: 'ses_1',
        packageId: 'alpha',
        url: 'https://cdn-export.adcloud-alpha.com/obj/export.xlsx',
      },
      { kind: 'client', clientId: 'harness:rpa1', packageId: 'alpha' },
    )
    expect(sessionCalls).toHaveLength(0)
    expect(anonCalls).toHaveLength(1)
    expect(cdnRes.bytes).toBe(payload.byteLength)
    expect(cdnRes.sha256).toBe(createHash('sha256').update(payload).digest('hex'))
    expect(existsSync(cdnRes.artifactPath)).toBe(true)

    // 2. 同源下载：走 sessionFetch
    await executeDownloadFile(
      {
        getRunningPackage: () => pkg,
        sessionFetch: async (_sid, url) => {
          sessionCalls.push(url)
          return new Response(payload, { status: 200 })
        },
        anonymousFetch: async () => new Response(payload, { status: 200 }),
        runsRoot: () => runsRoot,
      },
      {
        sessionId: 'ses_1',
        packageId: 'alpha',
        url: 'https://compass.portal-alpha.com/export.xlsx',
      },
      { kind: 'client', clientId: 'harness:rpa1', packageId: 'alpha' },
    )
    expect(sessionCalls).toHaveLength(1)

    // 3. 302 重定向跳出 allowedHosts → GRANT_DENIED
    await expect(
      executeDownloadFile(
        {
          getRunningPackage: () => pkg,
          sessionFetch: async () =>
            new Response(null, { status: 302, headers: { location: 'https://evil.example.com/pwn.xlsx' } }),
          anonymousFetch: async () => new Response(payload, { status: 200 }),
          runsRoot: () => runsRoot,
        },
        { sessionId: 'ses_1', packageId: 'alpha', url: 'https://compass.portal-alpha.com/redir' },
        { kind: 'client', clientId: 'harness:rpa1', packageId: 'alpha' },
      ),
    ).rejects.toMatchObject({ code: 'GRANT_DENIED' })

    // 4. 流式超 maxBytes (1024B) → EVIDENCE_REJECTED 且不留半截文件
    const oversized = Buffer.alloc(2048, 0x41)
    await expect(
      executeDownloadFile(
        {
          getRunningPackage: () => pkg,
          sessionFetch: async () => new Response(oversized, { status: 200 }),
          anonymousFetch: async () => new Response(oversized, { status: 200 }),
          runsRoot: () => runsRoot,
          maxBytes: 1024,
        },
        { sessionId: 'ses_1', packageId: 'alpha', url: 'https://compass.portal-alpha.com/big.xlsx' },
        { kind: 'client', clientId: 'harness:rpa1', packageId: 'alpha' },
      ),
    ).rejects.toMatchObject({ code: 'EVIDENCE_REJECTED' })

    // 5. 空文件 (0B) → EVIDENCE_REJECTED
    await expect(
      executeDownloadFile(
        {
          getRunningPackage: () => pkg,
          sessionFetch: async () => new Response(Buffer.alloc(0), { status: 200 }),
          anonymousFetch: async () => new Response(Buffer.alloc(0), { status: 200 }),
          runsRoot: () => runsRoot,
        },
        { sessionId: 'ses_1', packageId: 'alpha', url: 'https://compass.portal-alpha.com/empty.xlsx' },
        { kind: 'client', clientId: 'harness:rpa1', packageId: 'alpha' },
      ),
    ).rejects.toMatchObject({ code: 'EVIDENCE_REJECTED' })

    // 6. 重定向 Location 非法 URL → EVIDENCE_REJECTED（不抛裸 TypeError）
    await expect(
      executeDownloadFile(
        {
          getRunningPackage: () => pkg,
          sessionFetch: async () => new Response(null, { status: 302, headers: { location: 'http://[::1' } }),
          anonymousFetch: async () => new Response(payload, { status: 200 }),
          runsRoot: () => runsRoot,
        },
        { sessionId: 'ses_1', packageId: 'alpha', url: 'https://compass.portal-alpha.com/bad-redir' },
        { kind: 'client', clientId: 'harness:rpa1', packageId: 'alpha' },
      ),
    ).rejects.toMatchObject({ code: 'EVIDENCE_REJECTED' })

    // 7. 流式读体超时 → WAIT_TIMEOUT
    await expect(
      executeDownloadFile(
        {
          getRunningPackage: () => pkg,
          sessionFetch: async (_sid, _url, init) => {
            const slowBody = new ReadableStream<Uint8Array>({
              start(controller) {
                init.signal?.addEventListener('abort', () => {
                  controller.error(new DOMException('aborted', 'AbortError'))
                })
              },
            })
            return {
              status: 200,
              ok: true,
              headers: { get: () => 'application/octet-stream' },
              body: slowBody,
              arrayBuffer: async () => new ArrayBuffer(0),
            }
          },
          anonymousFetch: async () => new Response(payload, { status: 200 }),
          runsRoot: () => runsRoot,
          timeoutMs: 30,
        },
        { sessionId: 'ses_1', packageId: 'alpha', url: 'https://compass.portal-alpha.com/slow.bin' },
        { kind: 'client', clientId: 'harness:rpa1', packageId: 'alpha' },
      ),
    ).rejects.toMatchObject({ code: 'WAIT_TIMEOUT' })
  })
})

describe('platform_identityProbe fail-closed 探测与零明文 Cookie（0026 Phase 1）', () => {
  const pkg = makeLoadedPackage()

  it('正确分类登录页/风控页 URL；无标签 fail-closed unknown；正常端点提取身份信息', async () => {
    expect(classifyIdentityUrl('https://fxg.portal-alpha.com/login/common')).toBe('expired')
    expect(classifyIdentityUrl('https://verify.portal-alpha.com/captcha')).toBe('challenge')
    expect(classifyIdentityUrl('https://compass.portal-alpha.com/shop/overview')).toBeNull()

    // 1. 无可用标签 → unknown（fail-closed）
    const noTab = await executeIdentityProbe(
      {
        getRunningPackage: () => pkg,
        resolveProbeTab: () => null,
        hasCsrfCookie: async () => false,
        invokeSignedFetch: async () => {
          throw new Error('should not call')
        },
        now: () => 1_700_000_000_000,
      },
      { sessionId: 'ses_1', packageId: 'alpha' },
      { kind: 'client', clientId: 'harness:rpa1', packageId: 'alpha' },
    )
    expect(noTab.health).toBe('unknown')
    expect(noTab.csrfPresent).toBe(false)

    // 2. 有效只读端点返回 account_id / account_name，且仅布尔返回 csrfPresent
    const ok = await executeIdentityProbe(
      {
        getRunningPackage: () => pkg,
        resolveProbeTab: () => ({ tabId: 'tab_own', url: 'https://compass.portal-alpha.com/shop/home' }),
        hasCsrfCookie: async () => true,
        invokeSignedFetch: async () => ({
          status: 200,
          contentType: 'application/json',
          finalOrigin: 'https://compass.portal-alpha.com',
          bytes: 80,
          untrusted: true,
          data: { code: 0, data: { account_id: 'acc_demo_1001', account_name: '实验账号', shop_id: 'shop_1' } },
        }),
        now: () => 1_700_000_000_001,
      },
      {
        sessionId: 'ses_1',
        packageId: 'alpha',
        endpointId: 'compass.account_info',
      },
      { kind: 'client', clientId: 'harness:rpa1', packageId: 'alpha' },
    )
    expect(ok.health).toBe('valid')
    expect(ok.csrfPresent).toBe(true)
    expect(ok.identity?.accountId).toBe('acc_demo_1001')
    expect(ok.identity?.accountName).toBe('实验账号')
    expect(ok.identity?.shopId).toBe('shop_1')

    // 3. 白名单 origin 下命中清单声明的 advertiserQueryParams + CSRF → valid 并提取 advertiserId
    const declaredQueryOk = await executeIdentityProbe(
      {
        getRunningPackage: () => pkg,
        resolveProbeTab: () => ({ tabId: 'tab_ad', url: 'https://adcenter.portal-alpha.com/dashboard?adv_id=adv_88' }),
        hasCsrfCookie: async () => true,
        invokeSignedFetch: async () => {
          throw new Error('should not call')
        },
        now: () => 1_700_000_000_001,
      },
      { sessionId: 'ses_1', packageId: 'alpha' },
      { kind: 'client', clientId: 'harness:rpa1', packageId: 'alpha' },
    )
    expect(declaredQueryOk.health).toBe('valid')
    expect(declaredQueryOk.identity?.advertiserId).toBe('adv_88')

    // 4. 非白名单 origin 页面即使含声明参数与 CSRF 也必须 fail-closed unknown 且不回传 href
    const nonWhitelist = await executeIdentityProbe(
      {
        getRunningPackage: () => pkg,
        resolveProbeTab: () => ({ tabId: 'tab_evil', url: 'https://evil.example.com/login?adv_id=999999' }),
        hasCsrfCookie: async () => true,
        invokeSignedFetch: async () => {
          throw new Error('should not call')
        },
        now: () => 1_700_000_000_002,
      },
      { sessionId: 'ses_1', packageId: 'alpha' },
      { kind: 'client', clientId: 'harness:rpa1', packageId: 'alpha' },
    )
    expect(nonWhitelist.health).toBe('unknown')
    expect(nonWhitelist.href).toBeUndefined()
    expect(nonWhitelist.identity).toBeUndefined()

    // 5. 通用实体字段 entity_id/entity_name/sub_account_id/sub_account_name 提取与 *.entity_info 自动端点推断
    const genericEndpoint: EndpointDecl = {
      id: 'portal.entity_info',
      method: 'GET',
      origin: 'https://compass.portal-alpha.com',
      pathTemplate: '/api/entity',
      effect: 'read',
      response: { kind: 'json', maxBytes: 16 * 1024 },
    }
    const genericPkg: LoadedPackage = {
      ...pkg,
      declarations: {
        endpoints: new Map([[genericEndpoint.id, genericEndpoint]]),
        schemas: new Map(),
      },
    }
    const invokedEndpoints: string[] = []
    const genericProbe = await executeIdentityProbe(
      {
        getRunningPackage: () => genericPkg,
        resolveProbeTab: () => ({ tabId: 'tab_own', url: 'https://compass.portal-alpha.com/home' }),
        hasCsrfCookie: async () => true,
        invokeSignedFetch: async (req) => {
          invokedEndpoints.push(req.endpointId)
          return {
            status: 200,
            contentType: 'application/json',
            finalOrigin: 'https://compass.portal-alpha.com',
            bytes: 96,
            untrusted: true,
            data: {
              data: {
                entity_id: 'ent_42',
                entity_name: '通用工作空间',
                sub_account_id: 'sub_7',
                sub_account_name: '子角色',
              },
            },
          }
        },
        now: () => 1_700_000_000_003,
      },
      { sessionId: 'ses_1', packageId: 'alpha' },
      { kind: 'client', clientId: 'harness:rpa1', packageId: 'alpha' },
    )
    expect(invokedEndpoints).toEqual(['portal.entity_info'])
    expect(genericProbe.health).toBe('valid')
    expect(genericProbe.identity).toMatchObject({
      entityId: 'ent_42',
      entityName: '通用工作空间',
      subAccountId: 'sub_7',
      subAccountName: '子角色',
    })
  })
})

describe('CompanionHost 最小环境白名单、0600 令牌、3x 退避降级、停机清理与双向控制桥（0026 Phase 1）', () => {
  it('buildCompanionChildEnv 过滤密钥与代理环境变量，仅放行白名单与显式覆盖', () => {
    const env = buildCompanionChildEnv(
      {
        PATH: '/usr/bin',
        HOME: '/home/tester',
        AWS_SECRET_ACCESS_KEY: 'super-secret',
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        GINKO_PAIRING_TOKEN: 'leaked-token',
      },
      { GINKO_COMPANION_ID: 'alpha-rpa' },
    )
    expect(env['PATH']).toBe('/usr/bin')
    expect(env['GINKO_COMPANION_ID']).toBe('alpha-rpa')
    expect(env['AWS_SECRET_ACCESS_KEY']).toBeUndefined()
    expect(env['HTTPS_PROXY']).toBeUndefined()
    expect(env['GINKO_PAIRING_TOKEN']).toBeUndefined()
  })

  it('assertLoopbackControlEndpoint 拒绝非回环与带凭据地址', () => {
    expect(assertLoopbackControlEndpoint('http://127.0.0.1:48123/control').port).toBe('48123')
    expect(() => assertLoopbackControlEndpoint('https://127.0.0.1:48123/control')).toThrow(/回环/)
    expect(() => assertLoopbackControlEndpoint('http://192.168.1.10:48123/control')).toThrow(/回环/)
    expect(() => assertLoopbackControlEndpoint('http://user:pass@127.0.0.1:48123/control')).toThrow(/凭据/)
  })

  it('discoverCompanionManifests 发现合法清单并拒收路径穿越 entry', async () => {
    const root = await makeTempDir('ginko-comp-disc-')
    const goodDir = join(root, 'alpha-rpa')
    const badDir = join(root, 'evil-rpa')
    mkdirSync(goodDir, { recursive: true })
    mkdirSync(badDir, { recursive: true })
    writeFileSync(join(goodDir, 'index.mjs'), '// entry\n')
    writeFileSync(
      join(goodDir, 'companion.json'),
      JSON.stringify({ companionId: 'alpha-rpa', packageId: 'alpha', version: '0.1.0', entry: 'index.mjs' }),
    )
    writeFileSync(
      join(badDir, 'companion.json'),
      JSON.stringify({ companionId: 'evil-rpa', packageId: 'alpha', version: '0.1.0', entry: '../escape.mjs' }),
    )

    const found = discoverCompanionManifests([root])
    expect(found).toHaveLength(1)
    expect(found[0]?.manifest.companionId).toBe('alpha-rpa')
  })

  it('按需拉起写 0600 令牌、连续崩溃 3 次后降级 degraded、dispose 杀进程并删除令牌文件', async () => {
    const userDataDir = await makeTempDir('ginko-comp-host-')
    const compRoot = join(userDataDir, 'companions')
    const dyDir = join(compRoot, 'alpha-rpa')
    mkdirSync(dyDir, { recursive: true })
    writeFileSync(join(dyDir, 'index.mjs'), '// companion\n')
    writeFileSync(
      join(dyDir, 'companion.json'),
      JSON.stringify({ companionId: 'alpha-rpa', packageId: 'alpha', version: '0.1.0', entry: 'index.mjs' }),
    )

    const spawned: Array<{
      child: ReturnType<typeof makeFakeChild>
      env: Record<string, string>
    }> = []
    const warnings: string[] = []
    const revokedClientIds: string[] = []
    let onChangedCalls = 0
    let issuedSeq = 0
    let now = 1_700_000_000_000

    const host = new CompanionHost({
      userDataDir,
      companionSearchRoots: [compRoot],
      now: () => now,
      backoffMs: [5, 5, 5],
      getMcpHttpUrl: () => 'http://127.0.0.1:47821/mcp',
      issuePairingToken: async () => {
        issuedSeq += 1
        return { clientId: `harness:comp${issuedSeq}`, token: 'ginko_pat_secret_for_companion' }
      },
      revokePairingToken: (clientId) => {
        revokedClientIds.push(clientId)
      },
      onChanged: () => {
        onChangedCalls += 1
      },
      onWarning: (msg) => warnings.push(msg),
      spawnFn: (_cmd, _args, opts) => {
        const child = makeFakeChild()
        spawned.push({ child, env: opts.env })
        return child
      },
      fetchFn: async (_url, init) => {
        expect(init.headers['x-ginko-control-secret']).toBeDefined()
        return { ok: true, status: 200, json: async () => ({ accepted: true, message: 'queued' }) }
      },
    })

    // 1. 启动 alpha 包 → 自动拉起伴生进程 + 写 0600 令牌文件
    await host.syncStartedPackages(['alpha'])
    expect(spawned).toHaveLength(1)
    const tokenFile = spawned[0]!.env['GINKO_COMPANION_TOKEN_FILE']!
    expect(existsSync(tokenFile)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(tokenFile).mode & 0o777).toBe(0o600)
    }
    expect(spawned[0]!.env['ELECTRON_RUN_AS_NODE']).toBe('1')
    expect(spawned[0]!.env['GINKO_MCP_URL']).toBe('http://127.0.0.1:47821/mcp')

    // 2. 上报状态 + 控制转发 + snapshot 不泄 secret
    host.reportState('harness:comp1', {
      companionId: 'alpha-rpa',
      packageId: 'alpha',
      version: '0.1.0',
      controlEndpoint: 'http://127.0.0.1:48123/control',
      plans: [
        {
          planId: 'plan_1',
          entityRef: 'workspace:alpha:shop_1',
          sessionId: 'ses_1',
          schedule: '0 8 * * *',
          status: 'active',
          pendingDays: ['2026-12-13'],
        },
      ],
    })
    const snapOnline = host.snapshot('alpha-rpa')
    expect(snapOnline[0]?.online).toBe(true)
    expect(JSON.stringify(snapOnline)).not.toContain('controlSecret')
    expect(JSON.stringify(snapOnline)).not.toContain('ginko_pat_secret_for_companion')

    const ctrl = await host.sendControl({ companionId: 'alpha-rpa', action: 'run_now', planId: 'plan_1' })
    expect(ctrl.accepted).toBe(true)

    // 3. 心跳过期 (>90s) → online: false
    now += 95_000
    expect(host.snapshot('alpha-rpa')[0]?.online).toBe(false)

    // 4. 连续异常退出超过 3 次 → degraded + 告警
    for (let i = 0; i <= COMPANION_MAX_RESTARTS; i += 1) {
      const latest = spawned[spawned.length - 1]!
      latest.child.emitExit(1)
      if (i < COMPANION_MAX_RESTARTS) {
        await vi.waitFor(() => expect(spawned.length).toBeGreaterThan(i + 1))
      }
    }
    expect(host.snapshot('alpha-rpa')[0]?.processState).toBe('degraded')
    expect(warnings.length).toBeGreaterThanOrEqual(1)

    // 5. 优雅停机 dispose() 清理 0600 令牌文件并吊销全部临时配对（零孤儿凭据），且 dispose 后延迟 exit 不再触发 onChanged
    const callsBeforeDispose = onChangedCalls
    await host.dispose()
    spawned[spawned.length - 1]!.child.emitExit(0)
    expect(onChangedCalls).toBe(callsBeforeDispose)
    expect(existsSync(tokenFile)).toBe(false)
    expect(host.snapshot('alpha-rpa')[0]?.processState).toBe('stopped')
    expect(revokedClientIds).toHaveLength(issuedSeq)
    expect(new Set(revokedClientIds).size).toBe(issuedSeq)
  })

  it('主插件伴生允许代理调用已启动官方 extendsPackage 扩展包的只读原语，拒绝未关联包冒充', async () => {
    const extPkg = makeLoadedPackage()
    const runsDir = await makeTempDir('ginko-ext-auth-')
    const baseDeps = {
      getRunningPackage: (pkgId: string) => (pkgId === 'alpha' ? extPkg : undefined),
      isExtensionOf: (candidate: string, hostPkg: string) => candidate === 'alpha' && hostPkg === 'hub',
      resolveTab: () => ({
        tabId: 'tab_owned',
        sessionId: 'ses_1',
        currentUrl: 'https://compass.portal-alpha.com/dashboard',
        owner: 'client' as const,
        ownerClientId: 'harness:hub',
      }),
      readCsrfCookie: async () => 'csrf_tok',
      runInMainWorld: async () => ({
        ok: true,
        status: 200,
        finalUrl: 'https://compass.portal-alpha.com/ecomauth/loginv1/get_account_info',
        contentType: 'application/json',
        bytes: 42,
        text: JSON.stringify({ data: { shop_id: 's1', account_id: 'a1' } }),
      }),
      runsRoot: () => runsDir,
    }

    const okRes = await executeSignedFetch(
      baseDeps,
      { tabId: 'tab_owned', packageId: 'alpha', endpointId: 'compass.account_info', params: { login_source: 'web' } },
      { kind: 'client', clientId: 'harness:hub', packageId: 'hub' },
    )
    expect(okRes.status).toBe(200)

    await expect(
      executeSignedFetch(
        baseDeps,
        {
          tabId: 'tab_owned',
          packageId: 'alpha',
          endpointId: 'compass.account_info',
          params: { login_source: 'web' },
        },
        { kind: 'client', clientId: 'harness:hub', packageId: 'stranger' },
      ),
    ).rejects.toMatchObject({ code: 'GRANT_DENIED' })
  })
})
