/**
 * 官方签名商店紧急吊销列表（CRL）执行器（`decisions/0064`、`security.md` S8）。
 *
 * - 安装、升级、预览、回滚与启动（含重启重放）前阻断任何命中 `catalog.revoked` 的整包 `id` 或特定 `id@version`；
 * - `pkg_store_refresh`（含后台静默目录刷新）验签通过后，自动停止当前正在运行的已吊销包并发出宿主告警。
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@ginko/cordis'
import { GinkoError } from '@ginko/browser-core'
import {
  findRevokedCatalogEntry,
  normalizeStartedPackageIds,
  type StoreCatalog,
  type StoreRevokedEntry,
} from '@ginko/contracts'
import { STARTED_PACKAGES_SETTING_KEY } from '../../bedrock/api'
import { parseStoreCatalog } from './catalog-validation'
import type { CompanionHost } from './companion-host'
import { activeVersionFor, readPackageRegistry } from './registry'
import type { PackageRuntime } from './runtime'

export async function readCachedCatalogForCrl(packagesRootDir: string): Promise<StoreCatalog | undefined> {
  try {
    const raw = JSON.parse(await readFile(join(packagesRootDir, '.catalog-cache.json'), 'utf8')) as {
      catalog?: unknown
    }
    return parseStoreCatalog(raw.catalog)
  } catch {
    return undefined
  }
}

export function toRevokedPackageError(packageId: string, hit: StoreRevokedEntry, version?: string): GinkoError {
  const label =
    hit.version !== undefined
      ? `${packageId}@${hit.version}`
      : version !== undefined
        ? `${packageId}@${version}`
        : packageId
  return new GinkoError('PACKAGE_INVALID', `平台包 ${label} 已被官方签名目录吊销：${hit.reason}`, {
    packageCode: 'PACKAGE_REVOKED',
    packageId,
    ...(hit.version !== undefined ? { version: hit.version } : version !== undefined ? { version } : {}),
    reason: hit.reason,
    revokedAt: hit.revokedAt,
  })
}

/** 校验目标包（及可选具体版本）未出现在签名目录 `revoked` 列表中；命中即 fail-closed 抛 `PACKAGE_INVALID`。 */
export function assertPackageNotRevoked(
  catalog: Pick<StoreCatalog, 'revoked'> | undefined,
  packageId: string,
  version?: string,
): void {
  const hit = findRevokedCatalogEntry(catalog, packageId, version)
  if (hit !== undefined) {
    throw toRevokedPackageError(packageId, hit, version)
  }
}

export type EnforceRevocationsEnv = {
  ctx: Context
  catalog: StoreCatalog
  runtime: PackageRuntime
  companionHost?: Pick<CompanionHost, 'stopForPackage'>
  getStartedPackageIds: () => string[]
  detachStoppedWorkspaceViews: (id: string, nextStarted: readonly string[]) => void
}

/** 目录刷新验签后巡检运行态与已启动列表：自动停止命中 CRL 的平台包、卸载伴生工具并记录告警与审计。 */
export async function enforceCatalogRevocations(env: EnforceRevocationsEnv): Promise<string[]> {
  const { ctx, catalog, runtime, companionHost } = env
  if (catalog.revoked === undefined || catalog.revoked.length === 0) return []

  const startedIds = env.getStartedPackageIds()
  const runningSnapshots = runtime.snapshot()
  const candidateIds = new Set<string>([...startedIds, ...runningSnapshots.map((snap) => snap.id)])
  if (candidateIds.size === 0) return []

  let registry
  try {
    registry = await readPackageRegistry(join(ctx.core.paths.userDataDir, 'packages'))
  } catch {
    registry = undefined
  }

  const revokedMatches: Array<{ id: string; version: string | undefined; entry: StoreRevokedEntry }> = []
  for (const id of candidateIds) {
    const runningVersion =
      runtime.getRunning(id)?.manifest.version ?? (registry ? activeVersionFor(registry, id) : undefined)
    const hit = findRevokedCatalogEntry(catalog, id, runningVersion)
    if (hit !== undefined) {
      revokedMatches.push({ id, version: runningVersion, entry: hit })
    }
  }
  if (revokedMatches.length === 0) return []

  let currentStarted = [...startedIds]
  const stoppedIds: string[] = []
  for (const match of revokedMatches) {
    await companionHost?.stopForPackage(match.id)
    await runtime.stop(match.id)
    stoppedIds.push(match.id)
    if (currentStarted.includes(match.id)) {
      currentStarted = normalizeStartedPackageIds(currentStarted.filter((id) => id !== match.id))
      ctx.core.store.setSetting(STARTED_PACKAGES_SETTING_KEY, currentStarted, ctx.core.clock.now())
      env.detachStoppedWorkspaceViews(match.id, currentStarted)
    }
    const label = match.version !== undefined ? `${match.id}@${match.version}` : match.id
    ctx.core.onAudit({
      type: 'package_revoked_stopped',
      packageId: match.id,
      ...(match.version !== undefined ? { version: match.version } : {}),
      reason: match.entry.reason,
      revokedAt: match.entry.revokedAt,
    })
    ctx.core.onWarning(`已自动停止被官方目录紧急吊销的平台包 ${label}：${match.entry.reason}`, {
      packageId: match.id,
      ...(match.version !== undefined ? { version: match.version } : {}),
      reason: match.entry.reason,
      revokedAt: match.entry.revokedAt,
    })
  }
  ctx.emit('ginko:packages/changed', currentStarted)
  return stoppedIds
}
