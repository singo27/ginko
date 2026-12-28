/**
 * Chrome 本地 `Login Data` 只读扫描、PBKDF2 派生与 AES-128-CBC 解密共享核心（零 Electron / workspace 运行时依赖）：
 * 由 `chrome-passwords.worker.ts` 与主线程回退路径共享，支持 Chrome 130+ 32 字节域名哈希前缀剥离与 Windows v10/v20 诚实提示。
 */
import { createDecipheriv, createHash, pbkdf2Sync } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const CHROME_SALT = 'saltysalt'
export const CHROME_MAC_ITERATIONS = 1003
export const CHROME_LINUX_ITERATIONS = 1
export const CHROME_KEY_BYTES = 16
export const CHROME_CBC_IV = Buffer.alloc(16, 0x20)
const CHROME_130_DOMAIN_HASH_BYTES = 32

export type DecryptedPasswordEntry = {
  origin: string
  username: string
  password: string
}

export type ChromeLoginDbCoreResult = {
  entries: DecryptedPasswordEntry[]
  skipped: number
  duplicates: number
  undecryptable: number
  v20Blocked: boolean
  messages: string[]
}

export type RawChromeLoginRow = {
  origin_url: string | null
  action_url: string | null
  signon_realm?: string | null
  username_value: string | null
  password_value: Uint8Array | Buffer | string | null
  metaVersion: number
}

export function deriveChromeAes128Key(secret: string, iterations: number): Buffer {
  return pbkdf2Sync(Buffer.from(secret, 'utf8'), CHROME_SALT, iterations, CHROME_KEY_BYTES, 'sha1')
}

function isValidPasswordUtf8(buf: Buffer): string | null {
  const text = buf.toString('utf8')
  if (text.includes('\0') || text.includes('\uFFFD')) return null
  return text
}

function hasBinaryControlBytes(buf: Buffer): boolean {
  for (let i = 0; i < buf.length; i += 1) {
    const byte = buf[i]!
    if (byte < 0x20 || byte === 0x7f) return true
  }
  return false
}

/**
 * 剥离可能存在的 Chrome 130+ 32 字节域名 SHA-256 哈希前缀：
 * - 严禁仅凭 `meta.version >= 24` 无条件截断（真实 Chrome `Login Data` 的 `meta.version` 长期为 38–42+ 且不带 32 字节前缀，
 *   盲切会截断或丢弃用户 >= 32 字节的真实长密码）；
 * - 若给定 `domainCandidates` 中任一项的 SHA-256 与前 32 字节精确匹配：剥离前 32 字节；
 * - 否则若整段是无控制字符的合法 UTF-8 文本：完整保留原文（兼容任意 >= 32 字节真实长密码）；
 * - 仅当整段含非法 UTF-8 或前 32 字节含二进制控制字节、且后半段 `subarray(32)` 为合法非空 UTF-8 时才剥离前 32 字节。
 */
export function stripChrome130DomainHashPrefix(
  plain: Buffer,
  options?: { metaVersion?: number; domainCandidates?: readonly string[] },
): string | null {
  if (plain.length >= CHROME_130_DOMAIN_HASH_BYTES) {
    const prefix = plain.subarray(0, CHROME_130_DOMAIN_HASH_BYTES)
    const candidates = options?.domainCandidates ?? []
    for (const candidate of candidates) {
      if (candidate === '') continue
      const digest = createHash('sha256').update(candidate, 'utf8').digest()
      if (digest.equals(prefix)) {
        return isValidPasswordUtf8(plain.subarray(CHROME_130_DOMAIN_HASH_BYTES))
      }
    }
    const whole = isValidPasswordUtf8(plain)
    if (whole !== null && !hasBinaryControlBytes(prefix)) {
      return whole
    }
    if (plain.length > CHROME_130_DOMAIN_HASH_BYTES) {
      const suffix = plain.subarray(CHROME_130_DOMAIN_HASH_BYTES)
      const stripped = isValidPasswordUtf8(suffix)
      if (stripped !== null && !hasBinaryControlBytes(suffix)) {
        return stripped
      }
    }
    return whole
  }
  return isValidPasswordUtf8(plain)
}

export function decryptChromeCbcBlob(
  blob: Uint8Array,
  key: Buffer,
  options?: { metaVersion?: number; domainCandidates?: readonly string[] },
): string | null {
  const buf = Buffer.from(blob)
  if (buf.length <= 3) return null
  const prefix = buf.subarray(0, 3).toString('ascii')
  if (prefix !== 'v10' && prefix !== 'v11') return null
  const ciphertext = buf.subarray(3)
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) return null
  try {
    const decipher = createDecipheriv('aes-128-cbc', key, CHROME_CBC_IV)
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    return stripChrome130DomainHashPrefix(plain, options)
  } catch {
    return null
  }
}

function normalizeImportedOrigin(rawUrl: string): string | null {
  const trimmed = rawUrl.trim()
  if (trimmed === '' || !/^https?:\/\//i.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (parsed.hostname === '') return null
    return parsed.origin.toLowerCase()
  } catch {
    return null
  }
}

export function readRawChromeLoginRows(dbPath: string): RawChromeLoginRow[] {
  const tempDir = mkdtempSync(join(tmpdir(), 'ginko-chrome-pwd-'))
  const tempDb = join(tempDir, 'LoginData')
  try {
    copyFileSync(dbPath, tempDb)
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${dbPath}${suffix}`
      if (existsSync(sidecar)) copyFileSync(sidecar, `${tempDb}${suffix}`)
    }
    const db = new DatabaseSync(tempDb, { readOnly: true })
    try {
      let metaVersion = 0
      try {
        const metaRow = db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
          | { value?: string | number }
          | undefined
        const parsed = Number(metaRow?.value)
        if (Number.isFinite(parsed) && parsed > 0) metaVersion = parsed
      } catch {
        // 精简单测库可能不含 meta 表
      }
      const cols = db.prepare('PRAGMA table_info(logins)').all() as Array<{ name?: string }>
      const hasSignonRealm = cols.some((col) => col.name === 'signon_realm')
      const sql = hasSignonRealm
        ? 'SELECT origin_url, action_url, signon_realm, username_value, password_value FROM logins WHERE blacklisted_by_user = 0'
        : 'SELECT origin_url, action_url, username_value, password_value FROM logins WHERE blacklisted_by_user = 0'
      const rows = db.prepare(sql).all() as Array<Omit<RawChromeLoginRow, 'metaVersion'>>
      return rows.map((row) => ({ ...row, metaVersion }))
    } finally {
      db.close()
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

export async function processChromeLoginDatabases(
  dbPaths: readonly string[],
  platform: NodeJS.Platform,
  requestSecret: () => Promise<string | null>,
): Promise<ChromeLoginDbCoreResult> {
  const messages: string[] = []
  const rawRows: RawChromeLoginRow[] = []

  for (const dbPath of dbPaths) {
    try {
      rawRows.push(...readRawChromeLoginRows(dbPath))
    } catch (error) {
      messages.push(`跳过无法读取的密码库（${error instanceof Error ? error.message : String(error)}）`)
    }
  }

  if (rawRows.length === 0) {
    return {
      entries: [],
      skipped: 0,
      duplicates: 0,
      undecryptable: 0,
      v20Blocked: false,
      messages: messages.length > 0 ? messages : ['Chrome 本地密码库中没有已保存的网页密码'],
    }
  }

  let macKey: Buffer | null = null
  let linuxV10Key: Buffer | null = null
  let linuxV11Key: Buffer | null = null

  try {
    const needsEncryptedBlob = rawRows.some((row) => {
      const val = row.password_value
      return val instanceof Uint8Array && val.length > 3
    })

    if (needsEncryptedBlob) {
      if (platform === 'darwin') {
        const secret = await requestSecret()
        if (secret === null) {
          return {
            entries: [],
            skipped: rawRows.length,
            duplicates: 0,
            undecryptable: rawRows.length,
            v20Blocked: false,
            messages: [
              '未获得 macOS 钥匙串中「Chrome Safe Storage」读取授权（若刚才点击了拒绝，请重试并点允许，或改用「CSV 文件」导入）',
            ],
          }
        }
        macKey = deriveChromeAes128Key(secret, CHROME_MAC_ITERATIONS)
      } else if (platform === 'linux') {
        linuxV10Key = deriveChromeAes128Key('peanuts', CHROME_LINUX_ITERATIONS)
        const secret = await requestSecret()
        if (secret !== null) {
          linuxV11Key = deriveChromeAes128Key(secret, CHROME_LINUX_ITERATIONS)
        }
      }
    }

    const dedup = new Map<string, DecryptedPasswordEntry>()
    let skipped = 0
    let duplicates = 0
    let undecryptable = 0
    let v20Blocked = false
    let winV10Blocked = false

    for (const row of rawRows) {
      const origin = normalizeImportedOrigin(row.origin_url ?? '') ?? normalizeImportedOrigin(row.action_url ?? '')
      if (origin === null) {
        skipped += 1
        continue
      }
      const rawVal = row.password_value
      if (rawVal === null || rawVal === undefined) {
        skipped += 1
        continue
      }
      let password: string | null = null
      if (typeof rawVal === 'string') {
        password = rawVal
      } else {
        const buf = Buffer.from(rawVal)
        if (buf.length === 0) {
          skipped += 1
          continue
        }
        const prefix = buf.length >= 3 ? buf.subarray(0, 3).toString('ascii') : ''
        if (prefix === 'v20') {
          v20Blocked = true
          undecryptable += 1
          continue
        }
        if (platform === 'win32' && (prefix === 'v10' || prefix === 'v11')) {
          winV10Blocked = true
          undecryptable += 1
          continue
        }
        const domainCandidates = [row.signon_realm ?? '', row.origin_url ?? '', row.action_url ?? '', origin]
        const decryptOpts = { metaVersion: row.metaVersion, domainCandidates }
        if (platform === 'darwin' && prefix === 'v10' && macKey !== null) {
          password = decryptChromeCbcBlob(buf, macKey, decryptOpts)
        } else if (platform === 'linux' && prefix === 'v10' && linuxV10Key !== null) {
          password = decryptChromeCbcBlob(buf, linuxV10Key, decryptOpts)
        } else if (platform === 'linux' && prefix === 'v11' && linuxV11Key !== null) {
          password = decryptChromeCbcBlob(buf, linuxV11Key, decryptOpts)
        } else if (prefix !== 'v10' && prefix !== 'v11') {
          const plain = buf.toString('utf8')
          if (!plain.includes('\0') && !plain.includes('\uFFFD')) password = plain
        }
      }

      if (password === null) {
        undecryptable += 1
        continue
      }
      if (password === '') {
        skipped += 1
        continue
      }

      const username = (row.username_value ?? '').trim()
      const key = `${origin}\0${username}`
      if (dedup.has(key)) duplicates += 1
      dedup.set(key, { origin, username, password })
    }

    if (v20Blocked) {
      messages.push(
        '检测到 Windows 新版 Chrome 进程绑定加密（v20），外部进程无法直读；请在 Chrome 密码管理器导出 CSV 后点击「CSV 文件」导入',
      )
    } else if (winV10Blocked) {
      messages.push(
        'Windows Chrome 本地加密库（v10 DPAPI / AES-GCM）当前不支持外部免导出直读；请在 Chrome 密码管理器导出 CSV 后点击「CSV 文件」导入',
      )
    } else if (undecryptable > 0) {
      messages.push(`有 ${undecryptable} 条记录无法解密已跳过（可尝试从 Chrome 导出 CSV 补导）`)
    }

    return {
      entries: [...dedup.values()],
      skipped: skipped + undecryptable,
      duplicates,
      undecryptable,
      v20Blocked,
      messages,
    }
  } finally {
    macKey?.fill(0)
    linuxV10Key?.fill(0)
    linuxV11Key?.fill(0)
  }
}
