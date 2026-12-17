/**
 * URL / Origin 规范化与小工具。
 *
 * 用途：
 * - 导航白名单：仅放行 `http:` / `https:`（security.md S3、invariants I11）；
 * - 会话设备权限白名单 key 必须是规范化 origin（session-model §3.1）；
 * - 跨会话粘贴来源比对（browser-shell §3.2、I8）。
 *
 * 只依赖标准 URL，可被 core / shell / adapters 共用。
 */
import { GinkoError } from './errors'

/** 明确禁止导航的协议（browser-shell §2.1）。 */
export const DANGEROUS_PROTOCOLS = ['javascript:', 'file:', 'data:', 'blob:', 'chrome:', 'view-source:'] as const

/** 是否为合法导航 URL（仅 http/https；I11）。 */
export function isAllowedNavigationUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

/** 是否为显式危险 / 本地协议（地址栏直接拦截并红框提示）。 */
export function hasDangerousProtocol(raw: string): boolean {
  const trimmed = raw.trim().toLowerCase()
  return DANGEROUS_PROTOCOLS.some((protocol) => trimmed.startsWith(protocol))
}

/**
 * 规范化 origin：scheme 小写、host 小写（IDNA）、去除默认端口，仅允许 http(s)。
 * @throws GinkoError INVALID_INPUT 当输入不是合法 http(s) URL / origin。
 */
export function normalizeOrigin(raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new GinkoError('INVALID_INPUT', `非法 origin：${raw}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new GinkoError('INVALID_INPUT', `origin 仅允许 http(s)：${raw}`)
  }
  return url.origin
}

/** 安全版 normalizeOrigin：不抛错，非法返回 `null`（用于页面回传数据）。 */
export function tryNormalizeOrigin(raw: string): string | null {
  try {
    return normalizeOrigin(raw)
  } catch {
    return null
  }
}

/** 判断两个 URL 是否同源。 */
export function isSameOrigin(a: string, b: string): boolean {
  const left = tryNormalizeOrigin(a)
  const right = tryNormalizeOrigin(b)
  return left !== null && left === right
}

/**
 * 跨会话粘贴比对用的 URL 规范化：
 * 仅做「协议 / 主机小写 + 去默认端口 + 去首尾空白」，path / query / hash 保持原样
 * （比对必须严格，绝不把不同页面当成同一个 URL）。
 */
export function normalizeUrlForCompare(raw: string): string {
  const trimmed = raw.trim()
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return trimmed
    return url.origin + url.pathname + url.search + url.hash
  } catch {
    return trimmed
  }
}

/**
 * 地址栏输入判定（browser-shell §2.1，M1a 壳层使用）：
 * - `url`：含 http(s) 协议或形如域名 / 回环地址，需要导航；
 * - `search`：其余文本，拼入默认搜索引擎；
 * - `blocked`：显式危险 / 本地协议，直接拦截。
 */
export type AddressBarInputKind = 'url' | 'search' | 'blocked'

const DOMAIN_LIKE = /^(localhost(:\d{1,5})?|(\d{1,3}\.){3}\d{1,3}(:\d{1,5})?|[^\s/?#]+\.[a-z]{2,}(:\d{1,5})?)$/i

export function classifyAddressBarInput(raw: string): {
  kind: AddressBarInputKind
  /** `url` 时为补全后的目标 URL；`search` 时为原文；`blocked` 时为原协议。 */
  value: string
} {
  const input = raw.trim()
  if (input === '') return { kind: 'search', value: '' }
  if (hasDangerousProtocol(input)) return { kind: 'blocked', value: input }
  if (/^https?:\/\//i.test(input)) {
    return isAllowedNavigationUrl(input) ? { kind: 'url', value: input } : { kind: 'blocked', value: input }
  }
  // 域名 / 回环地址判定只看 path / query / hash 之前的主机段
  const hostPart = input.split(/[/?#]/, 1)[0] ?? input
  if (DOMAIN_LIKE.test(hostPart)) {
    const scheme = /^localhost(:\d+)?$|^(\d{1,3}\.){3}\d{1,3}(:\d+)?$/.test(hostPart) ? 'http' : 'https'
    const candidate = `${scheme}://${input}`
    if (isAllowedNavigationUrl(candidate)) {
      return { kind: 'url', value: candidate }
    }
  }
  return { kind: 'search', value: input }
}

/** 用搜索引擎模板拼搜索 URL（`%s` 为占位符）。 */
export function buildSearchUrl(template: string, query: string): string {
  if (!template.includes('%s')) {
    throw new GinkoError('INVALID_INPUT', '搜索模板必须包含 %s 占位符')
  }
  const encoded = encodeURIComponent(query.trim())
  return template.replace('%s', encoded)
}
