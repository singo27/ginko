/**
 * 浏览器底层加密密码金库（纯 TS，不直接 import electron，可纯 Node 单测）。
 *
 * 安全纪律（security.md S1 / I16 / I20）：
 * - 主密钥（32 字节 AES-256-GCM 密钥）仅以系统 `safeStorage` 密文存于 `app_settings`；
 * - 无系统钥匙串（如无 keyring 的 Linux）一律 fail-closed，拒绝明文落盘；
 * - 每条站点凭据独立 12 字节随机 IV + AAD 绑定 `(scope, sessionId, origin, username)`；
 * - 所有对外摘要只含元数据，明文仅在 `reveal` / 未借出人类标签自动填充时按需解密。
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import {
  GinkoError,
  newId,
  normalizeCredentialOrigin,
  type BrowserStore,
  type Clock,
  type ImportedPasswordEntry,
  type SavedCredentialKey,
  type SavedCredentialRecord,
  type SavedCredentialScope,
} from '@ginko/browser-core'
import type { PasswordScope, SavedPasswordSummary } from '@ginko/desktop-contracts'

export const PASSWORD_MASTER_KEY_SETTING = 'ginko.passwords.masterKey'
const CIPHER_VERSION = 'v1'
const MASTER_KEY_BYTES = 32
const IV_BYTES = 12
const AUTH_TAG_BYTES = 16
const MAX_USERNAME_CHARS = 512
const MAX_PASSWORD_CHARS = 4_096

export type SafeStoragePort = {
  isAsyncEncryptionAvailable(): Promise<boolean>
  encryptStringAsync(plainText: string): Promise<Buffer>
  decryptStringAsync(encrypted: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>
}

export type PasswordVaultOptions = {
  store: BrowserStore
  clock: Clock
  safeStorage?: SafeStoragePort
}

export type DecryptedCredential = {
  record: SavedCredentialRecord
  password: string
}

export type CaptureMatchResult =
  | { kind: 'new' }
  | { kind: 'unchanged'; record: SavedCredentialRecord }
  | { kind: 'update'; record: SavedCredentialRecord }

export type BatchImportSummary = {
  imported: number
  duplicates: number
  skipped: number
}

const UNAVAILABLE_SAFE_STORAGE: SafeStoragePort = {
  isAsyncEncryptionAvailable: async () => false,
  encryptStringAsync: async () => {
    throw new GinkoError('STAGE_UNAVAILABLE', '系统钥匙串不可用，拒绝明文保存密码', {
      reason: 'safe_storage_unavailable',
    })
  },
  decryptStringAsync: async () => {
    throw new GinkoError('STAGE_UNAVAILABLE', '系统钥匙串不可用，无法解密已保存密码', {
      reason: 'safe_storage_unavailable',
    })
  },
}

function buildAad(scope: SavedCredentialScope, sessionId: string | null, origin: string, username: string): Buffer {
  return Buffer.from(`${scope}\0${sessionId ?? ''}\0${origin}\0${username}`, 'utf8')
}

function toSummary(record: SavedCredentialRecord): SavedPasswordSummary {
  return {
    credentialId: record.id,
    scope: record.scope,
    sessionId: record.sessionId,
    origin: record.origin,
    username: record.username,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

function normalizeUsername(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length > MAX_USERNAME_CHARS) {
    throw new GinkoError('INVALID_INPUT', `账号长度不得超过 ${MAX_USERNAME_CHARS} 字符`)
  }
  return trimmed
}

function normalizePassword(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new GinkoError('INVALID_INPUT', '密码不能为空')
  }
  if (raw.length > MAX_PASSWORD_CHARS) {
    throw new GinkoError('INVALID_INPUT', `密码长度不得超过 ${MAX_PASSWORD_CHARS} 字符`)
  }
  return raw
}

function requireOrigin(raw: string): string {
  const origin = normalizeCredentialOrigin(raw)
  if (origin === null) {
    throw new GinkoError('INVALID_INPUT', `无效的站点地址（仅支持 http / https）：${raw}`)
  }
  return origin
}

function encryptWithKey(
  key: Buffer,
  plainPassword: string,
  meta: { scope: SavedCredentialScope; sessionId: string | null; origin: string; username: string },
): string {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(buildAad(meta.scope, meta.sessionId, meta.origin, meta.username))
  const encrypted = Buffer.concat([cipher.update(plainPassword, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${CIPHER_VERSION}:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`
}

function decryptWithKey(
  key: Buffer,
  encoded: string,
  meta: { scope: SavedCredentialScope; sessionId: string | null; origin: string; username: string },
): string {
  const parts = encoded.split(':')
  if (parts.length !== 4 || parts[0] !== CIPHER_VERSION) {
    throw new GinkoError('STAGE_UNAVAILABLE', '密码密文格式无效或已损坏')
  }
  const iv = Buffer.from(parts[1]!, 'base64')
  const tag = Buffer.from(parts[2]!, 'base64')
  const ciphertext = Buffer.from(parts[3]!, 'base64')
  if (iv.length !== IV_BYTES || tag.length !== AUTH_TAG_BYTES) {
    throw new GinkoError('STAGE_UNAVAILABLE', '密码密文头校验失败')
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAAD(buildAad(meta.scope, meta.sessionId, meta.origin, meta.username))
    decipher.setAuthTag(tag)
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    return plain.toString('utf8')
  } catch {
    throw new GinkoError('STAGE_UNAVAILABLE', '无法解密已保存密码（系统钥匙串变更或数据已损坏）')
  }
}

export class PasswordVault {
  private readonly store: BrowserStore
  private readonly clock: Clock
  private readonly safeStorage: SafeStoragePort
  private cachedMasterKey: Buffer | null = null
  private pendingKeyLoad: Promise<Buffer> | null = null

  constructor(options: PasswordVaultOptions) {
    this.store = options.store
    this.clock = options.clock
    this.safeStorage = options.safeStorage ?? UNAVAILABLE_SAFE_STORAGE
  }

  async isAvailable(): Promise<boolean> {
    try {
      return await this.safeStorage.isAsyncEncryptionAvailable()
    } catch {
      return false
    }
  }

  clearCache(): void {
    if (this.cachedMasterKey !== null) {
      this.cachedMasterKey.fill(0)
      this.cachedMasterKey = null
    }
    this.pendingKeyLoad = null
  }

  private async ensureMasterKey(): Promise<Buffer> {
    if (this.cachedMasterKey !== null) return this.cachedMasterKey
    if (this.pendingKeyLoad !== null) return this.pendingKeyLoad
    this.pendingKeyLoad = this.loadOrCreateMasterKey().finally(() => {
      this.pendingKeyLoad = null
    })
    return this.pendingKeyLoad
  }

  private async loadOrCreateMasterKey(): Promise<Buffer> {
    const available = await this.isAvailable()
    if (!available) {
      throw new GinkoError('STAGE_UNAVAILABLE', '系统钥匙串不可用，拒绝明文保存或读取密码', {
        reason: 'safe_storage_unavailable',
      })
    }
    const existing = this.store.getSetting(PASSWORD_MASTER_KEY_SETTING)
    if (typeof existing === 'string' && existing !== '') {
      try {
        const { result, shouldReEncrypt } = await this.safeStorage.decryptStringAsync(Buffer.from(existing, 'base64'))
        if (/^[0-9a-f]{64}$/i.test(result)) {
          const key = Buffer.from(result, 'hex')
          if (shouldReEncrypt) {
            const reEncrypted = await this.safeStorage.encryptStringAsync(result)
            this.store.setSetting(PASSWORD_MASTER_KEY_SETTING, reEncrypted.toString('base64'), this.clock.now())
          }
          this.cachedMasterKey = key
          return key
        }
      } catch {
        throw new GinkoError('STAGE_UNAVAILABLE', '系统钥匙串无法解密密码主密钥，请确认钥匙串已解锁')
      }
      throw new GinkoError('STAGE_UNAVAILABLE', '密码主密钥格式异常，拒绝覆写')
    }
    const key = randomBytes(MASTER_KEY_BYTES)
    const hex = key.toString('hex')
    const encrypted = await this.safeStorage.encryptStringAsync(hex)
    this.store.setSetting(PASSWORD_MASTER_KEY_SETTING, encrypted.toString('base64'), this.clock.now())
    this.cachedMasterKey = key
    return key
  }

  async list(filter?: {
    query?: string
    scope?: PasswordScope | 'all'
    sessionId?: string | null
  }): Promise<{ items: SavedPasswordSummary[]; available: boolean }> {
    const available = await this.isAvailable()
    const rows = this.store.listSavedCredentials({
      scope: filter?.scope ?? 'all',
      ...(filter?.sessionId !== undefined ? { sessionId: filter.sessionId } : {}),
      ...(filter?.query !== undefined ? { query: filter.query } : {}),
    })
    return {
      items: rows.map(toSummary),
      available,
    }
  }

  /**
   * 列出当前身份在指定站点可用的凭据（仅元数据，无明文）：
   * 同账号同时存在当前身份与全局记录时，优先当前身份记录；排序上当前身份在前、全局在后。
   */
  listForOrigin(sessionId: string, rawOrigin: string): SavedCredentialRecord[] {
    const origin = normalizeCredentialOrigin(rawOrigin)
    if (origin === null) return []
    const rows = this.store.listSavedCredentials({ scope: 'all', sessionId, origin })
    const sessionRows = rows.filter((item) => item.scope === 'session')
    const sessionUsernames = new Set(sessionRows.map((item) => item.username))
    const globalRows = rows.filter((item) => item.scope === 'global' && !sessionUsernames.has(item.username))
    return [...sessionRows, ...globalRows]
  }

  async save(input: {
    scope: PasswordScope
    sessionId: string | null
    origin: string
    username: string
    password: string
  }): Promise<{ item: SavedPasswordSummary; updated: boolean }> {
    const key = await this.ensureMasterKey()
    const origin = requireOrigin(input.origin)
    const username = normalizeUsername(input.username)
    const password = normalizePassword(input.password)
    const sessionId = input.scope === 'global' ? null : input.sessionId
    if (input.scope === 'session' && (sessionId === null || sessionId.trim() === '')) {
      throw new GinkoError('INVALID_INPUT', '身份作用域密码必须指定 sessionId')
    }
    const now = this.clock.now()
    const cipher = encryptWithKey(key, password, { scope: input.scope, sessionId, origin, username })
    const result = this.store.upsertSavedCredential({
      id: newId('pwd', now),
      scope: input.scope,
      sessionId,
      origin,
      username,
      passwordCiphertext: cipher,
      createdAt: now,
      updatedAt: now,
    })
    return { item: toSummary(result.record), updated: result.updated }
  }

  async update(
    credentialId: string,
    patch: {
      origin?: string
      username?: string
      password?: string
      scope?: PasswordScope
      sessionId?: string | null
    },
  ): Promise<SavedPasswordSummary> {
    const current = this.store.getSavedCredential(credentialId)
    if (current === null) {
      throw new GinkoError('NOT_FOUND', `凭据不存在：${credentialId}`)
    }
    const key = await this.ensureMasterKey()
    const nextScope = patch.scope ?? current.scope
    const nextSessionId =
      nextScope === 'global' ? null : patch.sessionId !== undefined ? patch.sessionId : current.sessionId
    if (nextScope === 'session' && (nextSessionId === null || nextSessionId.trim() === '')) {
      throw new GinkoError('INVALID_INPUT', '身份作用域密码必须指定 sessionId')
    }
    const nextOrigin = patch.origin !== undefined ? requireOrigin(patch.origin) : current.origin
    const nextUsername = patch.username !== undefined ? normalizeUsername(patch.username) : current.username

    const aadChanged =
      nextScope !== current.scope ||
      nextSessionId !== current.sessionId ||
      nextOrigin !== current.origin ||
      nextUsername !== current.username

    let nextCipher = current.passwordCiphertext
    if (patch.password !== undefined) {
      const nextPassword = normalizePassword(patch.password)
      nextCipher = encryptWithKey(key, nextPassword, {
        scope: nextScope,
        sessionId: nextSessionId,
        origin: nextOrigin,
        username: nextUsername,
      })
    } else if (aadChanged) {
      const plain = decryptWithKey(key, current.passwordCiphertext, current)
      nextCipher = encryptWithKey(key, plain, {
        scope: nextScope,
        sessionId: nextSessionId,
        origin: nextOrigin,
        username: nextUsername,
      })
    }

    const updated = this.store.updateSavedCredential(credentialId, {
      scope: nextScope,
      sessionId: nextSessionId,
      origin: nextOrigin,
      username: nextUsername,
      passwordCiphertext: nextCipher,
      updatedAt: this.clock.now(),
    })
    return toSummary(updated)
  }

  remove(credentialId: string): boolean {
    return this.store.deleteSavedCredential(credentialId)
  }

  async reveal(credentialId: string): Promise<DecryptedCredential> {
    const record = this.store.getSavedCredential(credentialId)
    if (record === null) {
      throw new GinkoError('NOT_FOUND', `凭据不存在：${credentialId}`)
    }
    const key = await this.ensureMasterKey()
    const password = decryptWithKey(key, record.passwordCiphertext, record)
    return { record, password }
  }

  /** 比对页面新输入的凭据与已存记录：密码一致则不打扰，变更则提示更新，未存则提示保存。 */
  async matchForCapture(
    sessionId: string,
    rawOrigin: string,
    rawUsername: string,
    password: string,
  ): Promise<CaptureMatchResult> {
    const origin = normalizeCredentialOrigin(rawOrigin)
    if (origin === null) return { kind: 'new' }
    const username = rawUsername.trim()
    const existing =
      this.store.findSavedCredentialByKey({ scope: 'session', sessionId }, origin, username) ??
      this.store.findSavedCredentialByKey({ scope: 'global' }, origin, username)
    if (existing === null) return { kind: 'new' }
    try {
      const key = await this.ensureMasterKey()
      const plain = decryptWithKey(key, existing.passwordCiphertext, existing)
      if (plain === password) return { kind: 'unchanged', record: existing }
      return { kind: 'update', record: existing }
    } catch {
      return { kind: 'update', record: existing }
    }
  }

  /** 批量幂等导入（Chrome 直导 / CSV 共用）：相同密码记重复，密码变化覆盖更新，新增写入。 */
  async importEntries(
    entries: readonly ImportedPasswordEntry[],
    target: SavedCredentialKey,
  ): Promise<BatchImportSummary> {
    const key = await this.ensureMasterKey()
    const scope = target.scope
    const sessionId = scope === 'global' ? null : target.sessionId
    const now = this.clock.now()

    let imported = 0
    let duplicates = 0
    let skipped = 0

    this.store.transaction(() => {
      for (const entry of entries) {
        const origin = normalizeCredentialOrigin(entry.origin)
        if (origin === null || entry.password === '' || entry.password.length > MAX_PASSWORD_CHARS) {
          skipped += 1
          continue
        }
        const username = entry.username.trim().slice(0, MAX_USERNAME_CHARS)
        const existing = this.store.findSavedCredentialByKey(target, origin, username)
        if (existing !== null) {
          try {
            const plain = decryptWithKey(key, existing.passwordCiphertext, existing)
            if (plain === entry.password) {
              duplicates += 1
              continue
            }
          } catch {
            // 旧密文不可解时以导入值覆盖修复
          }
        }
        const cipher = encryptWithKey(key, entry.password, { scope, sessionId, origin, username })
        this.store.upsertSavedCredential({
          id: newId('pwd', now),
          scope,
          sessionId,
          origin,
          username,
          passwordCiphertext: cipher,
          createdAt: now,
          updatedAt: now,
        })
        imported += 1
      }
    })

    return { imported, duplicates, skipped }
  }
}
