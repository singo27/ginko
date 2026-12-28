/**
 * 工具派生契约（M2 D1 / P5）：从组件图激活集与声明集派生当前可注册的工具。
 *
 * 权威出处：`docs/design/03-packages/packages.md` §5（工具只从 active 节点派生）、§10.4
 * （未激活工具物理不存在），`docs/decisions/05-packages-rpa-and-data.md`（工具不是节点）。
 *
 * 纯度（`docs/decisions/0033`）：本模块零 `node:` / `electron` / `vue` / 第三方运行时依赖，
 * 只含纯类型与纯函数；不读文件、不解析 YAML、不改写输入。
 *
 * 语义：
 * - `tools.yaml` 只声明 `uses`；工具只有在 `uses` 指向的 `endpoint` / `script` / `action` /
 *   `identity` 键由 active 节点提供时才进入 `active`，档位一律由 `deriveToolTier` 推导。
 * - 目标键只来自 `resolution.active` 的 `provides`；inactive 节点的 `provides` 只用于给出
 *   inactive 原因（优先于 `dependency-missing`）。同一键被多个节点提供时 active 优先。
 * - 传给 `deriveToolTier` 的查找表按 active 键过滤，未激活依赖在物理上不可见，不会被误判为可用。
 * - `deriveToolTier` 的 `DeclError`（写端点当工具、目标已激活但声明缺失等）只记入 `issues`，
 *   不抛出整包错误；非 `DeclError` 的异常照常向上抛。
 */

import type { CapabilityTier } from './capability-spec'
import type { ActivationReason, GraphResolution, PackageComponent, PlatformPackageManifest } from './platform-package'
import type { EndpointDecl, ToolDecl, ToolTierLookup } from './platform-declarations'
import { DeclError, TOOL_USES_PREFIXES, deriveToolTier, toolUsesProvideKey } from './platform-declarations'

/** 工具派生所需的声明集：端点带 effect，脚本 / 动作 / 身份只查存在性（与 `ToolTierLookup` 同形）。 */
export type ToolDeclarationSet = {
  tools: readonly ToolDecl[]
  endpoints: ReadonlyMap<string, EndpointDecl>
  scripts: ReadonlySet<string>
  actions: ReadonlySet<string>
  identities: ReadonlySet<string>
}

/** 一个可注册工具；`tier` 由 `uses` 强制推导，工具声明不能自定档位。 */
export type DerivedTool = {
  name: string
  uses: string
  tier: CapabilityTier
}

/** 一个未注册工具及其稳定原因；`reason` 来自 inactive 节点的 `gate.reason` 或依赖缺失。 */
export type InactiveTool = {
  name: string
  uses: string
  reason: ActivationReason
}

/** 工具派生结果；`active` / `inactive` / `issues` 均保持 `tools.yaml` 顺序。 */
export type ToolDerivation = {
  active: readonly DerivedTool[]
  inactive: readonly InactiveTool[]
  issues: readonly { name: string; message: string }[]
}

/** `uses` 的前缀必须落在工具档位允许的闭集内；与 `platform-declarations` 的解析形状一致。 */
const USES_PATTERN = /^([a-z][a-z0-9_-]*):(.+)$/
const TOOL_USES_PREFIX_SET: ReadonlySet<string> = new Set<string>(TOOL_USES_PREFIXES)

/**
 * 从 manifest / resolution / declarations 派生工具集（纯函数，不注册能力）。
 *
 * 算法：
 * 1. `resolution.active[].provides` → `activeKeys`；`resolution.inactive` 按 `componentId`
 *    回查 `manifest.components`，把其 `provides` 记为原因（active 键跳过、同一键首个 inactive
 *    原因优先），供 inactive 工具解释「为什么没有这个工具」。
 * 2. 按 `tools.yaml` 顺序逐条处理：未知 / 畸形 `uses` 记 issue；目标键不在 `activeKeys`
 *    的记 inactive（原因优先 `inactiveReasonByKey`，否则 `dependency-missing`）。
 * 3. 目标键 active 时才用**按 activeKeys 过滤后的**查找表调用 `deriveToolTier`；
 *    `DeclError` 记 issue 且不进入 `active`，其他异常向上抛。
 *
 * 只读输入：不修改 `manifest` / `resolution` / `declarations`，输出为新建数组。
 */
export function deriveActiveTools(
  manifest: PlatformPackageManifest,
  resolution: GraphResolution,
  declarations: ToolDeclarationSet,
): ToolDerivation {
  const activeKeys = new Set<string>()
  for (const component of resolution.active) {
    for (const key of component.provides) activeKeys.add(key)
  }

  // resolution.inactive 只给 componentId，provides 需要回查清单；清单里找不到的条目跳过。
  const componentById = new Map<string, PackageComponent>()
  for (const component of manifest.components) {
    if (!componentById.has(component.id)) componentById.set(component.id, component)
  }

  const inactiveReasonByKey = new Map<string, ActivationReason>()
  for (const entry of resolution.inactive) {
    const component = componentById.get(entry.componentId)
    if (component === undefined) continue
    for (const key of component.provides) {
      // 同一键被 active 节点提供时 active 优先；多个 inactive 节点提供同一键时首个原因稳定胜出。
      if (activeKeys.has(key) || inactiveReasonByKey.has(key)) continue
      inactiveReasonByKey.set(key, entry.reason)
    }
  }

  const lookup = filterLookupToActiveKeys(manifest.id, declarations, activeKeys)
  const active: DerivedTool[] = []
  const inactive: InactiveTool[] = []
  const issues: { name: string; message: string }[] = []
  const seenNames = new Set<string>()

  for (const tool of declarations.tools) {
    if (seenNames.has(tool.name)) {
      issues.push({ name: tool.name, message: `重复的工具名称：${tool.name}` })
      continue
    }
    seenNames.add(tool.name)

    const usesProblem = usesProblemOf(tool.uses)
    if (usesProblem !== undefined) {
      issues.push({ name: tool.name, message: usesProblem })
      continue
    }

    // 工具 uses 与 loader 交叉校验共用 `toolUsesProvideKey`：
    // 只接受规范写法；端点归一成 `endpoint:<pkg>.<endpointId>` 的 provides 键。
    const parsed = toolUsesProvideKey(manifest.id, tool.uses)
    if (parsed === undefined) {
      // usesProblemOf 已拦截；防御性兜底，保持 issues 可诊断。
      issues.push({ name: tool.name, message: `无法解析工具 uses：${tool.uses}` })
      continue
    }
    if (!activeKeys.has(parsed.provideKey)) {
      inactive.push({
        name: tool.name,
        uses: tool.uses,
        reason: inactiveReasonByKey.get(parsed.provideKey) ?? 'dependency-missing',
      })
      continue
    }

    try {
      active.push({
        name: tool.name,
        uses: tool.uses,
        tier: deriveToolTier(`${parsed.prefix}:${parsed.target}`, lookup),
      })
    } catch (error) {
      if (!(error instanceof DeclError)) throw error
      issues.push({ name: tool.name, message: error.message })
    }
  }

  return { active, inactive, issues }
}

/** 构造只含 active 节点所提供目标的查找表；未激活依赖不会出现在 `deriveToolTier` 的视野里。 */
function filterLookupToActiveKeys(
  packageId: string,
  declarations: ToolDeclarationSet,
  activeKeys: ReadonlySet<string>,
): ToolTierLookup {
  const endpoints = new Map<string, EndpointDecl>()
  for (const [id, endpoint] of declarations.endpoints) {
    if (activeKeys.has(`endpoint:${packageId}.${id}`)) endpoints.set(id, endpoint)
  }

  return {
    endpoints,
    scripts: filterKeys(declarations.scripts, 'script', activeKeys),
    actions: filterKeys(declarations.actions, 'action', activeKeys),
    identities: filterKeys(declarations.identities, 'identity', activeKeys),
  }
}

function filterKeys(
  declared: ReadonlySet<string>,
  prefix: 'script' | 'action' | 'identity',
  activeKeys: ReadonlySet<string>,
): Set<string> {
  const filtered = new Set<string>()
  for (const id of declared) {
    if (activeKeys.has(`${prefix}:${id}`)) filtered.add(id)
  }
  return filtered
}

/**
 * `uses` 结构 / 前缀问题（不查目标是否存在）。
 *
 * 目标的激活态由 `activeKeys` 判定；这里只拦 `deriveToolTier` 会在查找前就报 `UNKNOWN_USES`
 * 的情形（畸形 `uses`、未知前缀），否则这些声明会因目标键永远不 active 而被误记为
 * `dependency-missing`，丢掉声明错误这一层可诊断信息。
 */
function usesProblemOf(uses: string): string | undefined {
  const match = USES_PATTERN.exec(uses)
  if (match === null) {
    return `无法解析工具 uses：${uses}（期望 <${TOOL_USES_PREFIXES.join('|')}>:<id>）`
  }

  const prefix = match[1]
  if (prefix === undefined) {
    return `无法解析工具 uses：${uses}（期望 <${TOOL_USES_PREFIXES.join('|')}>:<id>）`
  }
  if (!TOOL_USES_PREFIX_SET.has(prefix)) {
    return `未知 uses 前缀：${prefix}（只允许 ${TOOL_USES_PREFIXES.join(' / ')}）`
  }
  return undefined
}
