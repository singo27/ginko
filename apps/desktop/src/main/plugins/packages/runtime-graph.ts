/**
 * 平台包运行时快照与引用闭合（M2 D1 / P1，从 `runtime.ts` 拆出以满足插件单文件行数预算 0009）。
 *
 * 只含纯投影与纯校验：
 * - `validateActiveProvidesClosure`：active 节点的 endpoint / script / source provides 必须在声明中存在；
 * - `buildSnapshot`：组件图 + 工具派生 → `PlatformPackageSnapshot`（投影，不是第二套状态真源）。
 *
 * 权威出处：`docs/design/03-packages/packages.md` §10.3 / §10.4。
 */
import {
  deriveActiveTools,
  type GraphIssue,
  type GraphResolution,
  type PlatformPackageManifest,
  type PlatformPackageSnapshot,
  type ToolDeclarationSet,
  type ToolDerivation,
} from '@ginko/contracts'
import type { LoadedPackage, PackageDeclarations } from './loader'

/**
 * active 节点引用闭合：active 组件的 endpoint / script / source provides
 * 必须在已加载声明中存在；缺失时返回图问题（经 index 映射 `PACKAGE_INVALID`）。
 *
 * gated 节点未激活时不会进入 `active`，因此「未录制先挂图」不会在这里误伤；一旦闸门满足被激活，
 * 声明仍缺失就 fail-closed。
 */
export function validateActiveProvidesClosure(loaded: LoadedPackage, resolution: GraphResolution): GraphIssue[] {
  const issues: GraphIssue[] = []
  for (const component of resolution.active) {
    for (const key of component.provides) {
      const problem = missingDeclarationProblem(loaded.manifest.id, loaded.declarations, key)
      if (problem === undefined) continue
      issues.push({
        code: 'invalid-manifest',
        message: `active 组件 ${component.id} 的 provides ${key} ${problem}`,
        componentId: component.id,
        path: 'provides',
      })
    }
  }
  return issues
}

/** 返回引用闭合问题描述；不需要闭合的键返回 undefined。 */
function missingDeclarationProblem(
  packageId: string,
  declarations: PackageDeclarations | undefined,
  key: string,
): string | undefined {
  if (key.startsWith('endpoint:')) {
    const target = key.slice('endpoint:'.length)
    const prefix = `${packageId}.`
    if (!target.startsWith(prefix)) return '包前缀与 manifest.id 不一致'
    const endpointId = target.slice(prefix.length)
    if (endpointId.length === 0) return '缺少端点 id'
    if (declarations?.endpoints.has(endpointId) !== true) {
      return `缺少 endpoints.yaml 中的端点声明（${endpointId}）`
    }
    return undefined
  }
  if (key.startsWith('script:')) {
    const scriptId = key.slice('script:'.length)
    if (declarations?.scripts.has(scriptId) !== true) {
      return `缺少 scripts/${scriptId}/manifest.yaml 中的脚本声明`
    }
    return undefined
  }
  if (key.startsWith('source:')) {
    const sourceId = key.slice('source:'.length)
    if (declarations?.sources.has(sourceId) !== true) {
      return `缺少 sources/*.yaml 中的 source 声明（${sourceId}）`
    }
    return undefined
  }
  return undefined
}

export function buildSnapshot(loaded: LoadedPackage, resolution: GraphResolution): PlatformPackageSnapshot {
  const { manifest } = loaded
  const dependencies = manifest.dependencies ?? {}
  const derivation = deriveToolSnapshot(loaded, resolution)
  return {
    id: manifest.id,
    version: manifest.version,
    hash: loaded.hash,
    status: 'active',
    activeNodes: Object.freeze(resolution.active.map((node) => node.id)),
    inactiveNodes: Object.freeze(
      resolution.inactive.map((entry) => Object.freeze({ componentId: entry.componentId, reason: entry.reason })),
    ),
    // P1 还没有领域包运行时：冻结的是清单声明的依赖范围；解析出实际版本留到领域包落地。
    frozenDeps: Object.freeze({ ...dependencies }),
    tools: Object.freeze(derivation.active.map((tool) => Object.freeze({ ...tool }))),
    inactiveTools: Object.freeze(derivation.inactive.map((tool) => Object.freeze({ ...tool }))),
    toolIssues: Object.freeze(derivation.issues.map((issue) => Object.freeze({ ...issue }))),
  }
}

/**
 * 从已加载的声明派生工具（`packages.md` §5 / §10.4）。
 *
 * `actions` / `identities` 在 P1 没有规则文件，只能从清单全部组件的 `provides` 前缀提取；
 * 是否激活由 `deriveActiveTools` 按 resolution 判定。无声明时显式返回三个空数组。
 */
function deriveToolSnapshot(loaded: LoadedPackage, resolution: GraphResolution): ToolDerivation {
  const { declarations } = loaded
  if (declarations === undefined) {
    return { active: [], inactive: [], issues: [] }
  }
  return deriveActiveTools(loaded.manifest, resolution, toToolDeclarationSet(loaded.manifest, declarations))
}

export function toToolDeclarationSet(
  manifest: PlatformPackageManifest,
  declarations: PackageDeclarations,
): ToolDeclarationSet {
  return {
    tools: declarations.tools,
    endpoints: declarations.endpoints,
    scripts: new Set(declarations.scripts.keys()),
    actions: providesTargets(manifest, 'action:'),
    identities: providesTargets(manifest, 'identity:'),
  }
}

/** 提取清单全部组件里某个 `provides` 前缀的目标 id（只读查找表用）。 */
function providesTargets(manifest: PlatformPackageManifest, prefix: string): Set<string> {
  const targets = new Set<string>()
  for (const component of manifest.components) {
    for (const key of component.provides) {
      if (key.startsWith(prefix)) targets.add(key.slice(prefix.length))
    }
  }
  return targets
}
