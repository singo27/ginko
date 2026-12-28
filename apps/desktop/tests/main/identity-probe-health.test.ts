/**
 * Wave 2A 单测：`platform_identityProbe` 健康机回写（`SessionRegistry.applyProbeResult`）与会话身份锁串行。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ManualClock, MemoryBrowserStore } from '@ginko/browser-core'
import type { EndpointDecl, PlatformPackageManifest } from '@ginko/desktop-contracts'
import { createBedrockContext } from '../../src/main/bedrock/context'
import type { SessionPartitionHost } from '../../src/adapters/partition'
import {
  applyIdentityProbeWriteback,
  buildProbeIdentityFingerprint,
  executeIdentityProbe,
} from '../../src/main/plugins/packages/identity-probe'
import type { LoadedPackage } from '../../src/main/plugins/packages/loader'

vi.mock('electron', () => ({
  ipcMain: { on: () => {}, removeListener: () => {} },
  nativeTheme: { shouldUseDarkColors: false, themeSource: 'system', on: () => {}, off: () => {} },
  nativeImage: { createFromBitmap: () => ({}) },
}))

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function makeAlphaPackage(): LoadedPackage {
  const endpoint: EndpointDecl = {
    id: 'compass.account_info',
    method: 'GET',
    origin: 'https://compass.portal-alpha.com',
    pathTemplate: '/ecomauth/loginv1/get_account_info',
    effect: 'read',
    response: { kind: 'json', maxBytes: 64 * 1024 },
  }
  const manifest: PlatformPackageManifest = {
    id: 'alpha',
    version: '1.3.0',
    sdk: 1,
    kind: 'platform',
    origins: ['https://compass.portal-alpha.com', 'https://fxg.portal-alpha.com'],
    components: [],
  }
  return {
    dir: '/tmp/alpha@1.3.0',
    hash: '0'.repeat(64),
    manifest,
    declarations: {
      endpoints: new Map([[endpoint.id, endpoint]]),
      sources: new Map(),
      scripts: new Map(),
      tools: [],
      schemas: new Map(),
    },
  }
}

function createBedrock() {
  const dir = mkdtempSync(join(tmpdir(), 'ginko-probe-health-'))
  tempDirs.push(dir)
  const clock = new ManualClock(1_700_000_000_000)
  const store = new MemoryBrowserStore()
  const bedrock = createBedrockContext({
    store,
    clock,
    partitions: {} as SessionPartitionHost,
    paths: {
      userDataDir: dir,
      sessionDataDir: join(dir, 'sessions'),
      shellEntry: { type: 'url', url: 'about:blank' },
      preloadPath: join(dir, 'preload.js'),
      mcpSocketPath: join(dir, 'mcp.sock'),
      mcpBridgePath: join(dir, 'mcp.js'),
      trayIconPath: join(dir, 'tray.png'),
    },
    bootFlags: { lastRunClean: true, bookmarksTreeUpgraded: false },
    chromeImporter: {} as never,
  })
  return { dir, clock, store, bedrock }
}

describe('platform_identityProbe 健康机回写与身份锁', () => {
  it('真实探测 valid / expired / challenge 回写 SessionRegistry，变更指纹递增 identityEpoch，unknown 不污染已生效健康态', async () => {
    const { dir, clock, bedrock } = createBedrock()
    const pkg = makeAlphaPackage()
    const broadcastSpy = vi.spyOn(bedrock.windowManager, 'broadcastAll')

    const session = bedrock.sessionHost.sessions.create(
      {
        name: '甲工作台 A',
        platform: 'alpha',
        boundPackageId: 'alpha',
        storagePath: join(dir, 'sessions', 'Partitions', 'session', 'ses_dy1'),
      },
      { id: 'ses_dy1' },
    )
    expect(session.health).toBe('unknown')
    expect(session.identityEpoch).toBe(0)

    let probeTabUrl = 'https://compass.portal-alpha.com/shop/overview'
    let fetchResponse: { status: number; data: unknown } = {
      status: 200,
      data: { data: { shop_id: 'shop_1', account_id: 'acc_1' } },
    }

    const runProbe = (hasTab = true) =>
      executeIdentityProbe(
        {
          getRunningPackage: () => pkg,
          resolveProbeTab: () => (hasTab ? { tabId: 'tab_1', url: probeTabUrl } : null),
          hasCsrfCookie: async () => true,
          invokeSignedFetch: async () => ({
            status: fetchResponse.status,
            contentType: 'application/json',
            finalOrigin: 'https://compass.portal-alpha.com',
            bytes: 64,
            untrusted: true,
            data: fetchResponse.data,
          }),
          now: () => clock.now(),
          withSessionLock: (sid, fn) => bedrock.sessionHost.sessionLocks.withSessionLock(sid, 'identity', fn),
          onProbeResult: (sid, probe) => applyIdentityProbeWriteback(bedrock.ctx, sid, 'alpha', probe),
        },
        { sessionId: session.id, packageId: 'alpha', endpointId: 'compass.account_info' },
        { kind: 'client', clientId: 'harness:rpa1' },
      )

    // 1. 首次 valid 探测：health -> valid，identityFingerprint 写入，identityEpoch -> 1，广播快照
    const res1 = await runProbe()
    expect(res1.health).toBe('valid')
    const after1 = bedrock.sessionHost.sessions.get(session.id)
    expect(after1.health).toBe('valid')
    expect(after1.identityFingerprint).toBe(
      buildProbeIdentityFingerprint('alpha', { shopId: 'shop_1', accountId: 'acc_1' }),
    )
    expect(after1.identityEpoch).toBe(1)
    expect(after1.healthCheckedAt).toBe(clock.now())
    expect(broadcastSpy).toHaveBeenCalled()

    // 2. 相同身份重复 valid 探测：identityEpoch 不重复递增
    clock.advance(5_000)
    await runProbe()
    expect(bedrock.sessionHost.sessions.get(session.id).identityEpoch).toBe(1)

    // 3. 探测失败返回 unknown（无标签）：不回写、不破坏已有 valid 健康态
    const unknownRes = await runProbe(false)
    expect(unknownRes.health).toBe('unknown')
    expect(bedrock.sessionHost.sessions.get(session.id).health).toBe('valid')
    expect(bedrock.sessionHost.sessions.get(session.id).identityEpoch).toBe(1)

    // 4. 401 响应 -> health 转为 expired，保留原指纹与 epoch
    fetchResponse = { status: 401, data: {} }
    const expRes = await runProbe()
    expect(expRes.health).toBe('expired')
    const afterExp = bedrock.sessionHost.sessions.get(session.id)
    expect(afterExp.health).toBe('expired')
    expect(afterExp.identityFingerprint).toBe('alpha:shop:shop_1|account:acc_1')
    expect(afterExp.identityEpoch).toBe(1)

    // 5. 风控验证页 -> health 转为 challenge
    probeTabUrl = 'https://fxg.portal-alpha.com/captcha/verify'
    const challengeRes = await runProbe()
    expect(challengeRes.health).toBe('challenge')
    expect(bedrock.sessionHost.sessions.get(session.id).health).toBe('challenge')

    // 6. 重登后切到新账号 -> valid 且 identityEpoch 递增到 2
    probeTabUrl = 'https://compass.portal-alpha.com/shop/overview'
    fetchResponse = { status: 200, data: { data: { shop_id: 'shop_2', account_id: 'acc_2' } } }
    await runProbe()
    const afterSwitch = bedrock.sessionHost.sessions.get(session.id)
    expect(afterSwitch.health).toBe('valid')
    expect(afterSwitch.identityFingerprint).toBe('alpha:shop:shop_2|account:acc_2')
    expect(afterSwitch.identityEpoch).toBe(2)
  })

  it('未绑定实体的 generic 会话首匹配真实探测回填 platform/boundPackageId 并写入健康态；探测期持身份锁', async () => {
    const { dir, clock, bedrock } = createBedrock()
    const pkg = makeAlphaPackage()
    const session = bedrock.sessionHost.sessions.create(
      {
        name: '通用新身份',
        storagePath: join(dir, 'sessions', 'Partitions', 'session', 'ses_gen'),
      },
      { id: 'ses_gen' },
    )
    expect(session.platform).toBe('generic')

    let lockObservedDuringProbe = false
    await executeIdentityProbe(
      {
        getRunningPackage: () => pkg,
        resolveProbeTab: () => ({ tabId: 'tab_1', url: 'https://compass.portal-alpha.com/shop/home' }),
        hasCsrfCookie: async () => true,
        invokeSignedFetch: async () => {
          lockObservedDuringProbe = bedrock.sessionHost.sessionLocks.stats(session.id).identityHeld
          return {
            status: 200,
            contentType: 'application/json',
            finalOrigin: 'https://compass.portal-alpha.com',
            bytes: 40,
            untrusted: true,
            data: { data: { shop_id: 'shop_9' } },
          }
        },
        now: () => clock.now(),
        withSessionLock: (sid, fn) => bedrock.sessionHost.sessionLocks.withSessionLock(sid, 'identity', fn),
        onProbeResult: (sid, probe) => applyIdentityProbeWriteback(bedrock.ctx, sid, 'alpha', probe),
      },
      { sessionId: session.id, packageId: 'alpha', endpointId: 'compass.account_info' },
      { kind: 'client', clientId: 'harness:rpa1' },
    )

    expect(lockObservedDuringProbe).toBe(true)
    expect(bedrock.sessionHost.sessionLocks.stats(session.id).identityHeld).toBe(false)
    const updated = bedrock.sessionHost.sessions.get(session.id)
    expect(updated.platform).toBe('alpha')
    expect(updated.boundPackageId).toBe('alpha')
    expect(updated.health).toBe('valid')
    expect(updated.identityEpoch).toBe(1)
  })
})
