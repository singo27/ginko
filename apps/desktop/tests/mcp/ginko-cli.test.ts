/**
 * 0025 Phase 2 单测：`mcp-runtime.json` 读写安全、`ginko` CLI 子命令解析与 `cli-path` 跨平台安装器。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  readMcpRuntimeInfo,
  removeMcpRuntimeInfo,
  runtimeInfoPathFor,
  writeMcpRuntimeInfo,
} from '../../src/mcp/runtime-info'
import { parseCliArgs, launchGinkoDesktop, runGinkoCli } from '../../src/mcp/ginko-cli'
import { inspectRouterSkillTargets, syncRouterSkillTargets } from '../../src/mcp/router-skill'
import { resolveMcpSocketPath } from '../../src/mcp/ginko-mcp'
import { buildGinkoRouterSkillMarkdown, GINKO_ROUTER_SKILL_MARKER } from '@ginko/desktop-contracts'
import {
  buildPosixCliWrapper,
  GINKO_CLI_WRAPPER_MARKER,
  inspectCliPathStatus,
  installCliPath,
  uninstallCliPath,
  type CliPathEnv,
} from '../../src/main/plugins/control-mcp/cli-path'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('mcp-runtime.json 读写与 PID 保护', () => {
  it('只落盘白名单字段、0600 权限且按 PID 防止误删新实例文件', () => {
    const userDataDir = makeTempDir('ginko-rt-')
    const file = writeMcpRuntimeInfo(userDataDir, {
      pid: 4242,
      httpUrl: 'http://127.0.0.1:47821/mcp',
      configuredPort: 47_821,
      actualPort: 47_821,
      portFallback: false,
      socketPath: join(userDataDir, 'mcp.sock'),
      updatedAt: 1_700_000_000_000,
    })
    expect(file).toBe(runtimeInfoPathFor(userDataDir))
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600)
    }
    const raw = readFileSync(file, 'utf8')
    expect(raw).not.toContain('token')
    expect(raw).not.toContain('ginko_pat_')

    const loaded = readMcpRuntimeInfo(userDataDir)
    expect(loaded?.pid).toBe(4242)
    expect(loaded?.httpUrl).toBe('http://127.0.0.1:47821/mcp')

    // 其他 PID 退出不能误删当前运行态文件
    removeMcpRuntimeInfo(userDataDir, 9999)
    expect(existsSync(file)).toBe(true)

    // 匹配 PID 才清理
    removeMcpRuntimeInfo(userDataDir, 4242)
    expect(existsSync(file)).toBe(false)
    expect(readMcpRuntimeInfo(userDataDir)).toBeNull()
  })
})

describe('ginko CLI 参数解析与子命令', () => {
  it('正确解析启动、状态查询、stdio 桥与帮助参数', () => {
    expect(parseCliArgs([])).toEqual({ kind: 'launch' })
    expect(parseCliArgs(['open'])).toEqual({ kind: 'launch' })
    expect(parseCliArgs(['mcp', 'status'])).toEqual({ kind: 'mcp-status', json: false })
    expect(parseCliArgs(['mcp', 'status', '--json'])).toEqual({ kind: 'mcp-status', json: true })
    expect(parseCliArgs(['mcp'])).toEqual({ kind: 'mcp-stdio', autoLaunch: true })
    expect(parseCliArgs(['mcp', '--no-launch'])).toEqual({ kind: 'mcp-stdio', autoLaunch: false })
    expect(parseCliArgs(['skill', 'status'])).toEqual({ kind: 'skill-status', json: false })
    expect(parseCliArgs(['skill', 'status', '--json'])).toEqual({ kind: 'skill-status', json: true })
    expect(parseCliArgs(['skill', 'sync'])).toEqual({
      kind: 'skill-sync',
      yes: false,
      all: false,
      force: false,
      json: false,
      targets: [],
    })
    expect(
      parseCliArgs(['skill', 'sync', '--yes', '--all', '--target', 'codex', '--target=cursor', '--force', '--json']),
    ).toEqual({
      kind: 'skill-sync',
      yes: true,
      all: true,
      force: true,
      json: true,
      targets: ['codex', 'cursor'],
    })
    expect(parseCliArgs(['skill', 'sync', '--target', 'invalid-agent'])).toEqual({
      kind: 'unknown',
      args: ['skill', 'sync', '--target', 'invalid-agent'],
    })
    expect(parseCliArgs(['--help'])).toEqual({ kind: 'help' })
    expect(parseCliArgs(['--version'])).toEqual({ kind: 'version' })
    expect(parseCliArgs(['nope'])).toEqual({ kind: 'unknown', args: ['nope'] })
  })

  it('mcp status 按进程存活返回 0 / 1 与 JSON 摘要', async () => {
    const userDataDir = makeTempDir('ginko-cli-status-')
    const out: string[] = []
    const env = { GINKO_USER_DATA_DIR: userDataDir }

    // 未运行时返回 1
    const stoppedCode = await runGinkoCli(['mcp', 'status', '--json'], {
      env,
      stdout: (t) => out.push(t),
      stderr: () => {},
    })
    expect(stoppedCode).toBe(1)
    expect(JSON.parse(out[0] ?? '{}')).toMatchObject({ running: false })

    // 写入运行态文件且存活时返回 0
    writeMcpRuntimeInfo(userDataDir, {
      pid: 7777,
      httpUrl: 'http://127.0.0.1:47899/mcp',
      configuredPort: 47_821,
      actualPort: 47_899,
      portFallback: true,
      socketPath: join(userDataDir, 'mcp.sock'),
      updatedAt: 1_700_000_000_000,
    })
    out.length = 0
    const runningCode = await runGinkoCli(['mcp', 'status', '--json'], {
      env,
      stdout: (t) => out.push(t),
      stderr: () => {},
      checkAlive: (pid) => pid === 7777,
    })
    expect(runningCode).toBe(0)
    expect(JSON.parse(out[0] ?? '{}')).toMatchObject({
      running: true,
      pid: 7777,
      httpUrl: 'http://127.0.0.1:47899/mcp',
      portFallback: true,
    })
  })

  it('ginko mcp 默认挂载按需唤醒回调，--no-launch 不挂载', async () => {
    const launch = vi.fn(() => ({ ok: true, detail: 'mock-ginko' }))
    const bridgeCalls: Array<{ hasWake: boolean }> = []

    await runGinkoCli(['mcp'], {
      launch,
      stderr: () => {},
      runBridge: async (opts) => {
        bridgeCalls.push({ hasWake: opts.onWakeApp !== undefined })
        opts.onWakeApp?.()
      },
    })
    await runGinkoCli(['mcp', '--no-launch'], {
      launch,
      stderr: () => {},
      runBridge: async (opts) => {
        bridgeCalls.push({ hasWake: opts.onWakeApp !== undefined })
      },
    })

    expect(bridgeCalls).toEqual([{ hasWake: true }, { hasWake: false }])
    expect(launch).toHaveBeenCalledTimes(1)
  })

  it('launchGinkoDesktop 在可执行文件缺失时安全返回 ok=false；ginko-mcp 优先发现活跃 mcp-runtime.json 管道', () => {
    const missing = launchGinkoDesktop({ GINKO_APP_EXEC: '/nonexistent/path/to/ginko-binary' })
    expect(missing.ok).toBe(false)
    expect(missing.detail).toContain('未找到')

    const userDataDir = makeTempDir('ginko-mcp-rt-')
    const customSocket = join(userDataDir, 'custom-runtime.sock')
    writeMcpRuntimeInfo(userDataDir, {
      pid: process.pid,
      httpUrl: 'http://127.0.0.1:47821/mcp',
      configuredPort: 47_821,
      actualPort: 47_821,
      portFallback: false,
      socketPath: customSocket,
      updatedAt: Date.now(),
    })
    expect(resolveMcpSocketPath({ GINKO_USER_DATA_DIR: userDataDir })).toBe(customSocket)
  })
})

describe('cli-path 跨平台 PATH 安装器', () => {
  it('POSIX 包装脚本安全转义空格与单引号，并设置 ELECTRON_RUN_AS_NODE=1', () => {
    const script = buildPosixCliWrapper({
      execPath: "/Applications/My 'Ginko' App.app/Contents/MacOS/Ginko",
      appPath: '/Applications/Ginko.app/Contents/Resources/app.asar',
      cliScriptPath: '/Applications/Ginko.app/Contents/Resources/app.asar.unpacked/dist/mcp/ginko-cli.cjs',
      appVersion: '0.2.5',
      isDev: false,
    })
    expect(script).toContain(GINKO_CLI_WRAPPER_MARKER)
    expect(script).toContain('export ELECTRON_RUN_AS_NODE=1')
    expect(script).toContain(`'\\''Ginko'\\''`)
  })

  it('macOS/Linux 安装到 ~/.local/bin/ginko、检测 $PATH、冲突拒覆盖并安全卸载', () => {
    const homeDir = makeTempDir('ginko-home-')
    const cliScriptPath = join(homeDir, 'ginko-cli.cjs')
    writeFileSync(cliScriptPath, '// mock cli\n', 'utf8')

    const baseCfg: CliPathEnv = {
      platform: 'darwin',
      homeDir,
      env: { PATH: '/usr/bin:/bin' },
      execPath: '/Applications/Ginko.app/Contents/MacOS/Ginko',
      appPath: '/Applications/Ginko.app/Contents/Resources/app.asar',
      cliScriptPath,
      appVersion: '0.2.5',
      isDev: false,
    }

    const before = inspectCliPathStatus(baseCfg)
    expect(before.supported).toBe(true)
    expect(before.installed).toBe(false)
    expect(before.inPath).toBe(false)
    expect(before.pathHint).toContain('.local/bin')

    const installed = installCliPath(baseCfg)
    expect(installed.installed).toBe(true)
    expect(installed.conflict).toBe(false)
    expect(existsSync(installed.targetPath)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(installed.targetPath).mode & 0o111).not.toBe(0)
    }

    // ~/.local/bin 在 $PATH 中时 inPath=true
    const withPath = inspectCliPathStatus({
      ...baseCfg,
      env: { PATH: `/usr/bin:${join(homeDir, '.local', 'bin')}` },
    })
    expect(withPath.inPath).toBe(true)
    expect(withPath.pathHint).toBeUndefined()

    // GUI 进程 $PATH 仅含系统默认目录，但用户 ~/.zshrc 已配置时也能识别 inPath=true（忽略注释行）
    writeFileSync(join(homeDir, '.zshrc'), '# export PATH="$HOME/.local/bin:$PATH"\n', 'utf8')
    expect(inspectCliPathStatus(baseCfg).inPath).toBe(false)
    writeFileSync(join(homeDir, '.zshrc'), 'export PATH="$HOME/.local/bin:$PATH"\n', 'utf8')
    expect(inspectCliPathStatus(baseCfg).inPath).toBe(true)

    // 安全卸载托管脚本
    const uninstalled = uninstallCliPath(baseCfg)
    expect(uninstalled.installed).toBe(false)
    expect(existsSync(installed.targetPath)).toBe(false)

    // 冲突保护：非 Ginko 托管文件拒绝覆盖与删除
    mkdirSync(join(homeDir, '.local', 'bin'), { recursive: true })
    writeFileSync(installed.targetPath, '#!/bin/sh\necho custom-other-tool\n', 'utf8')
    const conflicted = inspectCliPathStatus(baseCfg)
    expect(conflicted.conflict).toBe(true)
    expect(conflicted.installed).toBe(false)
    expect(() => installCliPath(baseCfg)).toThrow(/已被其他程序占用/)
    expect(() => uninstallCliPath(baseCfg)).toThrow(/不是由 Ginko 托管/)
  })
})

describe('ginko skill status / sync 极薄 Router Skill 探测与安全写入（0032 P1）', () => {
  it('默认仅预览不落盘，传 --yes 仅写入已探测目录，重复执行幂等，并保护非托管冲突文件', async () => {
    const homeDir = makeTempDir('ginko-router-skill-')
    mkdirSync(join(homeDir, '.claude'), { recursive: true })
    mkdirSync(join(homeDir, '.codex', 'skills', 'ginko'), { recursive: true })
    mkdirSync(join(homeDir, '.cursor', 'skills', 'ginko'), { recursive: true })

    // codex 放一个旧版托管文件（含 marker → outdated）
    const codexSkillPath = join(homeDir, '.codex', 'skills', 'ginko', 'SKILL.md')
    writeFileSync(codexSkillPath, `${GINKO_ROUTER_SKILL_MARKER}\n# old content\n`, 'utf8')

    // cursor 放一个非 Ginko 托管文件（不含 marker → conflict）
    const cursorSkillPath = join(homeDir, '.cursor', 'skills', 'ginko', 'SKILL.md')
    writeFileSync(cursorSkillPath, '# custom user skill\n', 'utf8')

    // 1. status 探测结果精确
    const statusOut: string[] = []
    const statusCode = await runGinkoCli(['skill', 'status', '--json'], {
      homeDir,
      stdout: (t) => statusOut.push(t),
      stderr: () => {},
    })
    expect(statusCode).toBe(0)
    const statusPayload = JSON.parse(statusOut[0] ?? '{}') as {
      targets: Array<{ agentId: string; detected: boolean; status: string; targetPath: string }>
    }
    expect(statusPayload.targets).toHaveLength(5)
    expect(statusPayload.targets.find((t) => t.agentId === 'claude-code')).toMatchObject({
      detected: true,
      status: 'missing',
    })
    expect(statusPayload.targets.find((t) => t.agentId === 'codex')).toMatchObject({
      detected: true,
      status: 'outdated',
    })
    expect(statusPayload.targets.find((t) => t.agentId === 'cursor')).toMatchObject({
      detected: true,
      status: 'conflict',
    })
    expect(statusPayload.targets.find((t) => t.agentId === 'antigravity')).toMatchObject({
      detected: false,
      status: 'missing',
    })

    // 2. sync 不带 --yes 绝不落盘
    const claudeSkillPath = join(homeDir, '.claude', 'skills', 'ginko', 'SKILL.md')
    const dryOut: string[] = []
    const dryCode = await runGinkoCli(['skill', 'sync', '--json'], {
      homeDir,
      stdout: (t) => dryOut.push(t),
      stderr: () => {},
    })
    expect(dryCode).toBe(0)
    expect(JSON.parse(dryOut[0] ?? '{}')).toMatchObject({ dryRun: true })
    expect(existsSync(claudeSkillPath)).toBe(false)
    expect(readFileSync(codexSkillPath, 'utf8')).toContain('# old content')
    expect(readFileSync(cursorSkillPath, 'utf8')).toBe('# custom user skill\n')

    // 3. sync --yes 写入已探测且非冲突目标，跳过 conflict，不碰未探测目录
    const applyOut: string[] = []
    const applyCode = await runGinkoCli(['skill', 'sync', '--yes', '--json'], {
      homeDir,
      stdout: (t) => applyOut.push(t),
      stderr: () => {},
    })
    expect(applyCode).toBe(0)
    const applyPayload = JSON.parse(applyOut[0] ?? '{}') as {
      dryRun: boolean
      results: Array<{ agentId: string; outcome: string }>
    }
    expect(applyPayload.dryRun).toBe(false)
    expect(applyPayload.results).toEqual([
      expect.objectContaining({ agentId: 'claude-code', outcome: 'written' }),
      expect.objectContaining({ agentId: 'codex', outcome: 'written' }),
      expect.objectContaining({ agentId: 'cursor', outcome: 'skipped_conflict' }),
    ])
    expect(readFileSync(claudeSkillPath, 'utf8')).toBe(buildGinkoRouterSkillMarkdown())
    expect(readFileSync(codexSkillPath, 'utf8')).toBe(buildGinkoRouterSkillMarkdown())
    expect(readFileSync(cursorSkillPath, 'utf8')).toBe('# custom user skill\n')
    expect(existsSync(join(homeDir, '.gemini', 'antigravity', 'skills', 'ginko', 'SKILL.md'))).toBe(false)

    // 4. 重复执行幂等返回 unchanged
    const rerun = syncRouterSkillTargets(['claude-code', 'codex'], { homeDir })
    expect(rerun.results.map((r) => r.outcome)).toEqual(['unchanged', 'unchanged'])

    // 5. 显式 --target + --force --yes 才覆写冲突文件
    const forceOut: string[] = []
    const forceCode = await runGinkoCli(['skill', 'sync', '--yes', '--target', 'cursor', '--force', '--json'], {
      homeDir,
      stdout: (t) => forceOut.push(t),
      stderr: () => {},
    })
    expect(forceCode).toBe(0)
    expect(readFileSync(cursorSkillPath, 'utf8')).toBe(buildGinkoRouterSkillMarkdown())
    expect(inspectRouterSkillTargets({ homeDir }).find((t) => t.agentId === 'cursor')?.status).toBe('synced')
  })
})
