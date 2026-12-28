/**
 * Tier B `packages`：平台包生命周期、官方签名商店（含 CRL 与通用 `nativeRuntimes`）、声明式只读三原语、
 * 伴生进程托管与官方进程内扩展模块（`extendsPackage`）编排（20 条能力，v0.6.0）。
 */
import { GinkoError } from '@ginko/browser-core'
import {
  isValidPackageId,
  normalizeStartedPackageIds,
  parsePackageDeepLink,
  type CommandName,
  type InstalledPackageView,
} from '@ginko/desktop-contracts'
import { invalidatePluginUiRootCache } from '../../../adapters/electron/plugin-protocol'
import { STARTED_PACKAGES_SETTING_KEY, type PluginObject } from '../../bedrock/api'
import { logRecord } from '../../diagnostics'
import {
  CompanionHost,
  resolveDefaultCompanionSearchRoots,
  resolveVerifiedExtensionModules,
  type CompanionHostOptions,
} from './companion-host'
import {
  bindCompanionCapabilities,
  ensureCompanionCollectGrantForBindings,
  installPackageEntityBindings,
  readLegacyBindingsJsonForPackage,
} from './primitives'
import {
  enforceCatalogRevocations,
  PackageRuntime,
  packagesRoot,
  replayStartedPackages,
  scanInstalledPackages,
  startPackageFromDisk,
} from './registry'
import { createPackageSkillsSyncer } from './skills-loader'
import { PackageStoreService, startSilentCatalogCheckTimer, type PackageStoreConfig } from './store'

export const PACKAGES_CAPABILITIES: readonly CommandName[] = [
  'pkg_start',
  'pkg_stop',
  'pkg_store_refresh',
  'pkg_store_preview',
  'pkg_install',
  'pkg_upgrade',
  'pkg_rollback',
  'pkg_uninstall',
  'pkg_feed_list',
  'pkg_feed_add',
  'pkg_feed_update',
  'pkg_feed_remove',
  'pkg_feed_reset_official',
  'platform_identityProbe',
  'platform_signedFetch',
  'platform_downloadFile',
  'rpa_companion_reportState',
  'rpa_companion_syncBindings',
  'rpa_companion_control',
  'rpa_companion_status',
]

const UPDATE_CHECK_INITIAL_DELAY_MS = 15_000
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

function assertValidPackageId(packageId: unknown): string {
  if (typeof packageId !== 'string' || !isValidPackageId(packageId)) {
    throw new GinkoError('INVALID_INPUT', `非法平台包 id：${String(packageId)}`)
  }
  return packageId
}

export type PackagesPluginConfig = {
  store?: PackageStoreConfig
  companion?: Partial<CompanionHostOptions>
}

export const packagesPlugin: PluginObject<PackagesPluginConfig | undefined> = {
  name: 'packages',
  inject: ['core', 'capabilities', 'entityResolvers', 'sessionHost', 'windowManager', 'projection'],
  apply(ctx, config) {
    let pluginDisposed = false
    let installedPackages: InstalledPackageView[] = []
    let store: PackageStoreService | undefined
    installPackageEntityBindings(ctx)
    const runtime = new PackageRuntime(() => ctx)
    const appPath = typeof ctx.core.paths.appPath === 'string' ? ctx.core.paths.appPath : ''

    const companionHost = new CompanionHost({
      userDataDir: ctx.core.paths.userDataDir,
      isPackaged: ctx.core.isPackaged !== false,
      getRunningPackage: (packageId) => runtime.getRunning(packageId),
      ...(config?.companion?.companionSearchRoots === undefined
        ? {
            getCompanionSearchRoots: () =>
              resolveDefaultCompanionSearchRoots({
                userDataDir: ctx.core.paths.userDataDir,
                packagesRootDir: packagesRoot(ctx),
                installedPackages,
                isPackaged: ctx.core.isPackaged !== false,
                appPath,
                ...(typeof process.resourcesPath === 'string' ? { resourcesPath: process.resourcesPath } : {}),
              }),
          }
        : {}),
      now: () => ctx.core.clock.now(),
      getLegacyBindingsJson: (packageId) => readLegacyBindingsJsonForPackage(ctx, packageId),
      getExtensionModulesForHost: (hostPackageId) =>
        resolveVerifiedExtensionModules(runtime.listRunningExtensionsFor(hostPackageId)),
      registerCapability: (definition) => ctx.capabilities.register(definition),
      hasRegisteredCapability: (id) => ctx.core.registry?.has(id) ?? false,
      getMcpHttpUrl: () => (ctx.core.paths.mcpHttpUrl ? ctx.core.paths.mcpHttpUrl : null),
      getPackageRegistryUrl: (packageId) =>
        store?.resolvePackageFeedUrl(packageId) ?? store?.getState().registryUrl ?? null,
      issuePairingToken: async (manifest) => {
        const created = ctx.core.pairing.create({
          displayName: manifest.displayName ?? `Companion:${manifest.companionId}`,
          harnessKind: 'companion',
        })
        ctx.core.grants.createCompanionHeartbeatGrant(created.pairing.clientId)
        ensureCompanionCollectGrantForBindings(ctx, runtime, created.pairing.clientId, manifest.packageId, false)
        return { clientId: created.pairing.clientId, token: created.token }
      },
      revokePairingToken: (clientId) => {
        try {
          ctx.core.pairing.revoke(clientId)
          for (const grant of ctx.core.grants.listForClient(clientId)) ctx.core.grants.revoke(grant.id)
        } catch {
          // 凭据已吊销或不存在
        }
      },
      onChanged: () => !pluginDisposed && ctx.windowManager.broadcastAll(),
      onWarning: (message, details) => !pluginDisposed && ctx.core.onWarning(message, details),
      onDiagnosticLog: (event, message, data) => {
        if (pluginDisposed) return
        ctx.core.logger?.write(
          logRecord({
            level: 'warn',
            subsystem: 'app.boot',
            event,
            msg: message,
            data,
          }),
        )
      },
      ...config?.companion,
    })

    const syncSkills = createPackageSkillsSyncer(
      ctx,
      () => installedPackages,
      () => pluginDisposed,
      runtime,
    )
    const mcp = ctx.get('mcpServer')
    ctx.effect(
      () => () => ((pluginDisposed = true), mcp?.syncPackageSkills?.([]), companionHost.dispose()),
      'packages.companionHost',
    )
    ctx.on('ginko:packages/changed', (ids) => (void companionHost.syncStartedPackages(ids), syncSkills(ids)))
    bindCompanionCapabilities(ctx, runtime, companionHost)

    const getStartedPackageIds = (): string[] => {
      const allowed = installedPackages.length > 0 ? new Set(installedPackages.map((item) => item.id)) : undefined
      return normalizeStartedPackageIds(ctx.core.store.getSetting(STARTED_PACKAGES_SETTING_KEY), allowed)
    }

    const detachStoppedWorkspaceViews = (id: string, _nextStarted: readonly string[]): void => {
      for (const state of ctx.windowManager.windows.values()) {
        if (state.viewMode.kind === 'workspace' && state.viewMode.packageId === id) {
          state.viewMode = { kind: 'browse' }
          ctx.windowManager.applyPlan(state.host.windowId)
        }
      }
    }

    const reloadUiViewsForPackage = (packageId: string): void => {
      invalidatePluginUiRootCache(packageId, ctx.core.paths.userDataDir)
      const wm = ctx.windowManager as { reloadPackageViews?: (pkgId: string) => void }
      wm.reloadPackageViews?.(packageId)
    }

    store = new PackageStoreService(ctx, runtime, {
      isPackaged: ctx.core.isPackaged ?? true,
      companionHost,
      onCatalogRefreshed: async (catalog) => {
        await enforceCatalogRevocations({
          ctx,
          catalog,
          runtime,
          companionHost,
          getStartedPackageIds,
          detachStoppedWorkspaceViews,
        })
        await config?.store?.onCatalogRefreshed?.(catalog)
      },
      ...(config?.store === undefined
        ? {}
        : Object.fromEntries(Object.entries(config.store).filter(([key]) => key !== 'onCatalogRefreshed'))),
    })

    const refreshInstalled = async (): Promise<InstalledPackageView[]> => {
      const catalog = store!.getState().catalog
      installedPackages = await scanInstalledPackages(packagesRoot(ctx), {
        ...(catalog === undefined ? {} : { catalog }),
        appVersion: ctx.core.appVersion,
        isPackaged: ctx.core.isPackaged !== false,
      })
      return installedPackages
    }

    const initialStarted = normalizeStartedPackageIds(ctx.core.store.getSetting(STARTED_PACKAGES_SETTING_KEY))
    void store
      .hydrateCache()
      .then(() => (pluginDisposed ? undefined : refreshInstalled()))
      .then(() =>
        pluginDisposed
          ? undefined
          : replayStartedPackages(ctx, runtime, initialStarted, () => {
              if (pluginDisposed) return
              void refreshInstalled().then(() => {
                if (pluginDisposed) return
                const ids = getStartedPackageIds()
                void companionHost.syncStartedPackages(ids)
                syncSkills(ids)
                ctx.windowManager.broadcastAll()
              })
            }),
      )
      .catch(() => undefined)

    const enableAutoCheck =
      config?.store?.autoCheck ?? (process.env['VITEST'] === undefined && process.env['GINKO_SELF_TEST'] !== '1')
    if (enableAutoCheck) {
      ctx.effect(
        () =>
          startSilentCatalogCheckTimer(UPDATE_CHECK_INITIAL_DELAY_MS, UPDATE_CHECK_INTERVAL_MS, () => {
            void store
              .refreshCatalog()
              .then(() => refreshInstalled())
              .then(() => ctx.windowManager.broadcastAll())
              .catch(() => undefined)
          }),
        'packages.autoUpdateCheck',
      )
    }

    ctx.on('ginko:tab/internal-link', (sessionId, action) => {
      const deepLink = parsePackageDeepLink(action)
      if (deepLink === null) return
      const windowId =
        ctx.windowManager.windowIdShowingSession(sessionId) ?? ctx.windowManager.focusedWindowId() ?? null
      if (windowId === null) return
      ctx.windowManager.sendUiCommand(windowId, {
        type: 'open-package-install',
        packageId: deepLink.packageId,
        ...(deepLink.version === undefined ? {} : { version: deepLink.version }),
      })
    })

    ctx.projection.contributeApp(() => ({
      installedPackages,
      packageStore: store.getState(),
      startedPackageIds: getStartedPackageIds(),
      companionStates: companionHost.snapshot(),
    }))

    // ── 平台包生命周期与官方商店能力绑定 ──────────────────────────────────

    const reloadAfterVersionSwitch = async (id: string, wasStarted: boolean): Promise<void> => {
      const extendsHost =
        runtime.getRunning(id)?.manifest.extendsPackage ?? installedPackages.find((p) => p.id === id)?.extendsPackage
      await refreshInstalled()
      reloadUiViewsForPackage(id)
      await companionHost.reloadPackage(id, wasStarted)
      if (extendsHost !== undefined && getStartedPackageIds().includes(extendsHost)) {
        await companionHost.reloadPackage(extendsHost, true)
      }
      ctx.emit('ginko:packages/changed', getStartedPackageIds())
    }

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
      const extendsHost =
        runtime.getRunning(id)?.manifest.extendsPackage ?? installedPackages.find((p) => p.id === id)?.extendsPackage
      if (extendsHost !== undefined && getStartedPackageIds().includes(extendsHost)) {
        companionHost.assertNoActiveTasksForPackage(extendsHost, '停止扩展包')
      }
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
        const nextState = await store!.refreshCatalog({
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
      preview: await store!.previewInstall(assertValidPackageId(input.packageId), input.version),
    }))

    ctx.capabilities.bind('pkg_install', async (input) => {
      const id = assertValidPackageId(input.packageId)
      const wasStarted = getStartedPackageIds().includes(id)
      const result = await store!.installOrUpgrade(id, input.version, {
        ...(input.expectedDirSha256 === undefined ? {} : { expectedDirSha256: input.expectedDirSha256 }),
        mode: 'install',
        isCurrentlyStarted: wasStarted,
      })
      if (wasStarted && result.upgradedFrom !== result.installed.activeVersion) {
        await reloadAfterVersionSwitch(id, true)
      } else {
        await refreshInstalled()
        reloadUiViewsForPackage(id)
      }
      ctx.core.onAudit({ type: 'package_installed', packageId: id, version: result.installed.activeVersion })
      ctx.windowManager.broadcastAll()
      return { ok: true, installed: result.installed }
    })

    ctx.capabilities.bind('pkg_upgrade', async (input) => {
      const id = assertValidPackageId(input.packageId)
      const wasStarted = getStartedPackageIds().includes(id)
      const result = await store!.installOrUpgrade(id, input.version, {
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
      const result = await store!.rollback(id, input.targetVersion, { isCurrentlyStarted: wasStarted })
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
      const extendsHost =
        runtime.getRunning(id)?.manifest.extendsPackage ?? installedPackages.find((p) => p.id === id)?.extendsPackage
      const currentBefore = getStartedPackageIds()
      if (extendsHost !== undefined && currentBefore.includes(id) && currentBefore.includes(extendsHost)) {
        companionHost.assertNoActiveTasksForPackage(extendsHost, '卸载扩展包')
      }
      await store!.uninstall(id)
      const current = getStartedPackageIds()
      const next = normalizeStartedPackageIds(current.filter((startedId) => startedId !== id))
      const wasStarted = current.includes(id)
      if (wasStarted) {
        ctx.core.store.setSetting(STARTED_PACKAGES_SETTING_KEY, next, ctx.core.clock.now())
        detachStoppedWorkspaceViews(id, next)
      }
      reloadUiViewsForPackage(id)
      await refreshInstalled()
      companionHost.refreshDiscovered()
      if (wasStarted && extendsHost !== undefined && next.includes(extendsHost)) {
        await companionHost.reloadPackage(extendsHost, true)
      }
      if (wasStarted) {
        ctx.emit('ginko:packages/changed', next)
      }
      ctx.core.onAudit({ type: 'package_uninstalled', packageId: id })
      ctx.windowManager.broadcastAll()
      return { ok: true }
    })

    ctx.capabilities.bind('pkg_feed_list', async () => store!.listFeeds())
    ctx.capabilities.bind('pkg_feed_add', async (input) => {
      const res = await store!.addFeed(input)
      ctx.core.onAudit({ type: 'package_feed_added', feedId: res.feed.id, trustMode: res.feed.trustMode })
      ctx.windowManager.broadcastAll()
      return res
    })
    ctx.capabilities.bind('pkg_feed_update', async (input) => {
      const res = await store!.updateFeed(input)
      await refreshInstalled()
      ctx.core.onAudit({ type: 'package_feed_updated', feedId: res.feed.id, trustMode: res.feed.trustMode })
      ctx.windowManager.broadcastAll()
      return res
    })
    ctx.capabilities.bind('pkg_feed_remove', async (input) => {
      const res = await store!.removeFeed(input)
      await refreshInstalled()
      ctx.core.onAudit({ type: 'package_feed_removed', feedId: input.feedId })
      ctx.windowManager.broadcastAll()
      return res
    })
    ctx.capabilities.bind('pkg_feed_reset_official', async () => {
      const res = await store!.resetOfficialFeed()
      await refreshInstalled()
      ctx.core.onAudit({ type: 'package_feed_reset_official', feedId: res.feed.id })
      ctx.windowManager.broadcastAll()
      return res
    })
  },
}
