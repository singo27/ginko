/**
 * `packages` 插件能力绑定（从 `packages/index.ts` 拆出，守 `check:host` 单文件 ≤350 行）。
 */
import type { Context } from '../../bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import { isValidPackageId, normalizeStartedPackageIds, type InstalledPackageView } from '@ginko/desktop-contracts'
import { STARTED_PACKAGES_SETTING_KEY } from '../../bedrock/api'
import type { CompanionHost } from './companion-host'
import { draftLocalPackage } from './draft'
import type { PackageRuntime } from './runtime'
import { startPackageFromDisk } from './start'
import type { PackageStoreService } from './store'
import { assertValidPackageId as checkPackageId } from './store-helpers'
import { trialLocalPackage } from './trial'

const assertValidPackageId = (packageId: unknown): string => checkPackageId(packageId, isValidPackageId)

export type BindPackageCommandsEnv = {
  ctx: Context
  runtime: PackageRuntime
  store: PackageStoreService
  companionHost: CompanionHost
  refreshInstalled: () => Promise<InstalledPackageView[]>
  getStartedPackageIds: () => string[]
  detachStoppedWorkspaceViews: (id: string, nextStarted: readonly string[]) => void
}

export function bindPackageLifecycleAndStoreCommands(env: BindPackageCommandsEnv): void {
  const { ctx, runtime, store, companionHost, refreshInstalled, getStartedPackageIds, detachStoppedWorkspaceViews } =
    env

  ctx.capabilities.bind('pkg_start', async (input) => {
    const id = assertValidPackageId(input.packageId)
    const started = await startPackageFromDisk(ctx, runtime, id)
    if (started === undefined) throw new GinkoError('NOT_FOUND', `未安装平台包：${id}（请先从插件商店安装）`)
    try {
      await refreshInstalled()
      const current = getStartedPackageIds()
      if (!current.includes(id)) {
        const next = normalizeStartedPackageIds([...current, id])
        ctx.core.store.setSetting(STARTED_PACKAGES_SETTING_KEY, next, ctx.core.clock.now())
        ctx.core.onAudit({ type: 'package_started', packageId: id })
        ctx.emit('ginko:packages/changed', next)
      }
      ctx.windowManager.broadcastAll()
    } catch (error) {
      await runtime.stop(id).catch(() => undefined)
      throw error
    }
    return { ok: true }
  })

  ctx.capabilities.bind('pkg_stop', async (input) => {
    const id = assertValidPackageId(input.packageId)
    companionHost.assertNoActiveTasksForPackage(id, '停止')
    await runtime.stop(id)
    const current = getStartedPackageIds()
    if (current.includes(id)) {
      const next = normalizeStartedPackageIds(current.filter((startedId) => startedId !== id))
      ctx.core.store.setSetting(STARTED_PACKAGES_SETTING_KEY, next, ctx.core.clock.now())
      ctx.core.onAudit({ type: 'package_stopped', packageId: id })
      ctx.emit('ginko:packages/changed', next)
      detachStoppedWorkspaceViews(id, next)
      ctx.windowManager.broadcastAll()
    }
    return { ok: true }
  })

  ctx.capabilities.bind('pkg_store_refresh', async (input) => {
    try {
      const nextState = await store.refreshCatalog({
        force: input.force === true,
        ...(input.feedId === undefined ? {} : { feedId: input.feedId }),
      })
      await refreshInstalled()
      ctx.windowManager.broadcastAll()
      return { store: nextState }
    } catch (error) {
      ctx.windowManager.broadcastAll()
      throw error
    }
  })

  ctx.capabilities.bind('pkg_store_preview', async (input) => ({
    preview: await store.previewInstall(assertValidPackageId(input.packageId), input.version),
  }))

  const reloadAfterVersionSwitch = async (id: string, wasStarted: boolean): Promise<void> => {
    await refreshInstalled()
    await companionHost.reloadPackage(id, wasStarted)
    ctx.emit('ginko:packages/changed', getStartedPackageIds())
  }

  ctx.capabilities.bind('pkg_install', async (input) => {
    const id = assertValidPackageId(input.packageId)
    const wasStarted = getStartedPackageIds().includes(id)
    const result = await store.installOrUpgrade(id, input.version, {
      ...(input.expectedDirSha256 === undefined ? {} : { expectedDirSha256: input.expectedDirSha256 }),
      mode: 'install',
      isCurrentlyStarted: wasStarted,
    })
    if (wasStarted && result.upgradedFrom !== result.installed.activeVersion) {
      await reloadAfterVersionSwitch(id, true)
    } else {
      await refreshInstalled()
    }
    ctx.core.onAudit({ type: 'package_installed', packageId: id, version: result.installed.activeVersion })
    ctx.windowManager.broadcastAll()
    return { ok: true, installed: result.installed }
  })

  ctx.capabilities.bind('pkg_upgrade', async (input) => {
    const id = assertValidPackageId(input.packageId)
    const wasStarted = getStartedPackageIds().includes(id)
    const result = await store.installOrUpgrade(id, input.version, {
      ...(input.expectedDirSha256 === undefined ? {} : { expectedDirSha256: input.expectedDirSha256 }),
      mode: 'upgrade',
      isCurrentlyStarted: wasStarted,
    })
    await reloadAfterVersionSwitch(id, wasStarted)
    ctx.core.onAudit({
      type: 'package_upgraded',
      packageId: id,
      version: result.installed.activeVersion,
      ...(result.upgradedFrom === undefined ? {} : { fromVersion: result.upgradedFrom }),
    })
    ctx.windowManager.broadcastAll()
    const { installed, upgradedFrom } = result
    return upgradedFrom === undefined ? { ok: true, installed } : { ok: true, installed, upgradedFrom }
  })

  ctx.capabilities.bind('pkg_rollback', async (input) => {
    const id = assertValidPackageId(input.packageId)
    const wasStarted = getStartedPackageIds().includes(id)
    const result = await store.rollback(id, input.targetVersion, { isCurrentlyStarted: wasStarted })
    await reloadAfterVersionSwitch(id, wasStarted)
    ctx.core.onAudit({
      type: 'package_rolled_back',
      packageId: id,
      version: result.installed.activeVersion,
      ...(result.previousVersion === undefined ? {} : { fromVersion: result.previousVersion }),
    })
    ctx.windowManager.broadcastAll()
    const { installed, previousVersion } = result
    return previousVersion === undefined ? { ok: true, installed } : { ok: true, installed, previousVersion }
  })

  ctx.capabilities.bind('pkg_uninstall', async (input) => {
    const id = assertValidPackageId(input.packageId)
    await store.uninstall(id)
    const current = getStartedPackageIds()
    const next = normalizeStartedPackageIds(current.filter((startedId) => startedId !== id))
    if (current.includes(id)) {
      ctx.core.store.setSetting(STARTED_PACKAGES_SETTING_KEY, next, ctx.core.clock.now())
      ctx.emit('ginko:packages/changed', next)
      detachStoppedWorkspaceViews(id, next)
    }
    await refreshInstalled()
    companionHost.refreshDiscovered()
    ctx.core.onAudit({ type: 'package_uninstalled', packageId: id })
    ctx.windowManager.broadcastAll()
    return { ok: true }
  })

  ctx.capabilities.bind('pkg_draft', async (input) => draftLocalPackage(ctx, input))
  ctx.capabilities.bind('pkg_trial', async (input) => trialLocalPackage(ctx, input))
}
