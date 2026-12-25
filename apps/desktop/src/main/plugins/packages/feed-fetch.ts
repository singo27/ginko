/**
 * 订阅源安全 HTTP 请求（`redirect: 'manual'`、≤5 跳、同源 `Authorization` 防护，`0033` §2.1）。
 */
import { GinkoError } from '@ginko/browser-core'

export const MAX_STORE_REDIRECTS = 5
const FETCH_TIMEOUT_MS = 15_000
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])

export type StoreFetchInit = {
  headers?: Record<string, string>
  signal?: AbortSignal
  redirect?: 'follow' | 'manual' | 'error'
}

export type StoreFetchResponse = {
  ok: boolean
  status: number
  headers: { get(name: string): string | null }
  arrayBuffer(): Promise<ArrayBuffer>
  text(): Promise<string>
}

export type StoreFetchFn = (url: string, init?: StoreFetchInit) => Promise<StoreFetchResponse>

export type StoreFetchOptions = {
  authToken?: string
  maxRedirects?: number
  crossOriginRedirectPolicy?: 'strip' | 'reject'
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

function buildRequestHeaders(base: Record<string, string>, authToken: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(base)) {
    if (key.toLowerCase() === 'authorization') continue
    out[key] = value
  }
  if (authToken !== undefined) {
    out['Authorization'] = `Bearer ${authToken}`
  }
  return out
}

/**
 * 带超时与显式重定向防护的商店请求：
 * - 强制 `redirect: 'manual'`，显式处理 ≤5 跳；
 * - `Authorization: Bearer ...` 仅附带于初始同源请求，跨域跳转严格剥离（或按策略拒止）且后续跳永不重附；
 * - 拒绝非 `https:`（回环 `http:` 除外）与 `https: -> http:` 协议降级。
 */
export async function fetchWithTimeout(
  fetchImpl: StoreFetchFn,
  url: string,
  headers: Record<string, string>,
  options: StoreFetchOptions = {},
): Promise<StoreFetchResponse> {
  const maxRedirects = options.maxRedirects ?? MAX_STORE_REDIRECTS
  const crossOriginPolicy = options.crossOriginRedirectPolicy ?? 'strip'
  let currentParsed: URL
  try {
    currentParsed = new URL(url)
  } catch {
    throw new GinkoError('INVALID_INPUT', `订阅源请求 URL 非法：${url}`)
  }
  const initialOrigin = currentParsed.origin
  let authActive = options.authToken !== undefined && options.authToken.length > 0

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    for (let hop = 0; ; hop += 1) {
      const reqHeaders = buildRequestHeaders(headers, authActive ? options.authToken : undefined)
      const resp = await fetchImpl(currentParsed.toString(), {
        headers: reqHeaders,
        signal: controller.signal,
        redirect: 'manual',
      })
      if (!REDIRECT_STATUSES.has(resp.status)) return resp

      if (hop >= maxRedirects) {
        throw new GinkoError('PACKAGE_INVALID', `订阅源请求重定向次数超过上限（最多 ${maxRedirects} 跳）`, {
          packageCode: 'TOO_MANY_REDIRECTS',
        })
      }
      const location = resp.headers.get('location')
      if (location === null || location.trim() === '') {
        throw new GinkoError('PACKAGE_INVALID', '订阅源重定向响应缺少 Location 头', {
          packageCode: 'INVALID_REDIRECT',
        })
      }
      let nextParsed: URL
      try {
        nextParsed = new URL(location, currentParsed)
      } catch {
        throw new GinkoError('PACKAGE_INVALID', '订阅源重定向目标 URL 不可解析', {
          packageCode: 'INVALID_REDIRECT',
        })
      }
      const allowedScheme =
        nextParsed.protocol === 'https:' || (nextParsed.protocol === 'http:' && isLoopbackHost(nextParsed.hostname))
      if (!allowedScheme || (currentParsed.protocol === 'https:' && nextParsed.protocol !== 'https:')) {
        throw new GinkoError('PACKAGE_INVALID', '订阅源重定向目标协议不安全，已拒绝', {
          packageCode: 'INSECURE_REDIRECT',
        })
      }
      if (nextParsed.origin !== initialOrigin) {
        if (authActive && crossOriginPolicy === 'reject') {
          throw new GinkoError('PACKAGE_INVALID', '鉴权订阅源请求禁止跨域重定向', {
            packageCode: 'CROSS_ORIGIN_REDIRECT',
          })
        }
        authActive = false
      }
      currentParsed = nextParsed
    }
  } finally {
    clearTimeout(timer)
  }
}
