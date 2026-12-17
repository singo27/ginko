/**
 * 每安装敏感参数 HMAC 密钥：优先 Electron safeStorage 加密持久化；
 * Linux 无 keyring（`isAsyncEncryptionAvailable() === false`）时严禁明文落盘 `app_settings`（S1），
 * 仅在当前进程内存持有随机 32 字节密钥（并清理历史明文残留）。
 *
 * 权威出处：`docs/design/02-control/control-plane.md` §8、`docs/design/02-control/security.md` §2 S1。
 */
import { randomBytes } from 'node:crypto'
import { safeStorage } from 'electron'
import type { BrowserStore, Clock } from '@ginko/browser-core'

export const SENSITIVE_PARAM_HMAC_SETTING_KEY = 'security.sensitiveParamHmacKey'

const HEX_32 = /^[0-9a-f]{64}$/i
const ephemeralKeys = new WeakMap<BrowserStore, Buffer>()

function isHexKey(value: string): boolean {
  return HEX_32.test(value)
}

async function persistEncryptedKey(store: BrowserStore, clock: Clock, hex: string): Promise<void> {
  const persisted = (await safeStorage.encryptStringAsync(hex)).toString('base64')
  store.setSetting(SENSITIVE_PARAM_HMAC_SETTING_KEY, persisted, clock.now())
}

async function decodeExisting(
  store: BrowserStore,
  clock: Clock,
  raw: string,
  encryptionAvailable: boolean,
): Promise<Buffer | null> {
  if (isHexKey(raw)) {
    const key = Buffer.from(raw, 'hex')
    if (encryptionAvailable) {
      try {
        await persistEncryptedKey(store, clock, raw)
      } catch {
        // 加密写回失败时保留内存密钥，避免阻断启动；下次启动再尝试迁移
        ephemeralKeys.set(store, key)
      }
    } else {
      store.deleteSetting(SENSITIVE_PARAM_HMAC_SETTING_KEY)
      ephemeralKeys.set(store, key)
    }
    return key
  }
  if (!encryptionAvailable) return null
  try {
    const { result: decrypted, shouldReEncrypt } = await safeStorage.decryptStringAsync(Buffer.from(raw, 'base64'))
    if (!isHexKey(decrypted)) return null
    if (shouldReEncrypt) {
      try {
        await persistEncryptedKey(store, clock, decrypted)
      } catch {
        // 内存密钥仍可用；轮换写回失败则下次启动再试
      }
    }
    return Buffer.from(decrypted, 'hex')
  } catch {
    return null
  }
}

/** 读取或首次生成 32 字节 HMAC 密钥（有 safeStorage 时同安装稳定，无 keyring 时仅驻当次进程内存）。 */
export async function loadOrCreateSensitiveParamHmacKey(store: BrowserStore, clock: Clock): Promise<Buffer> {
  const encryptionAvailable = await safeStorage.isAsyncEncryptionAvailable()
  const existing = store.getSetting(SENSITIVE_PARAM_HMAC_SETTING_KEY)
  if (typeof existing === 'string' && existing !== '') {
    const decoded = await decodeExisting(store, clock, existing, encryptionAvailable)
    if (decoded !== null) return decoded
  }
  if (!encryptionAvailable) {
    const cached = ephemeralKeys.get(store)
    if (cached !== undefined) return cached
    const key = randomBytes(32)
    ephemeralKeys.set(store, key)
    return key
  }
  const key = randomBytes(32)
  await persistEncryptedKey(store, clock, key.toString('hex'))
  return key
}
