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
import { posix, win32 } from 'node:path'

export const DEV_APP_DIR_NAME = 'Ginko-Dev'
export const DEFAULT_DEV_MCP_HTTP_PORT = '47822'
export const DEFAULT_DEV_STORE_PORT = 8787

function pathApiFor(platform) {
  return platform === 'win32' ? win32 : posix
}

/**
 * 解析开发态独立 `userData` 目录（`Ginko-Dev`）。
 * @param {{ platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; home?: string }} [options]
 * @returns {string}
 */
export function resolveDevUserDataDir(options = {}) {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const pathApi = pathApiFor(platform)
  if (platform === 'darwin') return pathApi.join(home, 'Library', 'Application Support', DEV_APP_DIR_NAME)
  if (platform === 'win32')
    return pathApi.join(env.APPDATA ?? pathApi.join(home, 'AppData', 'Roaming'), DEV_APP_DIR_NAME)
  return pathApi.join(env.XDG_CONFIG_HOME ?? pathApi.join(home, '.config'), DEV_APP_DIR_NAME)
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
  const pathApi = pathApiFor(platform)
  if (platform === 'darwin') return pathApi.join(home, 'Library', 'Caches', DEV_APP_DIR_NAME)
  if (platform === 'win32') {
    return pathApi.join(env.LOCALAPPDATA ?? env.APPDATA ?? pathApi.join(home, 'AppData', 'Local'), DEV_APP_DIR_NAME)
  }
  return pathApi.join(env.XDG_CACHE_HOME ?? pathApi.join(home, '.cache'), DEV_APP_DIR_NAME)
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
  const pathApi = pathApiFor(platform)
  const resolved = pathApi.resolve(targetDir)
  const prodDir =
    platform === 'darwin'
      ? pathApi.join(home, 'Library', 'Application Support', 'Ginko')
      : platform === 'win32'
        ? pathApi.join(env.APPDATA ?? pathApi.join(home, 'AppData', 'Roaming'), 'Ginko')
        : pathApi.join(env.XDG_CONFIG_HOME ?? pathApi.join(home, '.config'), 'Ginko')
  if (resolved === pathApi.resolve(prodDir)) return false
  if (resolved === pathApi.resolve(home) || resolved === pathApi.resolve('/')) return false
  return true
}
