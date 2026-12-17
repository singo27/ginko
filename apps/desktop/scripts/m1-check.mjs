#!/usr/bin/env node
/**
 * M1a 端到端自测（应用内驱动器，跑真实 Electron 进程）。
 *
 * 为什么不用 Playwright Electron：Electron 45.3.3 已移除全局 CDP 调试入口
 * （`--remote-debugging-port` / `--remote-debugging-pipe` 均为 bad option，与
 * `docs/design/invariants.md` I12「生产包严禁全局调试端口」同源）。
 * 因此用两个真实进程阶段验收：
 *   phase 1：冷启动 / 壳层 DOM / Z-Order / 导航 / 查找 / 新建身份 / 标签开关 / UI 创建 / 墓碑删除；
 *   phase 2：同一 userData 重启，断言墓碑已物理清理、身份与窗口恢复。
 *
 * 用法：仓库根 `pnpm m1:check`（或本目录 `node scripts/m1-check.mjs`；需先 `pnpm run build`）。
 * 默认**静默**：窗口不上屏、不弹原生对话框、不抢焦点（显示相关断言按 `GINKO_HEADLESS=1` 跳过）；
 * 要眼看着跑（调试 UI）显式加 `--show`，仓库根等价命令为 `pnpm m1:check:show`。
 */
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildElectronSpawnSpec } from './electron-launch.mjs'

const require = createRequire(import.meta.url)
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
/** @type {string} */
const electronBinary = require('electron')

function fail(message) {
  console.error(`[m1-check] ${message}`)
  process.exit(1)
}

if (!existsSync(join(repoRoot, 'dist', 'electron', 'main.cjs'))) {
  fail('缺少 dist/electron/main.cjs，请先运行：node scripts/build.mjs')
}
if (!existsSync(join(repoRoot, 'dist', 'shell', 'index.html'))) {
  fail('缺少 dist/shell/index.html，请先运行：node scripts/build.mjs')
}
{
  const distStamp = Math.min(
    statSync(join(repoRoot, 'dist', 'electron', 'main.cjs')).mtimeMs,
    statSync(join(repoRoot, 'dist', 'shell', 'index.html')).mtimeMs,
  )
  const stale = [
    'src/adapters/electron/self-test.ts',
    'src/shell/components/dialogs/IdentityEditor.vue',
    'src/shell/composables/useIdentities.ts',
  ].filter((rel) => {
    const path = join(repoRoot, rel)
    return existsSync(path) && statSync(path).mtimeMs > distStamp + 1000
  })
  if (stale.length > 0) {
    fail(`dist 落后于源码（${stale.join(', ')}）。m1:check 跑的是已构建产物，请先：pnpm run build`)
  }
}

const SCRIPT_OWN_FLAGS = new Set(['--stress', '--bench', '--headless', '--show'])
const rawArgs = process.argv.slice(2)
const stressMode = rawArgs.includes('--stress')
const benchMode = rawArgs.includes('--bench')
// 默认静默：不显示窗口、不弹 alert、不抢焦点，避免自测在狗粮（dogfooding）期间打断人。
// 需要眼看界面时显式 `--show`；`--headless` 保留为显式静默（无显示环境也用它）。
const showMode = rawArgs.includes('--show')
const headlessMode = !showMode || rawArgs.includes('--headless')
if (showMode && (rawArgs.includes('--headless') || process.env.GINKO_HEADLESS === '1')) {
  fail('--show 与静默模式互斥：要可见运行请去掉 --headless / GINKO_HEADLESS。')
}
const passthroughArgs = rawArgs.filter((arg) => !SCRIPT_OWN_FLAGS.has(arg))
const workDir = mkdtempSync(join(tmpdir(), 'ginko-m1-check-'))
const userDataDir = join(workDir, 'userData')
const outDir = join(workDir, 'out')
mkdirSync(userDataDir, { recursive: true })
mkdirSync(outDir, { recursive: true })

/**
 * 起一个真实 Electron 自测阶段进程。
 * @param {1 | 2} phase
 * @param {Record<string, string>} extraEnv
 * @returns {Promise<{ code: number | null; output: string }>}
 */
function runPhase(phase, extraEnv) {
  return new Promise((resolvePromise) => {
    const launch = buildElectronSpawnSpec({
      appPath: repoRoot,
      rawArgv: passthroughArgs,
      headless: headlessMode,
      extraEnv: {
        GINKO_SELF_TEST: '1',
        ...(headlessMode ? { GINKO_HEADLESS: '1' } : {}),
        GINKO_SELF_TEST_PHASE: String(phase),
        GINKO_USER_DATA_DIR: userDataDir,
        GINKO_SELF_TEST_OUTDIR: outDir,
        GINKO_WRITE_GATE_FIXTURE: '1',
        ...(stressMode ? { GINKO_E2E_STRESS: '1' } : {}),
        ...(benchMode ? { GINKO_E2E_BENCH: '1' } : {}),
        ...extraEnv,
      },
    })
    const child = spawn(electronBinary, launch.args, {
      cwd: repoRoot,
      env: launch.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    const appendOutput = (chunk) => {
      const text = String(chunk)
      output += text
      // 压测 / OSR 基准会打大量 GPU 日志；无界拼接会把父进程拖进 O(n²) GC，
      // 管道反压再堵住 Electron 的 stderr（console.error / Chromium 日志），压测每轮从 5ms 变成数秒。
      if (output.length > 200_000) output = output.slice(-100_000)
    }
    child.stdout?.on('data', appendOutput)
    child.stderr?.on('data', appendOutput)
    // 数据面真机用例（含 SIGKILL / 熔断，带真实退避等待）进入 phase 1 后，给足预算避免误判超时。
    const phaseTimeoutMs = stressMode && benchMode ? 900_000 : stressMode || benchMode ? 480_000 : 180_000
    const timer = setTimeout(() => {
      output += '\n[m1-check] 阶段超时，强制结束\n'
      child.kill('SIGKILL')
    }, phaseTimeoutMs)
    child.on('exit', (code) => {
      clearTimeout(timer)
      resolvePromise({ code, output })
    })
  })
}

function readReport(phase) {
  const path = join(outDir, `report-phase${phase}.json`)
  if (!existsSync(path)) return { path, report: null }
  try {
    return { path, report: JSON.parse(readFileSync(path, 'utf8')) }
  } catch {
    return { path, report: null }
  }
}

function printReport(phase, report) {
  const label = `phase ${phase}`
  if (report === null) {
    console.error(`[m1-check] ${label}: 未产出报告`)
    return false
  }
  const passed = report.cases.filter((item) => item.ok)
  console.log(`[m1-check] ${label}: ${report.pass ? 'PASS' : 'FAIL'} (${passed.length}/${report.cases.length})`)
  for (const item of report.cases) {
    console.log(`  ${item.ok ? '✓' : '✘'} ${item.name}${item.detail ? ` — ${item.detail}` : ''}`)
  }
  if (report.bench !== undefined) {
    console.log(
      `  基准 OSR：后台标签=${report.bench.backgroundTabs} 空闲RSS=${report.bench.rssMb}MB Δ=${report.bench.rssDeltaMb}MB 镜像≈${report.bench.mirrorFps}fps`,
    )
  }
  if (report.stress !== undefined) {
    console.log(
      `  压测 ${report.stress.name}: ${report.stress.iterations} 轮，p50=${report.stress.p50Ms}ms p95=${report.stress.p95Ms}ms max=${report.stress.maxMs}ms`,
    )
  }
  if (typeof report.screenshotPath === 'string' && existsSync(report.screenshotPath)) {
    console.log(`  壳层截图：${report.screenshotPath}`)
  }
  return report.pass
}

/**
 * 崩溃恢复阶段：正常启动同一 userData 后 SIGKILL，再以 phase 2 校验器启动，
 * 断言恢复标签且能区分「上次异常退出」。
 */
async function runCrashRecovery(crashUserDataDir) {
  const crashed = await new Promise((resolvePromise) => {
    const launch = buildElectronSpawnSpec({
      appPath: repoRoot,
      rawArgv: passthroughArgs,
      headless: headlessMode,
      extraEnv: {
        GINKO_BENCH: '1',
        GINKO_USER_DATA_DIR: crashUserDataDir,
      },
    })
    const child = spawn(electronBinary, launch.args, {
      cwd: repoRoot,
      env: launch.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout?.on('data', (chunk) => {
      output += String(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      output += String(chunk)
    })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      resolvePromise({ ready: false, output })
    }, 30_000)
    let settling = false
    const poll = setInterval(() => {
      if (settling || !output.includes('[bench] readyMs=')) return
      settling = true
      clearInterval(poll)
      clearTimeout(timer)
      // `readyMs` 已在 `windowManager.start()`（恢复 + persist）之后。
      // 夹具服务已不在：再等几百毫秒，失败导航会把激活标签切到末尾并落盘。
      // 只让出一轮事件循环给 persist 刷盘，立刻 SIGKILL。
      setTimeout(() => {
        child.kill('SIGKILL')
      }, 50).unref?.()
      child.once('exit', () => resolvePromise({ ready: true, output }))
    }, 50)
    child.once('exit', () => {
      clearInterval(poll)
      clearTimeout(timer)
      resolvePromise({ ready: output.includes('[bench] readyMs='), output })
    })
  })
  if (!crashed.ready) {
    console.error('[m1-check] 崩溃恢复阶段：应用未能就绪')
    console.error(crashed.output.slice(-2000))
    return { ok: false, report: null }
  }
  const verifyRun = await runPhase(2, {
    GINKO_EXPECT_CRASHED: '1',
    GINKO_SELF_TEST_PHASE1: join(outDir, 'report-phase1.json'),
    GINKO_USER_DATA_DIR: crashUserDataDir,
  })
  const verify = readReport(2)
  const ok = printReport(2, verify.report)
  if (verify.report === null) console.error(verifyRun.output.slice(-4000))
  return { ok: ok && verifyRun.code === 0, report: verify.report }
}

async function main() {
  console.log(`[m1-check] userData=${userDataDir}`)
  console.log(
    `[m1-check] 模式：${headlessMode ? '静默（不显示窗口；显示相关断言跳过，--show 可看界面）' : '可见（窗口会占用桌面）'}`,
  )
  const phase1Run = await runPhase(1, {})
  const phase1 = readReport(1)
  const phase1Ok = printReport(1, phase1.report)
  const phase1CodeOk = phase1Run.code === 0
  if (phase1.report === null) console.error(phase1Run.output.slice(-4000))

  // 崩溃恢复必须用 phase 1 退出时的盘面：phase 2 会把已死夹具 URL 落成空串，
  // 再 SIGKILL 会按「lastUrl 匹配失败 → 末尾标签」恢复，误伤 active-tab-restored。
  const crashUserDataDir = join(workDir, 'userData-crash')
  if (phase1Ok) cpSync(userDataDir, crashUserDataDir, { recursive: true })

  const phase2Run = await runPhase(2, { GINKO_SELF_TEST_PHASE1: phase1.path })
  const phase2 = readReport(2)
  const phase2Ok = printReport(2, phase2.report)
  const phase2CodeOk = phase2Run.code === 0
  if (phase2.report === null) console.error(phase2Run.output.slice(-4000))

  let phase3Ok = true
  let phase3Ran = false
  if (phase1Ok && phase2Ok) {
    console.log('[m1-check] 崩溃恢复阶段（SIGKILL -> 重启校验）')
    const crash = await runCrashRecovery(crashUserDataDir)
    phase3Ran = true
    phase3Ok = crash.ok
  }
  const pass = phase1Ok && phase1CodeOk && phase2Ok && phase2CodeOk && phase3Ok
  if (phase3Ran) console.log(`[m1-check] 崩溃恢复阶段：${phase3Ok ? 'PASS' : 'FAIL'}`)
  if (pass) {
    // 成功时保留截图，清理临时 userData；失败时保留现场供排查
    const keepDir = join(repoRoot, 'test-results')
    mkdirSync(keepDir, { recursive: true })
    const screenshot = phase1.report?.screenshotPath
    if (typeof screenshot === 'string' && existsSync(screenshot)) {
      const target = join(keepDir, 'm1-self-test-shell.png')
      try {
        const { copyFileSync } = await import('node:fs')
        copyFileSync(screenshot, target)
        console.log(`[m1-check] 截图已保存：${target}`)
      } catch {
        // 截图复制失败不影响验收结论
      }
    }
    rmSync(workDir, { recursive: true, force: true })
    console.log('[m1-check] 全部通过')
    process.exit(0)
  }
  console.error(`[m1-check] 失败；现场保留于 ${workDir}`)
  process.exit(1)
}

main().catch((error) => {
  console.error('[m1-check] 运行异常：', error)
  process.exit(1)
})
