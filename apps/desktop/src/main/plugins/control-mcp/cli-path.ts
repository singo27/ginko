/**
 * 跨平台 `ginko` CLI PATH 安装、状态探测与卸载（0025 Phase 2）。
 *
 * - macOS / Linux：一键写入 `~/.local/bin/ginko`（`0755` POSIX 包装脚本，借 Electron
 *   `ELECTRON_RUN_AS_NODE=1` 零外部 Node 依赖执行 `ginko-cli.cjs`）；
 * - Windows：由 NSIS 安装包将 `<resources>/cli` 写入用户 PATH，本模块提供状态检测。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { Context } from '../../bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import type { CliPathStatus } from '@ginko/desktop-contracts'

export const GINKO_CLI_WRAPPER_MARKER = '# Ginko CLI wrapper (managed by Ginko)'

export type CliPathEnv = {
  platform: NodeJS.Platform
  homeDir: string
  env: NodeJS.ProcessEnv
  execPath: string
  appPath: string
  cliScriptPath: string
  appVersion: string
  isDev: boolean
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

export function buildPosixCliWrapper(options: {
  execPath: string
  appPath: string
  cliScriptPath: string
  appVersion: string
  isDev: boolean
}): string {
  return [
    '#!/bin/sh',
    GINKO_CLI_WRAPPER_MARKER,
    'export ELECTRON_RUN_AS_NODE=1',
    `export GINKO_APP_EXEC=${shellQuote(options.execPath)}`,
    `export GINKO_APP_PATH=${shellQuote(options.appPath)}`,
    `export GINKO_APP_VERSION=${shellQuote(options.appVersion)}`,
    ...(options.isDev ? ['export GINKO_DEV=1'] : []),
    `exec ${shellQuote(options.execPath)} ${shellQuote(options.cliScriptPath)} "$@"`,
    '',
  ].join('\n')
}

function normalizePathEntry(entry: string, homeDir: string): string {
  const trimmed = entry.trim().replace(/^"(.*)"$/, '$1')
  if (trimmed === '~') return resolve(homeDir)
  if (trimmed.startsWith('~/')) return resolve(join(homeDir, trimmed.slice(2)))
  return resolve(trimmed)
}

function dirInPath(dir: string, envPath: string | undefined, homeDir: string, platform: NodeJS.Platform): boolean {
  if (envPath === undefined || envPath.trim() === '') return false
  const target = resolve(dir)
  const entries = platform === 'win32' ? envPath.split(';') : envPath.split(/:(?!\\)/)
  for (const raw of entries) {
    if (raw.trim() === '') continue
    const normalized = normalizePathEntry(raw, homeDir)
    if (platform === 'win32') {
      if (normalized.toLowerCase() === target.toLowerCase()) return true
    } else if (normalized === target) {
      return true
    }
  }
  return false
}

const POSIX_SHELL_RC_FILES = [
  '.zshrc',
  '.zprofile',
  '.bashrc',
  '.bash_profile',
  '.profile',
  '.config/fish/config.fish',
] as const

/**
 * macOS / Linux GUI 启动时 Electron 主进程通常只继承系统默认 PATH（不含 shell rc 配置）。
 * 在环境变量 PATH 未命中时，只读扫描用户主目录下常见 shell 配置文件的非注释行，避免误报「待加入 PATH」。
 */
function hasLocalBinInShellRc(homeDir: string): boolean {
  for (const rel of POSIX_SHELL_RC_FILES) {
    const rcPath = join(homeDir, rel)
    if (!existsSync(rcPath)) continue
    let content: string
    try {
      content = readFileSync(rcPath, 'utf8')
    } catch {
      continue
    }
    for (const rawLine of content.split(/\r?\n/)) {
      const stripped = rawLine.replace(/#.*$/, '').trim()
      if (stripped === '') continue
      if (/(?:\$HOME|\$\{HOME\}|~|\/home\/[^/\s]+|\/Users\/[^/\s]+)\/\.local\/bin(?=$|[:/"'\s)])/.test(stripped)) {
        if (/\b(?:PATH|fish_add_path|fish_user_paths)\b/.test(stripped)) return true
      }
    }
  }
  return false
}

function isManagedWrapper(targetPath: string): boolean {
  try {
    const content = readFileSync(targetPath, 'utf8')
    return content.includes(GINKO_CLI_WRAPPER_MARKER)
  } catch {
    return false
  }
}

export function resolveCliPathEnv(ctx: Context): CliPathEnv {
  const { paths, appVersion, isDev } = ctx.core
  const cliScriptPath = paths.mcpCliPath || join(dirname(paths.mcpBridgePath), 'ginko-cli.cjs')
  return {
    platform: process.platform,
    homeDir: homedir(),
    env: process.env,
    execPath: paths.appExecPath || process.execPath,
    appPath: paths.appPath || '',
    cliScriptPath,
    appVersion,
    isDev: isDev === true,
  }
}

export function inspectCliPathStatus(cfg: CliPathEnv): CliPathStatus {
  const cliReady = cfg.cliScriptPath !== '' && existsSync(cfg.cliScriptPath)
  if (cfg.platform === 'win32') {
    const cliDir = join(dirname(cfg.execPath), 'resources', 'cli')
    const targetPath = join(cliDir, 'ginko.cmd')
    const installed = existsSync(targetPath)
    const inPath = dirInPath(cliDir, cfg.env.PATH ?? cfg.env.Path, cfg.homeDir, cfg.platform)
    return {
      supported: false,
      targetPath,
      installed,
      conflict: false,
      inPath,
      ...(!inPath
        ? { pathHint: '请在 Windows 安装向导中勾选「将 ginko 加入用户 PATH」，或手动将上述目录加入系统环境变量 PATH。' }
        : {}),
      cliReady,
    }
  }
  const binDir = join(cfg.homeDir, '.local', 'bin')
  const targetPath = join(binDir, 'ginko')
  const exists = existsSync(targetPath)
  const managed = exists && isManagedWrapper(targetPath)
  const inPath = dirInPath(binDir, cfg.env.PATH, cfg.homeDir, cfg.platform) || hasLocalBinInShellRc(cfg.homeDir)
  return {
    supported: true,
    targetPath,
    installed: managed,
    conflict: exists && !managed,
    inPath,
    ...(!inPath ? { pathHint: 'export PATH="$HOME/.local/bin:$PATH"' } : {}),
    cliReady,
  }
}

export function installCliPath(cfg: CliPathEnv): CliPathStatus {
  if (cfg.platform === 'win32') {
    throw new GinkoError('INVALID_INPUT', 'Windows 平台由安装向导管理 PATH，请在安装时勾选添加到环境变量')
  }
  if (!cfg.cliScriptPath || !existsSync(cfg.cliScriptPath)) {
    throw new GinkoError('STAGE_UNAVAILABLE', `未找到 CLI 入口脚本：${cfg.cliScriptPath}（请先构建产物）`)
  }
  const binDir = join(cfg.homeDir, '.local', 'bin')
  const targetPath = join(binDir, 'ginko')
  if (existsSync(targetPath) && !isManagedWrapper(targetPath)) {
    throw new GinkoError('INVALID_INPUT', `${targetPath} 已被其他程序占用，为防误覆盖已中止安装`)
  }
  mkdirSync(binDir, { recursive: true, mode: 0o755 })
  const script = buildPosixCliWrapper({
    execPath: cfg.execPath,
    appPath: cfg.appPath,
    cliScriptPath: cfg.cliScriptPath,
    appVersion: cfg.appVersion,
    isDev: cfg.isDev,
  })
  writeFileSync(targetPath, script, { encoding: 'utf8', mode: 0o755 })
  chmodSync(targetPath, 0o755)
  return inspectCliPathStatus(cfg)
}

export function uninstallCliPath(cfg: CliPathEnv): CliPathStatus {
  if (cfg.platform === 'win32') {
    throw new GinkoError('INVALID_INPUT', 'Windows 平台由卸载程序自动清理用户 PATH')
  }
  const targetPath = join(cfg.homeDir, '.local', 'bin', 'ginko')
  if (existsSync(targetPath)) {
    if (!isManagedWrapper(targetPath)) {
      throw new GinkoError('INVALID_INPUT', `${targetPath} 不是由 Ginko 托管的脚本，已拒绝删除`)
    }
    unlinkSync(targetPath)
  }
  return inspectCliPathStatus(cfg)
}
