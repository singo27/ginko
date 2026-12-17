/**
 * 平台包内容声明加载（M2 D1 / P1）。
 *
 * 从 `loader.ts` 拆出：负责 `endpoints.yaml` / `sources/*.yaml` / `scripts/<id>/manifest.yaml` /
 * `tools.yaml` 的读取与逐条校验，返回 `PackageDeclarations`；与组件图的交叉校验在
 * `content-validation.ts`。拆分只为满足插件单文件行数预算（0009），行为不变。
 *
 * 权威出处：`docs/design/03-packages/packages.md` §7 / §8 / §10。
 */
import {
  validateEndpointDecl,
  validateScriptManifest,
  validateSourceDecl,
  validateToolDecl,
  type EndpointDecl,
  type PlatformPackageManifest,
  type ScriptManifest,
  type SourceDecl,
  type ToolDecl,
} from '@ginko/contracts'
import { load as loadYaml } from 'js-yaml'
import { formatDeclIssues, validatePackageContent } from './content-validation'
import { PackageLoadError } from './package-error'
import { isRecord } from './utils'
import type { PackageDeclarations } from './declarations-types'

export type PackageFileSnapshot = {
  readonly files: ReadonlyMap<string, Buffer>
  readonly directories: ReadonlySet<string>
}

/**
 * 包内容声明（`packages.md` §7 / §8 / §10）：由 loader 解析、校验并做交叉校验后的只读集合。
 *
 * 只包含 M2 D1 / P1 已解析的四类声明；`actions` / `identity` / `ui` 规则文件在 P1 不解析，
 * 因此不在本类型里预留空槽位，避免调用方误以为它们已被校验。
 */
export type { PackageDeclarations } from './declarations-types'

/**
 * 读取并校验包内容声明，再做「清单组件图 ↔ 声明文件」的交叉校验。
 *
 * 文件缺失的语义（`packages.md` §7）：
 * - `endpoints.yaml` / `sources/` / `scripts/` / `tools.yaml` / `schemas/` 整体缺失允许（P1 最小包）；
 * - `components[].provides` 里 endpoint / script / source 键的**声明缺失**：required / optional
 *   节点拒绝加载；gated 节点（未录制先挂图）放行，由运行时在激活时做引用闭合；
 * - 声明里的 endpoint / script / source 反过来也必须至少被一个 provides 覆盖，否则是
 *   「声明未挂到组件图」的悬空内容，拒绝加载（与 §10.4 的引用闭合一致）；
 * - `response.schema` 必须在 `schemas/*.json` 中闭合（本刀只做静态引用闭合，运行时校验待续）。
 */
export async function loadPackageContent(
  dir: string,
  manifest: PlatformPackageManifest,
  snapshot: PackageFileSnapshot,
): Promise<PackageDeclarations> {
  const endpoints = loadEndpointDeclarations(dir, snapshot)
  const schemas = loadSchemaDeclarations(dir, snapshot)
  validateSchemaReferences(endpoints, schemas)
  const sources = loadSourceDeclarations(dir, snapshot)
  const scripts = loadScriptDeclarations(dir, snapshot)
  const tools = loadToolDeclarations(dir, snapshot)
  const declarations: PackageDeclarations = { endpoints, sources, scripts, tools, schemas }
  validatePackageContent(manifest, declarations)
  return declarations
}

/** `endpoints.yaml`：`{ endpoints: [...] }` 或顶层数组；逐条校验并拒绝重复 id。 */
function loadEndpointDeclarations(dir: string, snapshot: PackageFileSnapshot): Map<string, EndpointDecl> {
  const relativePath = 'endpoints.yaml'
  const root = readYamlFile(dir, snapshot, relativePath)
  const declarations = new Map<string, EndpointDecl>()
  if (root === undefined) return declarations

  const items = readYamlList(root, 'endpoints', relativePath)
  for (const [index, item] of items.entries()) {
    const result = validateEndpointDecl(item)
    if (!result.ok) {
      throw new PackageLoadError(
        'INVALID_CONTENT',
        `${relativePath} 第 ${index + 1} 条端点声明校验失败：${formatDeclIssues(result.issues)}`,
      )
    }
    if (declarations.has(result.decl.id)) {
      throw new PackageLoadError('INVALID_CONTENT', `${relativePath} 中端点 id 重复：${result.decl.id}`)
    }
    declarations.set(result.decl.id, result.decl)
  }
  return declarations
}

/** `sources/*.yaml`：单文件单条声明，或 `{ sources: [...] }`；跨文件拒绝重复 id。 */
function loadSourceDeclarations(dir: string, snapshot: PackageFileSnapshot): Map<string, SourceDecl> {
  const declarations = new Map<string, SourceDecl>()
  for (const relativePath of listSnapshotFiles(dir, snapshot, 'sources', /\.yaml$/i)) {
    const root = readYamlFile(dir, snapshot, relativePath)
    const items = readSourceItems(root, relativePath)
    for (const [index, item] of items.entries()) {
      const result = validateSourceDecl(item)
      if (!result.ok) {
        throw new PackageLoadError(
          'INVALID_CONTENT',
          `${relativePath} 第 ${index + 1} 条 source 声明校验失败：${formatDeclIssues(result.issues)}`,
        )
      }
      if (declarations.has(result.decl.id)) {
        throw new PackageLoadError(
          'INVALID_CONTENT',
          `${relativePath} 中 source id 与已加载声明重复：${result.decl.id}`,
        )
      }
      declarations.set(result.decl.id, result.decl)
    }
  }
  return declarations
}

/** `scripts/<id>/manifest.yaml`：逐目录校验脚本清单，并要求目录名等于 `manifest.id`。 */
function loadScriptDeclarations(dir: string, snapshot: PackageFileSnapshot): Map<string, ScriptManifest> {
  const declarations = new Map<string, ScriptManifest>()
  for (const name of listScriptDirectories(dir, snapshot)) {
    const relativePath = `scripts/${name}/manifest.yaml`
    const root = readYamlFile(dir, snapshot, relativePath)
    if (root === undefined) {
      throw new PackageLoadError('INVALID_CONTENT', `脚本目录缺少 manifest.yaml：${relativePath}`)
    }
    const result = validateScriptManifest(root)
    if (!result.ok) {
      throw new PackageLoadError('INVALID_CONTENT', `${relativePath} 校验失败：${formatDeclIssues(result.issues)}`)
    }
    if (result.decl.id !== name) {
      throw new PackageLoadError(
        'INVALID_CONTENT',
        `脚本目录名 ${name} 与 manifest.id ${result.decl.id} 不一致：${relativePath}`,
      )
    }
    if (declarations.has(result.decl.id)) {
      throw new PackageLoadError('INVALID_CONTENT', `${relativePath} 中脚本 id 重复：${result.decl.id}`)
    }
    declarations.set(result.decl.id, result.decl)
  }
  return declarations
}

/** `tools.yaml`：`{ tools: [...] }` 或顶层数组；逐条校验并拒绝重复 name。 */
function loadToolDeclarations(dir: string, snapshot: PackageFileSnapshot): ToolDecl[] {
  const relativePath = 'tools.yaml'
  const root = readYamlFile(dir, snapshot, relativePath)
  if (root === undefined) return []

  const tools: ToolDecl[] = []
  const names = new Set<string>()
  for (const [index, item] of readYamlList(root, 'tools', relativePath).entries()) {
    const result = validateToolDecl(item)
    if (!result.ok) {
      throw new PackageLoadError(
        'INVALID_CONTENT',
        `${relativePath} 第 ${index + 1} 条工具声明校验失败：${formatDeclIssues(result.issues)}`,
      )
    }
    if (names.has(result.decl.name)) {
      throw new PackageLoadError('INVALID_CONTENT', `${relativePath} 中工具 name 重复：${result.decl.name}`)
    }
    names.add(result.decl.name)
    tools.push(result.decl)
  }
  return tools
}

/** 从已验哈希内存快照解析可缺省 YAML 文件；不存在返回 undefined，目录冒充文件抛 IO_ERROR。 */
function readYamlFile(dir: string, snapshot: PackageFileSnapshot, relativePath: string): unknown | undefined {
  if (snapshot.directories.has(relativePath)) {
    throw new PackageLoadError('IO_ERROR', `无法读取 ${relativePath}：${dir}`)
  }
  const bytes = snapshot.files.get(relativePath)
  if (bytes === undefined) return undefined
  try {
    return loadYaml(bytes.toString('utf8'))
  } catch (error) {
    throw new PackageLoadError('INVALID_CONTENT', `${relativePath} 不是合法 YAML：${dir}`, { cause: error })
  }
}

/** 解析「数组或 `{ <field>: [...] }`」两种包裹形态；其他形态带文件名拒绝。 */
function readYamlList(root: unknown, field: 'endpoints' | 'tools', relativePath: string): unknown[] {
  if (Array.isArray(root)) return root
  if (isRecord(root)) {
    const value = root[field]
    if (Array.isArray(value)) return value
  }
  throw new PackageLoadError('INVALID_CONTENT', `${relativePath} 顶层必须是数组或 { ${field}: [...] }`)
}

/** source 文件既可是单条声明，也可是 `{ sources: [...] }`；数组包裹不是合法形态。 */
function readSourceItems(root: unknown, relativePath: string): unknown[] {
  if (Array.isArray(root)) {
    throw new PackageLoadError('INVALID_CONTENT', `${relativePath} 必须是单个 SourceDecl 或 { sources: [...] }`)
  }
  if (isRecord(root) && Object.hasOwn(root, 'sources')) {
    const value = root['sources']
    if (!Array.isArray(value)) {
      throw new PackageLoadError('INVALID_CONTENT', `${relativePath} 的 sources 必须是数组`)
    }
    return value
  }
  return [root]
}

/**
 * 读取 `schemas/*.json`：JSON.parse（不是 YAML），键为声明里的包内相对路径
 * `./schemas/<file>.json`。`schemas/` 缺失允许；JSON 非法 = `INVALID_CONTENT`。
 */
function loadSchemaDeclarations(dir: string, snapshot: PackageFileSnapshot): Map<string, unknown> {
  const schemas = new Map<string, unknown>()
  for (const relativePath of listSnapshotFiles(dir, snapshot, 'schemas', /\.json$/i)) {
    const bytes = snapshot.files.get(relativePath)
    if (bytes === undefined) continue
    try {
      schemas.set(`./${relativePath}`, JSON.parse(bytes.toString('utf8')))
    } catch (error) {
      throw new PackageLoadError('INVALID_CONTENT', `${relativePath} 不是合法 JSON：${dir}`, { cause: error })
    }
  }
  return schemas
}

/** `response.schema` 静态引用闭合：声明引用的 schema 必须在 `schemas/*.json` 中存在。 */
function validateSchemaReferences(
  endpoints: ReadonlyMap<string, EndpointDecl>,
  schemas: ReadonlyMap<string, unknown>,
): void {
  const problems: string[] = []
  for (const endpoint of endpoints.values()) {
    const reference = endpoint.response.schema
    if (reference === undefined) continue
    if (!schemas.has(reference)) {
      problems.push(`endpoints.yaml：端点 ${endpoint.id} 的 response.schema ${reference} 在 schemas/ 中没有对应文件`)
    }
  }
  if (problems.length > 0) {
    throw new PackageLoadError('INVALID_CONTENT', `包内容与 schemas 引用闭合失败：${problems.join('; ')}`)
  }
}

/** 从快照列出 `<relativeDir>` 直接子文件（按相对路径稳定排序）。 */
function listSnapshotFiles(dir: string, snapshot: PackageFileSnapshot, relativeDir: string, pattern: RegExp): string[] {
  if (snapshot.files.has(relativeDir)) {
    throw new PackageLoadError('IO_ERROR', `无法读取目录 ${relativeDir}：${dir}`)
  }
  const prefix = `${relativeDir}/`
  const matched: string[] = []
  for (const relPath of snapshot.files.keys()) {
    if (!relPath.startsWith(prefix)) continue
    const tail = relPath.slice(prefix.length)
    if (!tail.includes('/') && pattern.test(tail)) matched.push(relPath)
  }
  return matched.sort()
}

/** 从快照列出 `scripts/` 下的直接子目录（按名称稳定排序）。 */
function listScriptDirectories(dir: string, snapshot: PackageFileSnapshot): string[] {
  if (snapshot.files.has('scripts')) {
    throw new PackageLoadError('INVALID_CONTENT', `无法读取目录 scripts：${dir}`)
  }
  const prefix = 'scripts/'
  const names: string[] = []
  for (const relDir of snapshot.directories) {
    if (!relDir.startsWith(prefix)) continue
    const tail = relDir.slice(prefix.length)
    if (!tail.includes('/') && !tail.startsWith('.')) names.push(tail)
  }
  return names.sort()
}
