#!/usr/bin/env node
/**
 * `ginko` 轻量 CLI（0025 Phase 2）：零外部 Node 依赖（借 Electron `ELECTRON_RUN_AS_NODE=1` 运行）。
 *
 * 子命令：
 * - `ginko` / `ginko open`        启动或唤醒本机 Ginko 应用；
 * - `ginko mcp status [--json]`   查询本机 MCP Streamable HTTP 与 Socket 监听状态（不含任何令牌）；
 * - `ginko mcp [--no-launch]`     stdio → 本机 Socket MCP 兼容桥（未运行时自动按需拉起 Ginko）；
 * - `ginko --version` / `--help`  版本与用法说明。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { runStdioBridge } from './ginko-mcp'
import { isProcessAlive, readMcpRuntimeInfo, resolveDefaultUserDataDir } from './runtime-info'

export type CliCommand =
  | { kind: 'help' }
  | { kind: 'version' }
  | { kind: 'launch' }
  | { kind: 'mcp-status'; json: boolean }
  | { kind: 'mcp-stdio'; autoLaunch: boolean }
  | { kind: 'unknown'; args: string[] }

export function parseCliArgs(argv: readonly string[]): CliCommand {
  const args = argv.map((arg) => arg.trim()).filter((arg) => arg !== '')
  if (args.length === 0) return { kind: 'launch' }
  const first = args[0]
  if (first === '-h' || first === '--help' || first === 'help') return { kind: 'help' }
  if (first === '-v' || first === '--version' || first === 'version') return { kind: 'version' }
  if (first === 'open' || first === 'start') return { kind: 'launch' }
  if (first === 'mcp') {
    const rest = args.slice(1)
    if (rest.includes('-h') || rest.includes('--help')) return { kind: 'help' }
    if (rest[0] === 'status') {
      return { kind: 'mcp-status', json: rest.includes('--json') }
    }
    if (rest.length === 0 || (rest.length === 1 && rest[0] === '--no-launch')) {
      return { kind: 'mcp-stdio', autoLaunch: !rest.includes('--no-launch') }
    }
  }
  return { kind: 'unknown', args }
}

export const CLI_HELP_TEXT = [
  'Ginko 命令行工具（本机浏览器与 MCP 接入互补）',
  '',
  '用法：',
  '  ginko                       启动或唤醒 Ginko 浏览器',
  '  ginko mcp status [--json]   查看本机 MCP 服务地址、端口与运行状态',
  '  ginko mcp [--no-launch]     以 stdio MCP 兼容桥连接本机 Ginko（需 GINKO_PAIRING_TOKEN）',
  '  ginko --version             输出版本号',
  '  ginko --help                显示本帮助',
].join('\n')

export function launchGinkoDesktop(env: NodeJS.ProcessEnv = process.env): { ok: boolean; detail: string } {
  const childEnv: NodeJS.ProcessEnv = { ...env }
  // 关键：wrapper 以 ELECTRON_RUN_AS_NODE=1 启动本 CLI，拉起桌面 GUI 前必须清除该变量。
  delete childEnv.ELECTRON_RUN_AS_NODE

  const appExec = env.GINKO_APP_EXEC?.trim()
  const appPath = env.GINKO_APP_PATH?.trim()
  if (appExec !== undefined && appExec !== '') {
    if (!existsSync(appExec)) {
      return { ok: false, detail: `未找到 Ginko 可执行文件：${appExec}（请在设置中重新安装 ginko CLI）` }
    }
    const spawnArgs = appPath !== undefined && appPath !== '' && !appPath.endsWith('app.asar') ? [appPath] : []
    const child = spawn(appExec, spawnArgs, {
      detached: true,
      stdio: 'ignore',
      env: childEnv,
    })
    child.on('error', () => {
      // 防止脱离父进程拉起失败触发未捕获 error 事件崩溃
    })
    child.unref()
    return { ok: true, detail: appExec }
  }
  if (process.platform === 'darwin') {
    const child = spawn('open', ['-a', 'Ginko'], {
      detached: true,
      stdio: 'ignore',
      env: childEnv,
    })
    child.on('error', () => {
      // 忽略异步拉起错误，由调用方按需重试
    })
    child.unref()
    return { ok: true, detail: 'open -a Ginko' }
  }
  return { ok: false, detail: '未找到 GINKO_APP_EXEC，请直接启动 Ginko 桌面应用' }
}

export type CliDeps = {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  stdout?: (text: string) => void
  stderr?: (text: string) => void
  launch?: (env: NodeJS.ProcessEnv) => { ok: boolean; detail: string }
  checkAlive?: (pid: number) => boolean
  runBridge?: (options: { onWakeApp?: () => void }) => Promise<void>
}

export async function runGinkoCli(argv: readonly string[], deps: CliDeps = {}): Promise<number> {
  const env = deps.env ?? process.env
  const platform = deps.platform ?? process.platform
  const stdout = deps.stdout ?? ((text: string) => process.stdout.write(`${text}\n`))
  const stderr = deps.stderr ?? ((text: string) => process.stderr.write(`${text}\n`))
  const launch = deps.launch ?? launchGinkoDesktop
  const checkAlive = deps.checkAlive ?? isProcessAlive

  const cmd = parseCliArgs(argv)
  if (cmd.kind === 'help') {
    stdout(CLI_HELP_TEXT)
    return 0
  }
  if (cmd.kind === 'version') {
    stdout(`ginko ${env.GINKO_APP_VERSION?.trim() || 'dev'}`)
    return 0
  }
  if (cmd.kind === 'launch') {
    const launched = launch(env)
    if (!launched.ok) {
      stderr(`[ginko] ${launched.detail}`)
      return 1
    }
    return 0
  }
  if (cmd.kind === 'mcp-status') {
    const userDataDir = resolveDefaultUserDataDir(platform, env)
    const runtime = readMcpRuntimeInfo(userDataDir)
    const running = runtime !== null && checkAlive(runtime.pid)
    const payload = running
      ? {
          running: true,
          pid: runtime.pid,
          httpUrl: runtime.httpUrl,
          configuredPort: runtime.configuredPort,
          actualPort: runtime.actualPort,
          portFallback: runtime.portFallback,
          socketPath: runtime.socketPath,
          updatedAt: runtime.updatedAt,
        }
      : {
          running: false,
          userDataDir,
        }
    if (cmd.json) {
      stdout(JSON.stringify(payload, null, 2))
    } else if (running) {
      const lines = [
        `Ginko MCP 运行中（PID ${runtime.pid}）`,
        `Streamable HTTP: ${runtime.httpUrl || '已禁用'}`,
        ...(runtime.portFallback
          ? [`告警: 配置端口 ${runtime.configuredPort} 被占用，当前临时回退至 ${runtime.actualPort}`]
          : []),
        `本机 Socket: ${runtime.socketPath || '未启用'}`,
      ]
      stdout(lines.join('\n'))
    } else {
      stdout('Ginko 未运行（可执行 `ginko` 启动应用）')
    }
    return running ? 0 : 1
  }
  if (cmd.kind === 'mcp-stdio') {
    const bridge = deps.runBridge ?? ((opts) => runStdioBridge({ logPrefix: 'ginko', ...opts }))
    await bridge({
      ...(cmd.autoLaunch
        ? {
            onWakeApp: () => {
              const res = launch(env)
              if (res.ok) stderr(`[ginko] 正在按需拉起 Ginko（${res.detail}）…`)
            },
          }
        : {}),
    })
    return 0
  }

  stderr(`[ginko] 未知参数：${cmd.args.join(' ')}\n运行 \`ginko --help\` 查看用法。`)
  return 2
}

// 仅直接作为 CLI 进程执行时触发 main（单测 import 不触发）。
const isDirectRun =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  typeof process.argv[1] === 'string' &&
  /(?:ginko-cli(?:\.cjs|\.ts)?|ginko)$/.test(process.argv[1])

if (isDirectRun) {
  void runGinkoCli(process.argv.slice(2))
    .then((code) => {
      if (code !== 0) process.exit(code)
    })
    .catch((error) => {
      process.stderr.write(`[ginko] ${error instanceof Error ? error.message : String(error)}\n`)
      process.exit(1)
    })
}
