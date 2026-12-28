#!/usr/bin/env node
/**
 * pre-commit（`docs/decisions/0033`、`docs/governance.md`）：
 * 对**暂存文件**按包分组跑 `oxfmt --write` 再 `oxlint --fix --deny-warnings`；
 * 暂存区含 apps/ 或 packages/ 的 TS/Vue 时追加 dependency-cruiser；全部通过后把格式化结果 `git add` 回填。
 *
 * 纪律：门禁只处理 `git diff --cached` 的文件（在要提交的树上跑），
 * 不要用工作树全量文件代替，否则会把无关改动卷进提交。
 * oxlint 不解析 .vue 模板，模板里的未使用导入由 `vue-tsc` 在 `pnpm typecheck` 兜住。
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

const ROOT_OXFMT_CONFIG = join(root, '.oxfmtrc.jsonc')

const GROUPS = [
  {
    label: '桌面应用',
    cwd: 'apps/desktop',
    oxlintConfig: 'apps/desktop/.oxlintrc.jsonc',
    format: true,
    match(relPath) {
      return /^apps\/desktop\/(src\/.+\.(ts|vue)|tests\/.+\.ts|scripts\/.+\.mjs|[^/]+\.config\.ts)$/.test(relPath)
    },
  },
  {
    label: '插件 SDK',
    cwd: 'packages/plugin-sdk',
    oxlintConfig: 'packages/plugin-sdk/.oxlintrc.jsonc',
    format: true,
    match(relPath) {
      return /^packages\/plugin-sdk\/(src|tests)\/.+\.ts$/.test(relPath)
    },
  },
  {
    label: '桌面契约',
    cwd: 'packages/desktop-contracts',
    oxlintConfig: 'packages/desktop-contracts/.oxlintrc.jsonc',
    format: true,
    match(relPath) {
      return /^packages\/desktop-contracts\/(src|tests)\/.+\.ts$/.test(relPath)
    },
  },
  {
    label: 'Cordis',
    cwd: 'packages/cordis',
    oxlintConfig: 'packages/cordis/.oxlintrc.jsonc',
    format: true,
    match(relPath) {
      return /^packages\/cordis\/(src|tests)\/.+\.ts$/.test(relPath)
    },
  },
  {
    label: '浏览器核心',
    cwd: 'packages/browser-core',
    oxlintConfig: 'packages/browser-core/.oxlintrc.jsonc',
    format: true,
    match(relPath) {
      return /^packages\/browser-core\/(src|tests)\/.+\.ts$/.test(relPath)
    },
  },
  {
    label: '控制面',
    cwd: 'packages/control-plane',
    oxlintConfig: 'packages/control-plane/.oxlintrc.jsonc',
    format: true,
    match(relPath) {
      return /^packages\/control-plane\/(src|tests)\/.+\.ts$/.test(relPath)
    },
  },
  {
    label: '根脚本',
    cwd: '.',
    oxlintConfig: '.oxlintrc.jsonc',
    format: true,
    match(relPath) {
      return /^scripts\/.+\.mjs$/.test(relPath)
    },
  },
]

function toolBin(packageDir, name) {
  const local = join(root, packageDir, 'node_modules', '.bin', name)
  if (existsSync(local)) return local
  const hoisted = join(root, 'node_modules', '.bin', name)
  if (existsSync(hoisted)) return hoisted
  return null
}

function fail(message) {
  process.stderr.write(`${message}\n`)
  process.exit(1)
}

function git(args) {
  return spawnSync('git', args, { cwd: root, encoding: 'utf8' })
}

const listed = git(['diff', '--cached', '--name-only', '-z', '--diff-filter=ACMR'])
if (listed.status !== 0) fail(listed.stderr?.trim() || '无法读取暂存文件。')

const staged = listed.stdout.split('\0').filter(Boolean)
const touched = []

for (const group of GROUPS) {
  const files = staged.filter((file) => group.match(file))
  if (files.length === 0) continue

  const oxfmt = group.format ? toolBin(group.cwd, 'oxfmt') : null
  const oxlint = toolBin(group.cwd, 'oxlint')
  if (!oxlint || (group.format && !oxfmt)) {
    fail(`未找到${group.label}的检查工具。请先在仓库根目录执行 pnpm install。`)
  }

  const cwd = join(root, group.cwd)
  const relativeFiles = files.map((file) => relative(cwd, file).split('\\').join('/'))

  if (group.format) {
    // oxfmt 配置只有根一份：cwd 固定在仓库根、传仓库相对路径；不要在包目录里找 .oxfmtrc.jsonc。
    const formatted = spawnSync(oxfmt, ['-c', ROOT_OXFMT_CONFIG, '--write', ...files], {
      cwd: root,
      stdio: 'inherit',
    })
    if (formatted.status !== 0) fail(`${group.label} oxfmt 失败（退出码 ${formatted.status ?? 'null'}）。`)
  }

  const linted = spawnSync(
    oxlint,
    ['-c', join(root, group.oxlintConfig), '--fix', '--deny-warnings', ...relativeFiles],
    { cwd, stdio: 'inherit' },
  )
  if (linted.status !== 0) fail(`${group.label} oxlint 未通过，提交已中止。`)

  touched.push(...files)
}

const needsCruise = staged.some((file) => /^(apps|packages)\/.+\.(ts|vue)$/.test(file))
if (needsCruise) {
  const depcruise = toolBin('.', 'depcruise')
  if (!depcruise) fail('未找到 dependency-cruiser。请先在仓库根目录执行 pnpm install。')
  const cruised = spawnSync(depcruise, ['--config', '.dependency-cruiser.cjs', 'apps', 'packages'], {
    cwd: root,
    stdio: 'inherit',
  })
  if (cruised.status !== 0) fail('依赖图检查未通过，提交已中止。')
}

if (touched.length > 0) {
  const added = git(['add', '--', ...touched])
  if (added.status !== 0) fail(added.stderr?.trim() || '无法把格式化结果加入暂存区。')
}
