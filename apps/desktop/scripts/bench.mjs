#!/usr/bin/env node
/**
 * M1 性能与内存基准（M1c 硬化）：
 * 启动到控制面就绪耗时 + 空闲 5s 后 Electron 进程树 RSS 总量。
 *
 * 用法：node scripts/build.mjs && node scripts/bench.mjs [--keep]
 * 输出：一行 JSON（readyMs / idleRssMb / processCount / userDataDir）。
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildElectronSpawnSpec } from './electron-launch.mjs'

const require = createRequire(import.meta.url)
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const electronBinary = require('electron')
const rawArgs = process.argv.slice(2)
const keep = rawArgs.includes('--keep')
const gate = rawArgs.includes('--gate')
const passthroughArgs = rawArgs.filter((arg) => arg !== '--keep' && arg !== '--gate')

const GATE_BUDGETS = {
  maxReadyMs: Number(process.env.GINKO_BENCH_MAX_READY_MS ?? 2_500),
  maxIdleRssMb: Number(process.env.GINKO_BENCH_MAX_IDLE_RSS_MB ?? 1_500),
  maxLagP99Ms: Number(process.env.GINKO_BENCH_MAX_LAG_P99_MS ?? 40),
}

if (!existsSync(join(repoRoot, 'dist', 'electron', 'main.cjs'))) {
  console.error('[bench] 缺少构建产物，请先运行 node scripts/build.mjs')
  process.exit(1)
}
const workDir = mkdtempSync(join(tmpdir(), 'ginko-bench-'))
const userDataDir = join(workDir, 'userData')
const launch = buildElectronSpawnSpec({
  appPath: repoRoot,
  rawArgv: passthroughArgs,
  extraEnv: { GINKO_BENCH: '1', GINKO_USER_DATA_DIR: userDataDir },
})

const child = spawn(electronBinary, launch.args, {
  cwd: repoRoot,
  env: launch.env,
  stdio: ['ignore', 'pipe', 'pipe'],
})
let stderrBuffer = ''
let readyMs = null
let eventLoopLagP99Ms = null
let eventLoopLagMaxMs = null
const startedAt = Date.now()
child.stderr?.on('data', (chunk) => {
  const text = String(chunk)
  stderrBuffer += text
  const match = /\[bench\] readyMs=(\d+)/.exec(text)
  if (match !== null && readyMs === null) readyMs = Number(match[1])
  const lagMatch = /\[bench\] lagP99Ms=([\d.]+)\s+lagMaxMs=([\d.]+)/.exec(text)
  if (lagMatch !== null) {
    eventLoopLagP99Ms = Number(lagMatch[1])
    eventLoopLagMaxMs = Number(lagMatch[2])
  }
})

/** 汇总进程树 RSS（含主进程自身 + 全部后代，KB -> MB）。 */
function processTreeRss(rootPid) {
  const output = execFileSync('ps', ['-ax', '-o', 'pid,ppid,rss'], { encoding: 'utf8' })
  const rows = output
    .split('\n')
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter((parts) => parts.length >= 3)
    .map((parts) => ({ pid: Number(parts[0]), ppid: Number(parts[1]), rssKb: Number(parts[2]) }))
  const byPid = new Map()
  const children = new Map()
  for (const row of rows) {
    byPid.set(row.pid, row)
    const list = children.get(row.ppid) ?? []
    list.push(row)
    children.set(row.ppid, list)
  }
  let totalKb = 0
  let count = 0
  const rootRow = byPid.get(rootPid)
  if (rootRow !== undefined) {
    totalKb += rootRow.rssKb
    count += 1
  }
  const queue = [rootPid]
  while (queue.length > 0) {
    const pid = queue.pop()
    for (const row of children.get(pid) ?? []) {
      totalKb += row.rssKb
      count += 1
      queue.push(row.pid)
    }
  }
  return { totalKb, count }
}

const deadline = startedAt + 30_000
while (readyMs === null && Date.now() < deadline && child.exitCode === null) {
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 100))
}
if (readyMs === null) {
  console.error('[bench] 应用未在 30s 内就绪')
  console.error(stderrBuffer.slice(-3000))
  child.kill('SIGKILL')
  process.exit(1)
}
// 空闲 5s 后采样（覆盖 3.5s 稳态事件循环采样窗口）
await new Promise((resolvePromise) => setTimeout(resolvePromise, 5_000))
const rss = processTreeRss(child.pid)
const idleRssMb = Number((rss.totalKb / 1024).toFixed(1))
const violations = []
if (gate) {
  if (readyMs > GATE_BUDGETS.maxReadyMs) {
    violations.push(`readyMs=${readyMs} > ${GATE_BUDGETS.maxReadyMs}`)
  }
  if (idleRssMb > GATE_BUDGETS.maxIdleRssMb) {
    violations.push(`idleRssMb=${idleRssMb} > ${GATE_BUDGETS.maxIdleRssMb}`)
  }
  if (eventLoopLagP99Ms === null || !Number.isFinite(eventLoopLagP99Ms)) {
    violations.push('eventLoopLagP99Ms=missing')
  } else if (eventLoopLagP99Ms > GATE_BUDGETS.maxLagP99Ms) {
    violations.push(`eventLoopLagP99Ms=${eventLoopLagP99Ms} > ${GATE_BUDGETS.maxLagP99Ms}`)
  }
}
const result = {
  readyMs,
  idleRssMb,
  processCount: rss.count,
  ...(eventLoopLagP99Ms !== null ? { eventLoopLagP99Ms, eventLoopLagMaxMs } : {}),
  ...(gate ? { gatePass: violations.length === 0, budgets: GATE_BUDGETS } : {}),
  userDataDir,
}
console.log(JSON.stringify(result))
child.kill('SIGTERM')
await new Promise((resolvePromise) => {
  child.once('exit', () => resolvePromise())
  setTimeout(resolvePromise, 5_000)
})
if (!keep && child.exitCode !== null) rmSync(workDir, { recursive: true, force: true })
if (gate && violations.length > 0) {
  console.error(`[bench:gate] 性能门禁未通过：${violations.join('; ')}`)
  process.exit(1)
}
