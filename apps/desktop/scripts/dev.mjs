#!/usr/bin/env node
/**
 * 开发入口（`pnpm run dev`）：
 * 1. 自动隔离 `userData` 至 `Ginko-Dev`（不与生产安装版抢单实例锁、不污染生产信任目录），
 *    MCP HTTP 默认回环口错开至 `47822`，窗口标题 / 托盘标注 Dev；
 * 2. 内置零配置本地签名插件商店（默认签名 `examples/hello-plugin/`，可通过 `GINKO_DEV_PACKAGES_DIR` /
 *    `GINKO_DEV_PLUGINS_DIR` 挂载外部插件目录并托管 `apps/store-web/`，监听改动自动重签 `seq + 1`）；
 * 3. 缺 `dist/` 核心产物时自动补编；壳层（`src/shell/**`）走 Vite HMR，非壳层源码改动自动增量重编，
 *    完成后在终端按 `r` 手动重启 Electron（保留壳层 HMR 与本地商店服务）。
 *
 * 用法：
 *   pnpm run dev [-- --fresh] [--no-dev-store] [--rebuild] [--no-watch] [--ozone-platform=x11 ...] [-- <appArgs...>]
 */
import { spawn } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import {
  DEFAULT_DEV_MCP_HTTP_PORT,
  isSafeDevResetDir,
  resolveDevCacheDir,
  resolveDevUserDataDir,
} from './dev-paths.mjs'
import { findMissingDevDistFiles, runDesktopBuild, startNonShellWatcher } from './dev-rebuild.mjs'
import { startDevStoreServer } from './dev-store.mjs'
import { buildElectronSpawnSpec } from './electron-launch.mjs'

const require = createRequire(import.meta.url)
const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const monorepoRoot = resolve(desktopRoot, '..', '..')
/** @type {string} Electron 可执行文件路径（electron 包在 CJS 下直接导出路径字符串）。 */
const electronBinary = require('electron')

/**
 * 拆出 `dev.mjs` 专属开发旗标，其余参数原样透传给 `buildElectronSpawnSpec`。
 * @param {readonly string[]} argv
 */
function parseDevArgs(argv) {
  let fresh = false
  let noDevStore = false
  let rebuild = false
  let noWatch = false
  let help = false
  /** @type {string[]} */
  const passthrough = []
  let afterDoubleDash = false

  for (const arg of argv) {
    if (afterDoubleDash) {
      passthrough.push(arg)
      continue
    }
    if (arg === '--') {
      afterDoubleDash = true
      passthrough.push(arg)
      continue
    }
    if (arg === '--fresh') fresh = true
    else if (arg === '--no-dev-store') noDevStore = true
    else if (arg === '--rebuild') rebuild = true
    else if (arg === '--no-watch') noWatch = true
    else if (arg === '--help' || arg === '-h') help = true
    else passthrough.push(arg)
  }

  return { fresh, noDevStore, rebuild, noWatch, help, passthrough }
}

function printHelp() {
  console.log(
    [
      '用法：pnpm run dev [-- 选项...]',
      '',
      '开发选项：',
      '  --fresh         启动前清空 Ginko-Dev userData，模拟全新零插件首启',
      '  --no-dev-store  不启动内置本地签名插件商店（使用外部/默认商店地址）',
      '  --rebuild       启动前强制重新执行一次全量构建',
      '  --no-watch      关闭非壳层源码增量重编监听',
      '  -h, --help      显示本帮助',
      '',
      '终端快捷键（运行中）：',
      '  r  重启 Electron 应用（应用增量重编产物，保持壳层 HMR 与本地商店在线）',
      '  b  手动触发一次全量构建',
      '  s  手动重打包签名本地商店目录（seq + 1）',
      '  q  优雅退出开发环境',
      '',
      '外部插件联调环境变量：',
      '  GINKO_DEV_PACKAGES_DIR=<dir>  指定本地商店打包签名的 <id>@<semver> 插件清单根目录（默认 examples/hello-plugin）',
      '  GINKO_DEV_PLUGINS_DIR=<dir>   指定编译型插件构建产物根目录（自动合并 <dir>/<id>/dist/{ui,companion,runtimes}）',
    ].join('\n'),
  )
}

const opts = parseDevArgs(process.argv.slice(2))
if (opts.help) {
  printHelp()
  process.exit(0)
}

// 1. 隔离 userData 至 Ginko-Dev（尊重显式 GINKO_USER_DATA_DIR）
const userDataDir = process.env.GINKO_USER_DATA_DIR?.trim() || resolveDevUserDataDir()
if (opts.fresh) {
  if (!isSafeDevResetDir(userDataDir)) {
    console.error(`[dev] 拒绝 --fresh：目标目录受保护（${userDataDir}）`)
    process.exit(1)
  }
  if (existsSync(userDataDir)) {
    rmSync(userDataDir, { recursive: true, force: true })
    console.log(`[dev] 已清空开发态 userData：${userDataDir}`)
  }
}

// 2. 缺关键产物或显式 `--rebuild` 时自动构建
const missingDist = findMissingDevDistFiles(desktopRoot)
if (opts.rebuild || missingDist.length > 0) {
  const reason = opts.rebuild ? '收到 --rebuild' : `缺少产物（${missingDist.slice(0, 3).join(', ')} 等）`
  console.log(`[dev] ${reason}，正在自动执行构建…`)
  const { durationMs } = await runDesktopBuild({ desktopRoot })
  console.log(`[dev] ✓ 构建完成（${durationMs}ms）`)
}

// 3. 启动壳层 Vite HMR（端口被占用时自动顺延，不再硬失败）
const server = await createServer({
  configFile: join(desktopRoot, 'vite.shell.config.ts'),
  server: { strictPort: false },
})
await server.listen()
const shellUrl = server.resolvedUrls?.local?.[0]
if (shellUrl === undefined) {
  console.error('[dev] 壳层 dev server 未给出 local URL')
  await server.close()
  process.exit(1)
}

// 4. 启动本地签名插件商店（除非 `--no-dev-store` 或调用方已显式指定 `GINKO_PACKAGE_REGISTRY_URL`）
const hasExternalRegistry = Boolean(process.env.GINKO_PACKAGE_REGISTRY_URL?.trim())
const useLocalDevStore = !opts.noDevStore && !hasExternalRegistry
let devStore = null
if (useLocalDevStore) {
  const watchedPackagesLabel = process.env.GINKO_DEV_PACKAGES_DIR?.trim() || 'examples/hello-plugin'
  devStore = await startDevStoreServer({
    monorepoRoot,
    cacheDir: resolveDevCacheDir(),
    userDataDir,
    onRebuilt: ({ seq, durationMs }) => {
      console.log(
        `[dev:store] ✓ 检测到插件资产变更（${watchedPackagesLabel}），已重签本地商店（seq=${seq}，${durationMs}ms）；桌面端点击「检查更新」即可生效`,
      )
    },
    onError: (error) => {
      console.error('[dev:store] 重签本地商店失败：', error instanceof Error ? error.message : String(error))
    },
  })
}

const extraEnv = {
  GINKO_DEV: '1',
  GINKO_SHELL_URL: shellUrl,
  GINKO_USER_DATA_DIR: userDataDir,
  ...(process.env.GINKO_MCP_HTTP_PORT === undefined ? { GINKO_MCP_HTTP_PORT: DEFAULT_DEV_MCP_HTTP_PORT } : {}),
  ...(devStore !== null
    ? {
        GINKO_PACKAGE_REGISTRY_URL: devStore.registryUrl,
        GINKO_PACKAGE_STORE_WEB_URL: devStore.webStoreUrl,
        GINKO_DEV_TRUST_ROOTS_FILE: devStore.trustRootsFile,
      }
    : {}),
}

console.log('[dev] ────────────────────────────────────────────────')
console.log(`[dev] 壳层 HMR   : ${shellUrl}`)
console.log(`[dev] 开发数据目录: ${userDataDir}`)
console.log(
  `[dev] MCP HTTP   : http://127.0.0.1:${extraEnv.GINKO_MCP_HTTP_PORT ?? process.env.GINKO_MCP_HTTP_PORT}/mcp`,
)
if (devStore !== null) {
  console.log(`[dev] 插件商店源  : ${devStore.registryUrl} (seq=${devStore.getSeq()}, keyId=${devStore.keyId})`)
  console.log(`[dev] 网页版商店  : ${devStore.webStoreUrl}`)
} else if (hasExternalRegistry) {
  console.log(`[dev] 插件商店源  : ${process.env.GINKO_PACKAGE_REGISTRY_URL}（外部覆写，未启本地商店）`)
} else {
  console.log('[dev] 插件商店源  : 已禁用本地开发商店（--no-dev-store）')
}
if (process.stdin.isTTY) {
  console.log('[dev] 快捷键      : r 重启 Electron · b 全量重编 · s 重签本地商店 · q 退出')
}
console.log('[dev] ────────────────────────────────────────────────')

const launch = buildElectronSpawnSpec({
  appPath: desktopRoot,
  rawArgv: opts.passthrough,
  extraEnv,
})

let shuttingDown = false
let restarting = false
let pendingRestartNotice = false
/** @type {import('node:child_process').ChildProcess | null} */
let child = null
/** @type {ReturnType<typeof startNonShellWatcher> | null} */
let nonShellWatcher = null

async function cleanup(exitCode = 0) {
  if (shuttingDown) return
  shuttingDown = true
  if (process.stdin.isTTY) {
    try {
      process.stdin.setRawMode(false)
    } catch {
      /* 忽略 */
    }
    process.stdin.pause()
  }
  nonShellWatcher?.close()
  nonShellWatcher = null
  if (child !== null && child.exitCode === null) {
    const active = child
    await new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        try {
          active.kill('SIGKILL')
        } catch {
          /* 忽略 */
        }
        resolvePromise(undefined)
      }, 4_000)
      active.once('exit', () => {
        clearTimeout(timer)
        resolvePromise(undefined)
      })
      try {
        active.kill('SIGTERM')
      } catch {
        clearTimeout(timer)
        resolvePromise(undefined)
      }
    })
  }
  await Promise.allSettled([server.close(), devStore?.close() ?? Promise.resolve()])
  process.exit(exitCode)
}

function spawnElectron() {
  const proc = spawn(electronBinary, launch.args, {
    stdio: ['ignore', 'inherit', 'inherit'],
    env: launch.env,
  })
  child = proc
  proc.on('exit', (code) => {
    if (child === proc) child = null
    if (shuttingDown || restarting) return
    void cleanup(code ?? 0)
  })
  return proc
}

async function restartElectron() {
  if (shuttingDown || restarting) return
  restarting = true
  pendingRestartNotice = false
  console.log('[dev] 正在重启 Electron…')
  const previous = child
  if (previous !== null && previous.exitCode === null) {
    await new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        try {
          previous.kill('SIGKILL')
        } catch {
          /* 忽略 */
        }
        resolvePromise(undefined)
      }, 4_000)
      previous.once('exit', () => {
        clearTimeout(timer)
        resolvePromise(undefined)
      })
      try {
        previous.kill('SIGTERM')
      } catch {
        clearTimeout(timer)
        resolvePromise(undefined)
      }
    })
  }
  restarting = false
  if (!shuttingDown) {
    spawnElectron()
    console.log('[dev] ✓ Electron 已重启')
  }
}

if (!opts.noWatch) {
  nonShellWatcher = startNonShellWatcher({
    monorepoRoot,
    desktopRoot,
    onRebuildStart: (jobs) => {
      console.log(`[dev:build] 检测到源码变更，增量重编：${jobs.join(', ')} …`)
    },
    onRebuildDone: ({ jobs, durationMs, needsRestart }) => {
      if (needsRestart) {
        pendingRestartNotice = true
        console.log(
          `[dev:build] ✓ 增量重编完成（${jobs.join(', ')}，${durationMs}ms）— 在终端按 r 手动重启 Electron 生效`,
        )
      } else {
        console.log(`[dev:build] ✓ 内置页重编完成（${jobs.join(', ')}，${durationMs}ms）— 刷新内置页即可生效`)
      }
    },
    onRebuildError: ({ jobs, error }) => {
      console.error(
        `[dev:build] ✗ 增量重编失败（${jobs.join(', ')}）：`,
        error instanceof Error ? error.message : String(error),
      )
    },
  })
}

if (process.stdin.isTTY) {
  process.stdin.setRawMode(true)
  process.stdin.resume()
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    const key = String(chunk)
    if (key === '\u0003' || key === 'q' || key === 'Q') {
      void cleanup(0)
      return
    }
    if (key === 'r' || key === 'R') {
      void restartElectron()
      return
    }
    if (key === 'b' || key === 'B') {
      console.log('[dev:build] 手动触发全量构建…')
      void runDesktopBuild({ desktopRoot })
        .then(({ durationMs }) => {
          pendingRestartNotice = true
          console.log(`[dev:build] ✓ 全量构建完成（${durationMs}ms）— 按 r 重启 Electron 生效`)
        })
        .catch((error) => {
          console.error('[dev:build] ✗ 全量构建失败：', error instanceof Error ? error.message : String(error))
        })
      return
    }
    if ((key === 's' || key === 'S') && devStore !== null) {
      void devStore
        .rebuildNow()
        .then(({ seq, durationMs }) => {
          console.log(`[dev:store] ✓ 已手动重签本地商店（seq=${seq}，${durationMs}ms）`)
        })
        .catch((error) => {
          console.error('[dev:store] ✗ 重签失败：', error instanceof Error ? error.message : String(error))
        })
      return
    }
    if (key === '\r' || key === '\n') {
      if (pendingRestartNotice) console.log('[dev] 提示：有已重编产物待生效，按 r 重启 Electron')
    }
  })
}

process.on('SIGINT', () => void cleanup(0))
process.on('SIGTERM', () => void cleanup(0))

spawnElectron()
