/**
 * 敏感参数 HMAC 密钥：异步 safeStorage 持久化与 Linux 明文 hex 回退。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ManualClock, MemoryBrowserStore } from '@ginko/browser-core'
import { loadOrCreateSensitiveParamHmacKey, SENSITIVE_PARAM_HMAC_SETTING_KEY } from '../../src/main/sensitive-param-key'

const { safeStorage } = vi.hoisted(() => ({
  safeStorage: {
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    encryptStringAsync: vi.fn(async (plainText: string) => Buffer.from(`enc:${plainText}`)),
    decryptStringAsync: vi.fn(async (encrypted: Buffer) => ({
      result: encrypted.toString().slice('enc:'.length),
      shouldReEncrypt: false,
    })),
  },
}))

vi.mock('electron', () => ({ safeStorage }))

afterEach(() => {
  vi.clearAllMocks()
  safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(true)
  safeStorage.encryptStringAsync.mockImplementation(async (plainText: string) => Buffer.from(`enc:${plainText}`))
  safeStorage.decryptStringAsync.mockImplementation(async (encrypted: Buffer) => ({
    result: encrypted.toString().slice('enc:'.length),
    shouldReEncrypt: false,
  }))
})

describe('loadOrCreateSensitiveParamHmacKey', () => {
  it('首次生成 32 字节密钥并以 safeStorage 密文落库', async () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1)
    const key = await loadOrCreateSensitiveParamHmacKey(store, clock)
    expect(key).toHaveLength(32)
    const persisted = store.getSetting(SENSITIVE_PARAM_HMAC_SETTING_KEY)
    expect(typeof persisted).toBe('string')
    expect(persisted).not.toMatch(/^[0-9a-f]{64}$/i)
    expect(safeStorage.encryptStringAsync).toHaveBeenCalledOnce()
    const again = await loadOrCreateSensitiveParamHmacKey(store, clock)
    expect(again.equals(key)).toBe(true)
    expect(safeStorage.decryptStringAsync).toHaveBeenCalledOnce()
  })

  it('无加密后端时仅驻当次进程内存，严禁将明文 hex 落盘 app_settings（S1）', async () => {
    safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(false)
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1)
    const key = await loadOrCreateSensitiveParamHmacKey(store, clock)
    expect(key).toHaveLength(32)
    expect(store.getSetting(SENSITIVE_PARAM_HMAC_SETTING_KEY)).toBeNull()
    expect(safeStorage.encryptStringAsync).not.toHaveBeenCalled()
    const again = await loadOrCreateSensitiveParamHmacKey(store, clock)
    expect(again.equals(key)).toBe(true)
    expect(safeStorage.decryptStringAsync).not.toHaveBeenCalled()
  })

  it('历史残留明文 hex：无 keyring 时立即擦除落盘明文；有 keyring 时原地升级为密文', async () => {
    const legacyHex = 'cd'.repeat(32)
    safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(false)
    const noKeyringStore = new MemoryBrowserStore()
    const clock = new ManualClock(10)
    noKeyringStore.setSetting(SENSITIVE_PARAM_HMAC_SETTING_KEY, legacyHex, 1)
    const scrubbedKey = await loadOrCreateSensitiveParamHmacKey(noKeyringStore, clock)
    expect(scrubbedKey.toString('hex')).toBe(legacyHex)
    expect(noKeyringStore.getSetting(SENSITIVE_PARAM_HMAC_SETTING_KEY)).toBeNull()

    safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(true)
    const keyringStore = new MemoryBrowserStore()
    keyringStore.setSetting(SENSITIVE_PARAM_HMAC_SETTING_KEY, legacyHex, 1)
    const migratedKey = await loadOrCreateSensitiveParamHmacKey(keyringStore, clock)
    expect(migratedKey.toString('hex')).toBe(legacyHex)
    expect(keyringStore.getSetting(SENSITIVE_PARAM_HMAC_SETTING_KEY)).toBe(
      Buffer.from(`enc:${legacyHex}`).toString('base64'),
    )

    // 有 keyring 但加密写回失败时不得阻断启动，应回退返回内存中的旧密钥
    const failWriteStore = new MemoryBrowserStore()
    failWriteStore.setSetting(SENSITIVE_PARAM_HMAC_SETTING_KEY, legacyHex, 1)
    safeStorage.encryptStringAsync.mockRejectedValueOnce(new Error('keyring locked'))
    const fallbackKey = await loadOrCreateSensitiveParamHmacKey(failWriteStore, clock)
    expect(fallbackKey.toString('hex')).toBe(legacyHex)
  })

  it('密钥轮换标记为 shouldReEncrypt 时用新密文覆盖落库', async () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1)
    const hex = 'ab'.repeat(32)
    store.setSetting(SENSITIVE_PARAM_HMAC_SETTING_KEY, Buffer.from(`enc:${hex}`).toString('base64'), clock.now())
    safeStorage.decryptStringAsync.mockResolvedValueOnce({ result: hex, shouldReEncrypt: true })
    const key = await loadOrCreateSensitiveParamHmacKey(store, clock)
    expect(key.toString('hex')).toBe(hex)
    expect(safeStorage.encryptStringAsync).toHaveBeenCalledWith(hex)
    const persisted = store.getSetting(SENSITIVE_PARAM_HMAC_SETTING_KEY)
    expect(persisted).toBe(Buffer.from(`enc:${hex}`).toString('base64'))
  })

  it('密文损坏时重新生成密钥', async () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1)
    store.setSetting(SENSITIVE_PARAM_HMAC_SETTING_KEY, Buffer.from('not-a-key').toString('base64'), clock.now())
    safeStorage.decryptStringAsync.mockRejectedValueOnce(new Error('decrypt failed'))
    const key = await loadOrCreateSensitiveParamHmacKey(store, clock)
    expect(key).toHaveLength(32)
    expect(safeStorage.encryptStringAsync).toHaveBeenCalledOnce()
  })
})
