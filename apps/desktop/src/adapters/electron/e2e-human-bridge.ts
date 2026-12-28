/**
 * 仅非打包测试态启用的本机回环 E2E 人机能力桥（生产构建经 `__GINKO_SELF_TEST_BUILD__=false` 彻底剔除）：
 *
 * 定位：让进程外黑盒 E2E 在零代码侵入、零直写 `browser.db` 的前提下，经与真实壳层 IPC 完全等价的
 * `invokeHumanCapability`（真实 `ControlGate` + 真实 Electron `safeStorage` + 真实 `PackageStoreService`）
 * 触发人类操作（如刷新商店、添加私有源、安装/启停插件、批准确认卡）并读取当前窗口投影快照。
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { dirname } from 'node:path'

const MAX_BODY_BYTES = 256 * 1024

export type E2eHumanBridgeOptions = {
  readonly descriptorFilePath: string
  readonly invokeHuman: (capabilityId: string, payload: unknown) => Promise<unknown>
  readonly getSnapshot: () => unknown
  readonly getMcpHttpUrl: () => string
}

export type E2eHumanBridgeHandle = {
  readonly port: number
  readonly secret: string
  close(): Promise<void>
}

function safeEqual(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let bytes = 0
    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > MAX_BODY_BYTES) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (raw === '') {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(raw) as unknown)
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject)
  })
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const buf = Buffer.from(JSON.stringify(body), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(buf.length),
    'cache-control': 'no-store',
  })
  res.end(buf)
}

export async function startE2eHumanBridge(options: E2eHumanBridgeOptions): Promise<E2eHumanBridgeHandle> {
  const secret = randomBytes(24).toString('hex')
  const server = createServer((req, res) => {
    void (async () => {
      if (req.headers.origin !== undefined) {
        writeJson(res, 403, { ok: false, error: 'origin_forbidden' })
        return
      }
      const provided = typeof req.headers['x-ginko-e2e-secret'] === 'string' ? req.headers['x-ginko-e2e-secret'] : ''
      if (provided === '' || !safeEqual(provided, secret)) {
        writeJson(res, 401, { ok: false, error: 'unauthorized' })
        return
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/snapshot') {
        writeJson(res, 200, {
          ok: true,
          mcpHttpUrl: options.getMcpHttpUrl(),
          snapshot: options.getSnapshot(),
        })
        return
      }
      if (req.method === 'POST' && url.pathname === '/invoke') {
        let body: unknown
        try {
          body = await readJsonBody(req)
        } catch (error) {
          writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : 'invalid_json' })
          return
        }
        const rec =
          typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {}
        const capabilityId = typeof rec['capabilityId'] === 'string' ? rec['capabilityId'].trim() : ''
        if (capabilityId === '') {
          writeJson(res, 400, { ok: false, error: 'missing_capability_id' })
          return
        }
        try {
          const result = await options.invokeHuman(capabilityId, rec['payload'])
          writeJson(res, 200, result)
        } catch (error) {
          writeJson(res, 500, {
            ok: false,
            error: {
              code: 'INTERNAL_ERROR',
              message: error instanceof Error ? error.message : String(error),
            },
          })
        }
        return
      }
      writeJson(res, 404, { ok: false, error: 'not_found' })
    })()
  })

  const port = await new Promise<number>((resolvePort, rejectPort) => {
    server.once('error', rejectPort)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (addr === null || typeof addr === 'string') {
        rejectPort(new Error('无法绑定回环 E2E 人机能力桥'))
        return
      }
      resolvePort(addr.port)
    })
  })

  mkdirSync(dirname(options.descriptorFilePath), { recursive: true })
  writeFileSync(
    options.descriptorFilePath,
    `${JSON.stringify({ url: `http://127.0.0.1:${port}`, port, secret, mcpHttpUrl: options.getMcpHttpUrl() }, null, 2)}\n`,
    { mode: 0o600 },
  )

  return {
    port,
    secret,
    close: async () => {
      try {
        rmSync(options.descriptorFilePath, { force: true })
      } catch {
        // 忽略清理异常
      }
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose())
      })
    },
  }
}
