/**
 * `pnpm run dev` 非壳层源码增量重编规划器与监听器。
 *
 * 壳层（`apps/desktop/src/shell/**`）继续走 Vite HMR；其余入口（main / preload / shield /
 * plugin-preload / probe / pages / mcp）由本模块按改动路径精确映射到 `build.mjs --only=<ids>`，
 * 增量重编完成后由开发者在终端按 `r` 手动重启 Electron（避免写代码过程中窗口反复闪现）。
 */
import { execFile } from 'node:child_process'
import { existsSync, readdirSync, watch } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** 启动 `pnpm run dev` 前必须齐全的 `dist/` 核心产物（缺任一即自动补编一次）。 */
export const REQUIRED_DEV_DIST_FILES = [
  'dist/electron/main.cjs',
  'dist/electron/preload.cjs',
  'dist/electron/shield.cjs',
  'dist/electron/plugin-preload.cjs',
  'dist/electron/probe.cjs',
  'dist/electron/socks5-loopback-worker.cjs',
  'dist/electron/chrome-passwords-worker.cjs',
  'dist/electron/chrome-history-worker.cjs',
  'dist/electron/image-codec-worker.cjs',
  'dist/pages/start/index.html',
  'dist/pages/assets/start.js',
  'dist/mcp/ginko-mcp.cjs',
  'dist/mcp/ginko-cli.cjs',
  'dist/build/tray-icon.png',
]

/**
 * 检查 `apps/desktop/dist/` 是否具备 `pnpm run dev` 所需的全部非壳层产物。
 * @param {string} desktopRoot
 * @returns {string[]} 缺失文件相对路径列表（空数组表示齐全）
 */
export function findMissingDevDistFiles(desktopRoot) {
  return REQUIRED_DEV_DIST_FILES.filter((rel) => !existsSync(join(desktopRoot, rel)))
}

/**
 * 根据相对 monorepo 根目录（`v2/`）的变更路径，归类需要增量重编的 `build.mjs` job id 列表。
 * 返回空数组表示该改动由壳层 HMR 处理或无需重编。
 *
 * @param {string} rawRelPath
 * @returns {string[]}
 */
export function classifyChangedBuildJobs(rawRelPath) {
  const rel = rawRelPath.replaceAll('\\', '/').replace(/^\/+/, '')
  if (rel === '' || rel.includes('/node_modules/') || rel.includes('/dist/') || rel.includes('/tests/')) {
    return []
  }
  if (rel.endsWith('.md') || rel.endsWith('.tsbuildinfo')) return []

  if (rel.startsWith('apps/desktop/src/shell/')) return []
  if (rel.startsWith('apps/desktop/src/main/')) return ['main']
  if (rel.startsWith('apps/desktop/src/adapters/workers/socks5-')) return ['main', 'socks5-loopback-worker']
  if (rel.startsWith('apps/desktop/src/adapters/workers/chrome-passwords')) return ['main', 'chrome-passwords-worker']
  if (rel.startsWith('apps/desktop/src/adapters/workers/chrome-history')) return ['main', 'chrome-history-worker']
  if (rel.startsWith('apps/desktop/src/adapters/workers/image-codec')) return ['main', 'image-codec-worker']
  if (rel.startsWith('apps/desktop/src/adapters/')) return ['main']
  if (rel.startsWith('apps/desktop/src/preload/shell.')) return ['preload']
  if (rel.startsWith('apps/desktop/src/preload/shield.')) return ['shield']
  if (rel.startsWith('apps/desktop/src/preload/plugin.')) return ['plugin-preload']
  if (rel.startsWith('apps/desktop/src/preload/')) return ['preload', 'shield', 'plugin-preload']
  if (rel.startsWith('apps/desktop/src/probe/')) return ['probe']
  if (rel.startsWith('apps/desktop/src/mcp/')) return ['mcp', 'cli', 'main']
  if (rel.startsWith('apps/desktop/src/pages/')) return ['pages']

  if (rel.startsWith('packages/plugin-sdk/src/') || rel.startsWith('packages/desktop-contracts/src/')) {
    return ['main', 'preload', 'shield', 'plugin-preload', 'probe', 'mcp', 'cli']
  }
  if (rel.startsWith('packages/browser-core/src/') || rel.startsWith('packages/control-plane/src/')) {
    return ['main']
  }

  return []
}

/**
 * @param {string} root
 * @param {string[]} [out]
 */
function collectWatchDirs(root, out = []) {
  if (!existsSync(root)) return out
  out.push(root)
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist') continue
    collectWatchDirs(join(root, entry.name), out)
  }
  return out
}

/**
 * 调用 `apps/desktop/scripts/build.mjs` 执行全量或 `--only=<jobs>` 增量构建。
 * @param {{ desktopRoot: string; onlyJobs?: readonly string[] }} options
 */
export async function runDesktopBuild({ desktopRoot, onlyJobs }) {
  const buildScript = join(desktopRoot, 'scripts', 'build.mjs')
  const args = [buildScript]
  if (onlyJobs !== undefined && onlyJobs.length > 0) {
    args.push(`--only=${onlyJobs.join(',')}`)
  }
  const startedAt = Date.now()
  await execFileAsync(process.execPath, args, {
    cwd: desktopRoot,
    maxBuffer: 10 * 1024 * 1024,
  })
  return { durationMs: Date.now() - startedAt }
}

/**
 * 监听非壳层源码变更，防抖合并受影响入口并自动执行增量重编（不自动杀 Electron，交由终端 `r` 手动重启）。
 *
 * @param {{
 *   monorepoRoot: string
 *   desktopRoot: string
 *   onRebuildStart?: (jobs: string[]) => void
 *   onRebuildDone?: (info: { jobs: string[]; durationMs: number; needsRestart: boolean }) => void
 *   onRebuildError?: (info: { jobs: string[]; error: unknown }) => void
 * }} options
 */
export function startNonShellWatcher(options) {
  const monorepoRoot = resolve(options.monorepoRoot)
  const desktopRoot = resolve(options.desktopRoot)
  const watchRoots = [
    join(desktopRoot, 'src'),
    join(monorepoRoot, 'packages', 'plugin-sdk', 'src'),
    join(monorepoRoot, 'packages', 'desktop-contracts', 'src'),
    join(monorepoRoot, 'packages', 'browser-core', 'src'),
    join(monorepoRoot, 'packages', 'control-plane', 'src'),
  ].filter((dir) => existsSync(dir))

  /** @type {Set<string>} */
  const pendingJobs = new Set()
  let debounceTimer = null
  let building = false
  let rerunAfterBuild = false
  let closed = false

  const flushBuild = async () => {
    if (closed) return
    if (building) {
      rerunAfterBuild = true
      return
    }
    if (pendingJobs.size === 0) return
    const jobs = [...pendingJobs].sort()
    pendingJobs.clear()
    building = true
    options.onRebuildStart?.(jobs)
    try {
      const { durationMs } = await runDesktopBuild({ desktopRoot, onlyJobs: jobs })
      // 仅 `pages` 变化通常刷新页面即可，其它入口（main/preload/shield/probe/data/mcp）需要重启 Electron
      const needsRestart = jobs.some((job) => job !== 'pages')
      options.onRebuildDone?.({ jobs, durationMs, needsRestart })
    } catch (error) {
      options.onRebuildError?.({ jobs, error })
    } finally {
      building = false
      if (!closed && (rerunAfterBuild || pendingJobs.size > 0)) {
        rerunAfterBuild = false
        void flushBuild()
      }
    }
  }

  const handleFsChange = (baseDir, filename) => {
    if (closed || typeof filename !== 'string') return
    const full = join(baseDir, filename)
    const rel = relative(monorepoRoot, full).split(sep).join('/')
    const jobs = classifyChangedBuildJobs(rel)
    if (jobs.length === 0) return
    for (const job of jobs) pendingJobs.add(job)
    if (debounceTimer !== null) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      void flushBuild()
    }, 250)
  }

  /** @type {import('node:fs').FSWatcher[]} */
  const watchers = []
  for (const root of watchRoots) {
    try {
      watchers.push(watch(root, { recursive: true }, (_event, filename) => handleFsChange(root, filename)))
    } catch {
      for (const dir of collectWatchDirs(root)) {
        watchers.push(watch(dir, (_event, filename) => handleFsChange(dir, filename)))
      }
    }
  }

  return {
    close() {
      closed = true
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer)
        debounceTimer = null
      }
      for (const watcher of watchers) {
        try {
          watcher.close()
        } catch {
          /* 忽略关闭异常 */
        }
      }
      watchers.length = 0
    },
  }
}
