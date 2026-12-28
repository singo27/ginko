#!/usr/bin/env node
/**
 * 一次性构建 main + preload + 拦截层 preload + 插件窄桥 preload + 页面探针
 * + ginko-mcp 薄桥 + 内置页面 + 壳层（E2E 与本地启动都先跑这一个命令）。
 *
 * main / preload / shield / plugin-preload 分四次单入口构建：Electron 沙箱 preload 不支持共享 chunk
 * （详见 `vite.main.config.ts` 头部说明）。
 *
 * 用法：仓库根 `pnpm run build`（或本目录 `node scripts/build.mjs [--only=...] [--no-cache]`）
 */
import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { builtinModules, createRequire } from 'node:module'
import { availableParallelism } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { APP_VERSION_FALLBACK, readGitRefsStamp, resolveAppVersion } from './resolve-app-version.mjs'

let cachedViteBuild = null
async function loadViteBuild() {
  if (cachedViteBuild === null) {
    const mod = await import('vite')
    cachedViteBuild = mod.build
  }
  return cachedViteBuild
}

const scriptPath = fileURLToPath(import.meta.url)
const repoRoot = join(dirname(scriptPath), '..')
const monorepoRoot = resolve(repoRoot, '..', '..')
const cacheDir = join(repoRoot, 'node_modules', '.cache', 'ginko-desktop-build')
const cacheManifestPath = join(cacheDir, 'manifest-v1.json')
const isWorkerProcess = process.argv.includes('--build-worker')
const isDirectExecution = (() => {
  const entry = process.argv[1]
  if (entry === undefined) return false
  try {
    return realpathSync(entry) === realpathSync(scriptPath)
  } catch {
    return resolve(entry) === scriptPath
  }
})()
if (isDirectExecution && !isWorkerProcess) {
  process.chdir(repoRoot)
}

/** main / preload / shield / 探针的产物都是自包含单文件：顶层 require 只允许 electron 与 node 内建。 */
const NODE_BUILTINS = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)])
const ELECTRON_ALLOWED_SPECIFIERS = new Set(['electron', ...NODE_BUILTINS])

let cachedTypeScript = null
function loadTypeScript() {
  if (cachedTypeScript === null) {
    const req = createRequire(join(repoRoot, 'package.json'))
    cachedTypeScript = req('typescript')
  }
  return cachedTypeScript
}

/**
 * 基于真实 JS AST（TypeScript 词法/语法解析器）提取 bundle 中的真实 `require(<literal>)` 调用目标：
 * - 自动忽略注释、单/双引号字符串、模板字面量文本片段（如内联 `ajv` 代码生成字符串）与正则字面量；
 * - 精准捕获单引号、双引号、无插值模板字面量以及 `${...}` 插值表达式内真实存在的 `require(...)`；
 * - 忽略成员调用（如 `obj.require("...")`），仅校验直接自由标识符 `require(...)`。
 *
 * @param {string} fileName
 * @param {string} source
 * @returns {string[]}
 */
export function extractRequireSpecifiers(fileName, source) {
  const ts = loadTypeScript()
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS)
  /** @type {string[]} */
  const specifiers = []
  /** @param {import('typescript').Node} node */
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'require' &&
      node.arguments.length >= 1
    ) {
      const firstArg = node.arguments[0]
      if (firstArg !== undefined && (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg))) {
        specifiers.push(firstArg.text)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return specifiers
}

/**
 * 断言单个自包含 CJS 产物中的所有真实 `require(...)` 调用均属于允许的内建白名单。
 *
 * @param {string} entryLabel
 * @param {string} source
 * @param {ReadonlySet<string>} allowedSpecifiers
 * @param {string} hint
 */
export function assertSelfContainedBundleSource(entryLabel, source, allowedSpecifiers, hint) {
  for (const specifier of extractRequireSpecifiers(entryLabel, source)) {
    if (allowedSpecifiers.has(specifier)) continue
    throw new Error(`[build] ${entryLabel} 顶层 require("${specifier}") ${hint}`)
  }
}

/** `dist/electron` 下必须齐全的单文件 CJS 产物（含 4 个独立编译工作线程）。 */
const REQUIRED_ELECTRON_BUNDLES = [
  'main.cjs',
  'preload.cjs',
  'shield.cjs',
  'plugin-preload.cjs',
  'probe.cjs',
  'socks5-loopback-worker.cjs',
  'chrome-passwords-worker.cjs',
  'chrome-history-worker.cjs',
  'image-codec-worker.cjs',
]
/** `dist/mcp` 下必须齐全的 2 个零外部依赖 CJS 产物。 */
const REQUIRED_MCP_BUNDLES = ['ginko-mcp.cjs', 'ginko-cli.cjs']

const IGNORED_TREE_NAMES = new Set(['node_modules', 'dist', '.git', 'test-results', '.cache'])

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
    assertSelfContainedBundleSource(
      entry,
      source,
      ELECTRON_ALLOWED_SPECIFIERS,
      '不是 electron / node 内建：打包版会 MODULE_NOT_FOUND。请在对应 vite 配置的 ssr.noExternal 内联该依赖。',
    )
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
    assertSelfContainedBundleSource(
      `dist/mcp/${required}`,
      source,
      NODE_BUILTINS,
      '不是 node 内建模块：打包态无 node_modules，请在 vite.mcp.config.ts 内联该依赖。',
    )
  }
}

/**
 * 9 个输出互不重叠的 Vite 构建入口，按长耗时优先排列以压低并行尾延迟：
 * - `dist/electron/*.cjs` 的 5 个单文件产物（`emptyOutDir: false`）共用目录；
 * - `dist/shell`、`dist/pages` 独占目录；`dist/mcp` 产出 `ginko-mcp.cjs` 与 `ginko-cli.cjs`。
 */
const BUILD_JOBS = [
  {
    id: 'shell',
    label: 'shell renderer',
    configFile: 'vite.shell.config.ts',
    inputs: [
      'vite.shell.config.ts',
      'tsconfig.shell.json',
      'src/shell',
      '../../packages/plugin-sdk',
      '../../packages/desktop-contracts',
    ],
    outputDir: 'dist/shell',
  },
  {
    id: 'main',
    label: 'main',
    configFile: 'vite.main.config.ts',
    mainEntry: 'main',
    includeVersionMeta: true,
    inputs: [
      'vite.main.config.ts',
      'tsconfig.main.json',
      'src/main',
      'src/adapters',
      'src/mcp',
      'src/pages',
      '../../packages/plugin-sdk',
      '../../packages/desktop-contracts',
      '../../packages/browser-core',
      '../../packages/control-plane',
    ],
    outputBase: 'dist/electron/main.cjs',
  },
  {
    id: 'probe',
    label: 'page probe (sandboxed preload, single-file CJS)',
    configFile: 'vite.probe.config.ts',
    inputs: [
      'vite.probe.config.ts',
      'tsconfig.main.json',
      'src/probe',
      '../../packages/plugin-sdk',
      '../../packages/desktop-contracts',
    ],
    outputBase: 'dist/electron/probe.cjs',
  },
  {
    id: 'pages',
    label: 'internal browser pages',
    configFile: 'vite.pages.config.ts',
    inputs: ['vite.pages.config.ts', 'tsconfig.pages.json', 'src/pages'],
    outputDir: 'dist/pages',
  },
  {
    id: 'preload',
    label: 'preload',
    configFile: 'vite.main.config.ts',
    mainEntry: 'preload',
    inputs: [
      'vite.main.config.ts',
      'tsconfig.main.json',
      'src/preload',
      '../../packages/plugin-sdk',
      '../../packages/desktop-contracts',
    ],
    outputBase: 'dist/electron/preload.cjs',
  },
  {
    id: 'shield',
    label: 'shield',
    configFile: 'vite.main.config.ts',
    mainEntry: 'shield',
    inputs: [
      'vite.main.config.ts',
      'tsconfig.main.json',
      'src/preload',
      '../../packages/plugin-sdk',
      '../../packages/desktop-contracts',
    ],
    outputBase: 'dist/electron/shield.cjs',
  },
  {
    id: 'plugin-preload',
    label: 'plugin-preload (sandboxed preload, single-file CJS)',
    configFile: 'vite.main.config.ts',
    mainEntry: 'plugin-preload',
    inputs: [
      'vite.main.config.ts',
      'tsconfig.main.json',
      'src/preload',
      '../../packages/plugin-sdk',
      '../../packages/desktop-contracts',
    ],
    outputBase: 'dist/electron/plugin-preload.cjs',
  },
  {
    id: 'socks5-loopback-worker',
    label: 'socks5-loopback worker',
    configFile: 'vite.main.config.ts',
    mainEntry: 'socks5-loopback-worker',
    inputs: [
      'vite.main.config.ts',
      'tsconfig.main.json',
      'src/adapters/workers/socks5-protocol.ts',
      'src/adapters/workers/socks5-loopback.worker.ts',
    ],
    outputBase: 'dist/electron/socks5-loopback-worker.cjs',
  },
  {
    id: 'chrome-passwords-worker',
    label: 'chrome-passwords worker',
    configFile: 'vite.main.config.ts',
    mainEntry: 'chrome-passwords-worker',
    inputs: [
      'vite.main.config.ts',
      'tsconfig.main.json',
      'src/adapters/workers/chrome-passwords-core.ts',
      'src/adapters/workers/chrome-passwords.worker.ts',
    ],
    outputBase: 'dist/electron/chrome-passwords-worker.cjs',
  },
  {
    id: 'chrome-history-worker',
    label: 'chrome-history worker',
    configFile: 'vite.main.config.ts',
    mainEntry: 'chrome-history-worker',
    inputs: [
      'vite.main.config.ts',
      'tsconfig.main.json',
      'src/adapters/workers/chrome-history-core.ts',
      'src/adapters/workers/chrome-history.worker.ts',
    ],
    outputBase: 'dist/electron/chrome-history-worker.cjs',
  },
  {
    id: 'image-codec-worker',
    label: 'image-codec worker',
    configFile: 'vite.main.config.ts',
    mainEntry: 'image-codec-worker',
    inputs: [
      'vite.main.config.ts',
      'tsconfig.main.json',
      'src/adapters/workers/image-codec-core.ts',
      'src/adapters/workers/image-codec.worker.ts',
    ],
    outputBase: 'dist/electron/image-codec-worker.cjs',
  },
  {
    id: 'mcp',
    label: 'ginko-mcp thin bridge',
    configFile: 'vite.mcp.config.ts',
    mcpEntry: 'mcp',
    inputs: [
      'vite.mcp.config.ts',
      'tsconfig.main.json',
      'src/mcp',
      '../../packages/plugin-sdk',
      '../../packages/desktop-contracts',
    ],
    outputBase: 'dist/mcp/ginko-mcp.cjs',
  },
  {
    id: 'cli',
    label: 'ginko CLI',
    configFile: 'vite.mcp.config.ts',
    mcpEntry: 'cli',
    inputs: [
      'vite.mcp.config.ts',
      'tsconfig.main.json',
      'src/mcp',
      '../../packages/plugin-sdk',
      '../../packages/desktop-contracts',
    ],
    outputBase: 'dist/mcp/ginko-cli.cjs',
  },
]

function hashFileBytes(absPath) {
  return createHash('sha256').update(readFileSync(absPath)).digest('hex')
}

function hashInputPath(relToDesktop, memo) {
  const cached = memo.get(relToDesktop)
  if (cached !== undefined) return cached
  const abs = resolve(repoRoot, relToDesktop)
  if (!existsSync(abs)) {
    memo.set(relToDesktop, 'missing')
    return 'missing'
  }
  const st = statSync(abs)
  if (st.isFile()) {
    const digest = `f:${hashFileBytes(abs)}`
    memo.set(relToDesktop, digest)
    return digest
  }
  const hasher = createHash('sha256')
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )
    for (const entry of entries) {
      if (IGNORED_TREE_NAMES.has(entry.name) || entry.name.endsWith('.tsbuildinfo')) continue
      const childAbs = join(dir, entry.name)
      const childRel = relative(abs, childAbs).replaceAll('\\', '/')
      if (entry.isDirectory()) {
        hasher.update(`d:${childRel}\0`)
        walk(childAbs)
      } else if (entry.isFile()) {
        hasher.update(`f:${childRel}\0`)
        hasher.update(readFileSync(childAbs))
        hasher.update('\0')
      }
    }
  }
  walk(abs)
  const digest = `d:${hasher.digest('hex')}`
  memo.set(relToDesktop, digest)
  return digest
}

function collectJobOutputs(job, sourcemapEnabled) {
  if (job.outputBase !== undefined) {
    const files = [job.outputBase]
    if (sourcemapEnabled) files.push(`${job.outputBase}.map`)
    const out = {}
    for (const rel of files) {
      const abs = join(repoRoot, rel)
      if (!existsSync(abs)) return null
      out[rel] = hashFileBytes(abs)
    }
    return out
  }
  if (job.outputDir !== undefined) {
    const absDir = join(repoRoot, job.outputDir)
    if (!existsSync(absDir)) return null
    const out = {}
    const walk = (dir) => {
      const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      )
      for (const entry of entries) {
        const childAbs = join(dir, entry.name)
        if (entry.isDirectory()) walk(childAbs)
        else if (entry.isFile()) {
          const rel = relative(repoRoot, childAbs).replaceAll('\\', '/')
          out[rel] = hashFileBytes(childAbs)
        }
      }
    }
    walk(absDir)
    return Object.keys(out).length > 0 ? out : null
  }
  return null
}

function outputsMatchRecorded(currentOutputs, recordedOutputs) {
  if (currentOutputs === null || recordedOutputs === undefined || recordedOutputs === null) return false
  const currentKeys = Object.keys(currentOutputs)
  const recordedKeys = Object.keys(recordedOutputs)
  if (currentKeys.length !== recordedKeys.length) return false
  for (const key of currentKeys) {
    if (currentOutputs[key] !== recordedOutputs[key]) return false
  }
  return true
}

function loadCacheManifest() {
  try {
    if (!existsSync(cacheManifestPath)) return { jobs: {} }
    const parsed = JSON.parse(readFileSync(cacheManifestPath, 'utf8'))
    if (typeof parsed === 'object' && parsed !== null && typeof parsed.jobs === 'object' && parsed.jobs !== null) {
      return parsed
    }
  } catch {
    // 缓存清单损坏时安全退回全量构建
  }
  return { jobs: {} }
}

function saveCacheManifest(manifest) {
  try {
    mkdirSync(cacheDir, { recursive: true })
    const tmp = `${cacheManifestPath}.${process.pid}.tmp`
    writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    rmSync(cacheManifestPath, { force: true })
    copyFileSync(tmp, cacheManifestPath)
    rmSync(tmp, { force: true })
  } catch {
    // 缓存写入失败不阻断构建产物本身
  }
}

function computeGlobalBuildHash(memo) {
  const globalFiles = [
    'scripts/build.mjs',
    'scripts/resolve-app-version.mjs',
    'package.json',
    'tsconfig.json',
    '../../package.json',
    '../../pnpm-lock.yaml',
    '../../tsconfig.base.json',
  ]
  const hasher = createHash('sha256')
  hasher.update(
    `node:${process.version}|sourcemap:${process.env.GINKO_SOURCEMAP === '1' ? '1' : '0'}|packaged:${process.env.GINKO_PACKAGED_BUILD === '1' || process.env.GINKO_STRIP_SELF_TEST === '1' ? '1' : '0'}\0`,
  )
  for (const rel of globalFiles) {
    const abs = resolve(repoRoot, rel)
    const norm = relative(monorepoRoot, abs).replaceAll('\\', '/')
    hasher.update(`${norm}=${hashInputPath(rel, memo)}\0`)
  }
  return hasher.digest('hex')
}

function computeJobInputHash(job, globalHash, memo, versionMeta) {
  const hasher = createHash('sha256')
  hasher.update(`job:${job.id}|global:${globalHash}\0`)
  if (job.includeVersionMeta === true) {
    hasher.update(`versionMeta:${versionMeta}\0`)
  }
  for (const rel of job.inputs) {
    hasher.update(`${rel}=${hashInputPath(rel, memo)}\0`)
  }
  return hasher.digest('hex')
}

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
  const viteBuild = await loadViteBuild()
  const jobStartedAt = Date.now()
  await viteBuild({
    configFile: join(repoRoot, job.configFile),
    logLevel: 'warn',
  })
  return Date.now() - jobStartedAt
}

async function runBuildJobsParallel(jobs) {
  if (jobs.length === 0) return
  // 单任务增量重编直接在当前进程执行（零 fork 开销）；多任务用最多 4 个独立子进程并行隔离 V8 主线程（Vue SFC / Rollup AST 均为单线程 JS）。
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
  await new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    let completed = 0

    const failAll = (error) => {
      if (settled) return
      settled = true
      for (const worker of workers) {
        worker.kill()
      }
      rejectPromise(error)
    }

    const assignNext = (worker) => {
      if (settled) return
      const job = jobs[nextIndex]
      nextIndex += 1
      if (job === undefined) {
        if (worker.connected) worker.send({ type: 'stop' })
        return
      }
      console.log(`[build] ${job.label} ...`)
      worker.send({
        type: 'run',
        job: {
          id: job.id,
          label: job.label,
          configFile: job.configFile,
          mainEntry: job.mainEntry,
          mcpEntry: job.mcpEntry,
        },
      })
    }

    for (let i = 0; i < concurrency; i += 1) {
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
            resolvePromise()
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

function pruneUnexpectedBundleFiles(dirPath, allowedNames) {
  if (!existsSync(dirPath)) return
  for (const name of readdirSync(dirPath)) {
    if (!allowedNames.has(name)) {
      rmSync(join(dirPath, name), { recursive: true, force: true })
    }
  }
}

function touchIfExists(absPath, nowSec) {
  if (!existsSync(absPath)) return
  try {
    utimesSync(absPath, nowSec, nowSec)
  } catch {
    // 只读文件系统下忽略时间戳刷新失败
  }
}

async function main() {
  const startedAt = Date.now()
  const rawArgs = process.argv.slice(2)
  const noCache = rawArgs.includes('--no-cache') || rawArgs.includes('--force') || process.env.GINKO_NO_CACHE === '1'
  const sourcemapEnabled = process.env.GINKO_SOURCEMAP === '1'
  const onlyJobs = parseOnlyJobs(rawArgs)
  const jobs = onlyJobs ?? BUILD_JOBS
  const isPartial = onlyJobs !== null
  const selectedIds = new Set(jobs.map((job) => job.id))

  const electronOutDir = join(repoRoot, 'dist', 'electron')
  const mcpOutDir = join(repoRoot, 'dist', 'mcp')
  const legacyCompanionsOutDir = join(repoRoot, 'dist', 'companions')
  if (!isPartial) {
    rmSync(legacyCompanionsOutDir, { recursive: true, force: true })
    const allowedElectron = new Set(
      REQUIRED_ELECTRON_BUNDLES.flatMap((name) => (sourcemapEnabled ? [name, `${name}.map`] : [name])),
    )
    const allowedMcp = new Set(
      REQUIRED_MCP_BUNDLES.flatMap((name) => (sourcemapEnabled ? [name, `${name}.map`] : [name])),
    )
    if (noCache) {
      rmSync(electronOutDir, { recursive: true, force: true })
      rmSync(mcpOutDir, { recursive: true, force: true })
    } else {
      pruneUnexpectedBundleFiles(electronOutDir, allowedElectron)
      pruneUnexpectedBundleFiles(mcpOutDir, allowedMcp)
    }
  }
  mkdirSync(electronOutDir, { recursive: true })
  mkdirSync(mcpOutDir, { recursive: true })

  const hashMemo = new Map()
  const globalHash = computeGlobalBuildHash(hashMemo)
  const gitStamp = readGitRefsStamp(repoRoot)
  const versionMeta = gitStamp ?? resolveAppVersion({ cwd: repoRoot, fallback: APP_VERSION_FALLBACK })
  const manifest = noCache ? { jobs: {} } : loadCacheManifest()

  const inputHashByJob = new Map()
  const jobsToRun = []
  let cachedCount = 0

  for (const job of jobs) {
    const inputHash = computeJobInputHash(job, globalHash, hashMemo, versionMeta)
    inputHashByJob.set(job.id, inputHash)
    if (!noCache) {
      const recorded = manifest.jobs[job.id]
      if (recorded?.inputHash === inputHash) {
        const currentOutputs = collectJobOutputs(job, sourcemapEnabled)
        if (outputsMatchRecorded(currentOutputs, recorded.outputs)) {
          cachedCount += 1
          continue
        }
      }
    }
    if (job.outputBase !== undefined) {
      rmSync(join(repoRoot, job.outputBase), { force: true })
      rmSync(join(repoRoot, `${job.outputBase}.map`), { force: true })
    }
    jobsToRun.push(job)
  }

  if (cachedCount > 0 && jobsToRun.length > 0) {
    console.log(`[build] cache hit for ${cachedCount}/${jobs.length} unchanged bundles; rebuilding ${jobsToRun.length}`)
  } else if (cachedCount === jobs.length) {
    console.log(`[build] ✓ all ${jobs.length} bundles up-to-date (input+output SHA-256 verified)`)
  }

  await runBuildJobsParallel(jobsToRun)

  if (!isPartial || selectedIds.has('pages')) {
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
  const touchesElectronBundle = [
    'main',
    'preload',
    'shield',
    'plugin-preload',
    'probe',
    'socks5-loopback-worker',
    'chrome-passwords-worker',
    'chrome-history-worker',
    'image-codec-worker',
  ].some((id) => selectedIds.has(id))
  if (!isPartial || touchesElectronBundle) {
    assertSelfContainedBundles()
  }
  const touchesMcpBundle = ['mcp', 'cli'].some((id) => selectedIds.has(id))
  if (!isPartial || (selectedIds.has('mcp') && selectedIds.has('cli'))) {
    assertSelfContainedMcpBundles()
  } else if (touchesMcpBundle) {
    for (const entry of [
      selectedIds.has('mcp') ? 'ginko-mcp.cjs' : null,
      selectedIds.has('cli') ? 'ginko-cli.cjs' : null,
    ]) {
      if (entry === null) continue
      const source = readFileSync(join(repoRoot, 'dist', 'mcp', entry), 'utf8')
      assertSelfContainedBundleSource(
        `dist/mcp/${entry}`,
        source,
        NODE_BUILTINS,
        '不是 node 内建模块：打包态无 node_modules，请在 vite.mcp.config.ts 内联该依赖。',
      )
    }
  }
  if (!isPartial) {
    mkdirSync(join(repoRoot, 'dist', 'build'), { recursive: true })
    for (const asset of ['icon.png', 'tray-icon.png', 'tray-iconTemplate.png', 'tray-iconTemplate@2x.png']) {
      const srcAsset = join(repoRoot, 'build', asset)
      const destAsset = join(repoRoot, 'dist', 'build', asset)
      if (!existsSync(destAsset) || statSync(srcAsset).size !== statSync(destAsset).size) {
        copyFileSync(srcAsset, destAsset)
      }
    }
    // 同步核心入口 mtime，确保 m1-check.mjs 的 dist 新鲜度守卫在增量跳过未改动壳层/主进程时依然准确反映本次构建校验时刻。
    const nowSec = Date.now() / 1000
    touchIfExists(join(repoRoot, 'dist', 'electron', 'main.cjs'), nowSec)
    touchIfExists(join(repoRoot, 'dist', 'shell', 'index.html'), nowSec)
    touchIfExists(join(repoRoot, 'dist', 'shell', 'overlay.html'), nowSec)
  }

  if (jobsToRun.length > 0) {
    const nextManifest = noCache ? loadCacheManifest() : manifest
    for (const job of jobsToRun) {
      const outputs = collectJobOutputs(job, sourcemapEnabled)
      const inputHash = inputHashByJob.get(job.id)
      if (outputs !== null && inputHash !== undefined) {
        nextManifest.jobs[job.id] = { inputHash, outputs }
      }
    }
    saveCacheManifest(nextManifest)
  }

  console.log(`[build] done in ${Date.now() - startedAt}ms`)
}

if (isDirectExecution) {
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
}
