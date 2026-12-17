#!/usr/bin/env node
/**
 * 本地启动 Electron 应用（先 `pnpm run build`）。
 *
 * 用法：仓库根 `pnpm run start`（或本目录 `node scripts/start.mjs [--ozone-platform=x11 ...]`）
 * 环境变量：
 * - `GINKO_SHELL_URL`：指向壳层 dev server（默认加载 dist/shell/index.html）
 * - `GINKO_USER_DATA_DIR`：覆盖 userData 目录（测试隔离用）
 * - `GINKO_OZONE_PLATFORM`（或 `ELECTRON_OZONE_PLATFORM_HINT`）：Linux 显示后端覆盖（`wayland` / `x11`）
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildElectronSpawnSpec } from './electron-launch.mjs'

const require = createRequire(import.meta.url)
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** @type {string} Electron 可执行文件路径（electron 包在 CJS 下直接导出路径字符串）。 */
const electronBinary = require('electron')

if (!existsSync(join(repoRoot, 'dist', 'electron', 'main.cjs'))) {
  console.error('[start] 缺少 dist/electron/main.cjs，请先运行：pnpm run build')
  process.exit(1)
}

const launch = buildElectronSpawnSpec({
  appPath: repoRoot,
  rawArgv: process.argv.slice(2),
  extraEnv: process.env.GINKO_SHELL_URL ? { GINKO_SHELL_URL: process.env.GINKO_SHELL_URL } : {},
})

const child = spawn(electronBinary, launch.args, {
  stdio: 'inherit',
  env: launch.env,
})

child.on('exit', (code) => process.exit(code ?? 0))
