/**
 * 应用内 E2E 自测驱动器共享类型与上下文契约。
 */
import type { WebContents } from 'electron'
import type {
  AuditLog,
  CapabilityRegistry,
  ConfirmationService,
  ControlGate,
  GrantService,
  PairingService,
} from '@ginko/control-plane'
import type { BrowserStore, Clock, SessionRegistry } from '@ginko/browser-core'
import type { ChromeImporter } from '../chrome-import'
import type { TestHarnessService, WindowManagerService } from '../../../main/bedrock/types'

export type SelfTestCase = { name: string; ok: boolean; detail?: string }

export type SelfTestReport = {
  phase: number
  pass: boolean
  cases: SelfTestCase[]
  /** 供 phase 2 校验墓碑物理清理。 */
  deletedSessionId?: string
  deletedStoragePath?: string
  /** 壳层截图路径（人工检查视觉）。 */
  screenshotPath?: string
  /** phase 1 结束时的窗口几何（phase 2 校验启动恢复）。 */
  windowGeometry?: { x: number; y: number; width: number; height: number }
  /** phase 1 退出前激活标签的 URL（诊断用）。 */
  activeTabUrl?: string
  /** phase 1 退出前激活标签在标签条中的位置（phase 2 校验恢复的是它，而非末尾）。 */
  activeTabIndex?: number
  /** 压测结果（仅 --stress 模式）。 */
  stress?: { name: string; iterations: number; p50Ms: number; p95Ms: number; maxMs: number }
  /** OSR / 内存基准（仅 --bench 模式）。 */
  bench?: { backgroundTabs: number; rssMb: number; rssDeltaMb: number; mirrorFps: number }
}

export type SelfTestDeps = {
  harness: TestHarnessService
  registry: CapabilityRegistry
  controlGate: ControlGate
  store: BrowserStore
  sessions: SessionRegistry
  chromeImporter: ChromeImporter
  auditLog: AuditLog
  /** 控制面服务（MCP 环路的配对 / Grant / 确认卡）。 */
  control: {
    socketPath: string
    pairing: PairingService
    grants: GrantService
    confirmations: ConfirmationService
  }
  clock: Clock
  /** phase 2 读取 phase 1 的报告（墓碑 id / storagePath）。 */
  phase1ReportPath?: string
  /** 报告与截图的输出目录。 */
  outputDir: string
}

export type McpTestClient = {
  request: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>
  close: () => void
}

export type McpToolCallParsed = {
  isError: boolean
  payload: { ok: boolean; data?: unknown; error?: { code: string } }
}

export type SelfTestMutableState = {
  latestDeleted: { sessionId: string; storagePath: string } | null
  latestScreenshotPath: string | null
  latestGeometry: { x: number; y: number; width: number; height: number } | null
  latestBench: { backgroundTabs: number; rssMb: number; rssDeltaMb: number; mirrorFps: number } | null
  latestStress: { name: string; iterations: number; p50Ms: number; p95Ms: number; maxMs: number } | null
  latestActiveTabUrl: string | null
  latestActiveTabIndex: number | null
}

export type SelfTestContext = {
  readonly deps: SelfTestDeps
  readonly cases: SelfTestCase[]
  readonly state: SelfTestMutableState
  readonly record: (name: string, fn: () => Promise<void>, note?: () => string | undefined) => Promise<void>
  readonly focusWindowForReclaim: (windowId: string) => Promise<void>
  readonly invoke: (channel: string, payload: unknown) => ReturnType<ControlGate['execute']>
  readonly invokeOk: <T>(channel: string, payload: unknown) => Promise<T>
  readonly exec: (script: string) => Promise<unknown>
  readonly shellInvoke: <T>(channel: string, payload: unknown) => Promise<T>
  readonly execOverlay: (script: string) => Promise<unknown>
  readonly execNotice: (script: string) => Promise<unknown>
  readonly pluginWebContentsFor: (packageId: string) => WebContents | null
  readonly execPlugin: (packageId: string, script: string) => Promise<unknown>
  readonly snapshot: () => ReturnType<WindowManagerService['snapshotFor']>
  readonly connectMcpClient: (token: string) => Promise<McpTestClient>
  readonly pageWebContents: () => WebContents | null
}

export type Phase1SelfTestContext = SelfTestContext & {
  readonly fixture: { readonly url: string }
}
