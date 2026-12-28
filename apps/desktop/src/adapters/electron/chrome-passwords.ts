/**
 * Chrome 密码导入适配层（直接读取本地 `Login Data` / `Login Data For Account` + 通用 CSV 兜底）。
 * 共享解密核心收口于 `../workers/chrome-passwords-core.ts`，默认在独立编译工作线程执行。
 */
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Worker } from 'node:worker_threads'
import { parseChromePasswordsCsv, type ImportedPasswordEntry } from '@ginko/browser-core'
import { readChromeLoginDatabasesOffThread } from '../chrome-passwords-worker'
import {
  decryptChromeCbcBlob,
  deriveChromeAes128Key,
  processChromeLoginDatabases,
  stripChrome130DomainHashPrefix,
} from '../workers/chrome-passwords-core'

export { decryptChromeCbcBlob, deriveChromeAes128Key, stripChrome130DomainHashPrefix }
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
  createWorker?: (scriptPath: string, options: { workerData: unknown }) => Worker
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
    return processChromeLoginDatabases(dbPaths, platform, requestSecret)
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
