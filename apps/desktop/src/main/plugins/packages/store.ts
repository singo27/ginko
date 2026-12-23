/**
 * 官方托管签名插件商店服务门面（`decisions/0064`、`security.md` S8）。
 *
 * 维护目录状态、ETag 缓存、单调 `seq` 防降级与按 `packageId` 串行队列；
 * 具体安装/升级/回滚/卸载见 `store-install.ts`，底层验签与网络辅助见 `store-helpers.ts`。
 */
import type { Context } from '@ginko/cordis'
import { GinkoError } from '@ginko/browser-core'
import {
  DEFAULT_PACKAGE_REGISTRY_URL,
  DEFAULT_PACKAGE_STORE_WEB_URL,
  type InstalledPackageView,
  type PackageInstallPreview,
  type PackageStoreState,
  type StoreCatalog,
} from '@ginko/contracts'
import { parseStoreCatalog } from './catalog-validation'
import { scanInstalledPackages } from './installed'
import { mutatePackageRegistry } from './registry'
import type { PackageRuntime } from './runtime'
import { packagesRoot } from './start'
import {
  assertValidIdAndOptionalVersion,
  fetchWithTimeout,
  mapStoreError,
  readCatalogCache,
  trimTrailingSlash,
  writeCatalogCache,
  type StoreFetchFn,
} from './store-helpers'
import {
  installOrUpgradeFromStore,
  previewStoreInstall,
  rollbackInstalledPackage,
  uninstallInstalledPackage,
  type StoreActionEnv,
} from './store-install'
import { resolvePackageTrustRoots, verifyCatalogSignature, type PackageTrustRoots } from './trust-roots'

export type { StoreFetchFn } from './store-helpers'

export type PackageStoreConfig = {
  registryUrl?: string
  webStoreUrl?: string
  isPackaged?: boolean
  trustRoots?: PackageTrustRoots
  fetchImpl?: StoreFetchFn
  autoCheck?: boolean
  companionHost?: StoreActionEnv['companionHost']
  onCatalogRefreshed?: (catalog: StoreCatalog) => Promise<void>
}

export class PackageStoreService {
  private readonly ctx: Context
  private readonly runtime: PackageRuntime
  private readonly companionHost: StoreActionEnv['companionHost']
  private readonly onCatalogRefreshed?: (catalog: StoreCatalog) => Promise<void>
  private readonly registryUrl: string
  private readonly webStoreUrl: string
  private readonly trustRoots: PackageTrustRoots
  private readonly fetchImpl: StoreFetchFn
  private readonly locks = new Map<string, Promise<unknown>>()

  private state: PackageStoreState
  private cachedEtag: string | undefined

  constructor(ctx: Context, runtime: PackageRuntime, config: PackageStoreConfig = {}) {
    this.ctx = ctx
    this.runtime = runtime
    this.companionHost = config.companionHost
    if (config.onCatalogRefreshed !== undefined) this.onCatalogRefreshed = config.onCatalogRefreshed
    this.registryUrl = trimTrailingSlash(
      config.registryUrl ?? process.env['GINKO_PACKAGE_REGISTRY_URL'] ?? DEFAULT_PACKAGE_REGISTRY_URL,
    )
    this.webStoreUrl = trimTrailingSlash(
      config.webStoreUrl ?? process.env['GINKO_PACKAGE_STORE_WEB_URL'] ?? DEFAULT_PACKAGE_STORE_WEB_URL,
    )
    this.trustRoots = resolvePackageTrustRoots({
      isPackaged: config.isPackaged ?? true,
      ...(config.trustRoots === undefined ? {} : { configTrustRoots: config.trustRoots }),
    })
    this.fetchImpl = config.fetchImpl ?? ((url, init) => fetch(url, init))
    this.state = {
      status: 'idle',
      registryUrl: this.registryUrl,
      webStoreUrl: this.webStoreUrl,
      updateCount: 0,
    }
  }

  getState(): PackageStoreState {
    return this.state
  }

  async hydrateCache(): Promise<void> {
    const cached = await readCatalogCache(packagesRoot(this.ctx))
    if (cached === undefined) return
    this.cachedEtag = cached.etag
    const installed = await scanInstalledPackages(packagesRoot(this.ctx), {
      catalog: cached.catalog,
      appVersion: this.ctx.core.appVersion,
    })
    this.state = {
      status: 'ready',
      registryUrl: this.registryUrl,
      webStoreUrl: this.webStoreUrl,
      lastCheckedAt: cached.checkedAt,
      catalogSeq: cached.catalog.seq,
      updateCount: installed.filter((pkg) => pkg.hasUpdate).length,
      catalog: cached.catalog,
    }
  }

  async refreshCatalog(options: { force?: boolean } = {}): Promise<PackageStoreState> {
    const previousCatalog = this.state.catalog
    this.state = { ...this.state, status: 'loading', errorMessage: undefined }
    try {
      const headers: Record<string, string> = { Accept: 'application/json' }
      if (options.force !== true && this.cachedEtag !== undefined && previousCatalog !== undefined) {
        headers['If-None-Match'] = this.cachedEtag
      }

      const catalogResp = await fetchWithTimeout(this.fetchImpl, `${this.registryUrl}/catalog.json`, headers)
      const nowIso = new Date(this.ctx.core.clock.now()).toISOString()

      if (catalogResp.status === 304 && previousCatalog !== undefined) {
        await this.onCatalogRefreshed?.(previousCatalog)
        const installed = await scanInstalledPackages(packagesRoot(this.ctx), {
          catalog: previousCatalog,
          appVersion: this.ctx.core.appVersion,
        })
        this.state = {
          status: 'ready',
          registryUrl: this.registryUrl,
          webStoreUrl: this.webStoreUrl,
          lastCheckedAt: nowIso,
          catalogSeq: previousCatalog.seq,
          updateCount: installed.filter((pkg) => pkg.hasUpdate).length,
          catalog: previousCatalog,
        }
        return this.state
      }

      if (!catalogResp.ok) {
        throw new GinkoError('PACKAGE_INVALID', `无法拉取官方插件目录（HTTP ${catalogResp.status}）`, {
          packageCode: 'STORE_FETCH_FAILED',
        })
      }

      const catalogBytes = Buffer.from(await catalogResp.arrayBuffer())
      const sigResp = await fetchWithTimeout(this.fetchImpl, `${this.registryUrl}/catalog.json.sig`, {
        Accept: 'application/json',
      })
      if (!sigResp.ok) {
        throw new GinkoError('PACKAGE_INVALID', `官方插件目录缺少签名文件（HTTP ${sigResp.status}）`, {
          packageCode: 'SIGNATURE_MISSING',
        })
      }
      verifyCatalogSignature(catalogBytes, JSON.parse(await sigResp.text()) as unknown, this.trustRoots)

      const catalog = parseStoreCatalog(JSON.parse(catalogBytes.toString('utf8')) as unknown)
      const root = packagesRoot(this.ctx)
      await mutatePackageRegistry(root, (registry) => {
        if (catalog.seq < registry.lastCatalogSeq) {
          throw new GinkoError(
            'PACKAGE_INVALID',
            `检测到插件目录序号回滚（收到 seq=${catalog.seq}，本地已见 seq=${registry.lastCatalogSeq}），已拒绝`,
            { packageCode: 'CATALOG_ROLLBACK' },
          )
        }
        if (catalog.seq === registry.lastCatalogSeq) return registry
        return Object.freeze({
          version: registry.version,
          lastCatalogSeq: catalog.seq,
          activeVersions: registry.activeVersions,
          packages: registry.packages,
        })
      })

      const etag = catalogResp.headers.get('etag') ?? undefined
      this.cachedEtag = etag
      await writeCatalogCache(root, { ...(etag === undefined ? {} : { etag }), checkedAt: nowIso, catalog })
      await this.onCatalogRefreshed?.(catalog)

      const installed = await scanInstalledPackages(root, {
        catalog,
        appVersion: this.ctx.core.appVersion,
      })
      this.state = {
        status: 'ready',
        registryUrl: this.registryUrl,
        webStoreUrl: this.webStoreUrl,
        lastCheckedAt: nowIso,
        catalogSeq: catalog.seq,
        updateCount: installed.filter((pkg) => pkg.hasUpdate).length,
        catalog,
      }
      return this.state
    } catch (error) {
      const mapped = mapStoreError(error)
      this.state = { ...this.state, status: 'error', errorMessage: mapped.message }
      throw mapped
    }
  }

  async previewInstall(packageId: string, version?: string): Promise<PackageInstallPreview> {
    assertValidIdAndOptionalVersion(packageId, version)
    const catalog = await this.ensureCatalog()
    return previewStoreInstall(this.actionEnv(), catalog, packageId, version)
  }

  async installOrUpgrade(
    packageId: string,
    version: string | undefined,
    options: { expectedDirSha256?: string; mode: 'install' | 'upgrade'; isCurrentlyStarted: boolean },
  ): Promise<{ installed: InstalledPackageView; upgradedFrom?: string }> {
    assertValidIdAndOptionalVersion(packageId, version)
    return this.serialized(packageId, async () => {
      const catalog = await this.ensureCatalog()
      return installOrUpgradeFromStore(this.actionEnv(), catalog, packageId, version, options)
    })
  }

  async rollback(
    packageId: string,
    targetVersion: string,
    options: { isCurrentlyStarted: boolean },
  ): Promise<{ installed: InstalledPackageView; previousVersion?: string }> {
    assertValidIdAndOptionalVersion(packageId, targetVersion)
    return this.serialized(packageId, () =>
      rollbackInstalledPackage(this.actionEnv(), packageId, targetVersion, options),
    )
  }

  async uninstall(packageId: string): Promise<{ ok: true }> {
    assertValidIdAndOptionalVersion(packageId, undefined)
    return this.serialized(packageId, () => uninstallInstalledPackage(this.actionEnv(), packageId))
  }

  private actionEnv(): StoreActionEnv {
    return {
      ctx: this.ctx,
      runtime: this.runtime,
      ...(this.companionHost === undefined ? {} : { companionHost: this.companionHost }),
      registryUrl: this.registryUrl,
      trustRoots: this.trustRoots,
      fetchImpl: this.fetchImpl,
      refreshUpdateCount: (root) => this.refreshUpdateCount(root),
    }
  }

  private async ensureCatalog(): Promise<StoreCatalog> {
    if (this.state.catalog !== undefined) return this.state.catalog
    const next = await this.refreshCatalog()
    if (next.catalog === undefined) {
      throw new GinkoError('PACKAGE_INVALID', '官方插件目录不可用，请检查网络后重试', {
        packageCode: 'STORE_UNAVAILABLE',
      })
    }
    return next.catalog
  }

  private async refreshUpdateCount(root: string): Promise<InstalledPackageView[]> {
    const installed = await scanInstalledPackages(root, {
      ...(this.state.catalog === undefined ? {} : { catalog: this.state.catalog }),
      appVersion: this.ctx.core.appVersion,
    })
    this.state = {
      ...this.state,
      updateCount: installed.filter((pkg) => pkg.hasUpdate).length,
    }
    return installed
  }

  private serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve()
    const run = previous.then(fn, fn)
    const settled = run.then(
      () => undefined,
      () => undefined,
    )
    this.locks.set(key, settled)
    void settled.finally(() => {
      if (this.locks.get(key) === settled) this.locks.delete(key)
    })
    return run
  }
}
