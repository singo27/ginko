/**
 * 插件随包 `skills/*.md` 自动扫描器（0032 / 决策 0067）。
 *
 * 从已启用平台包根目录的 `skills/*.md` 读取并校验 Frontmatter（L1）与正文（L2）；
 * 单个非法文件仅记告警并跳过，不阻断包启动或宿主浏览。
 */
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '../../bedrock/api'
import {
  parseSkillMarkdown,
  type InstalledPackageView,
  type PackageSkillEntry,
  type SkillDocument,
} from '@ginko/desktop-contracts'
import type { PackageRuntime } from './runtime'
import { packagesRoot } from './start'
import { isNotFound } from './utils'

/** 扫描单个平台包根目录下的 `skills/*.md`（强制命名空间校验 `${packageId}/`）。 */
export async function loadPackageSkills(
  packageRootDir: string,
  packageId: string,
  onWarning?: (message: string, details: Record<string, unknown>) => void,
): Promise<SkillDocument[]> {
  const skillsDir = join(packageRootDir, 'skills')
  let entries
  try {
    entries = await readdir(skillsDir, { withFileTypes: true })
  } catch (error) {
    if (isNotFound(error)) return []
    onWarning?.('读取插件 skills 目录失败', { packageId, error: String(error) })
    return []
  }

  const mdFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md') && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort()

  const docs: SkillDocument[] = []
  const seenIds = new Set<string>()
  for (const fileName of mdFiles) {
    let raw: string
    try {
      raw = await readFile(join(skillsDir, fileName), 'utf8')
    } catch (error) {
      onWarning?.('读取插件技能文件失败', { packageId, fileName, error: String(error) })
      continue
    }
    const parsed = parseSkillMarkdown(raw, packageId)
    if (!parsed.ok) {
      onWarning?.(`跳过非法插件技能文件：${parsed.error}`, { packageId, fileName })
      continue
    }
    if (seenIds.has(parsed.frontmatter.id)) {
      onWarning?.(`跳过重复技能 ID：${parsed.frontmatter.id}`, { packageId, fileName })
      continue
    }
    seenIds.add(parsed.frontmatter.id)
    docs.push({
      ...parsed.frontmatter,
      source: 'package',
      packageId,
      body: parsed.body,
    })
  }
  return docs
}

/** 按当前已启用包集合加载全部随包技能条目，供 `McpServerService.syncPackageSkills` 热更新。 */
export async function loadStartedPackagesSkills(
  packagesRootDir: string,
  installedPackages: readonly InstalledPackageView[],
  startedPackageIds: readonly string[],
  onWarning?: (message: string, details: Record<string, unknown>) => void,
): Promise<PackageSkillEntry[]> {
  const startedSet = new Set(startedPackageIds)
  const entries: PackageSkillEntry[] = []
  for (const pkg of installedPackages) {
    if (!startedSet.has(pkg.id)) continue
    const pkgDir = join(packagesRootDir, `${pkg.id}@${pkg.activeVersion}`)
    const skills = await loadPackageSkills(pkgDir, pkg.id, onWarning)
    entries.push({
      id: pkg.id,
      name: pkg.name,
      version: pkg.activeVersion,
      summary: pkg.description ?? pkg.name,
      skills,
    })
  }
  return entries
}

export type PackageSkillsLoader = typeof loadStartedPackagesSkills

/** 构造防竞态的异步随包技能同步器（卸载或过期代次自动忽略迟到结果，仅同步 runtime 实际运行中的包）。 */
export function createPackageSkillsSyncer(
  ctx: Context,
  getInstalled: () => readonly InstalledPackageView[],
  isDisposed: () => boolean,
  runtime?: Pick<PackageRuntime, 'getRunning'>,
  loader: PackageSkillsLoader = loadStartedPackagesSkills,
): (startedIds: readonly string[]) => void {
  let generation = 0
  return (startedIds) => {
    const seq = ++generation
    const runningIds =
      runtime === undefined ? startedIds : startedIds.filter((id) => runtime.getRunning(id) !== undefined)
    void loader(packagesRoot(ctx), getInstalled(), runningIds, (msg, data) => {
      if (!isDisposed() && seq === generation) ctx.core.onWarning(msg, data)
    })
      .then((entries) => {
        if (isDisposed() || seq !== generation) return
        const mcpServer = typeof ctx.get === 'function' ? ctx.get('mcpServer') : ctx.mcpServer
        mcpServer?.syncPackageSkills?.(entries)
      })
      .catch((error) => {
        if (!isDisposed() && seq === generation) {
          ctx.core.onWarning('同步插件技能失败', { error: error instanceof Error ? error.message : String(error) })
        }
      })
  }
}
