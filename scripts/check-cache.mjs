/**
 * 确定性内容哈希门禁缓存（`node_modules/.cache/ginko-check/`）：
 * - 单次遍历工作树（同时覆盖已追踪与未追踪文件、空目录增删），对全部相关文件真实字节计算 SHA-256（无 mtime 时钟漂移盲区）；
 * - 全局盐值绑定 Node 版本、平台架构、`pnpm-lock.yaml`、根 `package.json`、各检查工具包版本与编排脚本自身哈希；
 * - 每个门禁任务独立原子落盘 `<cacheDir>/tasks/<safeId>.json`，多进程 / `--only=*` 并发运行零锁争用与覆盖丢失；
 * - 传入 `--no-cache` 或环境变量 `GINKO_NO_CACHE=1` 立即旁路全部缓存并执行完整冷跑。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'

const CACHE_SCHEMA_VERSION = 'ginko-check-cache-v1'
const DEFAULT_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'test-results',
  'release',
  'dist-registry',
  'dist',
  '.data',
  'temp',
])

function toPosix(relPath) {
  return sep === '/' ? relPath : relPath.split(sep).join('/')
}

export function isCacheDisabled(argv = process.argv.slice(2), env = process.env) {
  if (argv.includes('--no-cache')) return true
  const raw = env['GINKO_NO_CACHE']?.trim().toLowerCase()
  return raw === '1' || raw === 'true'
}

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function readToolVersion(root, candidatePackageDirs, pkgName) {
  for (const dir of candidatePackageDirs) {
    const pkgJsonPath = join(root, dir, 'node_modules', pkgName, 'package.json')
    if (existsSync(pkgJsonPath)) {
      try {
        const parsed = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
        return `${pkgName}@${String(parsed.version ?? 'unknown')}`
      } catch {
        // 继续尝试上层目录
      }
    }
  }
  return `${pkgName}@missing`
}

export function createRepoSnapshot(root, options = {}) {
  const ignoredDirs = options.ignoredDirs ?? DEFAULT_IGNORED_DIRS
  const noCache = options.noCache === true
  const candidatePackageDirs = ['.', ...(options.workspaceDirs ?? [])]
  const toolNames = options.toolNames ?? [
    'typescript',
    'vue-tsc',
    'oxlint',
    'oxfmt',
    'dependency-cruiser',
    'vitest',
    'js-yaml',
  ]

  const cacheBaseDir = join(root, 'node_modules', '.cache', 'ginko-check')
  const statIndexFile = join(cacheBaseDir, 'file-digests-v1.json')
  let prevStatIndex = {}
  if (!noCache && existsSync(statIndexFile)) {
    try {
      prevStatIndex = JSON.parse(readFileSync(statIndexFile, 'utf8')) ?? {}
    } catch {
      prevStatIndex = {}
    }
  }
  const nextStatIndex = {}
  let statIndexDirty = false

  function hashRegularFile(absFile, relKey) {
    if (!noCache) {
      const st = statSync(absFile)
      const prev = prevStatIndex[relKey]
      if (
        prev &&
        prev.ino === st.ino &&
        prev.size === st.size &&
        prev.mtimeMs === st.mtimeMs &&
        prev.ctimeMs === st.ctimeMs &&
        typeof prev.sha256 === 'string'
      ) {
        nextStatIndex[relKey] = prev
        return { size: st.size, sha256: prev.sha256 }
      }
      const buf = readFileSync(absFile)
      const digest = sha256Buffer(buf)
      nextStatIndex[relKey] = {
        ino: st.ino,
        size: buf.length,
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs,
        sha256: digest,
      }
      statIndexDirty = true
      return { size: buf.length, sha256: digest }
    }
    const buf = readFileSync(absFile)
    const digest = sha256Buffer(buf)
    const st = statSync(absFile)
    nextStatIndex[relKey] = {
      ino: st.ino,
      size: buf.length,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      sha256: digest,
    }
    statIndexDirty = true
    return { size: buf.length, sha256: digest }
  }

  const entries = []
  const fileDigests = new Map()

  function walk(absDir) {
    const list = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )
    for (const item of list) {
      if (item.name.startsWith('.dist-tmp-') || item.name.startsWith('.dist-old-')) continue
      const full = join(absDir, item.name)
      const rel = toPosix(relative(root, full))
      if (item.isDirectory()) {
        if (ignoredDirs.has(item.name)) continue
        entries.push({ kind: 'dir', rel, size: 0, sha256: '' })
        walk(full)
      } else if (item.isFile()) {
        const { size, sha256: digest } = hashRegularFile(full, rel)
        entries.push({ kind: 'file', rel, size, sha256: digest })
        fileDigests.set(rel, digest)
      } else if (item.isSymbolicLink()) {
        entries.push({ kind: 'symlink', rel, size: 0, sha256: 'symlink' })
      }
    }
  }

  walk(root)

  // 额外显式包含的目录（例如被默认 dist 忽略但特定任务依赖的构建产物目录；缺失时记录 dir-missing）
  for (const extraRelDir of options.includeExplicitDirs ?? []) {
    const normalizedRelDir = toPosix(extraRelDir).replace(/\/+$/, '')
    const absExtra = join(root, normalizedRelDir)
    if (!existsSync(absExtra)) {
      entries.push({ kind: 'dir-missing', rel: normalizedRelDir, size: 0, sha256: 'missing' })
      continue
    }
    entries.push({ kind: 'dir', rel: normalizedRelDir, size: 0, sha256: '' })
    const walkExplicit = (absDir) => {
      const list = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      )
      for (const item of list) {
        if (item.name.endsWith('.map')) continue
        const full = join(absDir, item.name)
        const rel = toPosix(relative(root, full))
        if (item.isDirectory()) {
          entries.push({ kind: 'dir', rel, size: 0, sha256: '' })
          walkExplicit(full)
        } else if (item.isFile()) {
          const { size, sha256: digest } = hashRegularFile(full, rel)
          entries.push({ kind: 'file', rel, size, sha256: digest })
          fileDigests.set(rel, digest)
        } else if (item.isSymbolicLink()) {
          entries.push({ kind: 'symlink', rel, size: 0, sha256: 'symlink' })
        }
      }
    }
    walkExplicit(absExtra)
  }

  if (statIndexDirty || Object.keys(prevStatIndex).length !== Object.keys(nextStatIndex).length) {
    try {
      mkdirSync(cacheBaseDir, { recursive: true })
      const tmp = join(cacheBaseDir, `.file-digests-${String(process.pid)}-${String(Date.now())}.tmp`)
      writeFileSync(tmp, JSON.stringify(nextStatIndex), 'utf8')
      renameSync(tmp, statIndexFile)
    } catch {
      // 忽略索引缓存落盘争用
    }
  }

  entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : a.kind < b.kind ? -1 : 1))

  const saltHash = createHash('sha256')
  saltHash.update(`${CACHE_SCHEMA_VERSION}\0${process.version}\0${process.platform}\0${process.arch}\n`, 'utf8')
  for (const tool of toolNames) {
    saltHash.update(`${readToolVersion(root, candidatePackageDirs, tool)}\n`, 'utf8')
  }
  for (const rootFile of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) {
    saltHash.update(`root:${rootFile}=${fileDigests.get(rootFile) ?? 'missing'}\n`, 'utf8')
  }
  for (const scriptRel of options.orchestratorScripts ?? []) {
    saltHash.update(`orch:${scriptRel}=${fileDigests.get(scriptRel) ?? 'missing'}\n`, 'utf8')
  }
  const envSalt = saltHash.digest('hex')

  function computeTaskDigest({ id, signature, match, extraInputs = [] }) {
    const h = createHash('sha256')
    h.update(`${envSalt}\0${id}\0${signature}\n`, 'utf8')
    for (const extra of extraInputs) {
      h.update(`extra:${extra}\n`, 'utf8')
    }
    for (const entry of entries) {
      if (!match(entry.rel, entry.kind)) continue
      h.update(`${entry.kind}:${entry.rel}:${String(entry.size)}:${entry.sha256}\n`, 'utf8')
    }
    return h.digest('hex')
  }

  return { entries, fileDigests, envSalt, computeTaskDigest }
}

function safeTaskFileName(taskId) {
  return `${taskId.replace(/[^A-Za-z0-9._-]/g, '_')}.json`
}

export function createTaskCache(root, { disabled = false } = {}) {
  const baseDir = join(root, 'node_modules', '.cache', 'ginko-check')
  const tasksDir = join(baseDir, 'tasks')
  mkdirSync(tasksDir, { recursive: true })

  return {
    baseDir,
    disabled,
    clearTransientToolCaches(tsBuildInfoDir) {
      rmSync(join(baseDir, 'depcruise'), { recursive: true, force: true })
      if (tsBuildInfoDir && existsSync(tsBuildInfoDir)) {
        for (const name of readdirSync(tsBuildInfoDir)) {
          if (name.endsWith('.tsbuildinfo')) {
            rmSync(join(tsBuildInfoDir, name), { force: true })
          }
        }
      }
    },
    isHit(taskId, digest) {
      if (disabled || !digest) return false
      const file = join(tasksDir, safeTaskFileName(taskId))
      if (!existsSync(file)) return false
      try {
        const data = JSON.parse(readFileSync(file, 'utf8'))
        return data?.schema === CACHE_SCHEMA_VERSION && data?.id === taskId && data?.digest === digest
      } catch {
        return false
      }
    },
    recordPass(taskId, digest, ms) {
      if (!digest) return
      const target = join(tasksDir, safeTaskFileName(taskId))
      mkdirSync(dirname(target), { recursive: true })
      const tmp = join(tasksDir, `.${safeTaskFileName(taskId)}.${String(process.pid)}.${String(Date.now())}.tmp`)
      const payload = {
        schema: CACHE_SCHEMA_VERSION,
        id: taskId,
        digest,
        ms,
        updatedAt: new Date().toISOString(),
      }
      writeFileSync(tmp, `${JSON.stringify(payload)}\n`, 'utf8')
      renameSync(tmp, target)
    },
  }
}
