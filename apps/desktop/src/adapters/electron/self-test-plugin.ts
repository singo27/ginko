/**
 * 纯净浏览器底座插件运行时通用真机自测（零外部领域插件或私有数据内核耦合）。
 *
 * 使用底座自带的零依赖示例插件 `examples/hello-plugin/hello@1.0.0` 验证：
 * 1. `plugin.hello.companion-and-tools`：启动包自动派生伴生进程，向控制面注册动态 `<pkg>_*` 工具并对 MCP `tools/list` 可见；
 * 2. `plugin.hello.entity-bind-locks-evaluate`：伴生上报 `entityBindings` 后，底座按 I21 立即关闭并永久锁死会话 `page_evaluate`；
 * 3. `plugin.hello.sigkill-isolation-and-recovery`：对伴生进程发真实 `SIGKILL`，验证 A3/I1 浏览器开签/借出/收回 100% 零中断，
 *    且 `CompanionHost` 指数退避重启恢复动态工具，`pkg_stop` 后彻底卸载动态工具且零子进程残留。
 */
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { CompanionRuntimeState } from '@ginko/desktop-contracts'
import type { AuditLog, GrantService, PairingService } from '@ginko/control-plane'

type InvokeFn = (
  channel: string,
  payload: unknown,
) => Promise<{ ok: boolean; data?: unknown; error?: { code?: string; message?: string; details?: unknown } }>

type McpClient = {
  request: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>
  close: () => void
}

type MinimalSnapshot = {
  window: {
    activeSessionId: string | null
    activeTabId: string | null
    tabs: ReadonlyArray<{ tabId: string; url?: string; lendStatus?: string }>
  }
}

export type PluginSelfTestDeps = {
  readonly record: (name: string, fn: () => Promise<void>) => Promise<void>
  readonly invoke: InvokeFn
  readonly invokeOk: <T>(channel: string, payload: unknown) => Promise<T>
  readonly waitFor: (condition: () => boolean | Promise<boolean>, timeoutMs?: number) => Promise<boolean>
  readonly snapshot: () => MinimalSnapshot
  readonly auditLog: Pick<AuditLog, 'readAll'>
  readonly control: { readonly pairing: PairingService; readonly grants: GrantService }
  readonly connectMcpClient: (token: string) => Promise<McpClient>
  readonly reclaimTab: (tabId: string) => Promise<void>
  readonly deleteSession: (sessionId: string) => Promise<void>
  readonly fixtureUrl: string
  readonly userDataDir: string
  readonly appPath: string
}

const E2E_PROTOCOL_VERSION = '2025-11-25'
const EXPECTED_HELLO_TOOLS: readonly string[] = ['hello_ping', 'hello_bindEntity']

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function parseMcpToolCall(response: Record<string, unknown>): {
  isError: boolean
  payload: { ok: boolean; data?: unknown; error?: { code?: string; message?: string } }
} {
  const result = response['result'] as { content?: Array<{ text?: string }>; isError?: boolean } | undefined
  const text = result?.content?.[0]?.text ?? '{}'
  return {
    isError: result?.isError === true,
    payload: JSON.parse(text) as { ok: boolean; data?: unknown; error?: { code?: string; message?: string } },
  }
}

function findCompanionChildPid(): number | null {
  if (process.platform === 'win32') return null
  try {
    const out = execFileSync('ps', ['-ax', '-o', 'pid=,ppid=,args='], { encoding: 'utf8' })
    for (const rawLine of out.split('\n')) {
      const line = rawLine.trim()
      if (line === '') continue
      const match = /^(\d+)\s+(\d+)\s+(.*)$/.exec(line)
      if (!match) continue
      const pid = Number(match[1])
      const ppid = Number(match[2])
      const args = match[3] ?? ''
      if (ppid === process.pid && args.includes('companion') && args.includes('index.cjs')) {
        return pid
      }
    }
  } catch {
    return null
  }
  return null
}

export async function runPluginSelfTestCases(deps: PluginSelfTestDeps): Promise<void> {
  const { record, invoke, invokeOk, waitFor, snapshot } = deps
  const sampleHelloDir = resolve(deps.appPath, '../../examples/hello-plugin/hello@1.0.0')
  let boundSessionId = ''
  const entityRef = 'hello.workspace:demo_1'

  try {
    await record('plugin.hello.companion-and-tools', async () => {
      assert(existsSync(sampleHelloDir), `缺少示例平台包目录：${sampleHelloDir}`)
      const installedDir = join(deps.userDataDir, 'packages', 'hello@1.0.0')
      if (!existsSync(join(installedDir, 'package.yaml'))) {
        mkdirSync(dirname(installedDir), { recursive: true })
        cpSync(sampleHelloDir, installedDir, { recursive: true })
      }
      await invokeOk('pkg_start', { packageId: 'hello' })

      let companion: CompanionRuntimeState | undefined
      const online = await waitFor(async () => {
        const status = await invokeOk<{ companions: CompanionRuntimeState[] }>('rpa_companion_status', {})
        companion = status.companions.find(
          (item) => item.companionId === 'hello-companion' && item.packageId === 'hello',
        )
        return (
          companion !== undefined &&
          companion.online === true &&
          companion.processState === 'running' &&
          (companion.registeredTools?.length ?? 0) === EXPECTED_HELLO_TOOLS.length
        )
      }, 15_000)
      assert(
        online && companion !== undefined,
        `伴生进程 hello-companion 未在超时内上线并注册工具：${JSON.stringify(companion)}`,
      )

      const pairing = deps.control.pairing.create({ displayName: 'Hello Tools Harness', harnessKind: 'generic' })
      const mcp = await deps.connectMcpClient(pairing.token)
      try {
        await mcp.request('initialize', {
          protocolVersion: E2E_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'hello-tools-e2e' },
        })
        const listed = await mcp.request('tools/list', {})
        const toolNames = ((listed['result'] as { tools?: Array<{ name: string }> })?.tools ?? []).map((t) => t.name)
        for (const toolId of EXPECTED_HELLO_TOOLS) {
          assert(toolNames.includes(toolId), `MCP tools/list 缺少动态工具：${toolId}`)
        }
        assert(
          !toolNames.includes('rpa_companion_reportState'),
          '外部 Agent 的 MCP tools/list 不应暴露伴生专用工具 rpa_companion_reportState',
        )

        let overviewData:
          | {
              enabledPackages?: Array<{ id: string }>
              skills?: Array<{ id: string }>
            }
          | undefined
        const skillsSynced = await waitFor(async () => {
          const overview = parseMcpToolCall(
            await mcp.request('tools/call', {
              name: 'ginko_overview',
              arguments: {},
            }),
          )
          if (overview.isError || !overview.payload.ok) return false
          overviewData = overview.payload.data as {
            enabledPackages?: Array<{ id: string }>
            skills?: Array<{ id: string }>
          }
          return (
            (overviewData.enabledPackages ?? []).some((pkg) => pkg.id === 'hello') &&
            (overviewData.skills ?? []).some((skill) => skill.id === 'hello/echo-check')
          )
        }, 5_000)
        assert(
          skillsSynced,
          `0 预授下 ginko_overview 未返回 hello 插件与 hello/echo-check 技能：${JSON.stringify(overviewData)}`,
        )

        const skillCall = parseMcpToolCall(
          await mcp.request('tools/call', {
            name: 'pkg_skill',
            arguments: { skillId: 'hello/echo-check' },
          }),
        )
        assert(
          !skillCall.isError && skillCall.payload.ok,
          `0 预授下 pkg_skill(hello/echo-check) 调用失败：${JSON.stringify(skillCall.payload)}`,
        )
        const skillBody = (skillCall.payload.data as { skill?: { body?: string } } | undefined)?.skill?.body ?? ''
        assert(skillBody.includes('hello_ping'), `pkg_skill(hello/echo-check) 正文缺少 hello_ping：${skillBody}`)
      } finally {
        mcp.close()
      }

      const ping = await invokeOk<{ pong?: boolean; echo?: string }>('hello_ping', { message: 'runtime-check' })
      assert(ping.pong === true && ping.echo === 'runtime-check', `hello_ping 返回异常：${JSON.stringify(ping)}`)
    })

    await record('plugin.hello.entity-bind-locks-evaluate', async () => {
      const createdSes = await invokeOk<{ sessionId: string }>('session_create', { name: '示例插件绑定会话' })
      boundSessionId = createdSes.sessionId
      await invokeOk('session_setAllowEvaluate', { sessionId: boundSessionId, allow: true })

      const bindRes = await invokeOk<{
        bindingSyncPending?: boolean
        bindings?: Array<{ entityRef: string; primarySessionId: string; sessionIds: string[] }>
      }>('hello_bindEntity', {
        sessionId: boundSessionId,
        bindingKey: entityRef,
      })
      assert(
        bindRes.bindingSyncPending === true && Array.isArray(bindRes.bindings) && bindRes.bindings.length > 0,
        `hello_bindEntity 应返回待人工/plugin_ui 同步的绑定列表：${JSON.stringify(bindRes)}`,
      )
      // v0.6.0 契约：rpa_companion_syncBindings 已收归 human-only（伴生不得自签），由人侧/本包工作台完成宿主同步并触发 I21 锁定
      await invokeOk('rpa_companion_syncBindings', {
        packageId: 'hello',
        bindings: bindRes.bindings,
      })

      const evaluateLocked = await waitFor(async () => {
        const reopen = await invoke('session_setAllowEvaluate', { sessionId: boundSessionId, allow: true })
        return !reopen.ok
      }, 10_000)
      assert(evaluateLocked, '同步实体绑定后未按 I21 永久锁死会话 session_setAllowEvaluate')

      const pairing = deps.control.pairing.create({ displayName: 'Hello I21 Harness', harnessKind: 'generic' })
      deps.control.grants.createFromTemplate({
        clientId: pairing.pairing.clientId,
        template: 'autobrowse',
        sessions: [boundSessionId],
        origins: 'all',
      })
      const mcp = await deps.connectMcpClient(pairing.token)
      let bgTabId: string | null = null
      try {
        await mcp.request('initialize', {
          protocolVersion: E2E_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'hello-i21-e2e' },
        })
        const opened = parseMcpToolCall(
          await mcp.request('tools/call', {
            name: 'tab_open',
            arguments: { sessionId: boundSessionId, url: `${deps.fixtureUrl}/second`, render: 'background' },
          }),
        )
        assert(!opened.isError && opened.payload.ok, `打开测试后台标签失败：${JSON.stringify(opened.payload)}`)
        bgTabId = (opened.payload.data as { tabId: string }).tabId
        const evalRes = parseMcpToolCall(
          await mcp.request('tools/call', {
            name: 'page_evaluate',
            arguments: { tabId: bgTabId, expression: '1 + 1' },
          }),
        )
        assert(evalRes.isError || !evalRes.payload.ok, '已绑定实体的会话必须按 I21 拒绝 page_evaluate')
        assert(
          evalRes.payload.error?.code === 'GRANT_DENIED',
          `期望 GRANT_DENIED，实际：${JSON.stringify(evalRes.payload)}`,
        )
      } finally {
        if (bgTabId !== null) {
          await mcp.request('tools/call', { name: 'tab_close', arguments: { tabId: bgTabId } }).catch(() => undefined)
        }
        mcp.close()
      }
    })

    await record('plugin.hello.sigkill-isolation-and-recovery', async () => {
      assert(boundSessionId !== '', '缺少已绑定实体会话')
      const oldPid = findCompanionChildPid()
      if (oldPid !== null) {
        process.kill(oldPid, 'SIGKILL')
      } else {
        await invokeOk('pkg_stop', { packageId: 'hello' })
      }

      const humanTab = await invokeOk<{ tabId: string }>('tab_open', { url: `${deps.fixtureUrl}/` })
      const loaded = await waitFor(() =>
        snapshot().window.tabs.some(
          (tab) => tab.tabId === humanTab.tabId && (tab.url ?? '').startsWith(deps.fixtureUrl),
        ),
      )
      assert(loaded, '伴生强杀期间浏览器 tab_open 导航受影响')

      const pairing = deps.control.pairing.create({ displayName: 'Isolation Lend Harness', harnessKind: 'generic' })
      deps.control.grants.createFromTemplate({
        clientId: pairing.pairing.clientId,
        template: 'readonly',
        sessions: [boundSessionId],
        origins: 'all',
      })
      const mcp = await deps.connectMcpClient(pairing.token)
      try {
        await mcp.request('initialize', {
          protocolVersion: E2E_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'sigkill-isolation-e2e' },
        })
        const lendReq = parseMcpToolCall(
          await mcp.request('tools/call', {
            name: 'tab_requestLend',
            arguments: { tabId: humanTab.tabId, reason: '验证伴生 SIGKILL 期间标签借出零中断' },
          }),
        )
        assert(!lendReq.isError && lendReq.payload.ok, `伴生强杀期间 tab_requestLend 失败：${JSON.stringify(lendReq)}`)
        await invokeOk('tab_approveLend', { tabId: humanTab.tabId })
        assert(
          await waitFor(
            () => snapshot().window.tabs.find((tab) => tab.tabId === humanTab.tabId)?.lendStatus === 'active',
          ),
          '伴生强杀期间批准标签借出未生效',
        )
        await deps.reclaimTab(humanTab.tabId)
        assert(
          await waitFor(
            () => snapshot().window.tabs.find((tab) => tab.tabId === humanTab.tabId)?.lendStatus !== 'active',
          ),
          '伴生强杀期间人类收回标签未生效',
        )
      } finally {
        mcp.close()
        await invoke('tab_close', { tabId: humanTab.tabId }).catch(() => undefined)
      }

      if (oldPid === null) {
        await invokeOk('pkg_start', { packageId: 'hello' })
      }

      const recovered = await waitFor(async () => {
        const status = await invokeOk<{ companions: CompanionRuntimeState[] }>('rpa_companion_status', {})
        const comp = status.companions.find((item) => item.companionId === 'hello-companion')
        if (comp === undefined || !comp.online || (comp.registeredTools?.length ?? 0) !== EXPECTED_HELLO_TOOLS.length) {
          return false
        }
        if (oldPid !== null) {
          const newPid = findCompanionChildPid()
          if (newPid === null || newPid === oldPid) return false
        }
        const ping = await invoke('hello_ping', { message: 'after-sigkill' })
        return ping.ok
      }, 15_000)
      assert(recovered, '伴生进程 SIGKILL 后未在退避预算内自动重启并恢复 hello_ping')

      await invokeOk('pkg_stop', { packageId: 'hello' })
      assert(
        await waitFor(async () => {
          const status = await invokeOk<{ companions: CompanionRuntimeState[] }>('rpa_companion_status', {})
          const comp = status.companions.find((item) => item.companionId === 'hello-companion')
          return comp !== undefined && comp.processState === 'stopped' && (comp.registeredTools?.length ?? 0) === 0
        }),
        'pkg_stop 后伴生进程未进入 stopped 或动态工具列表未清空',
      )
      const afterStop = await invoke('hello_ping', {})
      assert(
        !afterStop.ok && afterStop.error?.code === 'NOT_FOUND',
        `pkg_stop 后动态工具 hello_ping 应卸载返回 NOT_FOUND，实际：${JSON.stringify(afterStop)}`,
      )
    })
  } finally {
    await invoke('pkg_stop', { packageId: 'hello' }).catch(() => undefined)
    if (boundSessionId !== '') {
      await deps.deleteSession(boundSessionId).catch(() => undefined)
    }
  }
}
