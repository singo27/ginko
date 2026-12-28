/**
 * 受控标签 `will-download` 外域三档隔离（`docs/design/02-control/security.md` S3）：
 * - 未借出人类 ① 标签：不干预，保持现有行为（含危险扩展名确认）；
 * - 受控标签（②/③ 或借出 ①）：
 *   1) 非 `http:`/`https:` 协议直接中止并审计；
 *   2) 绑定平台包的会话仅放行包声明的 `origins` 与 `download.allowedHosts`（含完整重定向链），
 *      未声明外域直接中止并审计 `download_blocked_unlisted_host`；
 *   3) 未绑定任何平台包的通用（`generic`）会话仅拦非 `http(s)`，保留既有危险文件确认。
 */
import type { DownloadItem, WebContents } from 'electron'
import type { Context } from '../../bedrock/api'
import { isAllowedNavigationUrl, tryNormalizeOrigin } from '@ginko/browser-core'

export const PKG_DOWNLOAD_POLICIES_SETTING_KEY = 'pkg.downloadPolicies'

export type PackageDownloadPolicy = {
  readonly origins?: readonly string[]
  readonly allowedHosts?: readonly string[]
}

export type ControlledDownloadPolicyOptions = {
  readonly resolvePackagePolicy?: (packageId: string) => PackageDownloadPolicy | null
}

export type ControlledDownloadDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false
      readonly reason: 'protocol' | 'unlisted_host'
      readonly url: string
      readonly host?: string
      readonly origin?: string
      readonly packageIds?: readonly string[]
    }

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function addNonEmpty(target: Set<string>, value: unknown): void {
  if (typeof value !== 'string') return
  const trimmed = value.trim()
  if (trimmed !== '') target.add(trimmed)
}

/** 收集会话已绑定的平台包 ID（兼容 `session.boundPackageId` / `session.platform` / `pkg.entityBindings` / 旧 `data.bindings`）。 */
export function collectBoundPackageIds(ctx: Context, sessionId: string): string[] {
  const ids = new Set<string>()
  try {
    const session = ctx.sessionHost?.sessions?.get?.(sessionId)
    if (session !== undefined) {
      addNonEmpty(ids, session.boundPackageId)
      if (typeof session.platform === 'string' && session.platform !== '' && session.platform !== 'generic') {
        addNonEmpty(ids, session.platform)
      }
    }
  } catch {
    // 会话不存在或精简测试夹具未建会话
  }

  const pkgBindings = ctx.core?.store?.getSetting?.('pkg.entityBindings')
  if (Array.isArray(pkgBindings)) {
    for (const item of pkgBindings) {
      if (!isRecord(item)) continue
      const matches =
        item['primarySessionId'] === sessionId ||
        (Array.isArray(item['sessionIds']) && item['sessionIds'].some((sid) => sid === sessionId))
      if (matches) addNonEmpty(ids, item['packageId'])
    }
  }

  const legacyBindings = ctx.core?.store?.getSetting?.('data.bindings')
  if (Array.isArray(legacyBindings)) {
    for (const item of legacyBindings) {
      if (!isRecord(item)) continue
      const adAccounts = Array.isArray(item['adAccounts']) ? item['adAccounts'] : []
      const matches =
        item['sessionId'] === sessionId || adAccounts.some((ad) => isRecord(ad) && ad['sessionId'] === sessionId)
      if (matches) addNonEmpty(ids, item['platform'])
    }
  }

  return [...ids]
}

function collectAllowedOriginsAndHosts(
  ctx: Context,
  packageIds: readonly string[],
  resolvePackagePolicy?: (packageId: string) => PackageDownloadPolicy | null,
): { allowedOrigins: Set<string>; allowedHosts: Set<string> } {
  const allowedOrigins = new Set<string>()
  const allowedHosts = new Set<string>()
  const storedRaw = ctx.core?.store?.getSetting?.(PKG_DOWNLOAD_POLICIES_SETTING_KEY)
  const storedMap = isRecord(storedRaw) ? storedRaw : null

  const absorb = (policy: PackageDownloadPolicy | null | undefined): void => {
    if (policy === null || policy === undefined) return
    if (Array.isArray(policy.origins)) {
      for (const raw of policy.origins) {
        if (typeof raw !== 'string') continue
        const normalized = tryNormalizeOrigin(raw)
        if (normalized !== null) allowedOrigins.add(normalized.toLowerCase())
      }
    }
    if (Array.isArray(policy.allowedHosts)) {
      for (const raw of policy.allowedHosts) {
        if (typeof raw !== 'string') continue
        const host = raw.trim().toLowerCase()
        if (host !== '') allowedHosts.add(host)
      }
    }
  }

  for (const pkgId of packageIds) {
    absorb(resolvePackagePolicy?.(pkgId))
    const storedEntry = storedMap?.[pkgId]
    if (isRecord(storedEntry)) {
      absorb({
        origins: Array.isArray(storedEntry['origins']) ? (storedEntry['origins'] as string[]) : [],
        allowedHosts: Array.isArray(storedEntry['allowedHosts']) ? (storedEntry['allowedHosts'] as string[]) : [],
      })
    }
  }

  return { allowedOrigins, allowedHosts }
}

function sessionHasControlledTab(ctx: Context, sessionId: string): boolean {
  const tabs = ctx.sessionHost?.tabs?.list?.(sessionId)
  if (!Array.isArray(tabs)) return false
  return tabs.some((tab) => tab.owner !== 'human' || tab.lend?.status === 'active')
}

/** 判定 `will-download` 是否命中受控标签安全策略（未借出人类 ① 标签放行；无 webContents 且有受控标签或绑包时 fail-closed）。 */
export function evaluateControlledDownload(
  ctx: Context,
  sessionId: string,
  item: Pick<DownloadItem, 'getURL'> & { getURLChain?: () => string[] },
  webContents?: Pick<WebContents, 'id'> | null,
  options?: ControlledDownloadPolicyOptions,
): ControlledDownloadDecision {
  const hasWebContentsId = webContents !== null && webContents !== undefined && typeof webContents.id === 'number'
  if (hasWebContentsId) {
    if (ctx.sessionHost?.isControlledWebContents?.(webContents.id) !== true) {
      return { allowed: true }
    }
  } else {
    const boundForFallback = collectBoundPackageIds(ctx, sessionId)
    if (boundForFallback.length === 0 && !sessionHasControlledTab(ctx, sessionId)) {
      return { allowed: true }
    }
  }

  const primaryUrl = typeof item.getURL === 'function' ? item.getURL() : ''
  const chain = typeof item.getURLChain === 'function' ? item.getURLChain() : []
  const urls = chain.length > 0 ? chain : [primaryUrl]

  for (const rawUrl of urls) {
    if (!isAllowedNavigationUrl(rawUrl)) {
      return { allowed: false, reason: 'protocol', url: rawUrl.slice(0, 2_048) }
    }
  }

  const boundPackageIds = collectBoundPackageIds(ctx, sessionId)
  if (boundPackageIds.length === 0) {
    return { allowed: true }
  }

  const { allowedOrigins, allowedHosts } = collectAllowedOriginsAndHosts(
    ctx,
    boundPackageIds,
    options?.resolvePackagePolicy,
  )

  for (const rawUrl of urls) {
    const parsed = new URL(rawUrl)
    const origin = parsed.origin.toLowerCase()
    const host = parsed.hostname.toLowerCase()
    const isHttpsDefaultPort = parsed.protocol === 'https:' && (parsed.port === '' || parsed.port === '443')
    if (!allowedOrigins.has(origin) && !(isHttpsDefaultPort && allowedHosts.has(host))) {
      return {
        allowed: false,
        reason: 'unlisted_host',
        url: rawUrl.slice(0, 2_048),
        host,
        origin,
        packageIds: boundPackageIds,
      }
    }
  }

  return { allowed: true }
}
