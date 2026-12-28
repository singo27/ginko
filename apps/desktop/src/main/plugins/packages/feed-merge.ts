/**
 * 多签名订阅源目录合并、同信任域橱窗解锁与分域 CRL 规则（`0033` §2.1 / §2.2）。
 *
 * 安全不变量：
 * 1. `official` 源的 `private` 橱窗条目（`versions: []`）**仅可**由另一 `trustMode === 'official'` 源
 *    （内置官方公钥验签且 `author.id` 一致）解锁并锁定归属 `feedId`；
 * 2. **严禁**任何 `custom-key` 源劫持、覆写、遮蔽或解锁官方目录中的任一 `packageId`；
 * 3. 官方 CRL 拉闸所有官方签名包；`custom-key` 源 CRL 仅拉闸本源包（绝不跨源影响官方或其它自定义源）。
 */
import {
  OFFICIAL_PUBLIC_FEED_ID,
  type PackageFeedConfig,
  type PackageFeedTrustMode,
  type StoreCatalog,
  type StorePackageEntry,
  type StoreRevokedEntry,
} from '@ginko/desktop-contracts'

export type ScopedRevokedEntry = StoreRevokedEntry & {
  readonly scopeTrustMode: PackageFeedTrustMode
  readonly scopeFeedId?: string
}

export type FeedCatalogSnapshot = {
  readonly feedId: string
  readonly trustMode: PackageFeedTrustMode
  readonly etag?: string
  readonly checkedAt: string
  readonly catalog: StoreCatalog
}

export type MergedCatalogResult = {
  readonly catalog: StoreCatalog
  readonly scopedRevoked: readonly ScopedRevokedEntry[]
  readonly warnings: readonly string[]
}

export function isPrivateShowcaseEntry(entry: StorePackageEntry): boolean {
  return entry.access === 'private' && entry.versions.length === 0
}

/** 排序订阅源合并优先级：`official-public` 最先，其次其它 `official` 源，最后 `custom-key` 源。 */
export function orderFeedsForMerge(feeds: readonly PackageFeedConfig[]): PackageFeedConfig[] {
  const officialPublic: PackageFeedConfig[] = []
  const otherOfficial: PackageFeedConfig[] = []
  const customKey: PackageFeedConfig[] = []
  for (const feed of feeds) {
    if (feed.id === OFFICIAL_PUBLIC_FEED_ID) officialPublic.push(feed)
    else if (feed.trustMode === 'official') otherOfficial.push(feed)
    else customKey.push(feed)
  }
  return [...officialPublic, ...otherOfficial, ...customKey]
}

/** 按分域规则查询某包/版本是否命中吊销列表（官方 CRL 管全部官方包，custom-key CRL 仅管本源包）。 */
export function findScopedRevokedEntry(
  scopedRevoked: readonly ScopedRevokedEntry[] | undefined,
  target: {
    packageId: string
    version?: string
    feedId?: string
    trustMode?: PackageFeedTrustMode
  },
): ScopedRevokedEntry | undefined {
  if (scopedRevoked === undefined || scopedRevoked.length === 0) return undefined
  for (const entry of scopedRevoked) {
    if (entry.id !== target.packageId) continue
    if (entry.version !== undefined && (target.version === undefined || entry.version !== target.version)) {
      continue
    }
    if (entry.scopeTrustMode === 'official') {
      if (target.trustMode === 'official' || target.trustMode === undefined) return entry
      continue
    }
    if (
      entry.scopeTrustMode === 'custom-key' &&
      target.trustMode === 'custom-key' &&
      target.feedId !== undefined &&
      target.feedId === entry.scopeFeedId
    ) {
      return entry
    }
  }
  return undefined
}

/**
 * 合并多个已验签订阅源目录：
 * - `officialProtectedIds` 保护官方公开源（即便本次暂未刷新成功，也保留缓存保护）中的所有 `packageId`；
 * - 返回合成后的 `StoreCatalog` 与带作用域的 `scopedRevoked`。
 */
export function mergeFeedCatalogs(
  orderedFeeds: readonly PackageFeedConfig[],
  snapshotsByFeed: ReadonlyMap<string, FeedCatalogSnapshot>,
  options: { extraOfficialProtectedIds?: ReadonlySet<string> } = {},
): MergedCatalogResult {
  const mergedById = new Map<string, StorePackageEntry>()
  const officialProtectedIds = new Set<string>(options.extraOfficialProtectedIds ?? [])
  const warnings: string[] = []
  const scopedRevoked: ScopedRevokedEntry[] = []
  const seenOfficialRevoked = new Set<string>()
  const seenCustomRevoked = new Set<string>()

  let latestPublishedAt = ''
  let officialPublicSeq = 0
  let maxSeq = 0

  for (const feed of orderedFeeds) {
    if (!feed.enabled) continue
    const snap = snapshotsByFeed.get(feed.id)
    if (snap === undefined || snap.trustMode !== feed.trustMode) continue
    const { catalog } = snap

    if (catalog.publishedAt > latestPublishedAt) latestPublishedAt = catalog.publishedAt
    if (feed.id === OFFICIAL_PUBLIC_FEED_ID) officialPublicSeq = catalog.seq
    if (catalog.seq > maxSeq) maxSeq = catalog.seq

    // 1. 收集分域 CRL
    for (const rev of catalog.revoked ?? []) {
      const verKey = `${rev.id}@${rev.version ?? '*'}`
      if (feed.trustMode === 'official') {
        if (!seenOfficialRevoked.has(verKey)) {
          seenOfficialRevoked.add(verKey)
          scopedRevoked.push({ ...rev, scopeTrustMode: 'official' })
        }
      } else {
        const scopedKey = `${feed.id}::${verKey}`
        if (!seenCustomRevoked.has(scopedKey)) {
          seenCustomRevoked.add(scopedKey)
          scopedRevoked.push({ ...rev, scopeTrustMode: 'custom-key', scopeFeedId: feed.id })
        }
      }
    }

    // 2. 合并包条目（强制同信任域解锁与防自定义源劫持）
    for (const pkg of catalog.packages) {
      if (feed.trustMode === 'official') {
        officialProtectedIds.add(pkg.id)
        const existing = mergedById.get(pkg.id)
        if (existing === undefined) {
          mergedById.set(pkg.id, { ...pkg, feedId: feed.id, trustMode: 'official' })
          continue
        }
        if (existing.trustMode === 'official' && isPrivateShowcaseEntry(existing)) {
          if (pkg.versions.length === 0) continue
          const showcaseAuthorId = existing.author?.id
          const unlockAuthorId = pkg.author?.id
          if (showcaseAuthorId === undefined || unlockAuthorId !== showcaseAuthorId) {
            warnings.push(`官方私有源「${feed.id}」的包 ${pkg.id} 作者标识不匹配，已拒绝解锁官方橱窗`)
            continue
          }
          mergedById.set(pkg.id, {
            ...pkg,
            access: pkg.access ?? 'private',
            feedId: feed.id,
            trustMode: 'official',
          })
          continue
        }
        // 已由更优先的官方源提供可安装版本，保持先到先得
        continue
      }

      // trustMode === 'custom-key'：严禁劫持/覆写/遮蔽/解锁任何官方包或已声明包
      if (officialProtectedIds.has(pkg.id)) {
        warnings.push(`自定义源「${feed.id}」试图声明官方目录中的包 ${pkg.id}，已拒绝`)
        continue
      }
      if (mergedById.has(pkg.id)) {
        warnings.push(`自定义源「${feed.id}」与其它订阅源存在重名包 ${pkg.id}，已忽略`)
        continue
      }
      mergedById.set(pkg.id, { ...pkg, feedId: feed.id, trustMode: 'custom-key' })
    }
  }

  // 合成暴露给通用消费者的 catalog.revoked：
  // 始终包含全部官方 CRL；自定义源 CRL 仅在其吊销的包确实归属该源（非官方保护包）时投影进扁平列表。
  const flatRevoked: StoreRevokedEntry[] = []
  const seenFlat = new Set<string>()
  for (const rev of scopedRevoked) {
    const key = `${rev.id}@${rev.version ?? '*'}`
    if (rev.scopeTrustMode === 'official') {
      if (!seenFlat.has(key)) {
        seenFlat.add(key)
        flatRevoked.push({
          id: rev.id,
          ...(rev.version === undefined ? {} : { version: rev.version }),
          reason: rev.reason,
          revokedAt: rev.revokedAt,
        })
      }
      continue
    }
    if (officialProtectedIds.has(rev.id)) continue
    const owner = mergedById.get(rev.id)
    if (owner !== undefined && (owner.trustMode !== 'custom-key' || owner.feedId !== rev.scopeFeedId)) continue
    if (!seenFlat.has(key)) {
      seenFlat.add(key)
      flatRevoked.push({
        id: rev.id,
        ...(rev.version === undefined ? {} : { version: rev.version }),
        reason: rev.reason,
        revokedAt: rev.revokedAt,
      })
    }
  }

  const packages = [...mergedById.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const catalog: StoreCatalog = {
    schemaVersion: 1,
    seq: officialPublicSeq > 0 ? officialPublicSeq : maxSeq,
    publishedAt: latestPublishedAt || new Date(0).toISOString(),
    packages,
    ...(flatRevoked.length === 0 ? {} : { revoked: flatRevoked }),
  }
  return { catalog, scopedRevoked, warnings }
}
