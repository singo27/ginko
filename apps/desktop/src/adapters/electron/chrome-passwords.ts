/**
 * Chrome 密码导入适配层（直接读取本地 `Login Data` / `Login Data For Account` + 通用 CSV 兜底）。
 *
 * 线程与职责划分（`docs/design/architecture.md` §3）：
 * - `main` 线程仅保留 OS 钥匙串读取（macOS `security` / Linux `secret-tool`）与上游 `safeStorage` 加密入库；
 * - SQLite `Login Data` + WAL 临时复制、`DatabaseSync` 扫描、`pbkdf2Sync` 密钥派生与 AES-128-CBC 密文解密
 *   全部卸载至 `chrome-passwords-worker.ts`（`worker_threads`），并在受限/模拟单测环境下提供干净的进程内回退。
 */
import { execFile } from 'node:child_process'
import { createDecipheriv, pbkdf2Sync } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Worker } from 'node:worker_threads'
import {
  normalizeImportedCredentialOrigin,
  parseChromePasswordsCsv,
  type ImportedPasswordEntry,
} from '@ginko/browser-core'
import { readChromeLoginDatabasesOffThread } from '../chrome-passwords-worker'

const CHROME_SALT = 'saltysalt'
const CHROME_MAC_ITERATIONS = 1003
const CHROME_LINUX_ITERATIONS = 1
const CHROME_KEY_BYTES = 16
const CHROME_CBC_IV = Buffer.alloc(16, 0x20)
export const MAX_PASSWORDS_CSV_BYTES = 16 * 1024 * 1024

export type ChromeLoginDbReadResult = {
  entries: ImportedPasswordEntry[]
  skipped: number
  duplicates: number
  undecryptable: number
  v20Blocked: boolean
  messages: string[]
}

export type ChromePasswordReaderDeps = {
  platform?: NodeJS.Platform
  readMacKeychainSecret?: () => Promise<string | null>
  readLinuxSecret?: () => Promise<string | null>
  /** 可选钩子：观测 worker 线程 ID（`threadId > 0` 表示已卸载到独立工作线程）。 */
  onWorkerSpawned?: (threadId: number) => void
  /** 仅单测模拟 worker 创建失败回退路径用。 */
  createWorker?: (script: string, options: { eval: true; workerData: unknown }) => Worker
}

function execFileStdout(cmd: string, args: readonly string[], timeoutMs = 30_000): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, [...args], { encoding: 'utf8', timeout: timeoutMs }, (error, stdout) => {
      if (error !== null) {
        resolve(null)
        return
      }
      const trimmed = stdout.replace(/[\r\n]+$/, '')
      resolve(trimmed === '' ? null : trimmed)
    })
  })
}

async function defaultReadMacKeychainSecret(): Promise<string | null> {
  const withAccount = await execFileStdout('security', [
    'find-generic-password',
    '-w',
    '-s',
    'Chrome Safe Storage',
    '-a',
    'Chrome',
  ])
  if (withAccount !== null) return withAccount
  return execFileStdout('security', ['find-generic-password', '-w', '-s', 'Chrome Safe Storage'])
}

async function defaultReadLinuxSecret(): Promise<string | null> {
  const chrome = await execFileStdout('secret-tool', ['lookup', 'application', 'chrome'], 5_000)
  if (chrome !== null) return chrome
  return execFileStdout('secret-tool', ['lookup', 'application', 'chromium'], 5_000)
}

/** 派生 Chrome macOS / Linux v10/v11 AES-128-CBC 密钥（纯加密原语，可单测）。 */
export function deriveChromeAes128Key(secret: string, iterations: number): Buffer {
  return pbkdf2Sync(Buffer.from(secret, 'utf8'), CHROME_SALT, iterations, CHROME_KEY_BYTES, 'sha1')
}

/** 解密单条 Chrome macOS/Linux `v10`/`v11` AES-128-CBC 密文；非法/损坏返回 null。 */
export function decryptChromeCbcBlob(blob: Uint8Array, key: Buffer): string | null {
  const buf = Buffer.from(blob)
  if (buf.length <= 3) return null
  const prefix = buf.subarray(0, 3).toString('ascii')
  if (prefix !== 'v10' && prefix !== 'v11') return null
  const ciphertext = buf.subarray(3)
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) return null
  try {
    const decipher = createDecipheriv('aes-128-cbc', key, CHROME_CBC_IV)
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    const text = plain.toString('utf8')
    if (text.includes('\0') || text.includes('\uFFFD')) return null
    return text
  } catch {
    return null
  }
}

/** 从 Chrome User Data 目录发现全部 Profile 的 `Login Data` 与 `Login Data For Account` 路径。 */
export function discoverChromeLoginDbPaths(chromeUserDataDirs: readonly string[]): string[] {
  const found: string[] = []
  const seen = new Set<string>()
  const addIfExists = (filePath: string) => {
    if (!seen.has(filePath) && existsSync(filePath)) {
      seen.add(filePath)
      found.push(filePath)
    }
  }

  for (const userDataDir of chromeUserDataDirs) {
    if (!existsSync(userDataDir)) continue
    const profileDirs: string[] = []
    const localStatePath = join(userDataDir, 'Local State')
    if (existsSync(localStatePath)) {
      try {
        const parsed = JSON.parse(readFileSync(localStatePath, 'utf8')) as {
          profile?: { info_cache?: Record<string, unknown> }
        }
        const cache = parsed.profile?.info_cache
        if (cache !== undefined && typeof cache === 'object') {
          for (const dirName of Object.keys(cache)) {
            if (dirName.trim() !== '') profileDirs.push(dirName)
          }
        }
      } catch {
        // Local State 损坏时回退常见默认目录
      }
    }
    for (const fallback of ['Default', 'Profile 1', 'Profile 2', 'Profile 3', 'Profile 4', 'Profile 5']) {
      if (!profileDirs.includes(fallback)) profileDirs.push(fallback)
    }
    for (const profileDir of profileDirs) {
      addIfExists(join(userDataDir, profileDir, 'Login Data'))
      addIfExists(join(userDataDir, profileDir, 'Login Data For Account'))
    }
  }

  return found
}

/** 获取当前 OS 下 Chrome 默认 User Data 根目录列表。 */
export function defaultChromeUserDataDirs(
  paths: { appData: string; home: string },
  platform = process.platform,
): string[] {
  if (platform === 'darwin') {
    return [join(paths.appData, 'Google', 'Chrome')]
  }
  if (platform === 'win32') {
    return [join(paths.home, 'AppData', 'Local', 'Google', 'Chrome', 'User Data')]
  }
  return [join(paths.home, '.config', 'google-chrome'), join(paths.home, '.config', 'chromium')]
}

type RawLoginRow = {
  origin_url: string | null
  action_url: string | null
  username_value: string | null
  password_value: Uint8Array | Buffer | string | null
}

function readRawLoginRowsFallback(dbPath: string): RawLoginRow[] {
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
      const stmt = db.prepare(
        'SELECT origin_url, action_url, username_value, password_value FROM logins WHERE blacklisted_by_user = 0',
      )
      return stmt.all() as RawLoginRow[]
    } finally {
      db.close()
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

async function readChromeLoginDatabasesFallback(
  dbPaths: readonly string[],
  platform: NodeJS.Platform,
  requestSecret: () => Promise<string | null>,
): Promise<ChromeLoginDbReadResult> {
  const messages: string[] = []
  const rawRows: RawLoginRow[] = []

  for (const dbPath of dbPaths) {
    try {
      rawRows.push(...readRawLoginRowsFallback(dbPath))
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

    const dedup = new Map<string, ImportedPasswordEntry>()
    let skipped = 0
    let duplicates = 0
    let undecryptable = 0
    let v20Blocked = false

    for (const row of rawRows) {
      const origin =
        normalizeImportedCredentialOrigin(row.origin_url ?? '') ??
        normalizeImportedCredentialOrigin(row.action_url ?? '')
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
        if (platform === 'darwin' && prefix === 'v10' && macKey !== null) {
          password = decryptChromeCbcBlob(buf, macKey)
        } else if (platform === 'linux' && prefix === 'v10' && linuxV10Key !== null) {
          password = decryptChromeCbcBlob(buf, linuxV10Key)
        } else if (platform === 'linux' && prefix === 'v11' && linuxV11Key !== null) {
          password = decryptChromeCbcBlob(buf, linuxV11Key)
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

/**
 * 读取并解密指定的一组 Chrome `Login Data` SQLite 文件（默认卸载到 `worker_threads` 执行，
 * OS 钥匙串授权读取保留在 `main`；若单测环境禁用/模拟 Worker 失败则无损回退）。
 */
export async function readChromeLoginDatabases(
  dbPaths: readonly string[],
  deps: ChromePasswordReaderDeps = {},
): Promise<ChromeLoginDbReadResult> {
  const platform = deps.platform ?? process.platform
  const requestSecret = async (): Promise<string | null> => {
    if (platform === 'darwin') {
      return (deps.readMacKeychainSecret ?? defaultReadMacKeychainSecret)()
    }
    if (platform === 'linux') {
      return (deps.readLinuxSecret ?? defaultReadLinuxSecret)()
    }
    return null
  }

  if (dbPaths.length === 0) {
    return {
      entries: [],
      skipped: 0,
      duplicates: 0,
      undecryptable: 0,
      v20Blocked: false,
      messages: ['Chrome 本地密码库中没有已保存的网页密码'],
    }
  }

  try {
    return await readChromeLoginDatabasesOffThread({
      dbPaths,
      platform,
      requestSecret,
      ...(deps.onWorkerSpawned !== undefined ? { onWorkerSpawned: deps.onWorkerSpawned } : {}),
      ...(deps.createWorker !== undefined ? { createWorker: deps.createWorker } : {}),
    })
  } catch {
    return readChromeLoginDatabasesFallback(dbPaths, platform, requestSecret)
  }
}

/** 读取并解析本地密码 CSV 文件（限制最大体积防止主线程同步解析超大文件阻塞）。 */
export function readChromePasswordsCsvFile(filePath: string, maxBytes = MAX_PASSWORDS_CSV_BYTES) {
  const stat = statSync(filePath)
  if (!stat.isFile()) {
    throw new Error('所选路径不是普通文件')
  }
  if (stat.size > maxBytes) {
    throw new Error(`CSV 文件过大（超过 ${Math.round(maxBytes / (1024 * 1024))} MB 上限）`)
  }
  const content = readFileSync(filePath, 'utf8')
  return parseChromePasswordsCsv(content)
}
