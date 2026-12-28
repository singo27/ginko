/**
 * 商店变更操作实现：验签安装/升级热切、离线回滚与卸载（`decisions/0064`、`0033`）。
 * 预览与归属守卫见 `store-preview.ts`。
 */
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { GinkoError } from '@ginko/browser-core'
import { isAppVersionCompatible, type InstalledPackageView, type StoreCatalog } from '@ginko/desktop-contracts'
import { unpackGpkgSafely } from './archive'
import { assertPackageNotRevoked } from './crl'
import { loadPackageDirectory } from './loader'
import {
  activeRegistryEntryFor,
  activeVersionFor,
  readPackageRegistry,
  recordPackageHash,
  registryEntryFor,
  removePackageFromRegistry,
  setActivePackageVersion,
} from './registry'
import { listVersionDirectories, packagesRoot, startPackageFromDisk } from './start'
import {
  assertMetaMatchesTarget,
  fetchVerifiedMeta,
  fetchWithTimeout,
  mapStoreError,
  pruneOldVersions,
  readCatalogCache,
  resolveStoreTarget,
} from './store-helpers'
import {
  assertFeedOwnershipCompatible,
  assertNotLockedShowcase,
  buildFetchOptions,
  previewStoreInstall,
  resolveActionFeed,
  type StoreActionEnv,
  type StoreActionFeedContext,
} from './store-preview'

export { previewStoreInstall }
export type { StoreActionEnv, StoreActionFeedContext }

export async function installOrUpgradeFromStore(
  env: StoreActionEnv,
  catalog: StoreCatalog,
  packageId: string,
  version: string | undefined,
  options: { expectedDirSha256?: string; mode: 'install' | 'upgrade'; isCurrentlyStarted: boolean },
): Promise<{ installed: InstalledPackageView; upgradedFrom?: string }> {
  assertNotLockedShowcase(catalog, packageId)
  const { entry, target } = resolveStoreTarget(catalog, packageId, version, env.ctx.core.appVersion)
  const feedCtx = await resolveActionFeed(env, entry.feedId)
  assertPackageNotRevoked(catalog, entry.id, target.version, {
    feedId: feedCtx.feedId,
    trustMode: feedCtx.trustMode,
    ...(env.scopedRevoked === undefined ? {} : { scopedRevoked: env.scopedRevoked }),
  })
  if (entry.display.comingSoon === true) {
    throw new GinkoError('PACKAGE_INVALID', `平台包「${entry.display.name}」暂未开放安装，敬请期待`, {
      packageCode: 'PACKAGE_COMING_SOON',
    })
  }
  const appVersion = env.ctx.core.appVersion
  if (!isAppVersionCompatible(appVersion, target.minAppVersion)) {
    throw new GinkoError(
      'PACKAGE_INVALID',
      `平台包 ${entry.id}@${target.version} 需要 Ginko >= ${target.minAppVersion ?? ''}（当前 ${appVersion}）`,
      { packageCode: 'APP_VERSION_INCOMPATIBLE' },
    )
  }

  const root = packagesRoot(env.ctx)
  await mkdir(root, { recursive: true })
  const registryBefore = await readPackageRegistry(root)
  assertFeedOwnershipCompatible(registryBefore, entry.id, feedCtx.feedId, feedCtx.trustMode)

  const fetchOpts = buildFetchOptions(env, feedCtx)
  const meta = await fetchVerifiedMeta(env.fetchImpl, feedCtx.registryUrl, target, feedCtx.trustRoots, fetchOpts)
  assertMetaMatchesTarget(meta, entry.id, target)
  if (options.expectedDirSha256 !== undefined && meta.dirSha256 !== options.expectedDirSha256) {
    throw new GinkoError('PACKAGE_HASH_MISMATCH', '目标版本哈希与预览确认时不一致，已中止安装', {
      packageCode: 'DIR_HASH_MISMATCH',
    })
  }

  const previousVersion = activeVersionFor(registryBefore, entry.id)
  const packageKey = `${entry.id}@${target.version}`
  const finalDir = join(root, packageKey)

  if (existsSync(finalDir)) {
    const existing = await loadPackageDirectory(finalDir, meta.dirSha256).catch((err: unknown) => {
      throw mapStoreError(err)
    })
    if (existing.hash !== meta.dirSha256) {
      throw new GinkoError('PACKAGE_HASH_MISMATCH', `本机已有版本 ${packageKey} 哈希与签名目录不一致`, {
        packageCode: 'DIR_HASH_MISMATCH',
      })
    }
  } else {
    const artifactResp = await fetchWithTimeout(
      env.fetchImpl,
      `${feedCtx.registryUrl}/${target.artifactUrl}`,
      { Accept: 'application/octet-stream' },
      fetchOpts,
    )
    if (!artifactResp.ok) {
      throw new GinkoError('PACKAGE_INVALID', `下载平台包失败（HTTP ${artifactResp.status}）`, {
        packageCode: 'STORE_FETCH_FAILED',
      })
    }
    const archive = Buffer.from(await artifactResp.arrayBuffer())
    const tempDir = join(root, `.install-tmp-${packageKey}-${randomBytes(4).toString('hex')}`)
    const stagedPkgDir = join(tempDir, packageKey)
    try {
      await unpackGpkgSafely(archive, stagedPkgDir, {
        archiveSha256: meta.archiveSha256,
        dirSha256: meta.dirSha256,
      })
      await loadPackageDirectory(stagedPkgDir, meta.dirSha256)
      await rename(stagedPkgDir, finalDir)
    } catch (error) {
      throw mapStoreError(error)
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  const nowIso = new Date(env.ctx.core.clock.now()).toISOString()
  const registryAfter = await recordPackageHash(root, registryBefore, packageKey, meta.dirSha256, nowIso, {
    source: 'official-store',
    keyId: meta.keyId,
    installedAt: nowIso,
    feedId: feedCtx.feedId,
    trustMode: feedCtx.trustMode,
    setActive: true,
  })

  if (options.isCurrentlyStarted && previousVersion !== target.version) {
    try {
      await startPackageFromDisk(env.ctx, env.runtime, entry.id, target.version)
    } catch (error) {
      if (previousVersion !== undefined) {
        await setActivePackageVersion(root, registryAfter, entry.id, previousVersion).catch(() => undefined)
      }
      throw error
    }
  }

  await pruneOldVersions(root, registryAfter, entry.id, [
    target.version,
    ...(previousVersion === undefined ? [] : [previousVersion]),
  ])

  const installedList = await env.refreshUpdateCount(root)
  const installed = installedList.find((item) => item.id === entry.id)
  if (installed === undefined) {
    throw new GinkoError('PACKAGE_INVALID', `安装后未能加载平台包：${packageKey}`)
  }
  return {
    installed,
    ...(previousVersion === undefined ? {} : { upgradedFrom: previousVersion }),
  }
}

export async function rollbackInstalledPackage(
  env: StoreActionEnv,
  packageId: string,
  targetVersion: string,
  options: { isCurrentlyStarted: boolean },
): Promise<{ installed: InstalledPackageView; previousVersion?: string }> {
  const root = packagesRoot(env.ctx)
  const cached = await readCatalogCache(root)
  const registry = await readPackageRegistry(root)
  const existingEntry = activeRegistryEntryFor(registry, packageId)
  assertPackageNotRevoked(cached?.catalog, packageId, targetVersion, {
    ...(existingEntry?.feedId === undefined ? {} : { feedId: existingEntry.feedId }),
    ...(existingEntry?.trustMode === undefined ? {} : { trustMode: existingEntry.trustMode }),
    ...(cached?.scopedRevoked === undefined ? {} : { scopedRevoked: cached.scopedRevoked }),
  })
  const previousVersion = activeVersionFor(registry, packageId)
  const packageKey = `${packageId}@${targetVersion}`
  const targetDir = join(root, packageKey)
  if (!existsSync(targetDir)) {
    throw new GinkoError('NOT_FOUND', `本机未保留历史版本：${packageKey}`)
  }

  const expectedHash = registryEntryFor(registry, packageKey)?.hash
  await loadPackageDirectory(targetDir, expectedHash).catch((err: unknown) => {
    throw mapStoreError(err)
  })

  if (options.isCurrentlyStarted) {
    await startPackageFromDisk(env.ctx, env.runtime, packageId, targetVersion)
  }
  const latestRegistry = await readPackageRegistry(root)
  await setActivePackageVersion(root, latestRegistry, packageId, targetVersion)

  const installedList = await env.refreshUpdateCount(root)
  const installed = installedList.find((item) => item.id === packageId)
  if (installed === undefined) {
    throw new GinkoError('PACKAGE_INVALID', `回滚后未能读取平台包：${packageKey}`)
  }
  return {
    installed,
    ...(previousVersion === undefined ? {} : { previousVersion }),
  }
}

export async function uninstallInstalledPackage(env: StoreActionEnv, packageId: string): Promise<{ ok: true }> {
  const root = packagesRoot(env.ctx)
  const dirs = await listVersionDirectories(root, packageId)
  const registry = await readPackageRegistry(root)
  if (dirs.length === 0 && activeVersionFor(registry, packageId) === undefined) {
    throw new GinkoError('NOT_FOUND', `未安装平台包：${packageId}`)
  }

  const activeTasks = env.companionHost?.getActiveTasksForPackage(packageId) ?? []
  if (activeTasks.length > 0) {
    const planIds = activeTasks.map((task) => task.planId).join('、')
    throw new GinkoError(
      'CAPACITY',
      `平台包 ${packageId} 仍有 ${activeTasks.length} 个正在执行的采集/导入任务（${planIds}），请等待完成或暂停后再卸载`,
      { packageCode: 'ACTIVE_TASK_RUNNING', packageId, activeTasks },
    )
  }

  await env.companionHost?.stopForPackage(packageId, { remove: true })
  await env.runtime.stop(packageId)
  const removedKeys: string[] = []
  for (const entry of dirs) {
    await rm(join(root, entry.name), { recursive: true, force: true })
    removedKeys.push(entry.name)
  }
  await removePackageFromRegistry(root, registry, packageId, removedKeys)
  await env.refreshUpdateCount(root)
  return { ok: true }
}
