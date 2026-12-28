/**
 * 应用内 E2E 自测通用工具、金丝雀扫描、MCP 握手客户端与上下文工厂。
 */
import { BaseWindow, webContents as electronWebContents, type WebContents } from 'electron'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, type Dirent } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import { join } from 'node:path'
import { ACTIVATION_GRACE_MS } from '@ginko/desktop-contracts'
import type { WindowManagerService } from '../../../main/bedrock/types'
import type {
  McpTestClient,
  McpToolCallParsed,
  SelfTestCase,
  SelfTestContext,
  SelfTestDeps,
  SelfTestMutableState,
  SelfTestReport,
} from './types'

/**
 * 应用内 MCP 客户端模拟真实 harness 的 legacy 握手：先探测 modern `server/discover`（M1 未实现），
 * 再回退 `initialize` 并请求官方 SDK 的最新 legacy 代次 `2025-11-25`（服务端回显该代次）。
 */
export const E2E_PROTOCOL_VERSION = '2025-11-25'

/** 无头模式：跳过依赖真实 display surface 的断言（截图 / CDP 受信输入 / 缩放后布局观察）。 */
export const HEADLESS = process.env.GINKO_HEADLESS === '1'

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 轮询直到条件满足或超时；返回是否满足。 */
export async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await condition()) return true
    await sleep(80)
  }
  return false
}

export function parseMcpTool(response: Record<string, unknown>): McpToolCallParsed {
  const result = response['result'] as { content: Array<{ text: string }>; isError?: boolean }
  const payload = JSON.parse(result.content[0]?.text ?? '{}') as {
    ok: boolean
    data?: unknown
    error?: { code: string }
  }
  return { isError: result.isError === true, payload }
}

/**
 * 递归扫描目录中出现的金丝雀字节数（跳过登录态分区 `Partitions/`，见 security.md S1 边界）。
 * 用于「密码 / OTP 类敏感输入零落盘」验收（M1c 金丝雀）。
 */
export function countCanaryInDirectory(
  dir: string,
  canary: string,
  options: { skipPartitions?: boolean } = {},
): { occurrences: number; scannedFiles: number; matches: string[] } {
  const canaryBytes = Buffer.from(canary, 'utf8')
  let occurrences = 0
  let scannedFiles = 0
  const matches: string[] = []
  const walk = (current: string): void => {
    let entries: Dirent[]
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') continue
        if (options.skipPartitions === true && entry.name === 'Partitions') continue
        walk(full)
        continue
      }
      if (!entry.isFile()) continue
      try {
        const buffer = readFileSync(full)
        scannedFiles += 1
        let index = buffer.indexOf(canaryBytes)
        if (index >= 0) matches.push(full)
        while (index >= 0) {
          occurrences += 1
          index = buffer.indexOf(canaryBytes, index + canaryBytes.length)
        }
      } catch {
        // 读取失败（权限 / 临时文件）忽略
      }
    }
  }
  walk(dir)
  return { occurrences, scannedFiles, matches }
}

/** 进程树 RSS（KB -> MB；自测 / 基准断言用）。 */
export function processTreeRssMb(rootPid: number): number {
  try {
    const output = execFileSync('ps', ['-ax', '-o', 'pid,ppid,rss'], { encoding: 'utf8' })
    const rows = output
      .split('\n')
      .slice(1)
      .map((line) => line.trim().split(/\s+/))
      .filter((parts) => parts.length >= 3)
      .map((parts) => ({ pid: Number(parts[0]), ppid: Number(parts[1]), rssKb: Number(parts[2]) }))
    const children = new Map<number, Array<{ pid: number; rssKb: number }>>()
    for (const row of rows) {
      const list = children.get(row.ppid) ?? []
      list.push({ pid: row.pid, rssKb: row.rssKb })
      children.set(row.ppid, list)
    }
    let totalKb = 0
    const queue = [rootPid]
    while (queue.length > 0) {
      const pid = queue.pop()
      if (pid === undefined) continue
      for (const row of children.get(pid) ?? []) {
        totalKb += row.rssKb
        queue.push(row.pid)
      }
    }
    for (const row of rows) if (row.pid === rootPid) totalKb += row.rssKb
    return Number((totalKb / 1024).toFixed(1))
  } catch {
    return 0
  }
}

export function shellWebContents(windowId: string, wm: WindowManagerService): WebContents | null {
  return wm.shellWebContentsFor(windowId)
}

export function overlayWebContents(windowId: string, wm: WindowManagerService): WebContents | null {
  return wm.overlayWebContentsFor(windowId)
}

export function readPhase1Report(path: string | undefined): SelfTestReport | null {
  if (path === undefined || path === '') return null
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as SelfTestReport
  } catch {
    return null
  }
}

export function createSelfTestContext(deps: SelfTestDeps): SelfTestContext {
  const cases: SelfTestCase[] = []
  const state: SelfTestMutableState = {
    latestDeleted: null,
    latestScreenshotPath: null,
    latestGeometry: null,
    latestBench: null,
    latestStress: null,
    latestActiveTabUrl: null,
    latestActiveTabIndex: null,
  }

  const record = async (name: string, fn: () => Promise<void>, note?: () => string | undefined): Promise<void> => {
    try {
      await fn()
      const detail = note?.()
      cases.push(detail === undefined ? { name, ok: true } : { name, ok: true, detail })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      cases.push({ name, ok: false, detail })
      console.error(`[self-test] fail ${name} ${detail}`)
    }
  }

  /** 模拟「窗口已聚焦且过了激活宽限」：单击应立即收回而不是只提示。 */
  const focusWindowForReclaim = async (windowId: string): Promise<void> => {
    deps.harness.windowManager.setWindowFocusStateForTest(windowId, true)
    await sleep(ACTIVATION_GRACE_MS + 50)
  }

  const invoke = async (channel: string, payload: unknown) => {
    const windowId = deps.harness.windowManager.focusedWindowId()
    assert(windowId !== null, '没有活动窗口')
    return deps.controlGate.execute({
      caller: { kind: 'human', windowId, viewKind: 'chrome' },
      capabilityId: channel,
      rawInput: payload,
    })
  }

  const invokeOk = async <T>(channel: string, payload: unknown): Promise<T> => {
    const result = await invoke(channel, payload)
    assert(result.ok, `${channel} 调用失败：${JSON.stringify(result)}`)
    return (result as { ok: true; data: T }).data
  }

  const exec = async (script: string): Promise<unknown> => {
    const windowId = deps.harness.windowManager.focusedWindowId()
    assert(windowId !== null, '没有活动窗口')
    const webContents = shellWebContents(windowId, deps.harness.windowManager)
    assert(webContents !== null, '找不到壳层 webContents')
    return webContents.executeJavaScript(script, true)
  }

  /** 从壳层 renderer 走真实 preload → IPC → 能力闸门（审计两阶段与决定解析都走这条路径）。 */
  const shellInvoke = async <T>(channel: string, payload: unknown): Promise<T> => {
    const windowId = deps.harness.windowManager.focusedWindowId()
    assert(windowId !== null, '没有活动窗口')
    const webContents = shellWebContents(windowId, deps.harness.windowManager)
    assert(webContents !== null, '找不到壳层 webContents')
    const result = (await webContents.executeJavaScript(
      `window.ginko.invoke(${JSON.stringify(channel)}, ${JSON.stringify(payload)})`,
      true,
    )) as { ok: boolean; data?: T; error?: { code: string; message: string } }
    assert(result?.ok === true, `${channel} 调用失败：${JSON.stringify(result)}`)
    return result.data as T
  }

  const execOverlay = async (script: string): Promise<unknown> => {
    const windowId = deps.harness.windowManager.focusedWindowId()
    assert(windowId !== null, '没有活动窗口')
    const webContents = overlayWebContents(windowId, deps.harness.windowManager)
    assert(webContents !== null, '找不到 Layer 4 浮层 webContents')
    return webContents.executeJavaScript(script, true)
  }

  const execNotice = async (script: string): Promise<unknown> => {
    const windowId = deps.harness.windowManager.focusedWindowId()
    assert(windowId !== null, '没有活动窗口')
    const ready = await waitFor(() => deps.harness.windowManager.noticeWebContentsFor(windowId) !== null)
    assert(ready, '通知平面 webContents 未实例化')
    const webContents = deps.harness.windowManager.noticeWebContentsFor(windowId)
    assert(webContents !== null, '找不到通知平面 webContents')
    return webContents.executeJavaScript(script, true)
  }

  const pluginWebContentsFor = (packageId: string): WebContents | null => {
    const windowId = deps.harness.windowManager.focusedWindowId()
    if (windowId === null) return null
    for (const [wcId, binding] of deps.harness.windowManager.pluginViewBindings.entries()) {
      if (binding.windowId === windowId && binding.packageId === packageId) {
        const contents = electronWebContents.fromId(wcId)
        if (contents !== undefined && !contents.isDestroyed()) return contents
      }
    }
    return null
  }

  const execPlugin = async (packageId: string, script: string): Promise<unknown> => {
    const contents = pluginWebContentsFor(packageId)
    assert(contents !== null, `找不到插件 ${packageId} 的 PluginWebContentsView webContents`)
    return contents.executeJavaScript(script, true)
  }

  const snapshot = () => {
    const windowId = deps.harness.windowManager.focusedWindowId()
    assert(windowId !== null, '没有活动窗口')
    return deps.harness.windowManager.snapshotFor(windowId)
  }

  /** 连接本机 MCP Socket 并完成配对握手；返回最小 JSON-RPC 客户端。 */
  const connectMcpClient = async (token: string): Promise<McpTestClient> => {
    const socket: Socket = await new Promise((resolve, reject) => {
      const candidate = createConnection(deps.control.socketPath)
      candidate.once('connect', () => resolve(candidate))
      candidate.once('error', reject)
    })
    socket.setEncoding('utf8')
    let helloResolve: ((value: { ok: boolean; error?: string }) => void) | null = null
    let buffer = ''
    const pending = new Map<number, { resolve: (value: Record<string, unknown>) => void }>()
    let nextId = 0
    socket.on('data', (chunk: string) => {
      buffer += chunk
      for (;;) {
        const newlineIndex = buffer.indexOf('\n')
        if (newlineIndex < 0) break
        const line = buffer.slice(0, newlineIndex)
        buffer = buffer.slice(newlineIndex + 1)
        if (line.trim() === '') continue
        const message = JSON.parse(line) as Record<string, unknown>
        if (message['type'] === 'hello') {
          helloResolve?.(message as { ok: boolean; error?: string })
          helloResolve = null
          continue
        }
        const id = message['id']
        if (typeof id === 'number') {
          const waiter = pending.get(id)
          if (waiter !== undefined) {
            pending.delete(id)
            waiter.resolve(message)
          }
        }
      }
    })
    const request = (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        const id = (nextId += 1)
        pending.set(id, { resolve })
        socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
        setTimeout(() => {
          if (pending.delete(id)) reject(new Error(`MCP 请求超时：${method}`))
        }, 10_000)
      })
    const helloPromise = new Promise<{ ok: boolean; error?: string }>((resolve) => {
      helloResolve = resolve
    })
    socket.write(`${JSON.stringify({ type: 'hello', token })}\n`)
    const hello = await helloPromise
    assert(hello.ok, `MCP 配对握手失败：${String(hello.error)}`)
    return { request, close: () => socket.destroy() }
  }

  /** 取第一个窗口里「页面」的原生 WebContents（用于真实页面语义断言，如 UA）。 */
  const pageWebContents = (): WebContents | null => {
    const window = BaseWindow.getAllWindows()[0]
    if (window === undefined) return null
    const windowId = deps.harness.windowManager.focusedWindowId()
    const shellId = windowId !== null ? (deps.harness.windowManager.shellWebContentsFor(windowId)?.id ?? null) : null
    for (const child of window.contentView.children ?? []) {
      const webContents = (child as { webContents?: WebContents }).webContents
      if (webContents !== undefined && webContents.id !== shellId) return webContents
    }
    return null
  }

  return {
    deps,
    cases,
    state,
    record,
    focusWindowForReclaim,
    invoke,
    invokeOk,
    exec,
    shellInvoke,
    execOverlay,
    execNotice,
    pluginWebContentsFor,
    execPlugin,
    snapshot,
    connectMcpClient,
    pageWebContents,
  }
}
