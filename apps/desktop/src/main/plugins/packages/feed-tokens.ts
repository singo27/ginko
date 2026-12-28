/**
 * 订阅源 Bearer Token 加密凭据存储（`0033` §2.1、守 S1 / I16 / I20）。
 *
 * - 凭据仅以 Electron `safeStorage` 密文存于 `app_settings['pkg.feedToken.<feedId>']`；
 * - 无可用系统钥匙串时一律 fail-closed（拒绝明文落盘或无加密回退）；
 * - 任何错误消息、日志、快照或配置对象均绝不回显明文 Token 或密文。
 */
import type { Context } from '../../bedrock/api'
import { GinkoError } from '@ginko/browser-core'

export const PKG_FEED_TOKEN_SETTING_PREFIX = 'pkg.feedToken.'
const MAX_FEED_TOKEN_CHARS = 4_096

export type FeedSafeStoragePort = {
  isAsyncEncryptionAvailable(): Promise<boolean>
  encryptStringAsync(plainText: string): Promise<Buffer>
  decryptStringAsync(encrypted: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>
}

type OptionalSettingsStore = {
  getSetting?: (key: string) => unknown
  setSetting?: (key: string, value: unknown, updatedAt?: number) => void
  deleteSetting?: (key: string) => void
}

const UNAVAILABLE_SAFE_STORAGE: FeedSafeStoragePort = {
  isAsyncEncryptionAvailable: async () => false,
  encryptStringAsync: async () => {
    throw safeStorageUnavailableError('保存')
  },
  decryptStringAsync: async () => {
    throw safeStorageUnavailableError('读取')
  },
}

function safeStorageUnavailableError(action: '保存' | '读取'): GinkoError {
  return new GinkoError(
    'STAGE_UNAVAILABLE',
    `系统钥匙串不可用（safeStorage 不可用），拒绝明文${action}订阅源访问令牌`,
    {
      reason: 'safe_storage_unavailable',
    },
  )
}

export function feedTokenSettingKey(feedId: string): string {
  return `${PKG_FEED_TOKEN_SETTING_PREFIX}${feedId}`
}

function readSettingsStore(ctx: Context): OptionalSettingsStore | undefined {
  return (ctx.core as { store?: OptionalSettingsStore } | undefined)?.store
}

async function resolveSafeStoragePort(port?: FeedSafeStoragePort): Promise<FeedSafeStoragePort> {
  if (port !== undefined) return port
  try {
    const electronMod = (await import('electron')) as { safeStorage?: Partial<FeedSafeStoragePort> }
    const ss = electronMod.safeStorage
    if (
      ss !== undefined &&
      typeof ss.isAsyncEncryptionAvailable === 'function' &&
      typeof ss.encryptStringAsync === 'function' &&
      typeof ss.decryptStringAsync === 'function'
    ) {
      return {
        isAsyncEncryptionAvailable: () => ss.isAsyncEncryptionAvailable!(),
        encryptStringAsync: (plain) => ss.encryptStringAsync!(plain),
        decryptStringAsync: (buf) => ss.decryptStringAsync!(buf),
      }
    }
  } catch {
    // 纯 Node 测试环境或无 electron 运行时，按 fail-closed 视为不可用
  }
  return UNAVAILABLE_SAFE_STORAGE
}

function normalizeAuthToken(raw: string): string {
  const token = raw.trim()
  if (token.length === 0 || token.length > MAX_FEED_TOKEN_CHARS || /[\0\r\n]/.test(token)) {
    throw new GinkoError('INVALID_INPUT', '订阅源访问令牌格式非法（须为 1–4096 字符且不含换行或控制字符）')
  }
  return token
}

/** 纯元数据查询：判断该订阅源是否已落盘加密令牌（不触发钥匙串解密 IPC）。 */
export function hasFeedAuthToken(ctx: Context, feedId: string): boolean {
  const store = readSettingsStore(ctx)
  const raw = store?.getSetting?.(feedTokenSettingKey(feedId))
  return typeof raw === 'string' && raw.length > 0
}

/** 加密并持久化订阅源 Bearer Token；`safeStorage` 不可用时 fail-closed 抛 `STAGE_UNAVAILABLE`。 */
export async function writeFeedAuthToken(
  ctx: Context,
  feedId: string,
  rawToken: string,
  port?: FeedSafeStoragePort,
): Promise<void> {
  const token = normalizeAuthToken(rawToken)
  const store = readSettingsStore(ctx)
  if (store?.setSetting === undefined) {
    throw new GinkoError('STAGE_UNAVAILABLE', '当前环境未挂载设置存储，无法保存订阅源访问令牌')
  }
  const safeStorage = await resolveSafeStoragePort(port)
  let available = false
  try {
    available = await safeStorage.isAsyncEncryptionAvailable()
  } catch {
    available = false
  }
  if (!available) throw safeStorageUnavailableError('保存')

  let encrypted: Buffer
  try {
    encrypted = await safeStorage.encryptStringAsync(token)
  } catch {
    throw safeStorageUnavailableError('保存')
  }
  store.setSetting(feedTokenSettingKey(feedId), encrypted.toString('base64'), ctx.core.clock.now())
}

/** 解密读取订阅源 Bearer Token；未配置返回 `undefined`，钥匙串不可用或解密失败 fail-closed。 */
export async function readFeedAuthToken(
  ctx: Context,
  feedId: string,
  port?: FeedSafeStoragePort,
): Promise<string | undefined> {
  const store = readSettingsStore(ctx)
  const raw = store?.getSetting?.(feedTokenSettingKey(feedId))
  if (typeof raw !== 'string' || raw.length === 0) return undefined

  const safeStorage = await resolveSafeStoragePort(port)
  let available = false
  try {
    available = await safeStorage.isAsyncEncryptionAvailable()
  } catch {
    available = false
  }
  if (!available) throw safeStorageUnavailableError('读取')

  try {
    const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(Buffer.from(raw, 'base64'))
    const normalized = normalizeAuthToken(result)
    if (shouldReEncrypt && store?.setSetting !== undefined) {
      try {
        const reEncrypted = await safeStorage.encryptStringAsync(normalized)
        store.setSetting(feedTokenSettingKey(feedId), reEncrypted.toString('base64'), ctx.core.clock.now())
      } catch {
        // 重加密失败不阻断本次已成功解密的请求
      }
    }
    return normalized
  } catch (error) {
    if (error instanceof GinkoError && error.code === 'STAGE_UNAVAILABLE') throw error
    throw new GinkoError('PACKAGE_INVALID', `订阅源 ${feedId} 的访问令牌解密失败，请重新配置`, {
      packageCode: 'FEED_TOKEN_DECRYPT_FAILED',
      feedId,
    })
  }
}

/** 删除指定订阅源的加密访问令牌。 */
export function deleteFeedAuthToken(ctx: Context, feedId: string): void {
  const store = readSettingsStore(ctx)
  if (store === undefined) return
  const key = feedTokenSettingKey(feedId)
  if (typeof store.deleteSetting === 'function') {
    store.deleteSetting(key)
  } else {
    store.setSetting?.(key, null, ctx.core.clock.now())
  }
}
