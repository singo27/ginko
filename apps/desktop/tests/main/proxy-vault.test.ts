/**
 * 0014 C 金库：safeStorage 密文、无 keyring 禁明文、与 has_credential 同成败、金丝雀不进库。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GinkoError, ManualClock, MemoryBrowserStore } from '@ginko/browser-core'
import { SqliteBrowserStore } from '../../src/adapters/sqlite-store'
import { bindProxyProfileCommands } from '../../src/main/plugins/proxy-pool/commands'
import { createProxyLoopbackManager } from '../../src/main/plugins/proxy-pool/loopback'
import {
  PROXY_CREDENTIAL_KEY_PREFIX,
  createProxyCredentialVault,
  proxyCredentialSettingKey,
} from '../../src/main/plugins/proxy-pool/vault'

const CANARY = 'GINKO_0014C_CANARY_PROXY_PASSWORD'
const CIPHER = 'ENCRYPTED_BLOB_WITHOUT_PLAINTEXT'

const { safeStorage } = vi.hoisted(() => ({
  safeStorage: {
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    encryptStringAsync: vi.fn(async () => Buffer.from(CIPHER)),
    decryptStringAsync: vi.fn(async () => ({
      result: JSON.stringify({ username: 'alice', password: CANARY }),
      shouldReEncrypt: false,
    })),
  },
}))

vi.mock('electron', () => ({ safeStorage }))

const activeLoopbacks: Array<ReturnType<typeof createProxyLoopbackManager>> = []

afterEach(async () => {
  while (activeLoopbacks.length > 0) {
    await activeLoopbacks.pop()?.closeAll()
  }
  vi.clearAllMocks()
  safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(true)
  safeStorage.encryptStringAsync.mockImplementation(async () => Buffer.from(CIPHER))
  safeStorage.decryptStringAsync.mockImplementation(async () => ({
    result: JSON.stringify({ username: 'alice', password: CANARY }),
    shouldReEncrypt: false,
  }))
})

function serializeStore(store: MemoryBrowserStore): string {
  return JSON.stringify({
    profiles: store.listProxyProfiles(),
    settings: store.listSettings(),
  })
}

function fakeCtx(store: MemoryBrowserStore, audits: unknown[]) {
  const handlers = new Map<string, (input: never) => unknown>()
  return {
    handlers,
    ctx: {
      core: {
        store,
        clock: new ManualClock(1),
        onAudit: (event: unknown) => audits.push(event),
      },
      capabilities: {
        bind: (id: string, handler: (input: never) => unknown) => {
          handlers.set(id, handler)
        },
      },
      windowManager: { broadcastAll: () => undefined },
      sessionHost: { proxyBlocked: new Set<string>() },
      emit: () => undefined,
    },
  }
}

describe('proxy vault', () => {
  it('写入后 proxy_profiles / app_settings 序列化不含金丝雀密码', async () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1)
    const vault = createProxyCredentialVault()
    const profile = store.createProxyProfile({ name: '机场', protocol: 'http', host: '127.0.0.1', port: 7890 }, 1)
    await vault.write(store, clock, profile.id, { username: 'alice', password: CANARY })
    store.updateProxyProfile(profile.id, { hasCredential: true }, 2)
    const dump = serializeStore(store)
    expect(dump).not.toContain(CANARY)
    expect(dump).toContain(PROXY_CREDENTIAL_KEY_PREFIX)
    expect(store.getSetting(proxyCredentialSettingKey(profile.id))).toBe(Buffer.from(CIPHER).toString('base64'))
    expect(store.getProxyProfile(profile.id)?.hasCredential).toBe(true)
    expect(vault.getCached(profile.id)?.password).toBe(CANARY)
  })

  it('SqliteBrowserStore 落盘字节不含金丝雀密码', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ginko-proxy-vault-'))
    const dbPath = join(dir, 'browser.db')
    const store = new SqliteBrowserStore({ dbPath, now: 1 })
    const vault = createProxyCredentialVault()
    try {
      const profile = store.createProxyProfile({ name: '机场', protocol: 'http', host: '127.0.0.1', port: 7890 }, 1)
      await vault.write(store, new ManualClock(1), profile.id, { username: 'alice', password: CANARY })
      store.updateProxyProfile(profile.id, { hasCredential: true }, 2)
      const snapshot = JSON.stringify({ profiles: store.listProxyProfiles(), settings: store.listSettings() })
      expect(snapshot).not.toContain(CANARY)
      store.close()
      expect(readFileSync(dbPath).includes(Buffer.from(CANARY))).toBe(false)
    } finally {
      try {
        store.close()
      } catch {
        // already closed
      }
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('create 审计只记 profileId / hasCredential，响应无账密', async () => {
    const store = new MemoryBrowserStore()
    const audits: unknown[] = []
    const { ctx, handlers } = fakeCtx(store, audits)
    const vault = createProxyCredentialVault()
    const loopbacks = createProxyLoopbackManager(vault)
    activeLoopbacks.push(loopbacks)
    bindProxyProfileCommands(ctx as never, vault, loopbacks)
    const result = (await handlers.get('proxy_profile_create')?.({
      name: '机场',
      protocol: 'http',
      host: '127.0.0.1',
      port: 7890,
      credential: { username: 'alice', password: CANARY },
    } as never)) as { profile: { hasCredential: boolean; id: string } }
    expect(result.profile.hasCredential).toBe(true)
    expect(JSON.stringify(result)).not.toContain(CANARY)
    expect(JSON.stringify(result)).not.toContain('alice')
    expect(JSON.stringify(audits)).not.toContain(CANARY)
    expect(audits).toContainEqual({
      type: 'proxy_profile_created',
      profileId: result.profile.id,
      hasCredential: true,
    })
  })

  it('Linux 无 keyring 时写/读失败，不把密码写成 app_settings 明文', async () => {
    safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(false)
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1)
    const vault = createProxyCredentialVault()
    const profile = store.createProxyProfile({ name: '机场', protocol: 'http', host: '10.0.0.1', port: 7890 }, 1)
    await expect(vault.write(store, clock, profile.id, { username: 'alice', password: CANARY })).rejects.toBeInstanceOf(
      GinkoError,
    )
    expect(store.getSetting(proxyCredentialSettingKey(profile.id))).toBeNull()
    expect(serializeStore(store)).not.toContain(CANARY)
    expect(safeStorage.encryptStringAsync).not.toHaveBeenCalled()
    await vault.warmup(store)
    expect(vault.getCached(profile.id)).toBeUndefined()
  })

  it('SQLite 置 has_credential 失败则回滚金库', async () => {
    const store = new MemoryBrowserStore()
    const audits: unknown[] = []
    const { ctx, handlers } = fakeCtx(store, audits)
    const vault = createProxyCredentialVault()
    const loopbacks = createProxyLoopbackManager(vault)
    activeLoopbacks.push(loopbacks)
    bindProxyProfileCommands(ctx as never, vault, loopbacks)
    const original = store.updateProxyProfile.bind(store)
    store.updateProxyProfile = (id, patch, now) => {
      if (patch.hasCredential === true) throw new GinkoError('STAGE_UNAVAILABLE', 'sqlite boom')
      return original(id, patch, now)
    }
    await expect(
      handlers.get('proxy_profile_create')?.({
        name: '机场',
        protocol: 'http',
        host: '127.0.0.1',
        port: 7890,
        credential: { username: 'alice', password: CANARY },
      } as never),
    ).rejects.toBeInstanceOf(GinkoError)
    expect(store.listProxyProfiles()).toEqual([])
    expect(store.listSettings().some((row) => String(row.key).startsWith(PROXY_CREDENTIAL_KEY_PREFIX))).toBe(false)
    expect(JSON.stringify(audits)).not.toContain(CANARY)
    expect(JSON.stringify(store.listSettings())).not.toContain(CANARY)
  })

  it('解密失败不把 stored mode 改成 direct，缓存保持空', async () => {
    const store = new MemoryBrowserStore()
    const vault = createProxyCredentialVault()
    const profile = store.createProxyProfile({ name: '机场', protocol: 'http', host: '127.0.0.1', port: 7890 }, 1)
    store.updateProxyProfile(profile.id, { hasCredential: true }, 2)
    store.setSetting(proxyCredentialSettingKey(profile.id), Buffer.from('junk').toString('base64'), 3)
    safeStorage.decryptStringAsync.mockRejectedValueOnce(new Error('decrypt failed'))
    await vault.warmup(store)
    expect(vault.getCached(profile.id)).toBeUndefined()
    expect(store.getProxyProfile(profile.id)?.hasCredential).toBe(true)
  })

  it('SOCKS5 带密 create 启动 loopback，delete 关掉；rules 不含金丝雀', async () => {
    const store = new MemoryBrowserStore()
    const audits: unknown[] = []
    const { ctx, handlers } = fakeCtx(store, audits)
    const vault = createProxyCredentialVault()
    const loopbacks = createProxyLoopbackManager(vault)
    activeLoopbacks.push(loopbacks)
    bindProxyProfileCommands(ctx as never, vault, loopbacks)
    const created = (await handlers.get('proxy_profile_create')?.({
      name: 'SOCKS 带密',
      protocol: 'socks5',
      host: '10.0.0.1',
      port: 1080,
      credential: { username: 'alice', password: CANARY },
    } as never)) as { profile: { id: string; hasCredential: boolean } }
    expect(created.profile.hasCredential).toBe(true)
    const rules = loopbacks.getProxyRules(created.profile.id)
    expect(rules).toMatch(/^socks5:\/\/127\.0\.0\.1:\d+$/)
    expect(rules).not.toContain(CANARY)
    expect(JSON.stringify(audits)).not.toContain(CANARY)
    await handlers.get('proxy_profile_delete')?.({ profileId: created.profile.id } as never)
    expect(loopbacks.getProxyRules(created.profile.id)).toBeUndefined()
  })

  it('删除金库项后缓存清空', async () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1)
    const vault = createProxyCredentialVault()
    await vault.write(store, clock, 'pxp_1', { username: 'alice', password: CANARY })
    expect(vault.getCached('pxp_1')?.password).toBe(CANARY)
    await vault.remove(store, 'pxp_1')
    expect(vault.getCached('pxp_1')).toBeUndefined()
    expect(store.getSetting(proxyCredentialSettingKey('pxp_1'))).toBeNull()
  })
})
