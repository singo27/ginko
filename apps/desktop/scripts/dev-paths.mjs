/**
 * 开发态目录与端口约定（`dev.mjs` / `dev-store.mjs` / `logs.mjs` 共用）。
 *
 * 与生产安装版物理隔离：
 * - `userData`：`Ginko-Dev`（macOS `~/Library/Application Support/Ginko-Dev`、
 *   Linux `${XDG_CONFIG_HOME:-~/.config}/Ginko-Dev`、Windows `%APPDATA%\Ginko-Dev`）；
 * - 本地开发商店缓存（Ed25519 开发密钥、已签静态源与 seq）：系统 Cache 目录下 `Ginko-Dev/dev-store`，
 *   保持 `userData` 纯净且不污染 Git 工作区。
 */
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export const DEV_APP_DIR_NAME = 'Ginko-Dev'
export const DEFAULT_DEV_MCP_HTTP_PORT = '47822'
export const DEFAULT_DEV_STORE_PORT = 8787

/**
 * 解析开发态独立 `userData` 目录（`Ginko-Dev`）。
 * @param {{ platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; home?: string }} [options]
 * @returns {string}
 */
export function resolveDevUserDataDir(options = {}) {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', DEV_APP_DIR_NAME)
  if (platform === 'win32') return join(env.APPDATA ?? join(home, 'AppData', 'Roaming'), DEV_APP_DIR_NAME)
  return join(env.XDG_CONFIG_HOME ?? join(home, '.config'), DEV_APP_DIR_NAME)
}

/**
 * 解析开发态缓存目录（存放本地开发 Ed25519 密钥与构建出的静态商店产物）。
 * @param {{ platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; home?: string }} [options]
 * @returns {string}
 */
export function resolveDevCacheDir(options = {}) {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  if (platform === 'darwin') return join(home, 'Library', 'Caches', DEV_APP_DIR_NAME)
  if (platform === 'win32') {
    return join(env.LOCALAPPDATA ?? env.APPDATA ?? join(home, 'AppData', 'Local'), DEV_APP_DIR_NAME)
  }
  return join(env.XDG_CACHE_HOME ?? join(home, '.cache'), DEV_APP_DIR_NAME)
}

/**
 * 校验 `--fresh` 待清空目录是否安全（禁止清空生产 `Ginko` 或根/家目录）。
 * @param {string} targetDir
 * @param {{ platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; home?: string }} [options]
 * @returns {boolean}
 */
export function isSafeDevResetDir(targetDir, options = {}) {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const resolved = resolve(targetDir)
  const prodDir =
    platform === 'darwin'
      ? join(home, 'Library', 'Application Support', 'Ginko')
      : platform === 'win32'
        ? join(env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'Ginko')
        : join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'Ginko')
  if (resolved === resolve(prodDir)) return false
  if (resolved === resolve(home) || resolved === resolve('/')) return false
  return true
}
