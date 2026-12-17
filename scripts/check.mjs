#!/usr/bin/env node
/**
 * 仓库统一并行质量门禁编排器（见 `README.md` §2）：
 * - 直接解析各包本地二进制（免除串行嵌套 `pnpm` 启动开销）；
 * - 按 CPU 核数槽位并发调度静态门禁、`depcruise`、`oxfmt`、`oxlint`、增量 `tsc`/`vue-tsc` 与 `vitest`，
 *   避免无界子进程争抢导致测试超时或抖动；
 * - 自动扫描 `apps/*` 与 `packages/*`，新增 workspace 包不会静默漏检；
 * - 支持 `--only=typecheck|lint|test` 供单项脚本与 CI 复用。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const isWin = process.platform === 'win32'
const capacity = Math.max(2, availableParallelism())

function parseOnlyGroup(argv) {
  for (const arg of argv) {
    if (arg.startsWith('--only=')) {
      const value = arg.slice('--only='.length)
      if (value === 'typecheck' || value === 'lint' || value === 'test') return value
      throw new Error(`[check] 未知 --only 分组：${value}（可选：typecheck | lint | test）`)
    }
  }
  return null
}

function toolBin(packageDir, name) {
  const binName = isWin ? `${name}.cmd` : name
  const local = join(root, packageDir, 'node_modules', '.bin', binName)
  if (existsSync(local)) return local
  const hoisted = join(root, 'node_modules', '.bin', binName)
  if (existsSync(hoisted)) return hoisted
  throw new Error(`[check] 未找到工具二进制 ${name}（查找目录：${packageDir}）。请先执行 pnpm install。`)
}

function discoverWorkspaces() {
  const dirs = []
  for (const parent of ['packages', 'apps']) {
    const base = join(root, parent)
    if (!existsSync(base)) continue
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const relDir = `${parent}/${entry.name}`
      const pkgJsonPath = join(root, relDir, 'package.json')
      if (!existsSync(pkgJsonPath)) continue
      const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
      dirs.push({ relDir, name: pkg.name ?? relDir, scripts: pkg.scripts ?? {} })
    }
  }
  return dirs
}

function buildTypecheckTasks(workspaces) {
  const tasks = []
  for (const ws of workspaces) {
    if (!ws.scripts.typecheck) continue
    if (ws.relDir === 'apps/desktop') {
      tasks.push(
        {
          id: 'typecheck:desktop:shell',
          group: 'typecheck',
          weight: 1,
          priority: 90,
          cwd: ws.relDir,
          cmd: toolBin(ws.relDir, 'vue-tsc'),
          args: ['--noEmit', '-p', 'tsconfig.shell.json'],
        },
        {
          id: 'typecheck:desktop:main',
          group: 'typecheck',
          weight: 1,
          priority: 88,
          cwd: ws.relDir,
          cmd: toolBin(ws.relDir, 'tsc'),
          args: ['--noEmit', '-p', 'tsconfig.main.json'],
        },
        {
          id: 'typecheck:desktop:pages',
          group: 'typecheck',
          weight: 1,
          priority: 65,
          cwd: ws.relDir,
          cmd: toolBin(ws.relDir, 'tsc'),
          args: ['--noEmit', '-p', 'tsconfig.pages.json'],
        },
      )
      continue
    }
    const shortName = ws.relDir.split('/').pop() ?? ws.relDir
    const hasSeparateTests = existsSync(join(root, ws.relDir, 'tsconfig.tests.json'))
    tasks.push({
      id: hasSeparateTests ? `typecheck:${shortName}:src` : `typecheck:${shortName}`,
      group: 'typecheck',
      weight: 1,
      priority: 60,
      cwd: ws.relDir,
      cmd: toolBin(ws.relDir, 'tsc'),
      args: ['--noEmit', '-p', 'tsconfig.json'],
    })
    if (hasSeparateTests) {
      tasks.push({
        id: `typecheck:${shortName}:tests`,
        group: 'typecheck',
        weight: 1,
        priority: 58,
        cwd: ws.relDir,
        cmd: toolBin(ws.relDir, 'tsc'),
        args: ['--noEmit', '-p', 'tsconfig.tests.json'],
      })
    }
  }
  return tasks
}

function buildLintTasks(workspaces) {
  const tasks = [
    {
      id: 'lint:scripts',
      group: 'lint',
      weight: 1,
      priority: 50,
      cwd: '.',
      cmd: toolBin('.', 'oxlint'),
      args: ['-c', '.oxlintrc.jsonc', '--deny-warnings', 'scripts'],
    },
  ]
  for (const ws of workspaces) {
    if (!ws.scripts.lint) continue
    const shortName = ws.relDir.split('/').pop() ?? ws.relDir
    const targets = ['src', 'tests']
    if (existsSync(join(root, ws.relDir, 'scripts')) && ws.scripts.lint.includes('scripts')) {
      targets.push('scripts')
    }
    tasks.push({
      id: `lint:${shortName}`,
      group: 'lint',
      weight: 1,
      priority: 50,
      cwd: ws.relDir,
      cmd: toolBin(ws.relDir, 'oxlint'),
      args: ['-c', '.oxlintrc.jsonc', '--deny-warnings', ...targets],
    })
  }
  return tasks
}

function buildTestTasks(workspaces) {
  const tasks = []
  for (const ws of workspaces) {
    if (!ws.scripts.test) continue
    const shortName = ws.relDir.split('/').pop() ?? ws.relDir
    const isDesktop = ws.relDir === 'apps/desktop'
    const preferredWorkers = isDesktop ? 5 : 2
    const maxWorkers = Math.max(1, Math.min(preferredWorkers, capacity))
    const weight = isDesktop ? Math.min(4, capacity) : 1
    const priority = isDesktop ? 100 : 70
    tasks.push({
      id: `test:${shortName}`,
      group: 'test',
      weight,
      priority,
      cwd: ws.relDir,
      cmd: toolBin(ws.relDir, 'vitest'),
      args: ['run', `--maxWorkers=${maxWorkers}`],
    })
  }
  return tasks
}

function buildStaticTasks() {
  return [
    {
      id: 'depcruise',
      group: 'static',
      weight: 1,
      priority: 85,
      cwd: '.',
      cmd: toolBin('.', 'depcruise'),
      args: ['--config', '.dependency-cruiser.cjs', 'apps', 'packages'],
    },
    {
      id: 'check:docs',
      group: 'static',
      weight: 1,
      priority: 80,
      cwd: '.',
      cmd: process.execPath,
      args: ['scripts/check-docs.mjs'],
    },
    {
      id: 'check:caps',
      group: 'static',
      weight: 1,
      priority: 78,
      cwd: '.',
      cmd: process.execPath,
      args: ['scripts/check-capabilities.mjs'],
    },
    {
      id: 'check:packages',
      group: 'static',
      weight: 1,
      priority: 78,
      cwd: '.',
      cmd: process.execPath,
      args: ['scripts/check-packages.mjs', '--require-assets'],
    },
    {
      id: 'check:host',
      group: 'static',
      weight: 1,
      priority: 78,
      cwd: '.',
      cmd: process.execPath,
      args: ['scripts/check-host-composition.mjs'],
    },
    {
      id: 'check:ui',
      group: 'static',
      weight: 1,
      priority: 78,
      cwd: '.',
      cmd: process.execPath,
      args: ['scripts/check-ui-rules.mjs'],
    },
    {
      id: 'format:check',
      group: 'static',
      weight: 1,
      priority: 76,
      cwd: '.',
      cmd: toolBin('.', 'oxfmt'),
      args: [
        '-c',
        '.oxfmtrc.jsonc',
        '--check',
        'apps/**/*.{ts,vue}',
        'apps/desktop/src/pages/**/*.{html,css}',
        'apps/desktop/scripts/**/*.mjs',
        'packages/**/*.ts',
        'scripts/**/*.mjs',
        '*.ts',
      ],
    },
  ]
}

function runSubprocess(task) {
  return new Promise((resolve) => {
    const startedAt = Date.now()
    const chunks = []
    const child = spawn(task.cmd, task.args, {
      cwd: join(root, task.cwd),
      env: { ...process.env, FORCE_COLOR: '0' },
      shell: isWin && task.cmd.endsWith('.cmd'),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.stdout.on('data', (chunk) => chunks.push(chunk))
    child.stderr.on('data', (chunk) => chunks.push(chunk))
    child.on('error', (error) => {
      resolve({
        task,
        ok: false,
        code: 1,
        ms: Date.now() - startedAt,
        output: error.stack ?? error.message,
      })
    })
    child.on('close', (code) => {
      resolve({
        task,
        ok: code === 0,
        code: code ?? 1,
        ms: Date.now() - startedAt,
        output: Buffer.concat(chunks).toString('utf8').trim(),
      })
    })
  })
}

async function runWeightedDag(tasks) {
  const pending = [...tasks].sort((a, b) => b.priority - a.priority)
  let inUseSlots = 0
  let runningCount = 0
  const failures = []

  await new Promise((resolve) => {
    const pump = () => {
      if (pending.length === 0 && runningCount === 0) {
        resolve()
        return
      }
      let progressed = true
      while (progressed && pending.length > 0 && failures.length === 0) {
        progressed = false
        const available = capacity - inUseSlots
        if (available <= 0) break
        const idx = pending.findIndex((item) => Math.min(item.weight, capacity) <= available)
        if (idx === -1) break
        const [next] = pending.splice(idx, 1)
        const cost = Math.min(next.weight, capacity)
        inUseSlots += cost
        runningCount += 1
        progressed = true
        runSubprocess(next).then((result) => {
          inUseSlots -= cost
          runningCount -= 1
          if (result.ok) {
            console.log(`[check] ✓ ${result.task.id} (${result.ms}ms)`)
          } else {
            failures.push(result)
            console.error(`[check] ✗ ${result.task.id} (${result.ms}ms, exit=${result.code})`)
          }
          pump()
        })
      }
      if (failures.length > 0 && runningCount === 0) {
        resolve()
      }
    }
    pump()
  })

  return failures
}

async function main() {
  const startedAt = Date.now()
  const onlyGroup = parseOnlyGroup(process.argv.slice(2))
  mkdirSync(join(root, 'node_modules', '.cache', 'tsbuildinfo'), { recursive: true })

  const workspaces = discoverWorkspaces()
  const allTasks = [
    ...buildStaticTasks(),
    ...buildLintTasks(workspaces),
    ...buildTypecheckTasks(workspaces),
    ...buildTestTasks(workspaces),
  ]
  const selected = onlyGroup === null ? allTasks : allTasks.filter((task) => task.group === onlyGroup)
  if (selected.length === 0) {
    throw new Error(`[check] 没有匹配到待执行任务（only=${onlyGroup ?? 'all'}）`)
  }

  if (selected.some((task) => task.group === 'test')) {
    const { execFileSync } = await import('node:child_process')
    execFileSync(process.execPath, [join(root, 'scripts', 'build-contracts.mjs')], { cwd: root, stdio: 'inherit' })
  }

  const label = onlyGroup ?? 'all'
  console.log(`[check] running ${selected.length} tasks (mode=${label}, slots=${capacity}) ...`)
  const failures = await runWeightedDag(selected)

  if (failures.length > 0) {
    for (const failure of failures) {
      console.error(`\n── ${failure.task.id} (cwd=${failure.task.cwd}) ──`)
      if (failure.output !== '') {
        console.error(failure.output)
      }
    }
    console.error(`\n[check] failed (${failures.length} task(s)) in ${Date.now() - startedAt}ms`)
    process.exit(1)
  }

  console.log(`[check] ok (${selected.length} tasks) in ${Date.now() - startedAt}ms`)
}

main().catch((error) => {
  console.error('[check] fatal:', error)
  process.exit(1)
})
