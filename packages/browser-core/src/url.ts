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

// 1: a-z, 2: 0-9 或 '-', 4: 导航安全 ASCII tail（0x21..0x7e 排除 '\'）, 8: 规范化比对安全 ASCII tail（再排除 % " ' < > ` { } | ^）
const URL_CHAR_FLAGS = (() => {
  const table = new Uint8Array(128)
  for (let c = 0x21; c <= 0x7e; c += 1) {
    if (c !== 92) {
      let flags = 4
      if (
        c !== 37 &&
        c !== 34 &&
        c !== 39 &&
        c !== 60 &&
        c !== 62 &&
        c !== 96 &&
        c !== 123 &&
        c !== 125 &&
        c !== 124 &&
        c !== 94
      ) {
        flags |= 8
      }
      table[c] = flags
    }
  }
  for (let c = 97; c <= 122; c += 1) table[c]! |= 3
  for (let c = 48; c <= 57; c += 1) table[c]! |= 2
  table[45]! |= 2 // '-'
  return table
})()

/**
 * 快速判定规范小写 ASCII 域名（无端口、无 punycode `xn--`、无空标签、末段纯字母因此不触发 WHATWG IPv4 解析）。
 * 返回 authority 结束下标（`/`、`?`、`#` 或字符串末尾），不满足快速条件返回 -1 交由标准 `new URL` 兜底。
 */
function scanCanonicalSafeHttpAuthority(raw: string): number {
  const len = raw.length
  let hostStart = 0
  if (len > 8 && raw.charCodeAt(0) === 104) {
    if (raw.startsWith('https://')) hostStart = 8
    else if (raw.startsWith('http://')) hostStart = 7
    else return -1
  } else if (len > 7 && raw.startsWith('http://')) {
    hostStart = 7
  } else {
    return -1
  }

  let i = hostStart
  let labelStart = hostStart
  let lastLabelAlphaOnly = true
  while (i < len) {
    const c = raw.charCodeAt(i)
    if (c === 47 || c === 63 || c === 35) break // '/', '?', '#'
    if (c === 46) {
      if (i === labelStart) return -1
      if (
        i - labelStart >= 4 &&
        raw.charCodeAt(labelStart) === 120 &&
        raw.charCodeAt(labelStart + 1) === 110 &&
        raw.charCodeAt(labelStart + 2) === 45 &&
        raw.charCodeAt(labelStart + 3) === 45
      ) {
        return -1
      }
      labelStart = i + 1
      lastLabelAlphaOnly = true
      i += 1
      continue
    }
    if (c >= 128) return -1
    const f = URL_CHAR_FLAGS[c]!
    if ((f & 2) === 0) return -1
    if ((f & 1) === 0) lastLabelAlphaOnly = false
    i += 1
  }
  const hostLen = i - hostStart
  if (hostLen < 1 || hostLen > 253 || i === labelStart || !lastLabelAlphaOnly) return -1
  if (
    i - labelStart >= 4 &&
    raw.charCodeAt(labelStart) === 120 &&
    raw.charCodeAt(labelStart + 1) === 110 &&
    raw.charCodeAt(labelStart + 2) === 45 &&
    raw.charCodeAt(labelStart + 3) === 45
  ) {
    return -1
  }
  return i
}

function hasCleanNavTail(raw: string, hostEnd: number): boolean {
  const len = raw.length
  for (let i = hostEnd; i < len; i += 1) {
    const c = raw.charCodeAt(i)
    if (c >= 128 || (URL_CHAR_FLAGS[c]! & 4) === 0) return false
  }
  return true
}

/**
 * 校验从 `hostEnd` 起的 path/query/hash 是否全部为无需 WHATWG 重写或转义的安全可打印 ASCII。
 */
function hasCanonicalSafeHttpTail(raw: string, hostEnd: number): boolean {
  const len = raw.length
  if (hostEnd === len) return true
  if (raw.charCodeAt(hostEnd) !== 47) return false // 必须以 '/' 起始，否则需要补 '/'
  for (let i = hostEnd; i < len; i += 1) {
    const c = raw.charCodeAt(i)
    if (c >= 128 || (URL_CHAR_FLAGS[c]! & 8) === 0) return false
    if (c === 47 && i + 1 < len && raw.charCodeAt(i + 1) === 46) return false // '/.'
    if (c === 63 && (i + 1 === len || raw.charCodeAt(i + 1) === 35)) return false // 空 '?'
    if (c === 35 && i + 1 === len) return false // 空 '#'
  }
  return true
}

/**
 * 单趟快速判定并输出规范化比对 URL：
 * 若 `raw` 已是无需首尾 trim、无需 WHATWG 重写/转义的合法小写 ASCII `http(s)` URL，
 * 直接返回规范化比对串（裸 origin 自动补 `/`）；否则返回 `null` 交由 `new URL` 兜底。
 */
export function tryFastCanonicalHttpUrl(raw: string): string | null {
  const hostEnd = scanCanonicalSafeHttpAuthority(raw)
  if (hostEnd < 0) return null
  if (hostEnd === raw.length) return `${raw}/`
  return hasCanonicalSafeHttpTail(raw, hostEnd) ? raw : null
}

/** 是否为合法导航 URL（仅 http/https；I11）。 */
export function isAllowedNavigationUrl(raw: string): boolean {
  const hostEnd = scanCanonicalSafeHttpAuthority(raw)
  if (hostEnd > 0 && hasCleanNavTail(raw, hostEnd)) return true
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
  const hostEnd = scanCanonicalSafeHttpAuthority(raw)
  if (hostEnd > 0 && hasCleanNavTail(raw, hostEnd)) {
    return hostEnd === raw.length ? raw : raw.slice(0, hostEnd)
  }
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
  const hostEnd = scanCanonicalSafeHttpAuthority(raw)
  if (hostEnd > 0 && hasCleanNavTail(raw, hostEnd)) {
    return hostEnd === raw.length ? raw : raw.slice(0, hostEnd)
  }
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.origin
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
  const rawLen = raw.length
  if (rawLen === 0) return ''
  const trimmed =
    raw.charCodeAt(0) > 32 &&
    raw.charCodeAt(0) < 127 &&
    raw.charCodeAt(rawLen - 1) > 32 &&
    raw.charCodeAt(rawLen - 1) < 127
      ? raw
      : raw.trim()
  const hostEnd = scanCanonicalSafeHttpAuthority(trimmed)
  if (hostEnd > 0) {
    if (hostEnd === trimmed.length) return `${trimmed}/`
    if (hasCanonicalSafeHttpTail(trimmed, hostEnd)) return trimmed
  }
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
