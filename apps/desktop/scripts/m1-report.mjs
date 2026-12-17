#!/usr/bin/env node
/**
 * M1 可复现进度报告生成器。
 *
 * 依次执行静态门禁（文档 / 能力面 / 宿主组合 / UI / 依赖图 / lint / format / 类型 / 单测）、构建与真机自测，
 * 解析结果，生成可直接归档 / 阅读的 Markdown 报告
 * （输出到 test-results/m1-progress-report.md，同时写 JSON）。
 *
 * 用法：
 *   node scripts/m1-report.mjs            # 门禁 + 单测 + 构建 + 三阶段真机自测（默认静默，不上屏）
 *   node scripts/m1-report.mjs --full     # 追加 --stress（200 次收回）与 --bench（OSR 基准）
 *   node scripts/m1-report.mjs --show     # 真机自测显式可见（仅人工排查 UI 时用）
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const full = process.argv.includes('--full')
/** 真机自测默认静默：报告生成本身不该占用桌面；`--show` 才显式上屏。 */
const show = process.argv.includes('--show')
const resultsDir = join(repoRoot, 'test-results')
mkdirSync(resultsDir, { recursive: true })

const steps = []

/** @param {string} name @param {string} command @param {string[]} args @param {number} timeoutMs @param {string} [cwd] */
function run(name, command, args, timeoutMs = 600_000, cwd = repoRoot) {
  const startedAt = Date.now()
  let output = ''
  let ok = false
  try {
    output = execFileSync(command, args, {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    ok = true
  } catch (error) {
    output = `${error.stdout ?? ''}${error.stderr ?? ''}${error.message ?? ''}`
    ok = false
  }
  steps.push({ name, command: `${command} ${args.join(' ')}`, ok, durationMs: Date.now() - startedAt, output })
  console.log(`[m1-report] ${ok ? '✓' : '✘'} ${name}（${((Date.now() - startedAt) / 1000).toFixed(1)}s）`)
  return ok
}

function gitRev() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim()
  } catch {
    return 'unknown'
  }
}

function gitDirty() {
  try {
    return execFileSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8' }).trim() !== ''
  } catch {
    return true
  }
}

/** 从命令输出提取关键指标。 */
function extractMetrics() {
  const all = steps.map((step) => step.output).join('\n')
  // 每个真机自测步骤单独汇总阶段（避免三个 m1-check 运行的阶段被串在一起）
  const phaseRuns = steps
    .filter((step) => /phase 1: (PASS|FAIL)/.test(step.output))
    .map((step) => {
      const phases = [...step.output.matchAll(/phase (\d): (PASS|FAIL) \((\d+)\/(\d+)\)/g)].map((match) => ({
        phase: Number(match[1]),
        pass: match[2] === 'PASS',
        ok: Number(match[3]),
        total: Number(match[4]),
      }))
      const crash = /崩溃恢复阶段：(PASS|FAIL)/.exec(step.output)
      return {
        name: step.name,
        phases,
        crash: crash === null ? null : crash[1],
        pass: phases.every((item) => item.pass) && (crash === null || crash[1] === 'PASS'),
      }
    })
  const testMatches = [...all.matchAll(/Tests\s+(\d+) passed/gi)].map((match) => Number(match[1]))
  const tests = testMatches.length === 0 ? null : testMatches.reduce((sum, count) => sum + count, 0)
  const stress = /压测 [^:]+: (\d+) 轮，p50=(\d+)ms p95=(\d+)ms max=(\d+)ms/.exec(all)
  const bench = /基准 OSR：后台标签=(\d+)[^=]*=([\d.]+)MB[^=]*=([\d.]+)MB[^=]*≈(\d+)fps/.exec(all)
  const crash = /崩溃恢复阶段：(PASS|FAIL)/.exec(all)
  const caps = /目录 (\d+) \/ 暴露 (\d+)/.exec(all)
  return {
    phaseRuns,
    capabilities: caps === null ? null : { catalog: Number(caps[1]), exposed: Number(caps[2]) },
    unitTests: tests,
    stress:
      stress === null
        ? null
        : {
            iterations: Number(stress[1]),
            p50Ms: Number(stress[2]),
            p95Ms: Number(stress[3]),
            maxMs: Number(stress[4]),
          },
    bench:
      bench === null
        ? null
        : {
            backgroundTabs: Number(bench[1]),
            rssMb: Number(bench[2]),
            rssDeltaMb: Number(bench[3]),
            mirrorFps: Number(bench[4]),
          },
    crash: crash === null ? null : crash[1],
  }
}

function main() {
  const node = process.execPath
  const root = resolve(repoRoot, '..', '..')
  run('文档校验（地图 / 链接 / § 引用 / 预算 / 文首块）', node, ['scripts/check-docs.mjs'], 600_000, root)
  run('能力面交叉校验（目录 / §3.1 / status / 归属 / 装配）', node, ['scripts/check-capabilities.mjs'], 600_000, root)
  run(
    '平台包目录一致性（展示目录 ↔ 官方包 manifest）',
    node,
    ['scripts/check-packages.mjs', '--require-assets'],
    600_000,
    root,
  )
  run('宿主组合契约（ginko:* 事件词汇 / 行数上限）', node, ['scripts/check-host-composition.mjs'], 600_000, root)
  run('UI 样式纪律（壳层无 style 块 / 颜色单一真源 / cn()）', node, ['scripts/check-ui-rules.mjs'], 600_000, root)
  run('依赖图门禁（包边界与跨层方向）', 'pnpm', ['run', 'depcruise'], 600_000, root)
  run('lint（oxlint）', 'pnpm', ['run', 'lint'], 600_000, root)
  run('format（oxfmt --check）', 'pnpm', ['run', 'format:check'], 600_000, root)
  run('TypeScript 类型检查（tsc + vue-tsc，全部包）', 'pnpm', ['-w', 'run', 'typecheck'])
  run('单元测试（全部 workspace 包）', 'pnpm', ['-w', 'run', 'test'])
  run('构建（main/preload/shield/plugin-preload/probe/mcp/shell）', node, ['scripts/build.mjs'])
  if (full) {
    // 合并三阶段基础用例 + 200 次收回压测 + OSR 基准于单轮运行，消除 2 轮重复起窗（12+ 次窗口收敛为 4 次）
    run('真机三阶段自测 + 200 次收回压测 + OSR 基准', node, [
      'scripts/m1-check.mjs',
      '--stress',
      '--bench',
      ...(show ? ['--show'] : ['--headless']),
    ])
  } else {
    run('真机三阶段自测（冷启动 → 重启 → 崩溃恢复）', node, [
      'scripts/m1-check.mjs',
      ...(show ? ['--show'] : ['--headless']),
    ])
  }

  const metrics = extractMetrics()
  const allOk = steps.every((step) => step.ok)
  const rev = gitRev()
  const dirty = gitDirty()
  const now = new Date().toISOString()
  const report = {
    generatedAt: now,
    gitRev: rev,
    gitDirty: dirty,
    full,
    pass: allOk,
    metrics,
    steps: steps.map((step) => ({ name: step.name, command: step.command, ok: step.ok, durationMs: step.durationMs })),
  }
  const reportBase = 'm1-progress-report'
  writeFileSync(join(resultsDir, `${reportBase}.json`), JSON.stringify(report, null, 2))

  const mark = (ok) => (ok ? '✅' : '❌')
  const lines = [
    '# Ginko M1 可复现进度报告',
    '',
    `- 生成时间：${now}`,
    `- 提交：\`${rev}\`${dirty ? '（工作树有未提交改动）' : '（工作树干净）'}`,
    `- 结论：${allOk ? '**自动化门禁与真机自测全部通过**' : '**存在失败项，见下**'}`,
    '',
    '## 一键复现',
    '',
    '```sh',
    'pnpm m1:report --full   # 仓库根执行：门禁 + 单测 + 构建 + 三阶段真机自测 + 压测 + 基准',
    '```',
    '',
    '## 结果',
    '',
    '| 检查 | 结果 | 耗时 |',
    '| --- | --- | --- |',
    ...steps.map((step) => `| ${step.name} | ${mark(step.ok)} | ${(step.durationMs / 1000).toFixed(1)}s |`),
    '',
  ]
  for (const run of metrics.phaseRuns) {
    const phasesText = run.phases
      .map((item, idx) => `${idx === 2 ? '阶段 3（崩溃恢复）' : `阶段 ${item.phase}`} ${item.ok}/${item.total}`)
      .join('；')
    lines.push(
      `- 真机自测「${run.name}」：${phasesText}${run.crash === null ? '' : `；崩溃恢复 ${run.crash}`} ${run.pass ? '✅' : '❌'}`,
    )
  }
  if (metrics.capabilities !== null) {
    lines.push(`- 能力面：注册表 ${metrics.capabilities.catalog} / MCP 暴露 ${metrics.capabilities.exposed}`)
  }
  if (metrics.unitTests !== null) lines.push(`- 单元测试：${metrics.unitTests} 条通过`)
  if (metrics.stress !== null) {
    lines.push(
      `- 200 次收回压测：${metrics.stress.iterations} 轮，p50=${metrics.stress.p50Ms}ms / p95=${metrics.stress.p95Ms}ms / max=${metrics.stress.maxMs}ms，服务端写请求到达数恒为基线`,
    )
  }
  if (metrics.bench !== null) {
    lines.push(
      `- OSR 基准：${metrics.bench.backgroundTabs} 个后台标签空闲 RSS ${metrics.bench.rssMb}MB（增量 ${metrics.bench.rssDeltaMb}MB），镜像 ≈${metrics.bench.mirrorFps}fps`,
    )
  }
  lines.push(
    '',
    '## 验收覆盖与遗留',
    '',
    '- 逐条验收清单：`docs/archive/README.md`。',
    '- 进度与基线：`docs/state/status.md`。',
    '',
    '> 报告由 `scripts/m1-report.mjs` 自动生成；数字均来自本次真实 Electron 进程与测试运行，不含人工填写。',
    '',
  )
  writeFileSync(join(resultsDir, `${reportBase}.md`), lines.join('\n'))
  console.log(`[m1-report] 报告已生成：${join(resultsDir, `${reportBase}.md`)}`)
  console.log(`[m1-report] 结论：${allOk ? '全部通过' : '存在失败项'}`)
  process.exit(allOk ? 0 : 1)
}

main()
