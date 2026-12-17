/**
 * Tier B `packages`：平台包生命周期、官方托管签名商店、宣言式只读三原语与伴生 RPA 托管桥（14 条能力）。
 *
 * 权威出处：`docs/decisions/0032`、`0048`、`0064`、`docs/design/03-packages/packages.md` §4 / §10.4。
 */
import type { Plugin } from '@ginko/cordis'
import { GinkoError } from '@ginko/browser-core'
import {
  isValidPackageId,
  normalizeStartedPackageIds,
  parsePackageDeepLink,
  type CommandName,
  type InstalledPackageView,
} from '@ginko/contracts'
import { STARTED_PACKAGES_SETTING_KEY } from '../../bedrock/api'
import { bindCompanionCapabilities, ensureCompanionCollectGrantForBindings } from './companion-capabilities'
import { resolveDefaultCompanionSearchRoots } from './companion-discovery'
import { CompanionHost, type CompanionHostOptions } from './companion-host'
import {
  installPackageEntityBindings,
  readLegacyBindingsJsonForPackage,
  syncPackageEntityBindings,
} from './entity-bindings'
import { scanInstalledPackages } from './installed'
import { replayStartedPackages } from './replay'
import { PackageRuntime } from './runtime'
import { packagesRoot, startPackageFromDisk } from './start'
import { PackageStoreService, type PackageStoreConfig } from './store'

export const PACKAGES_CAPABILITIES: readonly CommandName[] = [
  'pkg.start',
  'pkg.stop',
  'pkg.store.refresh',
  'pkg.store.preview',
  'pkg.install',
  'pkg.upgrade',
  'pkg.rollback',
  'pkg.uninstall',
  'platform.identityProbe',
  'platform.signedFetch',
  'platform.downloadFile',
  'rpa.companion.reportState',
  'rpa.companion.syncBindings',
  'rpa.companion.control',
  'rpa.companion.status',
]

const UPDATE_CHECK_INITIAL_DELAY_MS = 15_000
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

export type PackagesPluginConfig = {
  store?: PackageStoreConfig
  companion?: Partial<CompanionHostOptions>
}

function assertValidPackageId(packageId: unknown): string {
  if (typeof packageId !== 'string' || !isValidPackageId(packageId)) {
    throw new GinkoError('INVALID_INPUT', `非法平台包 id：${String(packageId)}`)
  }
  return packageId
}

export const packagesPlugin: Plugin.Object<PackagesPluginConfig | undefined> = {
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
      getPackageRegistryUrl: () => store?.getState().registryUrl ?? null,
      issuePairingToken: async (manifest) => {
        const created = ctx.core.pairing.create({
          displayName: manifest.displayName ?? `Companion:${manifest.companionId}`,
          harnessKind: 'generic',
        })
        ctx.core.grants.createCompanionHeartbeatGrant(created.pairing.clientId)
        ensureCompanionCollectGrantForBindings(ctx, runtime, created.pairing.clientId, manifest.packageId)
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
    ctx.effect(() => () => ((pluginDisposed = true), companionHost.dispose()), 'packages.companionHost')
    ctx.on('ginko:packages/changed', (startedIds) => void companionHost.syncStartedPackages(startedIds))
    bindCompanionCapabilities(ctx, runtime, companionHost)
    store = new PackageStoreService(ctx, runtime, {
      isPackaged: ctx.core.isPackaged ?? true,
      companionHost,
      ...config?.store,
    })

    const refreshInstalled = async (): Promise<InstalledPackageView[]> => {
      const catalog = store.getState().catalog
      installedPackages = await scanInstalledPackages(packagesRoot(ctx), {
        ...(catalog === undefined ? {} : { catalog }),
        appVersion: ctx.core.appVersion,
      })
      return installedPackages
    }

    const getStartedPackageIds = (): string[] => {
      const allowed = installedPackages.length > 0 ? new Set(installedPackages.map((item) => item.id)) : undefined
      return normalizeStartedPackageIds(ctx.core.store.getSetting(STARTED_PACKAGES_SETTING_KEY), allowed)
    }

    const detachStoppedWorkspaceViews = (id: string, nextStarted: readonly string[]): void => {
      for (const state of ctx.windowManager.windows.values()) {
        if (state.viewMode.kind === 'workspace' && state.viewMode.packageId === id) {
          state.viewMode = { kind: 'browse' }
          ctx.windowManager.applyPlan(state.host.windowId)
        }
        if (state.viewMode.kind === 'data' && nextStarted.length === 0) {
          state.viewMode = { kind: 'browse' }
          ctx.windowManager.applyPlan(state.host.windowId)
        }
      }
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
                void companionHost.syncStartedPackages(getStartedPackageIds())
                ctx.windowManager.broadcastAll()
              })
            }),
      )
      .catch(() => undefined)

    // 后台延迟 15s + 每 6h 静默检查官方目录更新（零影响启动 readyMs；测试态默认关闭）。
    const enableAutoCheck =
      config?.store?.autoCheck ?? (process.env['VITEST'] === undefined && process.env['GINKO_SELF_TEST'] !== '1')
    if (enableAutoCheck) {
      ctx.effect(() => {
        let interval: NodeJS.Timeout | undefined
        const runSilentCheck = (): void => {
          void store
            .refreshCatalog()
            .then(() => refreshInstalled())
            .then(() => ctx.windowManager.broadcastAll())
            .catch(() => undefined)
        }
        const initialTimer = setTimeout(() => {
          runSilentCheck()
          interval = setInterval(runSilentCheck, UPDATE_CHECK_INTERVAL_MS)
          interval.unref?.()
        }, UPDATE_CHECK_INITIAL_DELAY_MS)
        initialTimer.unref?.()
        return () => {
          clearTimeout(initialTimer)
          if (interval !== undefined) clearInterval(interval)
        }
      }, 'packages.autoUpdateCheck')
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

    ctx.capabilities.bind('pkg.start', async (input) => {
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

    ctx.capabilities.bind('pkg.stop', async (input) => {
      const id = assertValidPackageId(input.packageId)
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

    ctx.capabilities.bind('pkg.store.refresh', async (input) => {
      try {
        const nextState = await store.refreshCatalog({ force: input.force === true })
        await refreshInstalled()
        ctx.windowManager.broadcastAll()
        return { store: nextState }
      } catch (error) {
        ctx.windowManager.broadcastAll()
        throw error
      }
    })

    ctx.capabilities.bind('pkg.store.preview', async (input) => ({
      preview: await store.previewInstall(assertValidPackageId(input.packageId), input.version),
    }))

    const reloadAfterVersionSwitch = async (id: string, wasStarted: boolean): Promise<void> => {
      await refreshInstalled()
      await companionHost.reloadPackage(id, wasStarted)
      ctx.emit('ginko:packages/changed', getStartedPackageIds())
    }

    ctx.capabilities.bind('pkg.install', async (input) => {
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

    ctx.capabilities.bind('pkg.upgrade', async (input) => {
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

    ctx.capabilities.bind('pkg.rollback', async (input) => {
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

    ctx.capabilities.bind('pkg.uninstall', async (input) => {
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
  },
}
