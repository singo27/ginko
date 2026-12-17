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
import { resolveMcpSocketPath } from '../../src/mcp/ginko-mcp'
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
