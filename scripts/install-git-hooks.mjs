#!/usr/bin/env node
/**
 * 把本仓库的 git hooks 指到 `.githooks`。
 * 不在 git 工作树时直接退出（CI 以外的打包环境、或尚未 init 时不要让 pnpm install 失败）。
 */
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

function git(args) {
  return spawnSync('git', args, { cwd: root, encoding: 'utf8' })
}

const inside = git(['rev-parse', '--is-inside-work-tree'])
if (inside.status !== 0 || inside.stdout.trim() !== 'true') {
  process.exit(0)
}

const set = git(['config', 'core.hooksPath', '.githooks'])
if (set.status !== 0) {
  process.stderr.write(set.stderr || '无法设置 core.hooksPath=.githooks。\n')
  process.exit(set.status ?? 1)
}
