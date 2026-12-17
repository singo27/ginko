#!/usr/bin/env node
/**
 * 一次性构建 main + preload + 拦截层 preload + 插件窄桥 preload + 页面探针
 * + ginko-mcp 薄桥 + 内置页面 + 壳层（E2E 与本地启动都先跑这一个命令）。
 *
 * main / preload / shield / plugin-preload 分四次单入口构建：Electron 沙箱 preload 不支持共享 chunk
 * （详见 `vite.main.config.ts` 头部说明）。
 *
 * 用法：仓库根 `pnpm run build`（或本目录 `node scripts/build.mjs`）
 */
import { fork } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { availableParallelism } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const scriptPath = fileURLToPath(import.meta.url)
const repoRoot = join(dirname(scriptPath), '..')
const isWorkerProcess = process.argv.includes('--build-worker')
if (!isWorkerProcess) {
  process.chdir(repoRoot)
}

/** main / preload / shield / 探针的产物都是自包含单文件：顶层 require 只允许 electron 与 node 内建。 */
const NODE_BUILTINS = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)])

/** `dist/electron` 下必须齐全的 5 个单文件 CJS 产物。 */
const REQUIRED_ELECTRON_BUNDLES = ['main.cjs', 'preload.cjs', 'shield.cjs', 'plugin-preload.cjs', 'probe.cjs']
/** `dist/mcp` 下必须齐全的 2 个零外部依赖 CJS 产物。 */
const REQUIRED_MCP_BUNDLES = ['ginko-mcp.cjs', 'ginko-cli.cjs']

/**
 * 发布阻断守卫：打包 staging 不带 node_modules，任何被 Vite 外部化的运行时依赖
 * 都会让 dmg/AppImage 启动时 `MODULE_NOT_FOUND`。`pnpm run check` 不打包，因此在这里兜住。
 */
function assertSelfContainedBundles() {
  const electronDir = join(repoRoot, 'dist', 'electron')
  const entries = readdirSync(electronDir).filter((name) => name.endsWith('.cjs'))
  if (entries.length === 0) throw new Error('[build] dist/electron 下没有构建产物')
  for (const required of REQUIRED_ELECTRON_BUNDLES) {
    if (!entries.includes(required)) {
      throw new Error(`[build] 缺少 dist/electron/${required}：构建产物不完整`)
    }
  }
  for (const entry of entries) {
    const source = readFileSync(join(electronDir, entry), 'utf8')
    for (const match of source.matchAll(/\brequire\("([^"]+)"\)/g)) {
      const specifier = match[1]
      if (specifier === undefined) continue
      if (specifier === 'electron' || NODE_BUILTINS.has(specifier)) continue
      throw new Error(
        `[build] ${entry} 顶层 require("${specifier}") 不是 electron / node 内建：` +
          `打包版会 MODULE_NOT_FOUND。请在对应 vite 配置的 ssr.noExternal 内联该依赖。`,
      )
    }
  }
}

function assertSelfContainedMcpBundles() {
  const mcpDir = join(repoRoot, 'dist', 'mcp')
  const entries = readdirSync(mcpDir).filter((name) => name.endsWith('.cjs'))
  for (const required of REQUIRED_MCP_BUNDLES) {
    if (!entries.includes(required)) {
      throw new Error(`[build] 缺少 dist/mcp/${required}：MCP / CLI 产物不完整`)
    }
    const source = readFileSync(join(mcpDir, required), 'utf8')
    for (const match of source.matchAll(/\brequire\("([^"]+)"\)/g)) {
      const specifier = match[1]
      if (specifier === undefined || NODE_BUILTINS.has(specifier)) continue
      throw new Error(
        `[build] dist/mcp/${required} 顶层 require("${specifier}") 不是 node 内建模块：` +
          '打包态无 node_modules，请在 vite.mcp.config.ts 内联该依赖。',
      )
    }
  }
}

/**
 * 9 个输出互不重叠的 Vite 构建入口，按长耗时优先排列以压低并行尾延迟：
 * - `dist/electron/*.cjs` 的 5 个单文件产物（`emptyOutDir: false`）共用预先清空并建好的目录；
 * - `dist/shell`、`dist/pages` 独占目录；`dist/mcp` 产出 `ginko-mcp.cjs` 与 `ginko-cli.cjs`。
 */
const BUILD_JOBS = [
  { id: 'shell', label: 'shell renderer', configFile: 'vite.shell.config.ts' },
  { id: 'main', label: 'main', configFile: 'vite.main.config.ts', mainEntry: 'main' },
  { id: 'probe', label: 'page probe (sandboxed preload, single-file CJS)', configFile: 'vite.probe.config.ts' },
  { id: 'pages', label: 'internal browser pages', configFile: 'vite.pages.config.ts' },
  { id: 'preload', label: 'preload', configFile: 'vite.main.config.ts', mainEntry: 'preload' },
  { id: 'shield', label: 'shield', configFile: 'vite.main.config.ts', mainEntry: 'shield' },
  {
    id: 'plugin-preload',
    label: 'plugin-preload (sandboxed preload, single-file CJS)',
    configFile: 'vite.main.config.ts',
    mainEntry: 'plugin-preload',
  },
  { id: 'mcp', label: 'ginko-mcp thin bridge', configFile: 'vite.mcp.config.ts', mcpEntry: 'mcp' },
  { id: 'cli', label: 'ginko CLI', configFile: 'vite.mcp.config.ts', mcpEntry: 'cli' },
]

/** 解析可选 `--only=main,pages` 增量构建过滤参数（未传则返回 null，表示全量构建）。 */
function parseOnlyJobs(argv) {
  const onlyArg = argv.find((arg) => arg.startsWith('--only='))
  if (onlyArg === undefined) return null
  const requested = onlyArg
    .slice('--only='.length)
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '')
  if (requested.length === 0) throw new Error('[build] --only 不能为空')
  const byId = new Map(BUILD_JOBS.map((job) => [job.id, job]))
  const selected = []
  for (const id of requested) {
    const job = byId.get(id)
    if (job === undefined) {
      throw new Error(`[build] 未知构建入口：${id}（可选：${[...byId.keys()].join(', ')}）`)
    }
    if (!selected.includes(job)) selected.push(job)
  }
  return selected
}

async function runSingleBuildJob(job) {
  if (job.mainEntry !== undefined) {
    process.env.GINKO_MAIN_ENTRY = job.mainEntry
  } else {
    delete process.env.GINKO_MAIN_ENTRY
  }
  if (job.mcpEntry !== undefined) {
    process.env.GINKO_MCP_ENTRY = job.mcpEntry
  } else {
    delete process.env.GINKO_MCP_ENTRY
  }
  const jobStartedAt = Date.now()
  await build({
    configFile: join(repoRoot, job.configFile),
    logLevel: 'warn',
  })
  return Date.now() - jobStartedAt
}

async function runBuildJobsParallel(jobs) {
  // 4 个长驻构建子进程足以饱和重入口（shell / main / probe）并复用热 Vite 实例消化短入口，避免 9 份 Vite 冷加载争抢 CPU。
  const concurrency = Math.min(jobs.length, 4, Math.max(1, availableParallelism()))
  if (concurrency <= 1) {
    for (const job of jobs) {
      console.log(`[build] ${job.label} ...`)
      const ms = await runSingleBuildJob(job)
      console.log(`[build] ✓ ${job.label} (${ms}ms)`)
    }
    return
  }

  let nextIndex = 0
  const workers = new Set()
  await new Promise((resolve, reject) => {
    let settled = false
    let completed = 0

    const failAll = (error) => {
      if (settled) return
      settled = true
      for (const worker of workers) {
        worker.kill()
      }
      reject(error)
    }

    const assignNext = (worker) => {
      if (settled) return
      const job = jobs[nextIndex]
      nextIndex += 1
      if (job === undefined) {
        worker.send({ type: 'stop' })
        return
      }
      console.log(`[build] ${job.label} ...`)
      worker.send({ type: 'run', job })
    }

    for (let i = 0; i < concurrency; i += 1) {
      // 使用独立子进程而非 worker_threads：Vite / Rollup / Tailwind 原生插件（如 macOS fsevents.node）
      // 在同一进程多 isolate 卸载时存在 N-API 断言冲突，独立子进程可彻底隔离且充分利用多核。
      const worker = fork(scriptPath, ['--build-worker'], { cwd: repoRoot })
      workers.add(worker)
      worker.on('message', (msg) => {
        if (settled) return
        if (msg?.type === 'done') {
          completed += 1
          console.log(`[build] ✓ ${msg.label} (${msg.ms}ms)`)
          if (completed === jobs.length) {
            settled = true
            for (const active of workers) {
              if (active.connected) active.send({ type: 'stop' })
            }
            resolve()
            return
          }
          assignNext(worker)
        } else if (msg?.type === 'error') {
          failAll(new Error(`[build] ${msg.label} failed: ${msg.message}`))
        }
      })
      worker.on('error', failAll)
      worker.on('exit', (code) => {
        workers.delete(worker)
        if (!settled && code !== 0) {
          failAll(new Error(`[build] worker 异常退出（code=${code}）`))
        }
      })
      assignNext(worker)
    }
  })
}

async function runWorkerLoop() {
  if (typeof process.send !== 'function') throw new Error('[build] worker 缺少 IPC 通道')
  process.on('message', (msg) => {
    if (msg?.type === 'stop') {
      process.disconnect()
      return
    }
    if (msg?.type === 'run') {
      const job = msg.job
      runSingleBuildJob(job)
        .then((ms) => {
          process.send({ type: 'done', label: job.label, ms })
        })
        .catch((error) => {
          const message = error instanceof Error ? (error.stack ?? error.message) : String(error)
          process.send({ type: 'error', label: job.label, message })
        })
    }
  })
}

async function main() {
  const startedAt = Date.now()
  const onlyJobs = parseOnlyJobs(process.argv.slice(2))
  const jobs = onlyJobs ?? BUILD_JOBS
  const isPartial = onlyJobs !== null
  const builtIds = new Set(jobs.map((job) => job.id))

  // 全量构建清空 dist/electron 与 dist/mcp 后预建目录；`--only=` 增量构建保留其它兄弟产物只覆盖目标入口。
  const electronOutDir = join(repoRoot, 'dist', 'electron')
  const mcpOutDir = join(repoRoot, 'dist', 'mcp')
  const legacyCompanionsOutDir = join(repoRoot, 'dist', 'companions')
  if (!isPartial) {
    rmSync(electronOutDir, { recursive: true, force: true })
    rmSync(mcpOutDir, { recursive: true, force: true })
    rmSync(legacyCompanionsOutDir, { recursive: true, force: true })
  }
  mkdirSync(electronOutDir, { recursive: true })
  mkdirSync(mcpOutDir, { recursive: true })

  await runBuildJobsParallel(jobs)

  if (!isPartial || builtIds.has('pages')) {
    for (const page of ['start', 'error', 'proxy-blocked', 'crash']) {
      if (!existsSync(join(repoRoot, 'dist', 'pages', page, 'index.html'))) {
        throw new Error(`[build] 缺少内置页产物 dist/pages/${page}/index.html`)
      }
    }
    if (!existsSync(join(repoRoot, 'dist', 'pages', 'assets', 'start.js'))) {
      throw new Error('[build] 缺少内置页脚本产物 dist/pages/assets/start.js')
    }
    const pageAssetsDir = join(repoRoot, 'dist', 'pages', 'assets')
    const hasPageCss = readdirSync(pageAssetsDir).some((name) => name.endsWith('.css'))
    if (!hasPageCss) {
      throw new Error('[build] 缺少内置页样式产物 dist/pages/assets/*.css')
    }
  }
  const touchesElectronBundle = ['main', 'preload', 'shield', 'plugin-preload', 'probe'].some((id) => builtIds.has(id))
  if (!isPartial || touchesElectronBundle) {
    assertSelfContainedBundles()
  }
  const touchesMcpBundle = ['mcp', 'cli'].some((id) => builtIds.has(id))
  if (!isPartial || (builtIds.has('mcp') && builtIds.has('cli'))) {
    assertSelfContainedMcpBundles()
  } else if (touchesMcpBundle) {
    // 增量仅构建单入口时仅校验本次产出的文件
    for (const entry of [builtIds.has('mcp') ? 'ginko-mcp.cjs' : null, builtIds.has('cli') ? 'ginko-cli.cjs' : null]) {
      if (entry === null) continue
      const source = readFileSync(join(repoRoot, 'dist', 'mcp', entry), 'utf8')
      for (const match of source.matchAll(/\brequire\("([^"]+)"\)/g)) {
        const specifier = match[1]
        if (specifier === undefined || NODE_BUILTINS.has(specifier)) continue
        throw new Error(`[build] dist/mcp/${entry} 顶层 require("${specifier}") 不是 node 内建模块`)
      }
    }
  }
  if (!isPartial) {
    mkdirSync(join(repoRoot, 'dist', 'build'), { recursive: true })
    for (const asset of ['icon.png', 'tray-icon.png', 'tray-iconTemplate.png', 'tray-iconTemplate@2x.png']) {
      copyFileSync(join(repoRoot, 'build', asset), join(repoRoot, 'dist', 'build', asset))
    }
  }
  console.log(`[build] done in ${Date.now() - startedAt}ms`)
}

if (!isWorkerProcess) {
  main().catch((error) => {
    console.error('[build] failed:', error)
    process.exit(1)
  })
} else {
  runWorkerLoop().catch((error) => {
    console.error('[build:worker] failed:', error)
    process.exit(1)
  })
}
