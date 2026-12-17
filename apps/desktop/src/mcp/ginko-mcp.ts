#!/usr/bin/env node
/**
 * `ginko-mcp`：外部 harness 的 stdio → 本机 Socket（UDS / Named Pipe）MCP 兼容薄桥。
 *
 * 权威出处：`docs/design/02-control/mcp-protocol.md` §1、`docs/design/02-control/mcp-protocol.md`。
 *
 * 纪律：
 * - 仅依赖 `node:*` 内置模块（零相对 import），既可被 Vite 打包、被 `ginko-cli.ts` 复用，也可由 Node 原生直接执行；
 * - stdout 严禁输出非协议帧；一切日志仅写 stderr。
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createConnection, type Socket } from 'node:net'

export type StdioBridgeOptions = {
  /** 连接重试上限（毫秒，默认 15s）。 */
  deadlineMs?: number
  /** 首次连接失败时尝试按需拉起 Ginko（`ginko mcp` 启用，`ginko-mcp` 默认不拉起）。 */
  onWakeApp?: () => void
  logPrefix?: string
  /** 可选自定义 socket 路径解析（由 `ginko-cli` 传入或单测覆写）。 */
  resolveSocketPath?: (env: NodeJS.ProcessEnv) => string
}

function resolveUserDataDir(env: NodeJS.ProcessEnv): string {
  const explicit = env.GINKO_USER_DATA_DIR?.trim()
  if (explicit !== undefined && explicit !== '') return explicit
  const appDirName = env.GINKO_DEV === '1' ? 'Ginko-Dev' : 'Ginko'
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', appDirName)
  }
  if (process.platform === 'win32') {
    const appData = env.APPDATA?.trim() || join(homedir(), 'AppData', 'Roaming')
    return join(appData, appDirName)
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config')
  return join(xdgConfig, appDirName)
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function readLiveRuntimeSocketPath(userDataDir: string): string | null {
  try {
    const raw = readFileSync(join(userDataDir, 'mcp-runtime.json'), 'utf8')
    const parsed = JSON.parse(raw) as { pid?: unknown; socketPath?: unknown }
    if (
      typeof parsed.pid === 'number' &&
      isPidAlive(parsed.pid) &&
      typeof parsed.socketPath === 'string' &&
      parsed.socketPath.trim() !== ''
    ) {
      return parsed.socketPath.trim()
    }
  } catch {
    // 运行态文件不存在或未就绪时回退默认路径
  }
  return null
}

export function readPairingToken(env: NodeJS.ProcessEnv = process.env): string {
  const direct = env.GINKO_PAIRING_TOKEN
  if (typeof direct === 'string' && direct.trim() !== '') return direct.trim()
  const tokenFile = env.GINKO_PAIRING_TOKEN_FILE
  if (typeof tokenFile === 'string' && tokenFile.trim() !== '') {
    try {
      const content = readFileSync(tokenFile, 'utf8').trim()
      if (content !== '') return content
    } catch (error) {
      throw new Error(`无法读取配对令牌文件 ${tokenFile}：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  throw new Error(
    '缺少配对令牌：请设置 GINKO_PAIRING_TOKEN，或用 GINKO_PAIRING_TOKEN_FILE 指向 token 文件（在 Ginko 设置 → Agent 配对与授权中生成）',
  )
}

export function resolveMcpSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.GINKO_MCP_SOCKET
  if (typeof explicit === 'string' && explicit.trim() !== '') return explicit.trim()
  const userDataDir = resolveUserDataDir(env)
  const runtimeSocket = readLiveRuntimeSocketPath(userDataDir)
  if (runtimeSocket !== null) return runtimeSocket
  if (process.platform === 'win32') {
    const installId = env.GINKO_INSTALL_ID ?? 'default'
    return `\\\\.\\pipe\\ginko-mcp-${installId}`
  }
  return join(userDataDir, 'mcp.sock')
}

function connectWithRetry(resolvePath: () => string, deadlineMs: number, onFirstFailure?: () => void): Promise<Socket> {
  const startedAt = Date.now()
  let wakeTriggered = false
  return new Promise((resolve, reject) => {
    const attempt = (): void => {
      const socketPath = resolvePath()
      const socket = createConnection(socketPath)
      const onError = (error: NodeJS.ErrnoException): void => {
        socket.off('connect', onConnect)
        socket.destroy()
        if (!wakeTriggered && onFirstFailure !== undefined) {
          wakeTriggered = true
          try {
            onFirstFailure()
          } catch {
            // 拉起失败继续重试直到超时报错
          }
        }
        if (Date.now() - startedAt >= deadlineMs) {
          reject(new Error(`连接 Ginko 本机 Socket 失败（${socketPath}）：${error.code ?? error.message}`))
          return
        }
        setTimeout(attempt, 300)
      }
      const onConnect = (): void => {
        socket.off('error', onError)
        resolve(socket)
      }
      socket.once('error', onError)
      socket.once('connect', onConnect)
    }
    attempt()
  })
}

export async function runStdioBridge(options: StdioBridgeOptions = {}): Promise<void> {
  const prefix = options.logPrefix ?? 'ginko-mcp'
  const resolveSocket = options.resolveSocketPath ?? resolveMcpSocketPath
  function logStderr(message: string): void {
    process.stderr.write(`[${prefix}] ${message}\n`)
  }
  function fail(message: string, code = 1): never {
    logStderr(message)
    process.exit(code)
  }

  let token: string
  try {
    token = readPairingToken()
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }

  let socket: Socket
  try {
    socket = await connectWithRetry(() => resolveSocket(process.env), options.deadlineMs ?? 15_000, options.onWakeApp)
  } catch (error) {
    fail(`${error instanceof Error ? error.message : String(error)}；请先启动 Ginko（应用会监听该 Socket）。`)
  }

  let authenticated = false
  socket.setEncoding('utf8')

  // 1) 握手：首行 hello（明文令牌只在内存与握手帧里，不写 stdout / 日志）
  socket.write(`${JSON.stringify({ type: 'hello', token })}\n`)

  // 2) 握手成功后：stdin -> socket（原样），握手前的首帧按序缓存补发
  const pendingBeforeAuth: string[] = []
  let handshakeBuffer = ''
  socket.on('data', (chunk: string) => {
    if (!authenticated) {
      handshakeBuffer += chunk
      const newlineIndex = handshakeBuffer.indexOf('\n')
      if (newlineIndex < 0) return
      const line = handshakeBuffer.slice(0, newlineIndex)
      handshakeBuffer = handshakeBuffer.slice(newlineIndex + 1)
      let hello: { type?: string; ok?: boolean; error?: string }
      try {
        hello = JSON.parse(line) as { type?: string; ok?: boolean; error?: string }
      } catch {
        fail('Ginko main 返回了非法握手帧')
      }
      if (hello.type !== 'hello' || hello.ok !== true) {
        fail(
          `配对失败（${hello.error ?? 'PAIRING_INVALID'}）：请在 Ginko 设置 → Agent 配对与授权中重新配对，或检查令牌是否已被吊销`,
        )
      }
      authenticated = true
      if (handshakeBuffer !== '') process.stdout.write(handshakeBuffer)
      handshakeBuffer = ''
      for (const pendingLine of pendingBeforeAuth) socket.write(`${pendingLine}\n`)
      pendingBeforeAuth.length = 0
      return
    }
    process.stdout.write(chunk)
  })

  socket.on('error', (error) => {
    logStderr(`socket 错误：${error.message}`)
  })
  socket.on('close', () => {
    process.exit(0)
  })
  process.on('SIGINT', () => {
    socket.destroy()
    process.exit(0)
  })
  process.on('SIGTERM', () => {
    socket.destroy()
    process.exit(0)
  })

  process.stdin.setEncoding('utf8')
  let stdinBuffer = ''
  process.stdin.on('data', (chunk: string) => {
    stdinBuffer += chunk
    for (;;) {
      const newlineIndex = stdinBuffer.indexOf('\n')
      if (newlineIndex < 0) break
      const line = stdinBuffer.slice(0, newlineIndex)
      stdinBuffer = stdinBuffer.slice(newlineIndex + 1)
      if (line.trim() === '') continue
      if (authenticated) socket.write(`${line}\n`)
      else pendingBeforeAuth.push(line)
    }
  })
  process.stdin.on('end', () => {
    socket.end()
  })
}

const isDirectRun =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  typeof process.argv[1] === 'string' &&
  /ginko-mcp(?:\.cjs|\.ts)?$/.test(process.argv[1])

if (isDirectRun) {
  void runStdioBridge({ logPrefix: 'ginko-mcp' }).catch((error) => {
    process.stderr.write(`[ginko-mcp] ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
}
