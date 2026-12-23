/**
 * 产品版本：最近的 git tag（`git describe --tags --abbrev=0`，去掉前导 `v`）。
 *
 * 三个打包脚本与未打包的 main 共用这一份。没有 git / 没有标签时回退调用方给的
 * `fallback`（默认 `0.4.0`，即 `apps/desktop/package.json` 的占位版本）。
 * 已打包应用不走这里：安装包里没有 `.git`，版本在打包时写进 staging 的 package.json，
 * 运行时读 `app.getVersion()`。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export const APP_VERSION_FALLBACK = '0.4.0'
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

function normalizeSemver(raw) {
  const normalized = raw.trim().replace(/^v/, '')
  return SEMVER_PATTERN.test(normalized) ? normalized : null
}

/**
 * 解析包含 `startDir` 的 `.git` 实际目录（支持普通仓库与 git worktree `.git` 文件指针）。
 * @param {string} startDir
 * @returns {string | null}
 */
function findGitDir(startDir) {
  let current = resolve(startDir)
  for (let depth = 0; depth < 12; depth += 1) {
    const dotGit = join(current, '.git')
    if (existsSync(dotGit)) {
      try {
        const st = statSync(dotGit)
        if (st.isDirectory()) return dotGit
        if (st.isFile()) {
          const raw = readFileSync(dotGit, 'utf8').trim()
          const prefix = 'gitdir:'
          if (raw.toLowerCase().startsWith(prefix)) {
            const target = resolve(current, raw.slice(prefix.length).trim())
            if (existsSync(target)) return target
          }
        }
      } catch {
        return null
      }
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return null
}

/**
 * 轻量读取 `.git` 引用状态指纹（零子进程）：覆盖 `HEAD`、`packed-refs` 与 `refs/tags`。
 * 若启动时指纹与构建期一致，可直接复用构建期内联的最近 semver tag，省去同步 `git describe` 子进程开销；
 * 一旦新建/移动 tag 或切换分支立即失效回退实时 `git describe`。
 *
 * @param {string} cwd
 * @returns {string | null}
 */
export function readGitRefsStamp(cwd) {
  const gitDir = findGitDir(cwd)
  if (gitDir === null) return null
  try {
    const commonDirFile = join(gitDir, 'commondir')
    const commonDir = existsSync(commonDirFile) ? resolve(gitDir, readFileSync(commonDirFile, 'utf8').trim()) : gitDir
    const headPath = join(gitDir, 'HEAD')
    const headContent = existsSync(headPath) ? readFileSync(headPath, 'utf8').trim() : ''
    let resolvedHeadSha = ''
    if (headContent.startsWith('ref:')) {
      const refRel = headContent.slice('ref:'.length).trim()
      const refFile = join(commonDir, refRel)
      if (existsSync(refFile)) resolvedHeadSha = readFileSync(refFile, 'utf8').trim()
    }
    const packedPath = join(commonDir, 'packed-refs')
    const packedStamp = existsSync(packedPath)
      ? (() => {
          const st = statSync(packedPath)
          return `${st.size}:${Math.trunc(st.mtimeMs)}`
        })()
      : 'none'
    const tagsDir = join(commonDir, 'refs', 'tags')
    let tagsStamp = 'none'
    if (existsSync(tagsDir)) {
      const dirSt = statSync(tagsDir)
      const names = readdirSync(tagsDir).sort()
      const parts = names.map((name) => {
        try {
          const st = statSync(join(tagsDir, name))
          return `${name}@${st.size}:${Math.trunc(st.mtimeMs)}`
        } catch {
          return name
        }
      })
      tagsStamp = `${Math.trunc(dirSt.mtimeMs)}[${parts.join(',')}]`
    }
    return `v1|${headContent}|${resolvedHeadSha}|${packedStamp}|${tagsStamp}`
  } catch {
    return null
  }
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
