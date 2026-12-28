/**
 * 代理账密金库：Electron safeStorage 密文 + 作用域实例级内存缓存（零模块级全局单例）。
 * Linux 无 keyring 禁止明文回退。
 */
import { safeStorage } from 'electron'
import { GinkoError, type BrowserStore, type Clock } from '@ginko/browser-core'
import type { ProxyCredential } from './resolver'

export type { ProxyCredential }

export const PROXY_CREDENTIAL_KEY_PREFIX = 'ginko.proxy.credential.'

export function proxyCredentialSettingKey(profileId: string): string {
  return `${PROXY_CREDENTIAL_KEY_PREFIX}${profileId}`
}

export function normalizeProxyCredential(input: unknown): ProxyCredential {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new GinkoError('INVALID_INPUT', 'credential 必须是 { username, password }')
  }
  const record = input as Record<string, unknown>
  if (typeof record.username !== 'string' || typeof record.password !== 'string') {
    throw new GinkoError('INVALID_INPUT', 'username / password 必须是字符串')
  }
  if (record.username.length === 0) {
    throw new GinkoError('INVALID_INPUT', 'username 不得为空')
  }
  return { username: record.username, password: record.password }
}

async function assertEncryptionAvailable(): Promise<void> {
  if (await safeStorage.isAsyncEncryptionAvailable()) return
  throw new GinkoError('STAGE_UNAVAILABLE', '系统钥匙串不可用，拒绝明文保存代理账密', {
    reason: 'safe_storage_unavailable',
  })
}

async function encryptCredential(credential: ProxyCredential): Promise<string> {
  await assertEncryptionAvailable()
  const payload = JSON.stringify(credential)
  const encrypted = await safeStorage.encryptStringAsync(payload)
  return encrypted.toString('base64')
}

function parseCredentialJson(plain: string): ProxyCredential | null {
  try {
    const parsed: unknown = JSON.parse(plain)
    return normalizeProxyCredential(parsed)
  } catch {
    return null
  }
}

async function decryptSetting(raw: unknown): Promise<ProxyCredential | null> {
  if (typeof raw !== 'string' || raw === '') return null
  await assertEncryptionAvailable()
  try {
    const { result } = await safeStorage.decryptStringAsync(Buffer.from(raw, 'base64'))
    return parseCredentialJson(result)
  } catch {
    return null
  }
}

export class ProxyCredentialVault {
  private readonly cache = new Map<string, ProxyCredential>()

  getCached(profileId: string): ProxyCredential | undefined {
    return this.cache.get(profileId)
  }

  clearCached(profileId: string): void {
    this.cache.delete(profileId)
  }

  clearAll(): void {
    this.cache.clear()
  }

  async write(
    store: Pick<BrowserStore, 'setSetting'>,
    clock: Clock,
    profileId: string,
    credential: ProxyCredential,
  ): Promise<void> {
    const cipher = await encryptCredential(credential)
    store.setSetting(proxyCredentialSettingKey(profileId), cipher, clock.now())
    this.cache.set(profileId, credential)
  }

  async remove(store: Pick<BrowserStore, 'deleteSetting'>, profileId: string): Promise<void> {
    store.deleteSetting(proxyCredentialSettingKey(profileId))
    this.cache.delete(profileId)
  }

  async load(store: Pick<BrowserStore, 'getSetting'>, profileId: string): Promise<ProxyCredential | null> {
    const cached = this.cache.get(profileId)
    if (cached !== undefined) return cached
    const decrypted = await decryptSetting(store.getSetting(proxyCredentialSettingKey(profileId)))
    if (decrypted === null) return null
    this.cache.set(profileId, decrypted)
    return decrypted
  }

  /** 启动热身：只把 hasCredential 的配置解密进缓存；零凭据配置时短路跳过系统钥匙串 IPC。 */
  async warmup(store: Pick<BrowserStore, 'listProxyProfiles' | 'getSetting'>): Promise<void> {
    const credentialed = store.listProxyProfiles().filter((profile) => profile.hasCredential)
    if (credentialed.length === 0) return
    const available = await safeStorage.isAsyncEncryptionAvailable()
    if (!available) return
    for (const profile of credentialed) {
      try {
        await this.load(store, profile.id)
      } catch {
        this.cache.delete(profile.id)
      }
    }
  }
}

export function createProxyCredentialVault(): ProxyCredentialVault {
  return new ProxyCredentialVault()
}
