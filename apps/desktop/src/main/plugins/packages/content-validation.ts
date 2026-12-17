/**
 * 平台包声明与组件图的交叉校验（M2 D1 / P1）。
 *
 * 从 `loader.ts` 拆出：origin / `gate.capability` / `provides` 双向闭合 / tools `uses` 的校验，
 * 不读文件、不解析 YAML，只接收已归一化的 `PackageDeclarations` 与清单。拆分只为满足插件
 * 单文件行数预算（0009），行为不变。
 *
 * 权威出处：`docs/design/03-packages/packages.md` §8 / §10、
 * `docs/decisions/05-packages-rpa-and-data.md`。
 *
 * gated 语义：gated 节点的 `provides` 允许「声明暂缺」（未录制先挂图），
 * required / optional 节点仍严格；反向「声明未被任何 provides 覆盖」仍严格。gated 节点
 * 一旦被激活，运行时会再做一次 active provides 引用闭合（`runtime.ts`）。
 */
import {
  DeclError,
  deriveToolTier,
  toolUsesProvideKey,
  type Activation,
  type DeclIssue,
  type PlatformPackageManifest,
  type ToolTierLookup,
  type ToolUsesPrefix,
} from '@ginko/contracts'
import type { PackageDeclarations } from './declarations-types'
import { PackageLoadError } from './package-error'

type ProvidesEntry = { componentId: string; key: string; activation: Activation }

/**
 * 交叉校验清单与内容声明：origin、`gate.capability`、`provides` 兑现与反向覆盖、工具 `uses`。
 *
 * 所有问题聚合后一次性抛 `INVALID_CONTENT`，错误信息逐条带文件名与 id，便于定位。
 */
export function validatePackageContent(manifest: PlatformPackageManifest, declarations: PackageDeclarations): void {
  const problems: string[] = []
  const origins = new Set(manifest.origins)

  for (const endpoint of declarations.endpoints.values()) {
    if (!origins.has(endpoint.origin)) {
      problems.push(`endpoints.yaml：端点 ${endpoint.id} 的 origin ${endpoint.origin} 不在 package.yaml 的 origins 中`)
    }
    const capability = `endpoint:${manifest.id}.${endpoint.id}`
    if (endpoint.gate !== undefined && endpoint.gate.capability !== capability) {
      problems.push(
        `endpoints.yaml：端点 ${endpoint.id} 的 gate.capability ${endpoint.gate.capability} 必须等于 ${capability}`,
      )
    }
  }

  const provides = collectProvides(manifest)
  const providersByKey = new Map<string, ProvidesEntry>()
  for (const entry of provides) {
    // 重复 provides 已由清单校验拒载；这里保留首个提供者，保证诊断稳定。
    if (!providersByKey.has(entry.key)) providersByKey.set(entry.key, entry)
  }

  for (const entry of provides) {
    const problem = checkProvidesEntry(manifest, declarations, entry)
    if (problem !== undefined) problems.push(problem)
  }

  for (const id of declarations.endpoints.keys()) {
    const key = `endpoint:${manifest.id}.${id}`
    if (!providersByKey.has(key)) problems.push(`endpoints.yaml：端点 ${id} 未被任何组件覆盖（缺少 provides ${key}）`)
  }
  for (const id of declarations.scripts.keys()) {
    const key = `script:${id}`
    if (!providersByKey.has(key)) {
      problems.push(`scripts/${id}/manifest.yaml：脚本 ${id} 未被任何组件覆盖（缺少 provides ${key}）`)
    }
  }
  for (const id of declarations.sources.keys()) {
    const key = `source:${id}`
    if (!providersByKey.has(key)) problems.push(`sources：source ${id} 未被任何组件覆盖（缺少 provides ${key}）`)
  }

  validateToolUses(manifest, declarations, providersByKey, problems)

  if (problems.length > 0) {
    throw new PackageLoadError('INVALID_CONTENT', `包内容与清单交叉校验失败：${problems.join('; ')}`)
  }
}

function collectProvides(manifest: PlatformPackageManifest): ProvidesEntry[] {
  const entries: ProvidesEntry[] = []
  for (const component of manifest.components) {
    for (const key of component.provides) {
      entries.push({ componentId: component.id, key, activation: component.activation })
    }
  }
  return entries
}

/**
 * 校验单个 `provides` 键能否被声明兑现。
 *
 * - `endpoint:<pkg>.<endpointId>`：pkg 必须等于 `manifest.id`（授权名形态，严格）；
 *   endpointId 在 `endpoints.yaml` 中缺失时：gated 放行（未录制先挂图），required / optional 拒绝；
 * - `script:<id>` / `source:<id>`：同上，gated 缺声明放行；
 * - `action:` / `platform:` / `identity:` / `ui:`：P1 不解析规则文件，只作为图键保留。
 */
function checkProvidesEntry(
  manifest: PlatformPackageManifest,
  declarations: PackageDeclarations,
  entry: ProvidesEntry,
): string | undefined {
  const { componentId, key, activation } = entry
  if (key.startsWith('endpoint:')) {
    const target = key.slice('endpoint:'.length)
    const prefix = `${manifest.id}.`
    if (!target.startsWith(prefix)) {
      return `组件 ${componentId} 的 provides ${key} 包前缀必须是 ${manifest.id}（授权名为 endpoint:${manifest.id}.<endpointId>）`
    }
    const endpointId = target.slice(prefix.length)
    if (endpointId.length === 0) return `组件 ${componentId} 的 provides ${key} 缺少端点 id`
    if (!declarations.endpoints.has(endpointId)) {
      if (activation === 'gated') return undefined
      return `组件 ${componentId} 的 provides ${key} 在 endpoints.yaml 中没有对应端点声明`
    }
    return undefined
  }
  if (key.startsWith('script:')) {
    const scriptId = key.slice('script:'.length)
    if (!declarations.scripts.has(scriptId)) {
      if (activation === 'gated') return undefined
      return `组件 ${componentId} 的 provides ${key} 在 scripts/${scriptId}/manifest.yaml 中没有对应脚本声明`
    }
    return undefined
  }
  if (key.startsWith('source:')) {
    const sourceId = key.slice('source:'.length)
    if (!declarations.sources.has(sourceId)) {
      if (activation === 'gated') return undefined
      return `组件 ${componentId} 的 provides ${key} 在 sources/*.yaml 中没有对应 source 声明`
    }
    return undefined
  }
  return undefined
}

/**
 * 校验 `tools.yaml` 的 `uses`，与工具派生共用 `toolUsesProvideKey`。
 *
 * 口径：
 * - `uses` 必须是规范写法、且归一后的 provides 键有组件提供（否则工具永远无法激活，属声明错误）；
 * - 目标声明可派生档位时用 `deriveToolTier` 强制（写端点不得当工具）；
 * - 目标声明缺失但提供者是 gated 节点时放行（未录制先挂图，运行时按激活集剔除该工具）；
 * - 显式包前缀写法不再被兼容：归一键匹配不到 provides，与 derivation 同口径拒收。
 */
function validateToolUses(
  manifest: PlatformPackageManifest,
  declarations: PackageDeclarations,
  providersByKey: ReadonlyMap<string, ProvidesEntry>,
  problems: string[],
): void {
  const lookup = buildToolTierLookup(declarations, providersByKey)
  for (const tool of declarations.tools) {
    const parsed = toolUsesProvideKey(manifest.id, tool.uses)
    if (parsed === undefined) {
      problems.push(
        `tools.yaml：工具 ${tool.name} 的 uses ${tool.uses} 不可用：只接受 endpoint / script / action / identity 规范写法`,
      )
      continue
    }

    const provider = providersByKey.get(parsed.provideKey)
    if (provider === undefined) {
      problems.push(
        `tools.yaml：工具 ${tool.name} 的 uses ${tool.uses} 指向未声明的${usesTargetLabel(parsed.prefix)}：${parsed.target}`,
      )
      continue
    }

    try {
      deriveToolTier(`${parsed.prefix}:${parsed.target}`, lookup)
    } catch (error) {
      if (!(error instanceof DeclError)) throw error
      // gated 节点的目标声明可以暂缺（未录制先挂图）：运行时在该节点激活后仍会校验引用闭合。
      if (provider.activation === 'gated' && declarationMissing(declarations, parsed.prefix, parsed.target)) continue
      problems.push(`tools.yaml：工具 ${tool.name} 的 uses ${tool.uses} 不可用：${error.message}`)
    }
  }
}

/** 目标声明是否缺失（只有 endpoint / script 有独立声明文件；action / identity 在 P1 无规则文件）。 */
function declarationMissing(declarations: PackageDeclarations, prefix: ToolUsesPrefix, target: string): boolean {
  if (prefix === 'endpoint') return !declarations.endpoints.has(target)
  if (prefix === 'script') return !declarations.scripts.has(target)
  return false
}

function usesTargetLabel(prefix: ToolUsesPrefix): string {
  switch (prefix) {
    case 'endpoint':
      return '端点'
    case 'script':
      return '脚本'
    case 'action':
      return '结构化动作'
    case 'identity':
      return '身份规则'
  }
}

/**
 * 构造 `deriveToolTier` 的查找表。
 *
 * `action` / `identity` 规则文件在 P1 不解析，因此用清单 `provides` 判目标存在性；这样工具
 * 至少能校验 `uses` 语法与目标存在，同时不假装已经加载动作 / 身份声明。
 */
function buildToolTierLookup(
  declarations: PackageDeclarations,
  providersByKey: ReadonlyMap<string, ProvidesEntry>,
): ToolTierLookup {
  const actions = new Set<string>()
  const identities = new Set<string>()
  for (const key of providersByKey.keys()) {
    if (key.startsWith('action:')) actions.add(key.slice('action:'.length))
    else if (key.startsWith('identity:')) identities.add(key.slice('identity:'.length))
  }
  return {
    endpoints: declarations.endpoints,
    scripts: new Set(declarations.scripts.keys()),
    actions,
    identities,
  }
}

export function formatDeclIssues(issues: readonly DeclIssue[]): string {
  return issues
    .map((issue) => (issue.path === undefined ? issue.message : `${issue.path}: ${issue.message}`))
    .join('; ')
}
