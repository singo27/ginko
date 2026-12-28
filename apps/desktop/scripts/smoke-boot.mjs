#!/usr/bin/env node
/**
 * 跨平台真实 Electron 无头启动冒烟校验（Linux / macOS / Windows 通用）：
 * - 使用隔离临时 `userData` 拉起真实已构建 Electron 进程；
 * - 校验主进程顺利就绪（`[bench] readyMs=`）、落盘 `browser.db`、拉起 Streamable HTTP `/mcp` 并严格拦截未鉴权请求（HTTP 401）；
 * - 优雅结束进程并清理临时目录，供三平台 CI 与发版前冒烟复用。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildElectronSpawnSpec } from './electron-launch.mjs'

const require = createRequire(import.meta.url)
const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const electronBinary = require('electron')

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

async function stopChild(child, timeoutMs = 10_000) {
  if (child.exitCode !== null) return
  const exited = new Promise((resolveExit) => child.once('exit', resolveExit))
  try {
    child.kill('SIGTERM')
  } catch {
    return
  }
  const winner = await Promise.race([exited.then(() => 'exit'), sleep(timeoutMs).then(() => 'timeout')])
  if (winner === 'timeout' && child.exitCode === null) {
    try {
      child.kill('SIGKILL')
    } catch {
      // 忽略已退出
    }
    await exited
  }
}

async function main() {
  const mainCjs = join(desktopRoot, 'dist', 'electron', 'main.cjs')
  if (!existsSync(mainCjs)) {
    throw new Error(`缺少构建产物 ${mainCjs}，请先运行 pnpm run build`)
  }
  const workDir = mkdtempSync(join(tmpdir(), 'ginko-smoke-boot-'))
  const userDataDir = join(workDir, 'userData')
  mkdirSync(userDataDir, { recursive: true })
  const mcpPort = await pickFreeLoopbackPort()
  const mcpUrl = `http://127.0.0.1:${mcpPort}/mcp`

  const launch = buildElectronSpawnSpec({
    appPath: desktopRoot,
    rawArgv: [],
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

  let output = ''
  const child = spawn(electronBinary, launch.args, {
    cwd: desktopRoot,
    env: launch.env,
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
      if (readyMs === null) {
        const m = /\[bench\] readyMs=(\d+)/.exec(output)
        if (m) readyMs = Number(m[1])
      }
      if (readyMs !== null && existsSync(join(userDataDir, 'browser.db'))) {
        try {
          const resp = await fetch(mcpUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
          })
          httpStatus = resp.status
          break
        } catch {
          // MCP HTTP 尚未监听，继续等待
        }
      }
      await sleep(150)
    }

    if (readyMs === null) {
      throw new Error(`Electron 在 60s 内未输出 readyMs：\n${output.slice(-3000)}`)
    }
    if (httpStatus !== 401) {
      throw new Error(`未鉴权 MCP HTTP 请求预期返回 401，实际 ${String(httpStatus)}`)
    }

    await stopChild(child)
    console.log(
      `[smoke-boot] ok (platform=${process.platform}, arch=${process.arch}, readyMs=${readyMs}, mcpHttpUnauthStatus=${httpStatus})`,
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
