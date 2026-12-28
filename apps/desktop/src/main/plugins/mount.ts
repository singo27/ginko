/**
 * 内置插件总装配清单与宿主容器挂载器（`docs/design/architecture.md` §1）。
 *
 * 纪律：
 * - 16 个常驻内置插件显式区分 Tier A（`required: true`，8 个）与 Tier B（`required: false`，8 个）；
 * - 以单一宿主容器子 fiber（`mountHostPlugins`）统一挂载，停机与启动中止调用 `await hostFiber.dispose()`；
 * - 挂载后执行 `drainFibersQuiescence` 循环排空跨微任务链式 `inject` 的全部 `inertia`，再做两档结算审计。
 */
import { FiberState, type Context, type Fiber, type Plugin } from '../bedrock/api'
import type { CommandName } from '@ginko/desktop-contracts'
import { bookmarksPlugin, BOOKMARKS_CAPABILITIES } from './bookmarks'
import { chromeImportPlugin, CHROME_IMPORT_CAPABILITIES } from './chrome-import'
import { controlMcpPlugin, CONTROL_MCP_CAPABILITIES } from './control-mcp'
import { diagnosticsPlugin, DIAGNOSTICS_CAPABILITIES } from './diagnostics'
import { downloadsPlugin, DOWNLOADS_CAPABILITIES } from './downloads'
import { historyPlugin, HISTORY_CAPABILITIES } from './history'
import { packagesPlugin, PACKAGES_CAPABILITIES } from './packages'
import { permissionsPlugin, PERMISSIONS_CAPABILITIES } from './permissions'
import { preferencesPlugin, PREFERENCES_CAPABILITIES } from './preferences'
import { sessionsPlugin, SESSIONS_CAPABILITIES } from './sessions'
import { startPagePlugin, START_PAGE_CAPABILITIES } from './start-page'
import { tabLendingPlugin, TAB_LENDING_CAPABILITIES } from './tab-lending'
import { tabsNavigationPlugin, TABS_NAVIGATION_CAPABILITIES } from './tabs-navigation'
import { windowUiPlugin, WINDOW_UI_CAPABILITIES } from './window-ui'
import { writeGatePlugin, WRITE_GATE_CAPABILITIES } from './write-gate'
import { proxyPoolPlugin, PROXY_POOL_CAPABILITIES } from './proxy-pool'

export type BuiltinPluginEntry = {
  id: string
  plugin: Plugin
  required: boolean
  ownedCapabilities: readonly CommandName[]
}

export const BUILTIN_PLUGINS: readonly BuiltinPluginEntry[] = [
  // ── Tier A：required: true 核心与安全底线插件（8 个）────────────────────
  { id: 'window-ui', plugin: windowUiPlugin, required: true, ownedCapabilities: WINDOW_UI_CAPABILITIES },
  { id: 'sessions', plugin: sessionsPlugin, required: true, ownedCapabilities: SESSIONS_CAPABILITIES },
  {
    id: 'tabs-navigation',
    plugin: tabsNavigationPlugin,
    required: true,
    ownedCapabilities: TABS_NAVIGATION_CAPABILITIES,
  },
  { id: 'tab-lending', plugin: tabLendingPlugin, required: true, ownedCapabilities: TAB_LENDING_CAPABILITIES },
  { id: 'write-gate', plugin: writeGatePlugin, required: true, ownedCapabilities: WRITE_GATE_CAPABILITIES },
  { id: 'permissions', plugin: permissionsPlugin, required: true, ownedCapabilities: PERMISSIONS_CAPABILITIES },
  { id: 'control-mcp', plugin: controlMcpPlugin, required: true, ownedCapabilities: CONTROL_MCP_CAPABILITIES },
  { id: 'proxy-pool', plugin: proxyPoolPlugin, required: true, ownedCapabilities: PROXY_POOL_CAPABILITIES },

  // ── Tier B：required: false 外围可插拔特性插件（8 个）──────────────────
  { id: 'preferences', plugin: preferencesPlugin, required: false, ownedCapabilities: PREFERENCES_CAPABILITIES },
  { id: 'start-page', plugin: startPagePlugin, required: false, ownedCapabilities: START_PAGE_CAPABILITIES },
  { id: 'bookmarks', plugin: bookmarksPlugin, required: false, ownedCapabilities: BOOKMARKS_CAPABILITIES },
  { id: 'history', plugin: historyPlugin, required: false, ownedCapabilities: HISTORY_CAPABILITIES },
  { id: 'downloads', plugin: downloadsPlugin, required: false, ownedCapabilities: DOWNLOADS_CAPABILITIES },
  { id: 'chrome-import', plugin: chromeImportPlugin, required: false, ownedCapabilities: CHROME_IMPORT_CAPABILITIES },
  { id: 'packages', plugin: packagesPlugin, required: false, ownedCapabilities: PACKAGES_CAPABILITIES },
  { id: 'diagnostics', plugin: diagnosticsPlugin, required: false, ownedCapabilities: DIAGNOSTICS_CAPABILITIES },
]

declare const __GINKO_SELF_TEST_BUILD__: boolean | undefined
const SELF_TEST_COMPILED_IN = typeof __GINKO_SELF_TEST_BUILD__ !== 'undefined' ? __GINKO_SELF_TEST_BUILD__ : true

export type MountedPluginRecord = {
  entry: BuiltinPluginEntry
  fiber: Fiber
}

export type HostPluginsHandle = {
  hostFiber: Fiber
  mounted: readonly MountedPluginRecord[]
  failedRequired: readonly { id: string; reason: string }[]
  degradedOptional: readonly { id: string; reason: string }[]
}

/** 循环等待全部 fiber 的 `inertia` 排空，避免跨微任务链式 `inject` 误判。 */
export async function drainFibersQuiescence(fibers: readonly Fiber[]): Promise<void> {
  while (fibers.some((fiber) => fiber.inertia !== undefined)) {
    await Promise.allSettled(fibers.map((fiber) => fiber.await()))
  }
}

export type MountHostPluginsOptions = {
  entries?: readonly BuiltinPluginEntry[]
  enableSelfTest?: boolean
}

/**
 * 在单一宿主容器子 fiber 下挂载全部插件，静默排空后返回两档结算审计结果。
 */
export async function mountHostPlugins(
  rootCtx: Context,
  options: MountHostPluginsOptions = {},
): Promise<HostPluginsHandle> {
  const entries: BuiltinPluginEntry[] = [...(options.entries ?? BUILTIN_PLUGINS)]
  if (SELF_TEST_COMPILED_IN && options.enableSelfTest === true) {
    const { selfTestPlugin, SELF_TEST_CAPABILITIES } = await import('./self-test')
    entries.push({
      id: 'self-test',
      plugin: selfTestPlugin,
      required: true,
      ownedCapabilities: SELF_TEST_CAPABILITIES,
    })
  }
  const mounted: MountedPluginRecord[] = []
  const hostFiber = await rootCtx.plugin({
    name: 'host-plugins',
    apply(hostCtx) {
      for (const entry of entries) {
        const fiber = hostCtx.plugin(entry.plugin)
        mounted.push({ entry, fiber })
      }
    },
  })

  await drainFibersQuiescence([hostFiber, ...mounted.map((item) => item.fiber)])

  const failedRequired: { id: string; reason: string }[] = []
  const degradedOptional: { id: string; reason: string }[] = []

  for (const { entry, fiber } of mounted) {
    if (fiber.state !== FiberState.ACTIVE) {
      let detail = `fiber state=${fiber.state}`
      try {
        await fiber.await()
      } catch (error) {
        detail = error instanceof Error ? error.message : String(error)
      }
      if (entry.required) failedRequired.push({ id: entry.id, reason: detail })
      else degradedOptional.push({ id: entry.id, reason: detail })
      continue
    }
    const unboundOwned = entry.ownedCapabilities.filter((capId) => !rootCtx.core.registry.isBound(capId))
    if (unboundOwned.length > 0) {
      const reason = `未绑定声明能力：${unboundOwned.join(', ')}`
      if (entry.required) failedRequired.push({ id: entry.id, reason })
      else degradedOptional.push({ id: entry.id, reason })
    }
  }

  return { hostFiber, mounted, failedRequired, degradedOptional }
}
