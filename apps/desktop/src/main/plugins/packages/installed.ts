/**
 * 本机已安装平台包扫描与快照投影（`decisions/0064`）。
 *
 * 读取 `<userData>/packages/` 与 `registry.json` v2，按每个包的显式 `activeVersion`
 *（缺省取磁盘最高 semver）构建 `InstalledPackageView[]` 供壳层渲染侧栏、设置页与工作台。
 * 单个坏包被隔离跳过，不阻断其它已安装包与浏览。
 */
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import {
  compareSemver,
  findRevokedCatalogEntry,
  isAppVersionCompatible,
  packageAccentBadgeClass,
  type InstalledPackageView,
  type PackageAccent,
  type StoreCatalog,
} from '@ginko/contracts'
import { loadPackageDirectory, parsePackageDirectoryName, type LoadedPackage } from './loader'
import {
  activeVersionFor,
  emptyPackageRegistry,
  readPackageRegistry,
  registryEntryFor,
  type PackageRegistry,
} from './registry'
import { isNotFound } from './utils'

/** 扫描 `<packagesRoot>` 返回已安装平台包列表（按 id 升序稳定输出）。 */
export async function scanInstalledPackages(
  root: string,
  options: { catalog?: StoreCatalog; appVersion?: string } = {},
): Promise<InstalledPackageView[]> {
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (isNotFound(error)) return []
    return []
  }

  let registry: PackageRegistry
  try {
    registry = await readPackageRegistry(root)
  } catch {
    registry = emptyPackageRegistry()
  }

  const versionsById = new Map<string, string[]>()
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const parsed = parsePackageDirectoryName(entry.name)
    if (parsed === undefined) continue
    const list = versionsById.get(parsed.id) ?? []
    list.push(parsed.version)
    versionsById.set(parsed.id, list)
  }

  const catalogById = new Map(options.catalog?.packages.map((item) => [item.id, item]) ?? [])
  const views: InstalledPackageView[] = []

  for (const id of [...versionsById.keys()].sort()) {
    const versions = (versionsById.get(id) ?? []).sort((a, b) => compareSemver(b, a))
    if (versions.length === 0) continue

    const pinned = activeVersionFor(registry, id)
    const activeVersion = pinned !== undefined && versions.includes(pinned) ? pinned : versions[0]!
    const packageKey = `${id}@${activeVersion}`
    const regEntry = registryEntryFor(registry, packageKey)

    let loaded: LoadedPackage
    try {
      loaded = await loadPackageDirectory(join(root, packageKey), regEntry?.hash)
    } catch {
      continue
    }

    const display = loaded.manifest.display
    const accent: PackageAccent = display?.accent ?? 'slate'
    const name = display?.name ?? id
    const shortBadge = display?.shortBadge ?? ([...name][0] ?? id[0] ?? '?').toUpperCase()
    const description = display?.description ?? `平台包 ${packageKey}`
    const category = display?.category ?? 'tools'
    const portals = display?.portals ?? []
    const scripts = display?.scripts ?? []

    // 计算是否有兼容的新版本可升级（依据已缓存的官方 catalog；敬请期待的包不提示升级）。
    const storeEntry = catalogById.get(id)
    let latestCompatibleVersion: string | undefined
    if (storeEntry !== undefined && storeEntry.display.comingSoon !== true) {
      const compatible = storeEntry.versions
        .filter(
          (v) =>
            isAppVersionCompatible(options.appVersion ?? '0.1.0', v.minAppVersion) &&
            findRevokedCatalogEntry(options.catalog, id, v.version) === undefined,
        )
        .sort((a, b) => compareSemver(b.version, a.version))
      latestCompatibleVersion = compatible[0]?.version
    }
    const hasUpdate = latestCompatibleVersion !== undefined && compareSemver(latestCompatibleVersion, activeVersion) > 0

    views.push({
      id,
      version: packageKey,
      activeVersion,
      availableLocalVersions: versions,
      hash: loaded.hash,
      source: regEntry?.source ?? 'local',
      installedAt: regEntry?.installedAt ?? regEntry?.recordedAt ?? '',
      name,
      shortBadge,
      accent,
      badgeClass: packageAccentBadgeClass(accent),
      description,
      category,
      portals,
      scripts,
      origins: loaded.manifest.origins,
      permissions: loaded.manifest.permissions ?? [],
      hasUpdate,
      ...(latestCompatibleVersion === undefined ? {} : { latestCompatibleVersion }),
    })
  }

  return views
}
