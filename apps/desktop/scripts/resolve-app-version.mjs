/**
 * 产品版本：最近的 git tag（`git describe --tags --abbrev=0`，去掉前导 `v`）。
 *
 * 三个打包脚本与未打包的 main 共用这一份。没有 git / 没有标签时回退调用方给的
 * `fallback`（默认 `0.3.0`，即 `apps/desktop/package.json` 的占位版本）。
 * 已打包应用不走这里：安装包里没有 `.git`，版本在打包时写进 staging 的 package.json，
 * 运行时读 `app.getVersion()`。
 */
import { execFileSync } from 'node:child_process'

export const APP_VERSION_FALLBACK = '0.3.0'
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

function normalizeSemver(raw) {
  const normalized = raw.trim().replace(/^v/, '')
  return SEMVER_PATTERN.test(normalized) ? normalized : null
}

/**
 * @param {{ cwd: string; explicit?: string; fallback?: string }} options
 * `explicit` 为字符串时校验为合法 semver（去掉前导 `v`），非法直接报错；未传则取最近 `v*` semver tag。
 * @returns {string}
 */
export function resolveAppVersion({ cwd, explicit, fallback = APP_VERSION_FALLBACK }) {
  if (typeof explicit === 'string') {
    const parsed = normalizeSemver(explicit)
    if (parsed === null) {
      throw new Error(`无效版本号（--version）："${explicit}"，期望格式如 0.2.1-alpha.4`)
    }
    return parsed
  }
  try {
    const tag = execFileSync('git', ['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*.[0-9]*.[0-9]*'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    const parsed = normalizeSemver(tag)
    if (parsed !== null) return parsed
  } catch {
    // 没有 git，或当前目录及其父目录没有任何匹配版本 tag
  }
  return fallback
}
