/**
 * `ginko-mcp` stdio 薄桥回归：**握手完成前到达的 MCP 首帧不得丢失**。
 *
 * 真实 harness（Claude Code / Cursor / Codex）在 spawn 桥进程后立刻写 `initialize`，
 * 此时桥与 Ginko main 的令牌握手（Unix socket 往返）往往还没完成。历史缺陷：这段
 * 握手前的输入被静默丢弃，客户端等不到 `initialize` 响应 → 握手超时、零工具。
 * 该缺陷只在真实 harness 联调中暴露（应用内 socket 客户端不经过薄桥）。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const bridgePath = fileURLToPath(new URL('../../src/mcp/ginko-mcp.ts', import.meta.url))

/** 按换行切帧（与 MCP stdio 帧格式一致）。 */
function readLines(stream: NodeJS.ReadableStream, onLine: (line: string) => void): void {
  let buffer = ''
  stream.setEncoding('utf8')
  stream.on('data', (chunk: string) => {
    buffer += chunk
    for (;;) {
      const newlineIndex = buffer.indexOf('\n')
      if (newlineIndex < 0) return
      const line = buffer.slice(0, newlineIndex)
      buffer = buffer.slice(newlineIndex + 1)
      if (line.trim() !== '') onLine(line)
    }
  })
}

async function waitFor(condition: () => boolean, timeoutMs = 5_000, describeFailure = () => ''): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (condition()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`等待超时 ${timeoutMs}ms ${describeFailure()}`)
}

describe.runIf(process.platform !== 'win32')('ginko-mcp stdio 薄桥', () => {
  let child: ChildProcessWithoutNullStreams | null = null
  let server: Server | null = null
  let workDir: string | null = null

  afterEach(async () => {
    child?.kill('SIGKILL')
    child = null
    if (server !== null) {
      await new Promise<void>((resolve) => server?.close(() => resolve()))
      server = null
    }
    if (workDir !== null) {
      rmSync(workDir, { recursive: true, force: true })
      workDir = null
    }
  })

  it('握手前写入的 initialize 在握手成功后按序补发并回包', async () => {
    workDir = mkdtempSync(join(tmpdir(), 'ginko-bridge-'))
    const socketPath = join(workDir, 'mcp.sock')
    const token = 'ginko_pat_unit_test_handshake'
    const serverFrames: string[] = []

    server = createServer((socket) => {
      readLines(socket, (line) => {
        serverFrames.push(line)
        const message = JSON.parse(line) as {
          type?: string
          token?: string
          id?: number
          method?: string
        }
        if (message.type === 'hello') {
          expect(message.token).toBe(token)
          // 故意延迟握手回包，确保客户端 initialize 一定先落到桥的 stdin
          setTimeout(() => {
            socket.write(`${JSON.stringify({ type: 'hello', ok: true })}\n`)
          }, 150)
          return
        }
        if (message.method === 'initialize') {
          socket.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              result: {
                protocolVersion: '2026-07-28',
                capabilities: { tools: {} },
                serverInfo: { name: 'fake-ginko', version: '0.0.0-test' },
              },
            })}\n`,
          )
        }
      })
    })
    await new Promise<void>((resolve, reject) => {
      server?.once('error', reject)
      server?.listen(socketPath, () => resolve())
    })

    child = spawn(process.execPath, [bridgePath], {
      env: {
        ...process.env,
        GINKO_MCP_SOCKET: socketPath,
        GINKO_PAIRING_TOKEN: token,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const stdoutFrames: string[] = []
    const stderrLines: string[] = []
    readLines(child.stdout, (line) => stdoutFrames.push(line))
    readLines(child.stderr, (line) => stderrLines.push(line))

    // 真实 harness 行为：spawn 后不等握手，立刻写首帧
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2026-07-28',
          capabilities: {},
          clientInfo: { name: 'regression' },
        },
      })}\n`,
    )

    await waitFor(
      () => stdoutFrames.length > 0,
      5_000,
      () => `；stderr：${stderrLines.join(' | ')}`,
    )
    const response = JSON.parse(stdoutFrames[0] ?? '{}') as {
      id?: number
      result?: { protocolVersion?: string }
    }
    expect(response.id).toBe(1)
    expect(response.result?.protocolVersion).toBe('2026-07-28')

    // 服务端收到的 initialize 必须恰好一帧，且位于 hello 之后（按序补发）
    const methods = serverFrames.map((line) => {
      const message = JSON.parse(line) as { type?: string; method?: string }
      return message.type ?? message.method
    })
    expect(methods).toEqual(['hello', 'initialize'])
  })
})
