#!/usr/bin/env node
/**
 * 跨平台真实 Electron 无头启动冒烟校验（Linux / macOS / Windows 通用，支持开发态与真实打包态）：
 * - 默认开发态：使用隔离临时 `userData` 拉起 `node_modules/electron` + `apps/desktop/dist`，校验
 *   `[bench] readyMs=`、`browser.db` 落盘与 Streamable HTTP `/mcp` 未鉴权返回 HTTP 401；
 * - 打包态（`--binary <path>` 或 `GINKO_SMOKE_BINARY`）：直接拉起已完成 Fuses 固化与 `app.asar` 封包的
 *   真实可执行文件（`app.isPackaged === true`），校验 `browser.db` 落盘、`/mcp` 未鉴权返回 HTTP 401，
 *   并同步校验 `GINKO_E2E_HUMAN_BRIDGE_FILE` 在打包态下被硬忽略（永不生成桥接描述符）。
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assertAllowedElectronFlag,
  buildElectronSpawnSpec,
  resolvePlatformElectronFlags,
  sanitizeElectronEnv,
} from './electron-launch.mjs'

const require = createRequire(import.meta.url)
const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function parseSmokeArgs(argv) {
  let binary = process.env['GINKO_SMOKE_BINARY']?.trim() || ''
  const extraFlags = []
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--binary') {
      const next = argv[i + 1]
      if (!next || next.startsWith('--')) throw new Error('--binary 需要传入真实打包可执行文件路径')
      binary = next.trim()
      i += 1
    } else if (token.startsWith('--binary=')) {
      binary = token.slice('--binary='.length).trim()
    } else if (token === '--extra-flag') {
      const next = argv[i + 1]
      if (!next) throw new Error('--extra-flag 需要传入旗标值')
      extraFlags.push(next)
      i += 1
    } else if (token.startsWith('--extra-flag=')) {
      extraFlags.push(token.slice('--extra-flag='.length))
    }
  }
  return { binary: binary !== '' ? resolve(binary) : null, extraFlags }
}

function pickFreeLoopbackPort() {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createServer()
    srv.once('error', rejectPort)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => resolvePort(port))
    })
  })
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

function killProcessTree(child, signal) {
  if (typeof child.pid === 'number' && child.pid > 0) {
    if (process.platform === 'win32') {
      if (signal === 'SIGKILL') {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
        return
      }
    } else {
      try {
        process.kill(-child.pid, signal)
        return
      } catch {
        // 进程组已退出或不可达时回退单进程 kill
      }
    }
  }
  try {
    child.kill(signal)
  } catch {
    // 忽略已退出
  }
}

async function stopChild(child, timeoutMs = 10_000) {
  const exited =
    child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise((resolveExit) => child.once('exit', resolveExit))
  // 即使父包装进程（如 Linux AppImage runtime）已退出，仍向整个进程组发送信号清掉孙进程（Electron），
  // 防止孤儿进程持续占用 stdout/stderr 管道与 Xvfb 导致 CI 永久挂起。
  killProcessTree(child, 'SIGTERM')
  const winner = await Promise.race([exited.then(() => 'exit'), sleep(timeoutMs).then(() => 'timeout')])
  if (winner === 'timeout' || process.platform !== 'win32') {
    killProcessTree(child, 'SIGKILL')
    await Promise.race([exited, sleep(3_000)])
  }
  child.stdout?.destroy()
  child.stderr?.destroy()
}

async function main() {
  const { binary: packagedBinary, extraFlags } = parseSmokeArgs(process.argv.slice(2))
  const isPackagedSmoke = packagedBinary !== null

  if (isPackagedSmoke) {
    if (!existsSync(packagedBinary)) {
      throw new Error(`指定的打包态可执行文件不存在：${packagedBinary}`)
    }
  } else {
    const mainCjs = join(desktopRoot, 'dist', 'electron', 'main.cjs')
    if (!existsSync(mainCjs)) {
      throw new Error(`缺少构建产物 ${mainCjs}，请先运行 pnpm run build`)
    }
  }

  const workDir = mkdtempSync(join(tmpdir(), 'ginko-smoke-boot-'))
  const userDataDir = join(workDir, 'userData')
  const probeBridgeFile = join(workDir, 'must-not-exist-bridge.json')
  mkdirSync(userDataDir, { recursive: true })
  const mcpPort = await pickFreeLoopbackPort()
  const mcpUrl = `http://127.0.0.1:${mcpPort}/mcp`

  let spawnCommand
  let spawnArgs
  let spawnEnv
  let spawnCwd

  if (isPackagedSmoke) {
    for (const flag of extraFlags) assertAllowedElectronFlag(flag)
    spawnEnv = sanitizeElectronEnv(process.env, {
      GINKO_USER_DATA_DIR: userDataDir,
      GINKO_HEADLESS: '1',
      GINKO_MCP_HTTP_PORT: String(mcpPort),
      GINKO_E2E_HUMAN_BRIDGE_FILE: probeBridgeFile,
      GINKO_SHELL_URL: '',
      GINKO_DEV: '',
    })
    const platformFlags = resolvePlatformElectronFlags({
      platform: process.platform,
      env: spawnEnv,
      userFlags: extraFlags,
      headless: true,
    })
    spawnCommand = packagedBinary
    spawnArgs = [...platformFlags, ...extraFlags]
    spawnCwd = dirname(packagedBinary)
  } else {
    const electronBinary = require('electron')
    const launch = buildElectronSpawnSpec({
      appPath: desktopRoot,
      rawArgv: extraFlags,
      headless: true,
      extraEnv: {
        GINKO_USER_DATA_DIR: userDataDir,
        GINKO_HEADLESS: '1',
        GINKO_BENCH: '1',
        GINKO_MCP_HTTP_PORT: String(mcpPort),
        GINKO_SHELL_URL: '',
        GINKO_DEV: '',
      },
    })
    spawnCommand = electronBinary
    spawnArgs = launch.args
    spawnEnv = launch.env
    spawnCwd = desktopRoot
  }

  let output = ''
  const startedAt = Date.now()
  const child = spawn(spawnCommand, spawnArgs, {
    cwd: spawnCwd,
    env: spawnEnv,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const onData = (chunk) => {
    output += String(chunk)
    if (output.length > 100_000) output = output.slice(-60_000)
  }
  child.stdout?.on('data', onData)
  child.stderr?.on('data', onData)

  try {
    const deadline = Date.now() + 60_000
    let readyMs = null
    let httpStatus = null
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`Electron 冒烟启动意外退出（exitCode=${String(child.exitCode)}）：\n${output.slice(-3000)}`)
      }
      if (!isPackagedSmoke && readyMs === null) {
        const m = /\[bench\] readyMs=(\d+)/.exec(output)
        if (m) readyMs = Number(m[1])
      }
      const benchSatisfied = isPackagedSmoke || readyMs !== null
      if (benchSatisfied && existsSync(join(userDataDir, 'browser.db'))) {
        try {
          const resp = await fetch(mcpUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
          })
          httpStatus = resp.status
          if (isPackagedSmoke && readyMs === null) readyMs = Date.now() - startedAt
          break
        } catch {
          // MCP HTTP 尚未监听，继续等待
        }
      }
      await sleep(150)
    }

    if (readyMs === null) {
      throw new Error(`Electron ${isPackagedSmoke ? '打包态' : '开发态'}在 60s 内未就绪：\n${output.slice(-3000)}`)
    }
    if (httpStatus !== 401) {
      throw new Error(`未鉴权 MCP HTTP 请求预期返回 401，实际 ${String(httpStatus)}`)
    }
    if (isPackagedSmoke && existsSync(probeBridgeFile)) {
      throw new Error('安全违规：打包态未忽略 GINKO_E2E_HUMAN_BRIDGE_FILE，竟然创建了人机桥描述符')
    }

    await stopChild(child)
    console.log(
      `[smoke-boot] ok (mode=${isPackagedSmoke ? 'packaged' : 'unpacked'}, platform=${process.platform}, arch=${process.arch}, readyMs=${readyMs}, mcpHttpUnauthStatus=${httpStatus})`,
    )
  } finally {
    await stopChild(child).catch(() => undefined)
    try {
      rmSync(workDir, { recursive: true, force: true })
    } catch {
      // 忽略 Windows 文件锁清理延迟
    }
  }
}

main().catch((error) => {
  console.error(`[smoke-boot] ✗ ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
