#!/usr/bin/env node
/**
 * `ginko` 轻量 CLI（0025 Phase 2）：零外部 Node 依赖（借 Electron `ELECTRON_RUN_AS_NODE=1` 运行）。
 *
 * 子命令：
 * - `ginko` / `ginko open`        启动或唤醒本机 Ginko 应用；
 * - `ginko mcp status [--json]`   查询本机 MCP Streamable HTTP 与 Socket 监听状态（不含任何令牌）；
 * - `ginko mcp [--no-launch]`     stdio → 本机 Socket MCP 兼容桥（未运行时自动按需拉起 Ginko）；
 * - `ginko skill status [--json]` 探测本机常见 Agent 目录的 Ginko Router Skill 同步状态；
 * - `ginko skill sync [...]`      预览或显式同步（`--yes`）极薄 Ginko Router Skill；
 * - `ginko --version` / `--help`  版本与用法说明。
 */
import { spawn } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { RouterSkillAgentId, RouterSkillTargetStatus } from '@ginko/desktop-contracts'
import { runStdioBridge } from './ginko-mcp'
import {
  inspectRouterSkillTargets,
  isRouterSkillAgentId,
  syncRouterSkillTargets,
  writeFileAtomicNoFollow,
} from './router-skill'
import { isProcessAlive, readMcpRuntimeInfo, resolveDefaultUserDataDir } from './runtime-info'

export type SetupAgentId = 'claude-code' | 'codex' | 'cursor' | 'antigravity'

const SETUP_AGENT_CONFIGS: Readonly<
  Record<SetupAgentId, { label: string; configSegments: readonly string[]; skillTarget: RouterSkillAgentId }>
> = {
  'claude-code': {
    label: 'Claude Code',
    configSegments: ['.claude.json'],
    skillTarget: 'claude-code',
  },
  codex: {
    label: 'Codex',
    configSegments: ['.codex', 'mcp.json'],
    skillTarget: 'codex',
  },
  cursor: {
    label: 'Cursor',
    configSegments: ['.cursor', 'mcp.json'],
    skillTarget: 'cursor',
  },
  antigravity: {
    label: 'Antigravity',
    configSegments: ['.gemini', 'antigravity', 'mcp_config.json'],
    skillTarget: 'antigravity',
  },
}

export function isSetupAgentId(value: string): value is SetupAgentId {
  return Object.hasOwn(SETUP_AGENT_CONFIGS, value)
}

export type CliCommand =
  | { kind: 'help' }
  | { kind: 'version' }
  | { kind: 'launch' }
  | { kind: 'mcp-status'; json: boolean }
  | { kind: 'mcp-stdio'; autoLaunch: boolean }
  | {
      kind: 'mcp-setup'
      agent: SetupAgentId
      token?: string
      tokenEnv?: string
      url?: string
      yes: boolean
      skipSkill: boolean
      json: boolean
    }
  | { kind: 'skill-status'; json: boolean }
  | {
      kind: 'skill-sync'
      yes: boolean
      all: boolean
      force: boolean
      json: boolean
      targets: RouterSkillAgentId[]
    }
  | { kind: 'unknown'; args: string[] }

function parseSkillArgs(rest: readonly string[], fullArgs: string[]): CliCommand {
  if (rest.length === 0 || rest.includes('-h') || rest.includes('--help')) return { kind: 'help' }
  const sub = rest[0]
  if (sub === 'status') {
    const flags = rest.slice(1)
    if (flags.every((flag) => flag === '--json')) {
      return { kind: 'skill-status', json: flags.includes('--json') }
    }
    return { kind: 'unknown', args: fullArgs }
  }
  if (sub === 'sync') {
    let yes = false
    let all = false
    let force = false
    let json = false
    const targets: RouterSkillAgentId[] = []
    for (let i = 1; i < rest.length; i += 1) {
      const token = rest[i] as string
      if (token === '--yes' || token === '-y') {
        yes = true
      } else if (token === '--all') {
        all = true
      } else if (token === '--force') {
        force = true
      } else if (token === '--json') {
        json = true
      } else if (token === '--target') {
        const next = rest[i + 1]
        if (next === undefined || !isRouterSkillAgentId(next)) return { kind: 'unknown', args: fullArgs }
        if (!targets.includes(next)) targets.push(next)
        i += 1
      } else if (token.startsWith('--target=')) {
        const value = token.slice('--target='.length)
        if (!isRouterSkillAgentId(value)) return { kind: 'unknown', args: fullArgs }
        if (!targets.includes(value)) targets.push(value)
      } else {
        return { kind: 'unknown', args: fullArgs }
      }
    }
    return { kind: 'skill-sync', yes, all, force, json, targets }
  }
  return { kind: 'unknown', args: fullArgs }
}

function parseMcpSetupArgs(rest: readonly string[], fullArgs: string[]): CliCommand {
  if (rest.length === 0 || rest.includes('-h') || rest.includes('--help')) return { kind: 'help' }
  const agent = rest[0]
  if (agent === undefined || !isSetupAgentId(agent)) return { kind: 'unknown', args: fullArgs }
  let token: string | undefined
  let tokenEnv: string | undefined
  let url: string | undefined
  let yes = false
  let skipSkill = false
  let json = false
  for (let i = 1; i < rest.length; i += 1) {
    const item = rest[i] as string
    if (item === '--yes' || item === '-y') {
      yes = true
    } else if (item === '--skip-skill') {
      skipSkill = true
    } else if (item === '--json') {
      json = true
    } else if (item === '--token') {
      const next = rest[i + 1]
      if (next === undefined || next === '') return { kind: 'unknown', args: fullArgs }
      token = next
      i += 1
    } else if (item.startsWith('--token=')) {
      token = item.slice('--token='.length)
      if (token === '') return { kind: 'unknown', args: fullArgs }
    } else if (item === '--token-env') {
      const next = rest[i + 1]
      if (next === undefined || next === '') return { kind: 'unknown', args: fullArgs }
      tokenEnv = next
      i += 1
    } else if (item.startsWith('--token-env=')) {
      tokenEnv = item.slice('--token-env='.length)
      if (tokenEnv === '') return { kind: 'unknown', args: fullArgs }
    } else if (item === '--url') {
      const next = rest[i + 1]
      if (next === undefined || next === '') return { kind: 'unknown', args: fullArgs }
      url = next
      i += 1
    } else if (item.startsWith('--url=')) {
      url = item.slice('--url='.length)
      if (url === '') return { kind: 'unknown', args: fullArgs }
    } else {
      return { kind: 'unknown', args: fullArgs }
    }
  }
  return {
    kind: 'mcp-setup',
    agent,
    ...(token !== undefined ? { token } : {}),
    ...(tokenEnv !== undefined ? { tokenEnv } : {}),
    ...(url !== undefined ? { url } : {}),
    yes,
    skipSkill,
    json,
  }
}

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
    if (rest[0] === 'setup') {
      return parseMcpSetupArgs(rest.slice(1), args)
    }
    if (rest.length === 0 || (rest.length === 1 && rest[0] === '--no-launch')) {
      return { kind: 'mcp-stdio', autoLaunch: !rest.includes('--no-launch') }
    }
  }
  if (first === 'skill') {
    return parseSkillArgs(args.slice(1), args)
  }
  return { kind: 'unknown', args }
}

export const CLI_HELP_TEXT = [
  'Ginko 命令行工具（本机浏览器与 MCP 接入互补）',
  '',
  '用法：',
  '  ginko                                        启动或唤醒 Ginko 浏览器',
  '  ginko mcp status [--json]                    查看本机 MCP 服务地址、端口与运行状态',
  '  ginko mcp setup <agent> [--yes] [--token <tok> | --token-env <VAR>] [--url <url>] [--skip-skill] [--json]',
  '                                               为本地 Agent（claude-code/codex/cursor/antigravity）安全写入 MCP 配置与托管技能（默认仅预览）',
  '  ginko mcp [--no-launch]                      以 stdio MCP 兼容桥连接本机 Ginko（需 GINKO_PAIRING_TOKEN）',
  '  ginko skill status [--json]                  探测本机 Agent 目录的 Ginko Router Skill 状态',
  '  ginko skill sync [--yes] [--all] [--target <id>] [--force] [--json]',
  '                                               预览或确认写入极薄 Ginko Router Skill（默认仅预览不落盘）',
  '  ginko --version                              输出版本号',
  '  ginko --help                                 显示本帮助',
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
  homeDir?: string
  stdout?: (text: string) => void
  stderr?: (text: string) => void
  launch?: (env: NodeJS.ProcessEnv) => { ok: boolean; detail: string }
  checkAlive?: (pid: number) => boolean
  runBridge?: (options: { onWakeApp?: () => void }) => Promise<void>
}

function statusLabel(status: RouterSkillTargetStatus['status']): string {
  if (status === 'synced') return '已同步'
  if (status === 'outdated') return '待更新'
  if (status === 'conflict') return '已保护跳过（存在非托管文件）'
  return '未安装'
}

function previewAction(target: RouterSkillTargetStatus, force: boolean): 'unchanged' | 'skipped_conflict' | 'write' {
  if (target.status === 'synced') return 'unchanged'
  if (target.status === 'conflict' && !force) return 'skipped_conflict'
  return 'write'
}

function isValidLoopbackMcpUrl(raw: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:') return false
  if (parsed.username !== '' || parsed.password !== '') return false
  if (parsed.search !== '' || parsed.hash !== '') return false
  const host = parsed.hostname.toLowerCase()
  if (host !== '127.0.0.1' && host !== 'localhost') return false
  if (parsed.pathname !== '/mcp') return false
  if (parsed.port === '') return false
  const port = Number(parsed.port)
  return Number.isInteger(port) && port >= 1 && port <= 65_535
}

function hasSymlinkInRelativeChain(baseDir: string, relativeSegments: readonly string[]): boolean {
  let cursor = baseDir
  for (const seg of relativeSegments) {
    cursor = join(cursor, seg)
    try {
      if (lstatSync(cursor).isSymbolicLink()) return true
    } catch {
      // 尚未创建的路径段允许继续
    }
  }
  return false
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
  if (cmd.kind === 'mcp-setup') {
    const spec = SETUP_AGENT_CONFIGS[cmd.agent]
    const baseHome = deps.homeDir ?? homedir()
    const configPath = join(baseHome, ...spec.configSegments)
    const userDataDir = resolveDefaultUserDataDir(platform, env)
    const runtime = readMcpRuntimeInfo(userDataDir)
    const url = (cmd.url ?? runtime?.httpUrl ?? 'http://127.0.0.1:47821/mcp').trim()
    const tokenEnvName = cmd.tokenEnv ?? 'GINKO_PAIRING_TOKEN'
    const resolvedToken = (cmd.token ?? env[tokenEnvName] ?? '').trim()

    if (!isValidLoopbackMcpUrl(url)) {
      stderr(`[ginko] 非法的本机回环 MCP URL：${url}`)
      return 1
    }

    // 安全检查：逐级核验从 baseHome 到目标配置文件的每一段祖先路径，绝不跟随任何符号链接。
    if (hasSymlinkInRelativeChain(baseHome, spec.configSegments)) {
      stderr(`[ginko] 检测到符号链接路径，拒绝写入：${configPath}`)
      return 1
    }

    if (!cmd.yes) {
      const preview = {
        dryRun: true,
        agent: cmd.agent,
        label: spec.label,
        configPath,
        url,
        tokenSource: cmd.token !== undefined ? 'cli-arg' : resolvedToken !== '' ? `env:${tokenEnvName}` : 'missing',
        syncSkill: !cmd.skipSkill,
      }
      if (cmd.json) {
        stdout(JSON.stringify(preview, null, 2))
      } else {
        stdout(
          [
            `预览 ${spec.label} 本地 MCP 接入计划（未写入磁盘）：`,
            `- 配置文件：${configPath}`,
            `- MCP 地址：${url}`,
            `- 凭据来源：${preview.tokenSource === 'missing' ? `缺少令牌（请设置 ${tokenEnvName} 或传 --token）` : `${preview.tokenSource}（已脱敏，不会回显）`}`,
            `- 同步托管 Router Skill：${cmd.skipSkill ? '跳过' : '是'}`,
            '请追加 `--yes` 确认写入本地配置。',
          ].join('\n'),
        )
      }
      return 0
    }

    if (resolvedToken === '' || !resolvedToken.startsWith('ginko_pat_')) {
      stderr(`[ginko] 缺少合法 Ginko 配对令牌（ginko_pat_*），请先设置环境变量 ${tokenEnvName} 或通过 --token 传入。`)
      return 1
    }

    let rootObj: Record<string, unknown> = {}
    if (existsSync(configPath)) {
      try {
        const parsed = JSON.parse(readFileSync(configPath, 'utf8'))
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          stderr(`[ginko] 现有配置不是 JSON 对象，已保护跳过：${configPath}`)
          return 1
        }
        rootObj = parsed as Record<string, unknown>
      } catch (error) {
        stderr(`[ginko] 无法解析现有配置 JSON：${error instanceof Error ? error.message : String(error)}`)
        return 1
      }
    }
    const existingServers =
      rootObj['mcpServers'] !== null &&
      typeof rootObj['mcpServers'] === 'object' &&
      !Array.isArray(rootObj['mcpServers'])
        ? { ...(rootObj['mcpServers'] as Record<string, unknown>) }
        : {}
    existingServers['ginko'] = {
      url,
      headers: {
        Authorization: `Bearer ${resolvedToken}`,
      },
    }
    const nextConfig = { ...rootObj, mcpServers: existingServers }
    mkdirSync(dirname(configPath), { recursive: true })
    if (hasSymlinkInRelativeChain(baseHome, spec.configSegments)) {
      stderr(`[ginko] 检测到符号链接路径，拒绝写入：${configPath}`)
      return 1
    }
    try {
      writeFileAtomicNoFollow(configPath, `${JSON.stringify(nextConfig, null, 2)}\n`, 0o600)
    } catch (error) {
      stderr(`[ginko] 写入配置失败：${error instanceof Error ? error.message : String(error)}`)
      return 1
    }

    const skillResult = cmd.skipSkill
      ? null
      : syncRouterSkillTargets([spec.skillTarget], deps.homeDir !== undefined ? { homeDir: deps.homeDir } : undefined)

    const summary = {
      dryRun: false,
      agent: cmd.agent,
      configPath,
      url,
      skillSynced: skillResult !== null ? (skillResult.results[0]?.outcome ?? 'skipped') : 'skipped',
    }
    if (cmd.json) {
      stdout(JSON.stringify(summary, null, 2))
    } else {
      stdout(
        [
          `已完成 ${spec.label} 本地 MCP 接入（零令牌回显）：`,
          `- 已写入配置（0600）：${configPath}`,
          `- MCP 地址：${url}`,
          `- Router Skill：${summary.skillSynced}`,
        ].join('\n'),
      )
    }
    return 0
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

  if (cmd.kind === 'skill-status') {
    const targets = inspectRouterSkillTargets(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : undefined)
    if (cmd.json) {
      stdout(JSON.stringify({ targets }, null, 2))
    } else {
      const lines = ['本机 Ginko Router Skill 探测结果：']
      for (const target of targets) {
        const detectTag = target.detected ? '已探测' : '未探测'
        lines.push(
          `- [${target.agentId}] ${target.label}（${detectTag} / ${statusLabel(target.status)}）：${target.targetPath}`,
        )
      }
      stdout(lines.join('\n'))
    }
    return 0
  }
  if (cmd.kind === 'skill-sync') {
    const skillOpts = deps.homeDir !== undefined ? { homeDir: deps.homeDir } : undefined
    const currentTargets = inspectRouterSkillTargets(skillOpts)
    const selectedTargets =
      cmd.targets.length > 0
        ? currentTargets.filter((item) => cmd.targets.includes(item.agentId))
        : cmd.all
          ? currentTargets
          : currentTargets.filter((item) => item.detected)

    if (!cmd.yes) {
      const plan = selectedTargets.map((target) => ({
        agentId: target.agentId,
        label: target.label,
        targetPath: target.targetPath,
        detected: target.detected,
        status: target.status,
        action: previewAction(target, cmd.force),
      }))
      if (cmd.json) {
        stdout(JSON.stringify({ dryRun: true, plan, targets: currentTargets }, null, 2))
      } else if (plan.length === 0) {
        stdout(
          '未探测到常见本机 Agent 目录。如需指定目录，请传入 `--all` 或 `--target <id>`，并追加 `--yes` 确认写入。',
        )
      } else {
        const lines = ['预览 Ginko Router Skill 同步计划（未写入磁盘）：']
        for (const item of plan) {
          const actionText =
            item.action === 'write'
              ? '将写入'
              : item.action === 'unchanged'
                ? '已同步（无需改动）'
                : '将跳过（存在非 Ginko 文件）'
          lines.push(`- [${item.agentId}] ${item.label}：${actionText} → ${item.targetPath}`)
        }
        lines.push('请追加 `--yes` 确认写入所选目录。')
        stdout(lines.join('\n'))
      }
      return 0
    }

    const { results, targets } = syncRouterSkillTargets(
      selectedTargets.map((item) => item.agentId),
      { ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}), force: cmd.force },
    )
    if (cmd.json) {
      stdout(JSON.stringify({ dryRun: false, results, targets }, null, 2))
    } else if (results.length === 0) {
      stdout('未选中任何目标目录（可传 `--all` 或 `--target <id>` 指定）。')
    } else {
      const lines = ['Ginko Router Skill 同步完成：']
      for (const res of results) {
        const detail = res.message !== undefined ? `（${res.message}）` : ''
        lines.push(`- [${res.agentId}] ${res.outcome} → ${res.targetPath}${detail}`)
      }
      stdout(lines.join('\n'))
    }
    return results.some((item) => item.outcome === 'error') ? 1 : 0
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
