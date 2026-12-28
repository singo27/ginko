/**
 * M3 本地插件草稿只读试跑与风险权限 Diff 校验器（`pkg_trial`，`0032` P2）。
 *
 * - 对 `<userData>/drafts/<packageId>/` 执行安全树、清单、端点、组件图闭合、`skills/*.md` 协议及可选只读端点样本 Schema 校验；
 * - 对比生产已安装包（若存在）机械计算 `PackagePermissionDiff`；
 * - 零副作用：**绝不将未签名草稿写入 `<userData>/packages/` 或 `registry.json`**（守 `I24`）。
 */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Context } from '../../bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import {
  diffPackageManifests,
  isValidPackageId,
  parseSkillMarkdown,
  resolveComponentGraph,
  toSkillSummary,
  validatePlatformPackageManifest,
  type JsonSchema,
  type PackagePermissionDiff,
  type PackageTrialDryRunResult,
  type PackageTrialInput,
  type PackageTrialIssue,
  type PackageTrialOutput,
  type PlatformPackageManifest,
  type SkillSummary,
} from '@ginko/desktop-contracts'
import { validateAgainstJsonSchema } from '@ginko/control-plane'
import { load as loadYaml } from 'js-yaml'
import { loadPackageContent, type PackageFileSnapshot } from './content'
import type { PackageDeclarations } from './declarations-types'
import { draftsRoot } from './draft'
import { loadPackageDirectory } from './loader'
import { activeVersionFor, readPackageRegistry } from './registry'
import { packagesRoot } from './start'
import { isNotFound, isRecord, readFileNoFollowSync } from './utils'

function collectDraftSnapshot(draftDir: string): {
  hash: string
  files: Map<string, Buffer>
  directories: Set<string>
} {
  let rootStat
  try {
    rootStat = lstatSync(draftDir)
  } catch (error) {
    if (isNotFound(error)) throw new GinkoError('NOT_FOUND', `未找到本地插件草稿：${draftDir}`)
    throw new GinkoError('PACKAGE_INVALID', `无法读取草稿目录：${draftDir}`)
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new GinkoError('PACKAGE_INVALID', `草稿路径必须是普通目录（禁止符号链接）：${draftDir}`, {
      packageCode: 'UNSAFE_PATH',
    })
  }

  const relFiles: string[] = []
  const directories = new Set<string>()
  const walk = (relDir: string): void => {
    const absDir = relDir === '' ? draftDir : join(draftDir, relDir)
    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )
    for (const entry of entries) {
      const relPath = relDir === '' ? entry.name : `${relDir}/${entry.name}`
      const absPath = join(draftDir, relPath)
      const st = lstatSync(absPath)
      if (st.isSymbolicLink()) {
        throw new GinkoError('PACKAGE_INVALID', `草稿目录禁止包含符号链接：${relPath}`, {
          packageCode: 'UNSAFE_PATH',
        })
      }
      if (st.isDirectory()) {
        directories.add(relPath)
        walk(relPath)
      } else if (st.isFile()) {
        relFiles.push(relPath)
      } else {
        throw new GinkoError('PACKAGE_INVALID', `草稿目录只允许普通文件与子目录：${relPath}`, {
          packageCode: 'UNSAFE_PATH',
        })
      }
    }
  }
  walk('')
  relFiles.sort()

  const hash = createHash('sha256')
  const files = new Map<string, Buffer>()
  for (const rel of relFiles) {
    const bytes = readFileNoFollowSync(join(draftDir, rel))
    files.set(rel, bytes)
    hash.update(rel, 'utf8')
    hash.update('\0')
    hash.update(String(bytes.byteLength), 'utf8')
    hash.update('\0')
    hash.update(bytes)
  }
  return { hash: hash.digest('hex'), files, directories }
}

function validateDraftSkills(
  packageId: string,
  files: ReadonlyMap<string, Buffer>,
  issues: PackageTrialIssue[],
): SkillSummary[] {
  const skillPaths = [...files.keys()]
    .filter((rel) => rel.startsWith('skills/') && !rel.slice('skills/'.length).includes('/') && rel.endsWith('.md'))
    .sort()
  if (skillPaths.length === 0) {
    issues.push({ stage: 'skills', message: '草稿缺少 skills/<slug>.md 随包技能文档（0032 P2）', path: 'skills/' })
    return []
  }
  const summaries: SkillSummary[] = []
  const seenIds = new Set<string>()
  for (const rel of skillPaths) {
    const raw = files.get(rel)!.toString('utf8')
    const parsed = parseSkillMarkdown(raw, packageId)
    if (!parsed.ok) {
      issues.push({ stage: 'skills', message: `${rel}：${parsed.error}`, path: rel })
      continue
    }
    if (seenIds.has(parsed.frontmatter.id)) {
      issues.push({ stage: 'skills', message: `${rel}：重复的技能 id ${parsed.frontmatter.id}`, path: rel })
      continue
    }
    seenIds.add(parsed.frontmatter.id)
    summaries.push(
      toSkillSummary({
        ...parsed.frontmatter,
        source: 'package',
        packageId,
        body: parsed.body,
      }),
    )
  }
  return summaries
}

function runDryRunSchemaChecks(
  samples: Readonly<Record<string, unknown>> | undefined,
  declarations: PackageDeclarations | undefined,
  issues: PackageTrialIssue[],
): PackageTrialDryRunResult[] {
  if (samples === undefined || declarations === undefined) return []
  const results: PackageTrialDryRunResult[] = []
  for (const [endpointId, samplePayload] of Object.entries(samples)) {
    const endpoint = declarations.endpoints.get(endpointId)
    if (endpoint === undefined) {
      const msg = `试跑样本引用了未声明的端点：${endpointId}`
      issues.push({ stage: 'dry-run', message: msg, path: `dryRunSamples.${endpointId}` })
      results.push({ endpointId, ok: false, error: msg })
      continue
    }
    if (endpoint.effect !== 'read') {
      const msg = `pkg_trial 仅允许只读端点试跑，拒绝写端点：${endpointId}`
      issues.push({ stage: 'dry-run', message: msg, path: `dryRunSamples.${endpointId}` })
      results.push({ endpointId, ok: false, error: msg })
      continue
    }
    const schemaPath = endpoint.response.schema
    if (schemaPath === undefined) {
      results.push({ endpointId, ok: true })
      continue
    }
    const rawSchema = declarations.schemas.get(schemaPath)
    if (!isRecord(rawSchema)) {
      const msg = `端点 ${endpointId} 缺少有效 JSON Schema 对象：${schemaPath}`
      issues.push({ stage: 'dry-run', message: msg, path: schemaPath })
      results.push({ endpointId, schemaPath, ok: false, error: msg })
      continue
    }
    try {
      const normalizedSchema: JsonSchema = {
        type: 'object',
        properties: isRecord(rawSchema['properties']) ? (rawSchema['properties'] as JsonSchema['properties']) : {},
        required: Array.isArray(rawSchema['required'])
          ? rawSchema['required'].filter((k): k is string => typeof k === 'string')
          : [],
        additionalProperties: rawSchema['additionalProperties'] !== false,
      }
      validateAgainstJsonSchema(normalizedSchema, samplePayload)
      results.push({ endpointId, schemaPath, ok: true })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      issues.push({ stage: 'dry-run', message: `端点 ${endpointId} 样本未通过 Schema 校验：${msg}`, path: schemaPath })
      results.push({ endpointId, schemaPath, ok: false, error: msg })
    }
  }
  return results
}

async function computeTrialPermissionDiff(
  ctx: Context,
  packageId: string,
  nextManifest: PlatformPackageManifest,
  writeEndpointIds: readonly string[],
  adapterBytes: Buffer | undefined,
): Promise<PackagePermissionDiff> {
  const prodRoot = packagesRoot(ctx)
  let prevManifest: PlatformPackageManifest | undefined
  let prevWriteActions: string[] = []
  let prevAdapterHash: string | null = null
  try {
    const registry = await readPackageRegistry(prodRoot)
    const activeVer = activeVersionFor(registry, packageId)
    if (activeVer !== undefined) {
      const prodDir = join(prodRoot, `${packageId}@${activeVer}`)
      if (existsSync(prodDir)) {
        const loaded = await loadPackageDirectory(prodDir)
        prevManifest = loaded.manifest
        prevWriteActions = [...(loaded.declarations?.endpoints.values() ?? [])]
          .filter((ep) => ep.effect === 'write')
          .map((ep) => ep.id)
        const prodAdapterPath = join(prodDir, 'adapter.js')
        if (existsSync(prodAdapterPath)) {
          prevAdapterHash = createHash('sha256').update(readFileNoFollowSync(prodAdapterPath)).digest('hex')
        }
      }
    }
  } catch {
    prevManifest = undefined
  }
  const nextAdapterHash = adapterBytes !== undefined ? createHash('sha256').update(adapterBytes).digest('hex') : null
  return diffPackageManifests(prevManifest, nextManifest, {
    prevWriteActions,
    nextWriteActions: writeEndpointIds,
    prevAdapterHash,
    nextAdapterHash,
  })
}

export async function trialLocalPackage(ctx: Context, input: PackageTrialInput): Promise<PackageTrialOutput> {
  if (!isValidPackageId(input.packageId)) {
    throw new GinkoError('INVALID_INPUT', `非法草稿平台包 id：${String(input.packageId)}`)
  }
  const packageId = input.packageId
  const root = resolve(draftsRoot(ctx))
  const draftDir = resolve(root, packageId)
  if (!draftDir.startsWith(`${root}/`) && !draftDir.startsWith(`${root}\\`)) {
    throw new GinkoError('INVALID_INPUT', `非法草稿路径：${packageId}`)
  }

  const { hash, files, directories } = collectDraftSnapshot(draftDir)
  const issues: PackageTrialIssue[] = []
  let manifest: PlatformPackageManifest | undefined
  let declarations: PackageDeclarations | undefined

  const manifestBytes = files.get('package.yaml')
  if (manifestBytes === undefined) {
    issues.push({ stage: 'manifest', message: '草稿目录缺少 package.yaml', path: 'package.yaml' })
  } else {
    let parsedYaml: unknown
    try {
      parsedYaml = loadYaml(manifestBytes.toString('utf8'))
    } catch (error) {
      issues.push({
        stage: 'manifest',
        message: `package.yaml YAML 解析失败：${error instanceof Error ? error.message : String(error)}`,
        path: 'package.yaml',
      })
    }
    if (parsedYaml !== undefined) {
      const validated = validatePlatformPackageManifest(parsedYaml)
      if (!validated.ok) {
        for (const issue of validated.issues) {
          issues.push({
            stage: 'manifest',
            message: issue.message,
            ...(issue.path !== undefined ? { path: issue.path } : {}),
          })
        }
      } else {
        manifest = validated.manifest
        if (manifest.id !== packageId) {
          issues.push({
            stage: 'manifest',
            message: `manifest.id（${manifest.id}）与草稿目录名（${packageId}）不一致`,
            path: 'id',
          })
        }
      }
    }
  }

  if (manifest !== undefined) {
    const graphRes = resolveComponentGraph(manifest, new Set<string>())
    for (const gi of graphRes.issues) {
      issues.push({ stage: 'manifest', message: gi.message, ...(gi.path !== undefined ? { path: gi.path } : {}) })
    }
    const snapshot: PackageFileSnapshot = { files, directories }
    try {
      declarations = await loadPackageContent(draftDir, manifest, snapshot)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      issues.push({
        stage: msg.includes('endpoints.yaml') ? 'endpoints' : 'content',
        message: msg,
      })
    }
  }

  const skills = validateDraftSkills(packageId, files, issues)
  const dryRunResults = runDryRunSchemaChecks(input.dryRunSamples, declarations, issues)
  const endpoints = [...(declarations?.endpoints.values() ?? [])]
  const readEndpointIds = endpoints.filter((ep) => ep.effect === 'read').map((ep) => ep.id)
  const writeEndpointIds = endpoints.filter((ep) => ep.effect === 'write').map((ep) => ep.id)
  const diff =
    manifest !== undefined
      ? await computeTrialPermissionDiff(ctx, packageId, manifest, writeEndpointIds, files.get('adapter.js'))
      : undefined

  return {
    ok: true,
    valid: issues.length === 0,
    packageId,
    ...(manifest !== undefined ? { version: manifest.version } : {}),
    draftDir,
    hash,
    installedToProduction: false,
    issues,
    skills,
    endpointCount: endpoints.length,
    readEndpointIds,
    writeEndpointIds,
    dryRunResults,
    ...(diff !== undefined ? { diff } : {}),
  }
}
