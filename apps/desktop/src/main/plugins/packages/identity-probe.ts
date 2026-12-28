/**
 * 平台只读身份与健康探针（`platform_identityProbe`，`docs/design/03-packages/companion-rpa.md` §3）。
 *
 * 纪律（守 I20 / I26）：
 * - 仅返回健康态闭集（`valid | expired | challenge | unknown`）、CSRF Cookie 存在性（布尔，**绝不返明文**）与脱敏身份键；
 * - 任何无法确证的链路一律 fail-closed 返回 `health: 'unknown'`，绝不静默放行。
 */
import type { Context } from '../../bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import type {
  PlatformIdentityHealth,
  PlatformIdentityProbeInput,
  PlatformIdentityProbeOutput,
  PlatformSignedFetchInput,
  PlatformSignedFetchOutput,
} from '@ginko/desktop-contracts'
import type { LoadedPackage } from './loader'
import type { ResolvedSignedFetchTab, SignedFetchCaller } from './signed-fetch'

const CHALLENGE_URL_RE = /captcha|verify|challenge|\brisk\b|security/i
const LOGIN_URL_RE = /login|passport|signin|\bsso\b/i

export type IdentityProbeTabInfo = {
  readonly tabId: string
  readonly url: string
}

export type IdentityProbeWriteback = {
  readonly health: Exclude<PlatformIdentityHealth, 'unknown'>
  readonly identityFingerprint: string
}

export type IdentityProbeDeps = {
  readonly getRunningPackage: (packageId: string) => LoadedPackage | undefined
  readonly resolveProbeTab: (
    sessionId: string,
    caller: SignedFetchCaller,
    explicitTabId?: string,
  ) => IdentityProbeTabInfo | null
  readonly hasCsrfCookie: (sessionId: string, origins: readonly string[]) => Promise<boolean>
  readonly invokeSignedFetch: (
    input: PlatformSignedFetchInput,
    caller: SignedFetchCaller,
  ) => Promise<PlatformSignedFetchOutput>
  readonly now: () => number
  readonly withSessionLock?: <T>(sessionId: string, fn: () => Promise<T>) => Promise<T>
  readonly onProbeResult?: (sessionId: string, result: IdentityProbeWriteback) => void
}

/** 从真实探测产出的脱敏身份字段构造确定性 `identityFingerprint`（无可用身份键时返回 `'unknown'`）。 */
export function buildProbeIdentityFingerprint(
  packageId: string,
  identity: PlatformIdentityProbeOutput['identity'],
): string {
  if (identity === undefined) return 'unknown'
  const parts: string[] = []
  if (identity.shopId !== undefined) parts.push(`shop:${identity.shopId}`)
  if (identity.accountId !== undefined) parts.push(`account:${identity.accountId}`)
  if (identity.advertiserId !== undefined) parts.push(`advertiser:${identity.advertiserId}`)
  if (parts.length === 0) {
    if (identity.shopName !== undefined) parts.push(`shopName:${identity.shopName}`)
    if (identity.accountName !== undefined) parts.push(`accountName:${identity.accountName}`)
    if (identity.advertiserName !== undefined) parts.push(`advertiserName:${identity.advertiserName}`)
  }
  return parts.length > 0 ? `${packageId}:${parts.join('|')}` : 'unknown'
}

/**
 * 将一次真实探测结果回写至 `SessionRegistry.applyProbeResult` 并广播壳层快照（守 I26）：
 * - 若会话仍为 `generic` 且尚未实体锁定，按 `session-model.md` §4 首匹配回填 `platform`/`boundPackageId`；
 * - 若会话已实体锁定且仍为 `generic`，跳过健康回写（不阻断探测本身）。
 */
export function applyIdentityProbeWriteback(
  ctx: Context,
  sessionId: string,
  packageId: string,
  probe: IdentityProbeWriteback,
): void {
  const sessions = ctx.sessionHost.sessions
  if (!sessions.has(sessionId)) return
  let current = sessions.get(sessionId)
  if (current.platform === 'generic') {
    if (sessions.isBound(sessionId)) return
    try {
      current = sessions.update(sessionId, { platform: packageId, boundPackageId: packageId })
    } catch {
      return
    }
  }
  if (current.platform === 'generic') return
  sessions.applyProbeResult(sessionId, probe)
  ctx.windowManager.broadcastAll()
}

/** 按会话与调用方权限解析可用于 `platform_identityProbe` 的目标标签（守 I4 禁触未借出人类标签）。 */
export function resolveProbeTabForSession(
  ctx: Context,
  origins: readonly string[],
  resolveTab: (tabId: string) => ResolvedSignedFetchTab | null,
  sessionId: string,
  caller: SignedFetchCaller,
  explicitTabId?: string,
): IdentityProbeTabInfo | null {
  const originSet = new Set(origins)
  const matchesPackageOrigin = (href: string): boolean => {
    try {
      return originSet.has(new URL(href).origin)
    } catch {
      return false
    }
  }
  if (explicitTabId !== undefined) {
    const meta = resolveTab(explicitTabId)
    if (meta === null) return null
    if (meta.sessionId !== sessionId) {
      throw new GinkoError('INVALID_INPUT', 'tabId 不属于目标 sessionId', { tabId: explicitTabId, sessionId })
    }
    if (caller.kind === 'client') {
      const cid = caller.clientId
      const isOwned = meta.owner === 'client' && cid !== undefined && meta.ownerClientId === cid
      const isLent =
        meta.owner === 'human' && cid !== undefined && meta.lendStatus === 'active' && meta.lendClientId === cid
      if (!isOwned && !isLent) {
        throw new GinkoError(
          meta.owner === 'human' ? 'NOT_LENT' : 'TAB_BUSY',
          meta.owner === 'human'
            ? '无法探测未借出的人类标签；请先 tab_open 自有后台标签'
            : '目标标签属于其他客户端，禁止执行 platform_identityProbe',
        )
      }
    }
    const found = ctx.sessionHost.findTab(explicitTabId)
    return found === null ? null : { tabId: explicitTabId, url: found.runtime.webContentsFor(explicitTabId).getURL() }
  }
  for (const record of ctx.sessionHost.tabs.listBySession(sessionId)) {
    if (caller.kind === 'client') {
      const cid = caller.clientId
      if (record.owner === 'human' || cid === undefined || record.owner.clientId !== cid) continue
    }
    const found = ctx.sessionHost.findTab(record.tabId)
    if (found === null) continue
    const url = found.runtime.webContentsFor(record.tabId).getURL()
    if (matchesPackageOrigin(url)) return { tabId: record.tabId, url }
  }
  return null
}

/** 根据页面 URL 判断风控/登录态（先判风控，防验证码页误归为普通登录）。 */
export function classifyIdentityUrl(href: string): Extract<PlatformIdentityHealth, 'expired' | 'challenge'> | null {
  if (CHALLENGE_URL_RE.test(href)) return 'challenge'
  if (LOGIN_URL_RE.test(href)) return 'expired'
  return null
}

function readStringField(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = record[key]
    if (typeof val === 'string' && val.trim() !== '') return val.trim()
    if (typeof val === 'number' && Number.isFinite(val)) return String(val)
  }
  return undefined
}

function extractIdentityFromJson(
  raw: unknown,
  extraAdvertiserFields: readonly string[] = [],
): PlatformIdentityProbeOutput['identity'] | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const root = raw as Record<string, unknown>
  const nested =
    typeof root['data'] === 'object' && root['data'] !== null ? (root['data'] as Record<string, unknown>) : root

  const shopId = readStringField(nested, ['shop_id', 'shopId'])
  const shopName = readStringField(nested, ['shop_name', 'shopName'])
  const accountId = readStringField(nested, ['account_id', 'accountId'])
  const accountName = readStringField(nested, ['account_name', 'accountName'])
  const advertiserId = readStringField(nested, ['advertiser_id', 'advertiserId', ...extraAdvertiserFields])
  const advertiserName = readStringField(nested, ['advertiser_name', 'advertiserName'])

  const identity: NonNullable<PlatformIdentityProbeOutput['identity']> = {
    ...(shopId === undefined ? {} : { shopId }),
    ...(shopName === undefined ? {} : { shopName }),
    ...(accountId === undefined ? {} : { accountId }),
    ...(accountName === undefined ? {} : { accountName }),
    ...(advertiserId === undefined ? {} : { advertiserId }),
    ...(advertiserName === undefined ? {} : { advertiserName }),
  }
  return Object.keys(identity).length > 0 ? identity : undefined
}

function extractAdvertiserFromUrl(href: string, queryParams: readonly string[]): string | undefined {
  if (queryParams.length === 0) return undefined
  try {
    const params = new URL(href).searchParams
    for (const key of queryParams) {
      const val = params.get(key)?.trim()
      if (val !== undefined && val !== '') return val
    }
    return undefined
  } catch {
    return undefined
  }
}

function isOriginAllowed(href: string, origins: readonly string[]): boolean {
  try {
    return origins.includes(new URL(href).origin)
  } catch {
    return false
  }
}

/** 零平台硬编码：当未显式指定 endpointId 时，按当前标签 origin 匹配包内声明的只读 JSON 身份端点。 */
function inferReadIdentityEndpointId(loaded: LoadedPackage, href: string): string | undefined {
  let tabOrigin = ''
  try {
    tabOrigin = new URL(href).origin
  } catch {
    return undefined
  }
  const endpoints = loaded.declarations?.endpoints
  if (endpoints === undefined) return undefined
  for (const ep of endpoints.values()) {
    if (
      ep.effect === 'read' &&
      ep.method === 'GET' &&
      ep.origin === tabOrigin &&
      ep.response.kind === 'json' &&
      /(?:^|\.)(?:account_info|identity|shop_info)$/i.test(ep.id)
    ) {
      return ep.id
    }
  }
  return undefined
}

async function runIdentityProbeCore(
  deps: IdentityProbeDeps,
  input: PlatformIdentityProbeInput,
  caller: SignedFetchCaller,
): Promise<PlatformIdentityProbeOutput> {
  const checkedAt = deps.now()
  const loaded = deps.getRunningPackage(input.packageId)
  if (loaded === undefined) {
    throw new GinkoError('PACKAGE_DEPENDENCY_MISSING', `平台包未启动或未通过验签：${input.packageId}`)
  }

  const csrfPresent = await deps.hasCsrfCookie(input.sessionId, loaded.manifest.origins).catch(() => false)
  const tab = deps.resolveProbeTab(input.sessionId, caller, input.tabId)
  if (tab === null) {
    return { health: 'unknown', csrfPresent, checkedAt }
  }

  // 纵深防线（I20/I23）：仅允许白名单 origins 内的标签进入判定，非白名单一律 fail-closed 且不回传 URL。
  if (!isOriginAllowed(tab.url, loaded.manifest.origins)) {
    return { health: 'unknown', csrfPresent, checkedAt }
  }

  const urlHealth = classifyIdentityUrl(tab.url)
  if (urlHealth !== null) {
    return { health: urlHealth, csrfPresent, href: tab.url.slice(0, 2_048), checkedAt }
  }

  // 若显式传入或包内声明了匹配当前标签页 origin 的只读身份端点，走声明式 signedFetch 验证真实身份。
  const explicitEndpoint = input.endpointId?.trim()
  const inferredEndpoint =
    explicitEndpoint !== undefined && explicitEndpoint !== ''
      ? explicitEndpoint
      : inferReadIdentityEndpointId(loaded, tab.url)
  if (inferredEndpoint !== undefined) {
    try {
      const res = await deps.invokeSignedFetch(
        { tabId: tab.tabId, packageId: input.packageId, endpointId: inferredEndpoint },
        caller,
      )
      if (res.status === 401 || res.status === 403) {
        return { health: 'expired', csrfPresent, href: tab.url.slice(0, 2_048), checkedAt }
      }
      if (res.status < 200 || res.status >= 300) {
        return { health: 'unknown', csrfPresent, href: tab.url.slice(0, 2_048), checkedAt }
      }
      const identity = extractIdentityFromJson(res.data, loaded.manifest.identityProbe?.advertiserJsonFields)
      if (identity === undefined) {
        return { health: 'unknown', csrfPresent, href: tab.url.slice(0, 2_048), checkedAt }
      }
      return { health: 'valid', csrfPresent, href: tab.url.slice(0, 2_048), identity, checkedAt }
    } catch (error) {
      if (error instanceof GinkoError && (error.code === 'NOT_LENT' || error.code === 'TAB_BUSY')) {
        throw error
      }
      return { health: 'unknown', csrfPresent, href: tab.url.slice(0, 2_048), checkedAt }
    }
  }

  // 未指定端点时：若清单显式声明了身份查询参数且 URL 命中、同时存在 CSRF，可判 `valid`；其余一律 `unknown`。
  const urlAdvertiserId = extractAdvertiserFromUrl(tab.url, loaded.manifest.identityProbe?.advertiserQueryParams ?? [])
  if (urlAdvertiserId !== undefined && csrfPresent) {
    return {
      health: 'valid',
      csrfPresent,
      href: tab.url.slice(0, 2_048),
      identity: { advertiserId: urlAdvertiserId },
      checkedAt,
    }
  }

  return { health: 'unknown', csrfPresent, href: tab.url.slice(0, 2_048), checkedAt }
}

/** 执行一次平台只读身份与健康探测（fail-closed `unknown`；真探测结果经身份锁串行回写健康机）。 */
export async function executeIdentityProbe(
  deps: IdentityProbeDeps,
  input: PlatformIdentityProbeInput,
  caller: SignedFetchCaller,
): Promise<PlatformIdentityProbeOutput> {
  const exec = async (): Promise<PlatformIdentityProbeOutput> => {
    const output = await runIdentityProbeCore(deps, input, caller)
    if (output.health !== 'unknown' && deps.onProbeResult !== undefined) {
      deps.onProbeResult(input.sessionId, {
        health: output.health,
        identityFingerprint: buildProbeIdentityFingerprint(input.packageId, output.identity),
      })
    }
    return output
  }
  return deps.withSessionLock !== undefined ? deps.withSessionLock(input.sessionId, exec) : exec()
}
