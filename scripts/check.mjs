#!/usr/bin/env node
/**
 * 仓库统一并行质量门禁编排器（见 `README.md` §2）：
 * - 直接解析各包本地二进制（免除串行嵌套 `pnpm` 启动开销）；
 * - 将 `build:sdk` 纳入非阻塞 DAG 前置节点（仅阻塞真正消费 `packages/plugin-sdk/dist` 的任务）；
 * - 基于全量输入文件字节 SHA-256 的确定性内容缓存（`node_modules/.cache/ginko-check/`，`--no-cache` 或 `GINKO_NO_CACHE=1` 旁路）；
 * - 常驻 `worker_threads` 复用单实例 `typescript` 增量编译器（`--incremental` + `.tsbuildinfo`）并线程内运行纯 Node 静态门禁；
 * - 合并等价多包 `oxlint` 调用（自动嵌套 `.oxlintrc.jsonc`），按 CPU 核数槽位（支持 `GINKO_CHECK_SLOTS` 跨仓协调）调度 DAG；
 * - 自动扫描 `apps/*` 与 `packages/*`，支持 `--only=typecheck|lint|test` 与 `--no-cache`。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { isPluginSdkBuildUpToDate } from './build-plugin-sdk.mjs'
import { createRepoSnapshot, createTaskCache, isCacheDisabled } from './check-cache.mjs'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const root = join(scriptDir, '..')
process.chdir(root)

const isWin = process.platform === 'win32'
const requestedSlots = Number.parseInt(process.env['GINKO_CHECK_SLOTS'] ?? '', 10)
const capacity = Math.max(
  2,
  Number.isFinite(requestedSlots) && requestedSlots > 0 ? requestedSlots : availableParallelism(),
)

function parseArgs(argv) {
  let onlyGroup = null
  for (const arg of argv) {
    if (arg === '--no-cache') continue
    if (arg.startsWith('--only=')) {
      const value = arg.slice('--only='.length)
      if (value === 'typecheck' || value === 'lint' || value === 'test') {
        onlyGroup = value
        continue
      }
      throw new Error(`[check] 未知 --only 分组：${value}（可选：typecheck | lint | test）`)
    }
  }
  return { onlyGroup, noCache: isCacheDisabled(argv) }
}

function toolBin(packageDir, name) {
  const binName = isWin ? `${name}.cmd` : name
  const local = join(root, packageDir, 'node_modules', '.bin', binName)
  if (existsSync(local)) return local
  const hoisted = join(root, 'node_modules', '.bin', binName)
  if (existsSync(hoisted)) return hoisted
  throw new Error(`[check] 未找到工具二进制 ${name}（查找目录：${packageDir}）。请先执行 pnpm install。`)
}

function resolveTsAnchorPkgJson(workspaces) {
  for (const ws of workspaces) {
    if (existsSync(join(root, ws.relDir, 'node_modules', 'typescript', 'package.json'))) {
      return join(root, ws.relDir, 'package.json')
    }
  }
  return join(root, 'package.json')
}

function discoverWorkspaces() {
  const dirs = []
  for (const parent of ['packages', 'apps']) {
    const base = join(root, parent)
    if (!existsSync(base)) continue
    for (const entry of readdirSync(base, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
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

function createTsWorkerPool(poolSize, anchorPkgJson) {
  const workers = []
  const idle = []
  const queue = []
  const pendingByReq = new Map()
  let nextReqId = 1

  const pump = () => {
    while (idle.length > 0 && queue.length > 0) {
      const worker = idle.pop()
      const job = queue.shift()
      pendingByReq.set(job.reqId, { worker, resolve: job.resolve })
      worker.postMessage(job.payload)
    }
  }

  function ensureWorkers(targetCount) {
    while (workers.length < targetCount) {
      const worker = new Worker(join(scriptDir, 'ts-check-worker.mjs'), {
        workerData: { anchorPkgJson },
      })
      worker.on('message', (msg) => {
        const entry = pendingByReq.get(msg.reqId)
        if (!entry) return
        pendingByReq.delete(msg.reqId)
        idle.push(entry.worker)
        entry.resolve(msg)
        pump()
      })
      worker.on('error', (err) => {
        for (const [reqId, entry] of pendingByReq.entries()) {
          if (entry.worker === worker) {
            pendingByReq.delete(reqId)
            entry.resolve({ ok: false, code: 1, ms: 0, output: err.stack ?? err.message })
          }
        }
      })
      workers.push(worker)
      idle.push(worker)
    }
  }

  return {
    run(payload, maxThreads = poolSize) {
      ensureWorkers(Math.max(1, Math.min(poolSize, maxThreads)))
      return new Promise((resolve) => {
        const reqId = nextReqId
        nextReqId += 1
        queue.push({ reqId, payload: { reqId, ...payload }, resolve })
        pump()
      })
    },
    async close() {
      await Promise.all(workers.map((w) => w.terminate()))
    },
  }
}

function isPkgPublicTsInput(rel, pkgShortName) {
  return (
    rel.startsWith(`packages/${pkgShortName}/src/`) ||
    rel === `packages/${pkgShortName}/package.json` ||
    rel.startsWith(`packages/${pkgShortName}/tsconfig`)
  )
}

function matchPackageTsInputs(shortName, wsRelDir) {
  if (shortName === 'plugin-sdk' || shortName === 'cordis') {
    return (rel) => rel === 'tsconfig.base.json' || rel.startsWith(`${wsRelDir}/`)
  }
  if (shortName === 'desktop-contracts') {
    return (rel) =>
      rel === 'tsconfig.base.json' || isPkgPublicTsInput(rel, 'plugin-sdk') || rel.startsWith(`${wsRelDir}/`)
  }
  if (shortName === 'browser-core') {
    return (rel) =>
      rel === 'tsconfig.base.json' ||
      isPkgPublicTsInput(rel, 'plugin-sdk') ||
      isPkgPublicTsInput(rel, 'desktop-contracts') ||
      isPkgPublicTsInput(rel, 'cordis') ||
      rel.startsWith(`${wsRelDir}/`)
  }
  return (rel) =>
    rel === 'tsconfig.base.json' ||
    /^packages\/[^/]+\/(?:src\/|package\.json$|tsconfig)/.test(rel) ||
    rel.startsWith(`${wsRelDir}/`)
}

function isAllPackagesPublicTsInput(rel) {
  return rel === 'tsconfig.base.json' || /^packages\/[^/]+\/(?:src\/|package\.json$|tsconfig)/.test(rel)
}

function buildTypecheckTasks(workspaces, tsBuildInfoDir, noCache) {
  const tasks = []
  for (const ws of workspaces) {
    if (!ws.scripts.typecheck) continue
    if (ws.relDir === 'apps/desktop') {
      const shellBuildInfo = join(tsBuildInfoDir, 'desktop.shell.tsbuildinfo')
      tasks.push(
        {
          id: 'typecheck:desktop:shell',
          group: 'typecheck',
          kind: 'subprocess',
          weight: 1,
          priority: 112,
          dependsOn: ['build:sdk'],
          cwd: ws.relDir,
          cmd: toolBin(ws.relDir, 'vue-tsc'),
          args: ['--noEmit', '--incremental', '--tsBuildInfoFile', shellBuildInfo, '-p', 'tsconfig.shell.json'],
          cacheMatch: (rel) =>
            rel === 'tsconfig.base.json' ||
            isPkgPublicTsInput(rel, 'plugin-sdk') ||
            isPkgPublicTsInput(rel, 'desktop-contracts') ||
            rel.startsWith('apps/desktop/tsconfig') ||
            rel === 'apps/desktop/package.json' ||
            rel.startsWith('apps/desktop/src/shell/'),
        },
        {
          id: 'typecheck:desktop:main',
          group: 'typecheck',
          kind: 'ts-worker',
          weight: 1,
          priority: 96,
          dependsOn: ['build:sdk'],
          cwd: ws.relDir,
          tsconfig: 'tsconfig.main.json',
          fallbackBuildInfoPath: join(tsBuildInfoDir, 'desktop.main.tsbuildinfo'),
          cold: noCache,
          cacheMatch: (rel) =>
            isAllPackagesPublicTsInput(rel) ||
            (rel.startsWith('apps/desktop/') &&
              !rel.startsWith('apps/desktop/src/shell/') &&
              !rel.startsWith('apps/desktop/src/pages/')),
        },
        {
          id: 'typecheck:desktop:pages',
          group: 'typecheck',
          kind: 'ts-worker',
          weight: 1,
          priority: 72,
          cwd: ws.relDir,
          tsconfig: 'tsconfig.pages.json',
          fallbackBuildInfoPath: join(tsBuildInfoDir, 'desktop.pages.tsbuildinfo'),
          cold: noCache,
          cacheMatch: (rel) =>
            rel === 'tsconfig.base.json' ||
            rel.startsWith('apps/desktop/tsconfig') ||
            rel === 'apps/desktop/package.json' ||
            rel.startsWith('apps/desktop/src/pages/'),
        },
      )
      continue
    }
    const shortName = ws.relDir.split('/').pop() ?? ws.relDir
    const hasSeparateTests = existsSync(join(root, ws.relDir, 'tsconfig.tests.json'))
    const pkgTsMatcher = matchPackageTsInputs(shortName, ws.relDir)
    const needsSdk = shortName !== 'plugin-sdk' && shortName !== 'cordis'
    tasks.push({
      id: hasSeparateTests ? `typecheck:${shortName}:src` : `typecheck:${shortName}`,
      group: 'typecheck',
      kind: 'ts-worker',
      weight: 1,
      priority: 74,
      dependsOn: needsSdk ? ['build:sdk'] : [],
      cwd: ws.relDir,
      tsconfig: 'tsconfig.json',
      fallbackBuildInfoPath: join(tsBuildInfoDir, `${shortName}.tsbuildinfo`),
      cold: noCache,
      cacheMatch: pkgTsMatcher,
    })
    if (hasSeparateTests) {
      tasks.push({
        id: `typecheck:${shortName}:tests`,
        group: 'typecheck',
        kind: 'ts-worker',
        weight: 1,
        priority: 70,
        dependsOn: needsSdk ? ['build:sdk'] : [],
        cwd: ws.relDir,
        tsconfig: 'tsconfig.tests.json',
        fallbackBuildInfoPath: join(tsBuildInfoDir, `${shortName}.tests.tsbuildinfo`),
        cold: noCache,
        cacheMatch: pkgTsMatcher,
      })
    }
  }
  return tasks
}

function buildLintTasks(workspaces) {
  const canBatchAll = workspaces
    .filter((ws) => Boolean(ws.scripts.lint))
    .every((ws) => existsSync(join(root, ws.relDir, '.oxlintrc.jsonc')) && !ws.scripts.lint.includes('--config='))

  if (canBatchAll) {
    const targets = ['scripts']
    for (const ws of workspaces) {
      if (!ws.scripts.lint) continue
      for (const sub of ['src', 'tests']) {
        if (existsSync(join(root, ws.relDir, sub))) targets.push(`${ws.relDir}/${sub}`)
      }
      if (existsSync(join(root, ws.relDir, 'scripts')) && ws.scripts.lint.includes('scripts')) {
        targets.push(`${ws.relDir}/scripts`)
      }
    }
    return [
      {
        id: 'lint',
        group: 'lint',
        kind: 'subprocess',
        weight: 1,
        priority: 84,
        cwd: '.',
        cmd: toolBin('.', 'oxlint'),
        args: ['--deny-warnings', ...targets],
        cacheMatch: (rel) =>
          rel.endsWith('.oxlintrc.jsonc') ||
          rel.startsWith('scripts/') ||
          rel.startsWith('apps/') ||
          rel.startsWith('packages/'),
      },
    ]
  }

  const tasks = [
    {
      id: 'lint:scripts',
      group: 'lint',
      kind: 'subprocess',
      weight: 1,
      priority: 82,
      cwd: '.',
      cmd: toolBin('.', 'oxlint'),
      args: ['-c', '.oxlintrc.jsonc', '--deny-warnings', 'scripts'],
      cacheMatch: (rel) => rel === '.oxlintrc.jsonc' || rel.startsWith('scripts/'),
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
      kind: 'subprocess',
      weight: 1,
      priority: 82,
      cwd: ws.relDir,
      cmd: toolBin(ws.relDir, 'oxlint'),
      args: ['-c', '.oxlintrc.jsonc', '--deny-warnings', ...targets],
      cacheMatch: (rel) => rel === '.oxlintrc.jsonc' || rel.startsWith(`${ws.relDir}/`),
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
    const weight = isDesktop ? Math.max(1, Math.min(5, Math.floor(capacity * 0.6))) : 1
    const preferredWorkers = isDesktop
      ? Math.max(2, Math.min(6, weight + (capacity >= 8 ? 1 : 0)))
      : capacity <= 4
        ? 1
        : 2
    const maxWorkers = Math.max(1, Math.min(preferredWorkers, capacity))
    const priority = isDesktop ? 120 : 102
    tasks.push({
      id: `test:${shortName}`,
      group: 'test',
      kind: 'subprocess',
      weight,
      priority,
      dependsOn: shortName !== 'plugin-sdk' && shortName !== 'cordis' ? ['build:sdk'] : [],
      cwd: ws.relDir,
      cmd: toolBin(ws.relDir, 'vitest'),
      args: ['run', `--maxWorkers=${maxWorkers}`],
      cacheMatch: isDesktop
        ? (rel) =>
            rel.startsWith('apps/desktop/') ||
            rel.startsWith('packages/') ||
            rel.startsWith('scripts/') ||
            rel.startsWith('examples/') ||
            rel.startsWith('docs/') ||
            rel.startsWith('tsconfig')
        : (rel) =>
            rel.startsWith(`${ws.relDir}/`) ||
            rel.startsWith('packages/plugin-sdk/') ||
            rel.startsWith('packages/desktop-contracts/') ||
            rel.startsWith('packages/cordis/') ||
            (shortName === 'control-plane' && rel.startsWith('packages/browser-core/')) ||
            rel.startsWith('tsconfig'),
    })
  }
  return tasks
}

function buildStaticTasks(cacheBaseDir) {
  const depcruiseArgs = [
    '--config',
    '.dependency-cruiser.cjs',
    '--cache',
    join(cacheBaseDir, 'depcruise'),
    '--cache-strategy',
    'content',
    'apps',
    'packages',
  ]
  const packagesEnvSrc = process.env['GINKO_PACKAGES_SRC_DIR']?.trim() || 'examples/hello-plugin'

  return [
    {
      id: 'depcruise',
      group: 'static',
      kind: 'subprocess',
      weight: 1,
      priority: 92,
      cwd: '.',
      cmd: toolBin('.', 'depcruise'),
      args: depcruiseArgs,
      cacheMatch: (rel) =>
        rel === '.dependency-cruiser.cjs' ||
        rel.startsWith('tsconfig') ||
        rel.startsWith('apps/') ||
        rel.startsWith('packages/'),
    },
    {
      id: 'check:docs',
      group: 'static',
      kind: 'script-worker',
      weight: 1,
      priority: 88,
      cwd: '.',
      scriptRel: 'scripts/check-docs.mjs',
      args: [],
      cacheMatch: (rel) =>
        rel === 'AGENTS.md' ||
        rel.startsWith('README') ||
        rel === '.dependency-cruiser.cjs' ||
        rel.startsWith('docs/') ||
        rel.startsWith('scripts/') ||
        rel.startsWith('apps/') ||
        rel.startsWith('packages/') ||
        rel.startsWith('examples/'),
    },
    {
      id: 'check:code-map',
      group: 'static',
      kind: 'script-worker',
      weight: 1,
      priority: 87,
      cwd: '.',
      scriptRel: 'scripts/gen-code-map.mjs',
      args: ['--check'],
      cacheMatch: (rel) =>
        rel === 'scripts/gen-code-map.mjs' ||
        rel === 'docs/code-map.md' ||
        rel.startsWith('apps/') ||
        rel.startsWith('packages/') ||
        rel.startsWith('examples/'),
    },
    {
      id: 'check:caps',
      group: 'static',
      kind: 'script-worker',
      weight: 1,
      priority: 86,
      cwd: '.',
      scriptRel: 'scripts/check-capabilities.mjs',
      args: [],
      cacheMatch: (rel) =>
        rel === 'scripts/check-capabilities.mjs' ||
        rel.startsWith('packages/control-plane/src/') ||
        rel === 'docs/design/02-control/mcp-protocol.md' ||
        rel === 'docs/state/status.md' ||
        rel.startsWith('apps/desktop/src/main/plugins/'),
    },
    {
      id: 'check:packages',
      group: 'static',
      kind: 'script-worker',
      weight: 1,
      priority: 86,
      cwd: '.',
      scriptRel: 'scripts/check-packages.mjs',
      args: ['--require-assets'],
      extraInputs: [`GINKO_PACKAGES_SRC_DIR=${packagesEnvSrc}`],
      cacheMatch: (rel) =>
        rel === 'scripts/check-packages.mjs' ||
        rel === 'apps/desktop/packages' ||
        rel.startsWith('apps/desktop/packages/') ||
        rel === packagesEnvSrc ||
        rel.startsWith(`${packagesEnvSrc}/`),
    },
    {
      id: 'check:host',
      group: 'static',
      kind: 'script-worker',
      weight: 1,
      priority: 86,
      cwd: '.',
      scriptRel: 'scripts/check-host-composition.mjs',
      args: [],
      cacheMatch: (rel) =>
        rel === 'scripts/check-host-composition.mjs' ||
        rel === 'docs/design/host-composition.md' ||
        rel === 'package.json' ||
        rel.endsWith('/package.json') ||
        rel.startsWith('apps/desktop/src/') ||
        /^packages\/[^/]+\/src\//.test(rel),
    },
    {
      id: 'check:ui',
      group: 'static',
      kind: 'script-worker',
      weight: 1,
      priority: 86,
      cwd: '.',
      scriptRel: 'scripts/check-ui-rules.mjs',
      args: [],
      cacheMatch: (rel) =>
        rel === 'scripts/check-ui-rules.mjs' ||
        rel === 'scripts/ui-rules.config.json' ||
        rel.startsWith('apps/desktop/src/shell/') ||
        rel.startsWith('apps/desktop/src/pages/'),
    },
    {
      id: 'format:check',
      group: 'static',
      kind: 'subprocess',
      weight: 1,
      priority: 83,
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
      cacheMatch: (rel) =>
        rel === '.oxfmtrc.jsonc' ||
        rel.startsWith('apps/') ||
        rel.startsWith('packages/') ||
        rel.startsWith('scripts/') ||
        (!rel.includes('/') && rel.endsWith('.ts')),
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

function runScriptWorker(task) {
  return new Promise((resolve) => {
    const startedAt = Date.now()
    const chunks = []
    const worker = new Worker(join(root, task.scriptRel), {
      argv: task.args,
      env: { ...process.env, FORCE_COLOR: '0' },
      stdout: true,
      stderr: true,
    })
    worker.stdout.on('data', (chunk) => chunks.push(chunk))
    worker.stderr.on('data', (chunk) => chunks.push(chunk))
    worker.on('error', (error) => {
      resolve({
        task,
        ok: false,
        code: 1,
        ms: Date.now() - startedAt,
        output: error.stack ?? error.message,
      })
    })
    worker.on('exit', (code) => {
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

function executeTask(task, tsPool, tsThreadBudget) {
  if (task.kind === 'internal') {
    return Promise.resolve().then(() => {
      const startedAt = Date.now()
      try {
        const res = task.run()
        return {
          task,
          ok: true,
          code: 0,
          ms: Date.now() - startedAt,
          cached: res?.skipped === true,
          output: '',
        }
      } catch (error) {
        return {
          task,
          ok: false,
          code: 1,
          ms: Date.now() - startedAt,
          output: error instanceof Error ? (error.stack ?? error.message) : String(error),
        }
      }
    })
  }
  if (task.kind === 'script-worker') return runScriptWorker(task)
  if (task.kind === 'ts-worker') {
    return tsPool
      .run(
        {
          cwdAbs: join(root, task.cwd),
          tsconfigName: task.tsconfig,
          fallbackBuildInfoPath: task.fallbackBuildInfoPath,
          cold: task.cold,
        },
        tsThreadBudget,
      )
      .then((res) => ({
        task,
        ok: res.ok,
        code: res.code,
        ms: res.ms,
        output: res.output ?? '',
      }))
  }
  return runSubprocess(task)
}

async function runWeightedDag(tasks, { snapshot, cache, tsPool, tsThreadBudget }) {
  const pending = [...tasks].sort((a, b) => b.priority - a.priority)
  const completedIds = new Set()
  let inUseSlots = 0
  let runningCount = 0
  const failures = []

  for (const task of pending) {
    if (typeof task.cacheMatch === 'function') {
      const sig =
        task.kind === 'ts-worker'
          ? `ts:${task.cwd}:${task.tsconfig}`
          : task.kind === 'script-worker'
            ? `worker:${task.scriptRel}:${task.args.join(' ')}`
            : `cmd:${task.cwd}:${(task.args ?? []).filter((a) => !a.startsWith('--maxWorkers=')).join(' ')}`
      task.digest = snapshot.computeTaskDigest({
        id: task.id,
        signature: sig,
        match: task.cacheMatch,
        extraInputs: task.extraInputs ?? [],
      })
    }
  }

  await new Promise((resolve) => {
    const pump = () => {
      if (pending.length === 0 && runningCount === 0) {
        resolve()
        return
      }
      let progressed = true
      while (progressed && pending.length > 0 && failures.length === 0) {
        progressed = false

        // 优先零成本摘除前置依赖已满足且命中确定性内容哈希缓存的任务
        const cachedIdx = pending.findIndex((item) => {
          const depsReady = (item.dependsOn ?? []).every((dep) => completedIds.has(dep))
          if (!depsReady || !item.digest) return false
          if (item.id === 'test:desktop' && !existsSync(join(root, 'packages/plugin-sdk/dist/index.js'))) {
            return false
          }
          return cache.isHit(item.id, item.digest)
        })
        if (cachedIdx !== -1) {
          const [hitTask] = pending.splice(cachedIdx, 1)
          completedIds.add(hitTask.id)
          if (!hitTask.silent) {
            console.log(`[check] ✓ ${hitTask.id} (0ms, cached)`)
          }
          progressed = true
          continue
        }

        const available = capacity - inUseSlots
        if (available <= 0) break

        // 防止高权重长尾任务（如 test:desktop）被持续回填的 weight=1 任务饿死在队尾：
        // 若当前最高优先级的就绪任务（或仅等待运行中前置节点的最高优任务）所需槽位超过剩余槽位，停止回填低优长任务
        const highestCandidate = pending[0]
        if (highestCandidate && runningCount > 0) {
          const highestNeed = Math.min(highestCandidate.weight, capacity)
          const highestReady = (highestCandidate.dependsOn ?? []).every((dep) => completedIds.has(dep))
          if (highestReady && highestNeed > available) {
            break
          }
          if (!highestReady && available - 1 < highestNeed) {
            // 仅允许顺手执行极轻量的线程内静态脚本（<100ms），不塞入耗时数秒的子进程抢占即将释放的槽位
            const fastIdx = pending.findIndex((item) => {
              const depsReady = (item.dependsOn ?? []).every((dep) => completedIds.has(dep))
              return depsReady && item.kind === 'script-worker' && Math.min(item.weight, capacity) <= available
            })
            if (fastIdx === -1) break
            const [fastNext] = pending.splice(fastIdx, 1)
            const fastCost = Math.min(fastNext.weight, capacity)
            inUseSlots += fastCost
            runningCount += 1
            progressed = true
            executeTask(fastNext, tsPool, tsThreadBudget).then((result) => {
              inUseSlots -= fastCost
              runningCount -= 1
              if (result.ok) {
                completedIds.add(result.task.id)
                if (result.task.digest) cache.recordPass(result.task.id, result.task.digest, result.ms)
                if (!result.task.silent) console.log(`[check] ✓ ${result.task.id} (${result.ms}ms)`)
              } else {
                failures.push(result)
                console.error(`[check] ✗ ${result.task.id} (${result.ms}ms, exit=${result.code})`)
              }
              pump()
            })
            continue
          }
        }

        const idx = pending.findIndex((item) => {
          const depsReady = (item.dependsOn ?? []).every((dep) => completedIds.has(dep))
          return depsReady && Math.min(item.weight, capacity) <= available
        })
        if (idx === -1) break
        const [next] = pending.splice(idx, 1)
        const cost = Math.min(next.weight, capacity)
        inUseSlots += cost
        runningCount += 1
        progressed = true
        executeTask(next, tsPool, tsThreadBudget).then((result) => {
          inUseSlots -= cost
          runningCount -= 1
          if (result.ok) {
            completedIds.add(result.task.id)
            if (result.task.digest) {
              cache.recordPass(result.task.id, result.task.digest, result.ms)
            }
            if (!result.task.silent) {
              const suffix = result.cached ? ', cached' : ''
              console.log(`[check] ✓ ${result.task.id} (${result.ms}ms${suffix})`)
            }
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
  const { onlyGroup, noCache } = parseArgs(process.argv.slice(2))
  const tsBuildInfoDir = join(root, 'node_modules', '.cache', 'tsbuildinfo')
  mkdirSync(tsBuildInfoDir, { recursive: true })

  const workspaces = discoverWorkspaces()
  const cache = createTaskCache(root, { disabled: noCache })
  if (noCache) {
    cache.clearTransientToolCaches(tsBuildInfoDir)
  }

  const allTasks = [
    ...buildStaticTasks(cache.baseDir),
    ...buildLintTasks(workspaces),
    ...buildTypecheckTasks(workspaces, tsBuildInfoDir, noCache),
    ...buildTestTasks(workspaces),
  ]
  const selected = onlyGroup === null ? allTasks : allTasks.filter((task) => task.group === onlyGroup)
  if (selected.length === 0) {
    throw new Error(`[check] 没有匹配到待执行任务（only=${onlyGroup ?? 'all'}）`)
  }

  const visibleTaskCount = selected.length
  if (selected.some((task) => (task.dependsOn ?? []).includes('build:sdk'))) {
    if (!noCache && isPluginSdkBuildUpToDate()) {
      selected.push({
        id: 'build:sdk',
        group: 'prereq',
        kind: 'internal',
        weight: 1,
        priority: 130,
        silent: true,
        run: () => ({ skipped: true }),
      })
    } else {
      selected.push({
        id: 'build:sdk',
        group: 'prereq',
        kind: 'script-worker',
        weight: 1,
        priority: 130,
        cwd: '.',
        scriptRel: 'scripts/build-plugin-sdk.mjs',
        args: noCache ? ['--no-cache'] : [],
        silent: true,
      })
    }
  }

  const snapshot = createRepoSnapshot(root, {
    noCache,
    workspaceDirs: workspaces.map((ws) => ws.relDir),
    orchestratorScripts: ['scripts/check.mjs', 'scripts/check-cache.mjs', 'scripts/ts-check-worker.mjs'],
  })

  const tsTaskCount = selected.filter((t) => t.kind === 'ts-worker').length
  const tsThreadBudget = Math.max(1, Math.min(2, tsTaskCount, Math.floor(capacity / 2)))
  const tsPool = createTsWorkerPool(tsThreadBudget, resolveTsAnchorPkgJson(workspaces))

  const label = onlyGroup ?? 'all'
  console.log(
    `[check] running ${visibleTaskCount} tasks (mode=${label}, slots=${capacity}${noCache ? ', cache=off' : ''}) ...`,
  )
  let failures = []
  try {
    failures = await runWeightedDag(selected, { snapshot, cache, tsPool, tsThreadBudget })
  } finally {
    await tsPool.close()
  }

  if (failures.length > 0) {
    for (const failure of failures) {
      console.error(`\n── ${failure.task.id} (cwd=${failure.task.cwd ?? '.'}) ──`)
      if (failure.output !== '') {
        console.error(failure.output)
      }
    }
    console.error(`\n[check] failed (${failures.length} task(s)) in ${Date.now() - startedAt}ms`)
    process.exit(1)
  }

  console.log(`[check] ok (${visibleTaskCount} tasks) in ${Date.now() - startedAt}ms`)
}

main().catch((error) => {
  console.error('[check] fatal:', error)
  process.exit(1)
})
