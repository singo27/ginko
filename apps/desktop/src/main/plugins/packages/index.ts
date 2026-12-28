/**
 * Tier B `packages`：平台包生命周期、官方托管签名商店（含 CRL）、M3 草稿/试跑、声明式只读三原语与伴生 RPA 托管桥（17 条能力）。
 *
 * 权威出处：`docs/decisions/0032`、`0048`、`0064`、`docs/design/03-packages/packages.md` §4 / §10.4。
 */
import type { PluginObject } from '../../bedrock/api'
import {
  normalizeStartedPackageIds,
  parsePackageDeepLink,
  type CommandName,
  type InstalledPackageView,
  type PackageFeedTrustMode,
} from '@ginko/desktop-contracts'
import { STARTED_PACKAGES_SETTING_KEY } from '../../bedrock/api'
import { bindPackageLifecycleAndStoreCommands } from './bind-package-commands'
import { bindCompanionCapabilities, ensureCompanionCollectGrantForBindings } from './companion-capabilities'
import { resolveDefaultCompanionSearchRoots } from './companion-discovery'
import { CompanionHost, type CompanionHostOptions } from './companion-host'
import { enforceCatalogRevocations } from './crl'
import {
  installPackageEntityBindings,
  readLegacyBindingsJsonForPackage,
  syncPackageEntityBindings,
} from './entity-bindings'
import { scanInstalledPackages } from './installed'
import { replayStartedPackages } from './replay'
import { PackageRuntime } from './runtime'
import { createPackageSkillsSyncer } from './skills-loader'
import { packagesRoot } from './start'
import { PackageStoreService, type PackageStoreConfig } from './store'
import { startSilentCatalogCheckTimer } from './store-helpers'

export const PACKAGES_CAPABILITIES: readonly CommandName[] = [
  'pkg_start',
  'pkg_stop',
  'pkg_store_refresh',
  'pkg_store_preview',
  'pkg_install',
  'pkg_upgrade',
  'pkg_rollback',
  'pkg_uninstall',
  'pkg_draft',
  'pkg_trial',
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
    const getPackageTrustMode = (packageId: string): PackageFeedTrustMode | undefined => {
      const item = installedPackages.find((pkg) => pkg.id === packageId)
      if (item?.trustMode !== undefined) return item.trustMode
      return item?.source === 'official-store' ? 'official' : undefined
    }
    const getPeerTargetPackageId = (packageId: string): string | undefined =>
      runtime.getRunning(packageId)?.manifest.peerAccess?.targetPackageId ??
      installedPackages.find((pkg) => pkg.id === packageId)?.peerAccess?.targetPackageId
    const appPath = typeof ctx.core.paths.appPath === 'string' ? ctx.core.paths.appPath : ''
    const companionHost = new CompanionHost({
      userDataDir: ctx.core.paths.userDataDir,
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
      onEntityBindingsReport: (packageId, bindings) => syncPackageEntityBindings(ctx, packageId, bindings),
      registerCapability: (definition) => ctx.capabilities.register(definition),
      hasRegisteredCapability: (id) => ctx.core.registry?.has(id) ?? false,
      getMcpHttpUrl: () => (ctx.core.paths.mcpHttpUrl ? ctx.core.paths.mcpHttpUrl : null),
      getPackageRegistryUrl: (packageId) =>
        store?.resolvePackageFeedUrl(packageId) ?? store?.getState().registryUrl ?? null,
      getPeerTargetPackageId,
      issuePairingToken: async (manifest) => {
        const created = ctx.core.pairing.create({
          displayName: manifest.displayName ?? `Companion:${manifest.companionId}`,
          harnessKind: 'companion',
        })
        ctx.core.grants.createCompanionHeartbeatGrant(created.pairing.clientId)
        ensureCompanionCollectGrantForBindings(
          ctx,
          runtime,
          created.pairing.clientId,
          manifest.packageId,
          undefined,
          false,
          getPackageTrustMode,
        )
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
    bindCompanionCapabilities(ctx, runtime, companionHost, { getPackageTrustMode })
    const getStartedPackageIds = (): string[] => {
      const allowed = installedPackages.length > 0 ? new Set(installedPackages.map((item) => item.id)) : undefined
      return normalizeStartedPackageIds(ctx.core.store.getSetting(STARTED_PACKAGES_SETTING_KEY), allowed)
    }

    const detachStoppedWorkspaceViews = (id: string, nextStarted: readonly string[]): void => {
      for (const state of ctx.windowManager.windows.values()) {
        if (
          (state.viewMode.kind === 'workspace' && state.viewMode.packageId === id) ||
          (state.viewMode.kind === 'data' && nextStarted.length === 0)
        ) {
          state.viewMode = { kind: 'browse' }
          ctx.windowManager.applyPlan(state.host.windowId)
        }
      }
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

    // 后台延迟 15s + 每 6h 静默检查官方目录更新（零影响启动 readyMs；测试态默认关闭）。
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
      packageGraphs: runtime.snapshot(),
      companionStates: companionHost.snapshot(),
    }))

    bindPackageLifecycleAndStoreCommands({
      ctx,
      runtime,
      store,
      companionHost,
      refreshInstalled,
      getStartedPackageIds,
      detachStoppedWorkspaceViews,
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
