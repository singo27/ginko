/**
 * 平台包展示辅助函数（纯函数，零 DOM/Electron 依赖）：
 * - 严格白名单校验作者链接与联系方式（阻断 `javascript:` / `data:` / `ginko:` 协议）；
 * - 统一识别私有橱窗条目、自定义公钥源与订阅源展示名称。
 */
import {
  OFFICIAL_PUBLIC_FEED_ID,
  type PackageFeedConfig,
  type PackageFeedTrustMode,
  type StorePackageEntry,
} from '@ginko/desktop-contracts'

const SIMPLE_EMAIL_PATTERN = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/

export type SafeAuthorContact = {
  text: string
  href: string | null
  isHttp: boolean
}

/** 仅允许 `https:` / `http:` 协议 URL，非法或高危协议一律返回 `null`。 */
export function safeExternalHttpUrl(rawUrl: string | undefined): string | null {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (trimmed === '') return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
  return parsed.href
}

/** 仅允许 `https:` / `http:` / `mailto:` 协议链接，阻断 `javascript:` / `data:` / `ginko:` 等协议。 */
export function safeAuthorHref(rawUrl: string | undefined): { href: string; isHttp: boolean } | null {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (trimmed === '') return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
    return { href: parsed.href, isHttp: true }
  }
  if (parsed.protocol === 'mailto:') {
    return { href: parsed.href, isHttp: false }
  }
  return null
}

/**
 * 解析 `author.contact`：
 * - `https:` / `http:` → 安全网页外链；
 * - `mailto:` 或合法邮箱 → `mailto:` 链接（展示去除 `mailto:` 前缀）；
 * - 其他纯文本（如微信号/工单号）→ 仅作纯文本展示，不生成链接；
 * - 非法协议（如 `javascript:alert(1)`）→ `href` 恒为 `null`。
 */
export function resolveAuthorContact(rawContact: string | undefined): SafeAuthorContact | null {
  if (typeof rawContact !== 'string') return null
  const trimmed = rawContact.trim()
  if (trimmed === '') return null

  const direct = safeAuthorHref(trimmed)
  if (direct !== null) {
    const text = trimmed.toLowerCase().startsWith('mailto:') ? trimmed.slice('mailto:'.length) : trimmed
    return { text, href: direct.href, isHttp: direct.isHttp }
  }
  if (SIMPLE_EMAIL_PATTERN.test(trimmed)) {
    const mail = safeAuthorHref(`mailto:${trimmed}`)
    return { text: trimmed, href: mail?.href ?? null, isHttp: false }
  }
  return { text: trimmed, href: null, isHttp: false }
}

/** 是否为公开目录中的「私有橱窗」条目（`access === 'private'` 且 `versions` 为空，禁直下）。 */
export function isPrivateShowcaseEntry(entry: Pick<StorePackageEntry, 'access' | 'versions'>): boolean {
  return entry.access === 'private' && entry.versions.length === 0
}

/** 是否为自定义公钥信任模式（需在 UI 明确标注「自定义源」告警）。 */
export function isCustomKeyTrust(trustMode: PackageFeedTrustMode | undefined): boolean {
  return trustMode === 'custom-key'
}

/** 是否为内置默认官方公开订阅源（不可删除，可编辑 URL 或一键重置默认）。 */
export function isBuiltinOfficialFeed(feed: Pick<PackageFeedConfig, 'id' | 'builtin'>): boolean {
  return feed.builtin === true || feed.id === OFFICIAL_PUBLIC_FEED_ID
}

/** 解析订阅源的人类可读来源名称。 */
export function resolveFeedDisplayName(feedId: string | undefined, feeds: readonly PackageFeedConfig[]): string | null {
  if (feedId === undefined || feedId === '') return null
  const matched = feeds.find((feed) => feed.id === feedId)
  if (matched !== undefined) return matched.name
  if (feedId === OFFICIAL_PUBLIC_FEED_ID) return '官方公开源'
  return feedId
}
