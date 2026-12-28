/**
 * 平台声明式只读三原语、实体会话绑定表（human-only）与伴生能力绑定（v0.6.0 合并模块）。
 *
 * 合并原 `signed-fetch.ts`、`signed-fetch-cdp.ts`、`download-file.ts`、`identity-probe.ts`、`entity-bindings.ts`、`companion-capabilities.ts`：
 * - **调用方包身份强校验**：`callerPackageId === input.packageId`（或目标包为调用主包已启动的官方 `extendsPackage` 扩展包），禁止冒充其他包；
 * - **`platform_signedFetch` 全链路硬化**：校验目标标签当前 `origin === url.origin ∈ allowedOrigins`（防错源 CSRF 泄漏）、
 *   主世界流式 `ReadableStream` `maxBytes` 即时中断（禁无界 `arrayBuffer()`）、真正执行 `response.schema` 校验（守 I27）；
 * - **`platform_downloadFile` DNS 重绑定与超时硬化**：每跳解析 DNS 拒绝任何私有/回环/链路本地 IP + 强制请求超时 `AbortController`；
 * - **实体绑定写收归 `human-only`**：`rpa_companion_syncBindings` 仅允许人类或宿主签认的本包 `plugin_ui` 调用，堵死伴生自签任意会话永久 Grant；
 * - **伴生最小采集 Grant**：自动聚合主包 + 已启动官方扩展模块的 `origins` 与 `download.allowedHosts`。
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { createWriteStream } from 'node:fs'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import type { WebContents } from 'electron'
import { GinkoError } from '@ginko/browser-core'
import {
  COMPANION_COLLECT_CAPABILITIES,
  compileJsonSchema,
  normalizeOriginPattern,
  validateAgainstJsonSchema,
  validateGrantShape,
  type Grant,
  type GrantService,
  type InvocationContext,
} from '@ginko/control-plane'
import {
  isValidPackageId,
  PLATFORM_DOWNLOAD_MAX_BYTES,
  type CommandName,
  type CompanionEntityBindingSyncItem,
  type CsrfDecl,
  type EndpointDecl,
  type PlatformDownloadFileInput,
  type PlatformDownloadFileOutput,
  type PlatformIdentityHealth,
  type PlatformIdentityProbeInput,
  type PlatformIdentityProbeOutput,
  type PlatformSignedFetchInput,
  type PlatformSignedFetchOutput,
} from '@ginko/desktop-contracts'
import type { Context } from '../../bedrock/api'
import { INVOKE_ACTION_MAX_TIMEOUT_MS, type CompanionHost } from './companion-host'
import type { PackageRuntime } from './registry'
import { isRecord, type LoadedPackage } from './verify-archive'

export const DEFAULT_SIGNED_FETCH_TIMEOUT_MS = 30_000
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60_000
export const DOWNLOAD_MAX_REDIRECT_HOPS = 5

export const COMPANION_CAPABILITIES: readonly CommandName[] = [
  'platform_identityProbe',
  'platform_signedFetch',
  'platform_downloadFile',
  'rpa_companion_reportState',
  'rpa_companion_syncBindings',
  'rpa_companion_control',
  'rpa_companion_status',
]

export const EPHEMERAL_INVOKE_ACTION_CAPABILITIES: readonly string[] = Object.freeze([
  'tab_list',
  'tab_open',
  'tab_close',
  'page_wait',
  'platform_identityProbe',
  'platform_signedFetch',
])

// ── 通用调用方身份与跨包冒充校验 ──────────────────────────────────────────

export type PrimitiveCaller = {
  readonly kind: 'human' | 'plugin_ui' | 'client'
  readonly clientId?: string
  readonly packageId?: string
}

function assertCallerAuthorizedForPackage(
  caller: PrimitiveCaller,
  targetPackageId: string,
  isExtensionOf?: (candidatePackageId: string, hostPackageId: string) => boolean,
): void {
  if (caller.kind === 'human') return
  const callerPkg = caller.packageId
  if (callerPkg === undefined || callerPkg === '') {
    throw new GinkoError('GRANT_DENIED', `调用方缺少已签认的归属平台包身份，拒绝访问 ${targetPackageId}`)
  }
  if (callerPkg === targetPackageId) return
  if (isExtensionOf?.(targetPackageId, callerPkg) === true) return
  throw new GinkoError('GRANT_DENIED', `调用方（${callerPkg}）无权冒充平台包 ${targetPackageId}`, {
    callerPackageId: callerPkg,
    targetPackageId,
  })
}

function sanitizeSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9_.-]/g, '_')
    .replace(/\.+/g, '.')
    .slice(0, 64)
  return cleaned === '' || cleaned === '.' ? fallback : cleaned
}

// ── 瞬态 CDP 主世界流式签名请求器 ─────────────────────────────────────────

export type MainWorldFetchArgs = {
  readonly transport: 'fetch' | 'xhr'
  readonly method: string
  readonly url: string
  readonly expectedOrigin: string
  readonly headers: Readonly<Record<string, string>>
  readonly body?: unknown
  readonly csrfHeader?: string
  readonly csrfToken?: string
  readonly timeoutMs: number
  readonly maxBytes: number
  readonly responseKind?: 'json' | 'text' | 'base64' | 'hostFetch'
}

export type MainWorldFetchRawResult = {
  readonly ok: boolean
  readonly status: number
  readonly finalUrl?: string
  readonly contentType?: string
  readonly bytes: number
  readonly isZip?: boolean
  readonly base64?: string
  readonly text?: string
  readonly error?: string
}

/**
 * 页内结构化签名请求函数（只经 CDP `Runtime.callFunctionOn` 传参，零字符串拼接，守 I23）：
 * - fetch 通道使用 `resp.body.getReader()` 流式累计并即时 `controller.abort()` 截断超限响应体，避免无界内存膨胀；
 * - xhr 通道在 `onprogress` 检查 `event.loaded > req.maxBytes` 时立即 `xhr.abort()`。
 */
export const MAIN_WORLD_SIGNED_FETCH_FN = `async function(req) {
  if (req.expectedOrigin && window.location.origin !== req.expectedOrigin) {
    return { ok: false, status: 0, finalUrl: String(window.location.href || ''), bytes: 0, error: 'origin_mismatch' }
  }
  const headers = Object.assign({ accept: 'application/json, text/plain, */*' }, req.headers || {})
  if (req.csrfHeader && req.csrfToken) {
    headers[req.csrfHeader] = req.csrfToken
  }
  const hasBody = req.body !== undefined && req.body !== null && req.method !== 'GET' && req.method !== 'HEAD'
  const bodyStr = hasBody ? (typeof req.body === 'string' ? req.body : JSON.stringify(req.body)) : undefined
  const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')
  if (hasBody && !hasContentType) {
    headers['content-type'] = 'application/json;charset=UTF-8'
  }

  function bytesToBase64(u8) {
    let bin = ''
    for (let i = 0; i < u8.length; i += 1) bin += String.fromCharCode(u8[i])
    return btoa(bin)
  }

  function encodeZipOrText(u8, status, ok, finalUrl, contentType) {
    const bytes = u8.byteLength
    const isZip = req.responseKind !== 'json' && u8.length >= 2 && u8[0] === 0x50 && u8[1] === 0x4b
    if (isZip) {
      return { ok, status, finalUrl, contentType, bytes, isZip: true, base64: bytesToBase64(u8) }
    }
    if (req.responseKind === 'base64') {
      return { ok, status, finalUrl, contentType, bytes, base64: bytesToBase64(u8) }
    }
    const text = new TextDecoder('utf-8').decode(u8)
    return { ok, status, finalUrl, contentType, bytes, text }
  }

  if (req.transport === 'xhr') {
    return await new Promise((resolve) => {
      try {
        const xhr = new XMLHttpRequest()
        let exceeded = false
        xhr.open(req.method, req.url, true)
        xhr.withCredentials = true
        xhr.timeout = req.timeoutMs || 30000
        xhr.responseType = 'arraybuffer'
        for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, String(v))
        xhr.onprogress = (ev) => {
          if (ev && typeof ev.loaded === 'number' && ev.loaded > req.maxBytes) {
            exceeded = true
            xhr.abort()
            resolve({ ok: false, status: xhr.status || 200, finalUrl: String(xhr.responseURL || req.url), contentType: String(xhr.getResponseHeader('content-type') || ''), bytes: ev.loaded, error: 'max_bytes_exceeded' })
          }
        }
        xhr.onload = () => {
          if (exceeded) return
          const buf = xhr.response instanceof ArrayBuffer ? xhr.response : new ArrayBuffer(0)
          const bytes = buf.byteLength
          const contentType = String(xhr.getResponseHeader('content-type') || '')
          const finalUrl = String(xhr.responseURL || req.url)
          if (bytes > req.maxBytes) {
            resolve({ ok: false, status: xhr.status, finalUrl, contentType, bytes, error: 'max_bytes_exceeded' })
            return
          }
          resolve(encodeZipOrText(new Uint8Array(buf), xhr.status, xhr.status >= 200 && xhr.status < 300, finalUrl, contentType))
        }
        xhr.onerror = () => { if (!exceeded) resolve({ ok: false, status: 0, bytes: 0, error: 'xhr_network_error' }) }
        xhr.ontimeout = () => { if (!exceeded) resolve({ ok: false, status: 0, bytes: 0, error: 'xhr_timeout' }) }
        xhr.send(bodyStr)
      } catch (err) {
        resolve({ ok: false, status: 0, bytes: 0, error: String((err && err.message) || err) })
      }
    })
  }

  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), req.timeoutMs || 30000)
    try {
      const resp = await window.fetch(req.url, {
        method: req.method,
        credentials: 'include',
        headers,
        body: bodyStr,
        signal: controller.signal,
      })
      const contentType = String(resp.headers.get('content-type') || '')
      const finalUrl = String(resp.url || req.url)
      const declaredLen = Number(resp.headers.get('content-length') || '0')
      if (Number.isFinite(declaredLen) && declaredLen > req.maxBytes) {
        controller.abort()
        return { ok: false, status: resp.status, finalUrl, contentType, bytes: declaredLen, error: 'max_bytes_exceeded' }
      }
      if (resp.body && typeof resp.body.getReader === 'function') {
        const reader = resp.body.getReader()
        const chunks = []
        let total = 0
        try {
          for (;;) {
            const next = await reader.read()
            if (next.done) break
            const val = next.value
            if (val && val.byteLength > 0) {
              total += val.byteLength
              if (total > req.maxBytes) {
                controller.abort()
                try { await reader.cancel() } catch {}
                return { ok: false, status: resp.status, finalUrl, contentType, bytes: total, error: 'max_bytes_exceeded' }
              }
              chunks.push(val)
            }
          }
        } finally {
          try { reader.releaseLock() } catch {}
        }
        const merged = new Uint8Array(total)
        let offset = 0
        for (const chunk of chunks) {
          merged.set(chunk, offset)
          offset += chunk.byteLength
        }
        return encodeZipOrText(merged, resp.status, resp.ok, finalUrl, contentType)
      }
      const buf = await resp.arrayBuffer()
      if (buf.byteLength > req.maxBytes) {
        return { ok: false, status: resp.status, finalUrl, contentType, bytes: buf.byteLength, error: 'max_bytes_exceeded' }
      }
      return encodeZipOrText(new Uint8Array(buf), resp.status, resp.ok, finalUrl, contentType)
    } finally {
      clearTimeout(timer)
    }
  } catch (err) {
    return { ok: false, status: 0, bytes: 0, error: String((err && err.message) || err) }
  }
}`

const transientAttachments = new WeakMap<WebContents, { count: number; attachedByUs: boolean }>()

export async function runMainWorldFetchTransient(
  webContents: WebContents,
  args: MainWorldFetchArgs,
): Promise<MainWorldFetchRawResult> {
  const dbg = webContents.debugger
  let state = transientAttachments.get(webContents)
  if (state === undefined) {
    const alreadyAttached = dbg.isAttached()
    if (!alreadyAttached) dbg.attach('1.3')
    state = { count: 1, attachedByUs: !alreadyAttached }
    transientAttachments.set(webContents, state)
  } else {
    if (!dbg.isAttached()) dbg.attach('1.3')
    state.count += 1
  }
  try {
    const winObj = (await dbg.sendCommand('Runtime.evaluate', {
      expression: 'window',
      returnByValue: false,
    })) as { result?: { objectId?: string } }
    const objectId = winObj.result?.objectId
    if (objectId === undefined || objectId === '') {
      throw new GinkoError('STAGE_UNAVAILABLE', '无法获取目标页主世界 window 引用')
    }
    const callRes = (await dbg.sendCommand('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: MAIN_WORLD_SIGNED_FETCH_FN,
      arguments: [{ value: args }],
      awaitPromise: true,
      returnByValue: true,
    })) as { result?: { value?: MainWorldFetchRawResult }; exceptionDetails?: { text?: string } }
    if (callRes.exceptionDetails !== undefined) {
      throw new GinkoError('STAGE_UNAVAILABLE', `页内签名请求异常：${callRes.exceptionDetails.text ?? 'unknown'}`)
    }
    if (callRes.result?.value === undefined) {
      throw new GinkoError('STAGE_UNAVAILABLE', '页内签名请求未返回结构化结果')
    }
    return callRes.result.value
  } finally {
    state.count -= 1
    if (state.count <= 0) {
      transientAttachments.delete(webContents)
      if (state.attachedByUs && dbg.isAttached()) {
        try {
          dbg.detach()
        } catch {
          // 视图已关闭时忽略
        }
      }
    }
  }
}

// ── 1. platform_signedFetch ────────────────────────────────────────────────

const PLACEHOLDER_RE = /\{([A-Za-z0-9_]+)\}/g
const COMPILED_RESPONSE_SCHEMAS = new WeakMap<Record<string, unknown>, (value: unknown) => void>()

function getCompiledResponseSchemaValidator(schema: Record<string, unknown>): (value: unknown) => void {
  let validator = COMPILED_RESPONSE_SCHEMAS.get(schema)
  if (validator === undefined) {
    validator = compileJsonSchema(schema)
    COMPILED_RESPONSE_SCHEMAS.set(schema, validator)
  }
  return validator
}

function assertTabSameOriginForSignedFetch(currentUrl: string | undefined, expectedOrigin: string): void {
  if (typeof currentUrl !== 'string' || currentUrl.trim() === '') {
    throw new GinkoError(
      'GRANT_DENIED',
      `目标标签当前站点未知，拒绝在未确认同源状态下执行 platform_signedFetch（期望 ${expectedOrigin}）`,
      { tabOrigin: '', endpointOrigin: expectedOrigin },
    )
  }
  let tabOrigin = ''
  try {
    tabOrigin = new URL(currentUrl).origin
  } catch {
    tabOrigin = ''
  }
  if (tabOrigin !== expectedOrigin) {
    throw new GinkoError(
      'GRANT_DENIED',
      `目标标签当前站点（${tabOrigin || 'unknown'}）与声明端点站点（${expectedOrigin}）不同源，拒绝执行 platform_signedFetch`,
      { tabOrigin, endpointOrigin: expectedOrigin },
    )
  }
}

export type SignedFetchCaller = PrimitiveCaller

export type ResolvedSignedFetchTab = {
  readonly tabId: string
  readonly sessionId: string
  readonly currentUrl?: string
  readonly owner: 'human' | 'client'
  readonly ownerClientId?: string
  readonly lendStatus?: string
  readonly lendClientId?: string
}

export type SignedFetchDeps = {
  readonly getRunningPackage: (packageId: string) => LoadedPackage | undefined
  readonly isExtensionOf?: (candidatePackageId: string, hostPackageId: string) => boolean
  readonly resolveTab: (tabId: string) => ResolvedSignedFetchTab | null
  readonly readCsrfCookie: (sessionId: string, origin: string, csrf: CsrfDecl) => Promise<string>
  readonly runInMainWorld: (tabId: string, args: MainWorldFetchArgs) => Promise<MainWorldFetchRawResult>
  readonly runsRoot: () => string
}

function assertTabAccessibleForSignedFetch(tab: ResolvedSignedFetchTab, caller: SignedFetchCaller): void {
  if (caller.kind === 'human') return
  const cid = caller.clientId
  if (cid === undefined || cid === '') throw new GinkoError('PAIRING_INVALID', '缺少调用客户端身份')
  if (tab.owner === 'client' && tab.ownerClientId === cid) return
  if (tab.owner === 'human' && tab.lendStatus === 'active' && tab.lendClientId === cid) return
  if (tab.owner === 'human') {
    throw new GinkoError('NOT_LENT', '无法在未借出的人类标签上执行 platform_signedFetch；请先 tab_open 自有后台标签')
  }
  throw new GinkoError('TAB_BUSY', '目标标签属于其他客户端，禁止执行 platform_signedFetch')
}

export function buildDeclaredEndpointUrl(endpoint: EndpointDecl, params: Record<string, unknown> | undefined): URL {
  const safeParams: Record<string, unknown> = { ...(params ?? {}) }
  if (endpoint.params !== undefined) {
    for (const [key, prop] of Object.entries(endpoint.params.properties)) {
      if (safeParams[key] === undefined && 'default' in prop && prop.default !== undefined) {
        safeParams[key] = prop.default
      }
    }
    validateAgainstJsonSchema(endpoint.params, safeParams)
  }

  const usedInPath = new Set<string>()
  const resolvedPath = endpoint.pathTemplate.replace(PLACEHOLDER_RE, (_match, key: string) => {
    const val = safeParams[key]
    if (val === undefined || val === null || val === '') {
      throw new GinkoError('INVALID_INPUT', `端点 ${endpoint.id} 缺少路径参数：${key}`, { field: key })
    }
    if (typeof val === 'object') {
      throw new GinkoError('INVALID_INPUT', `端点 ${endpoint.id} 路径参数 ${key} 不能是对象`, { field: key })
    }
    usedInPath.add(key)
    return encodeURIComponent(String(val))
  })
  if (!resolvedPath.startsWith('/') || resolvedPath.includes('..') || resolvedPath.includes('\\')) {
    throw new GinkoError('INVALID_INPUT', `端点 ${endpoint.id} 解析路径非法`)
  }
  const url = new URL(resolvedPath, endpoint.origin)
  if (url.origin !== endpoint.origin) {
    throw new GinkoError('INVALID_INPUT', `端点 ${endpoint.id} 拼装 URL 越出声明 origin：${endpoint.origin}`)
  }
  for (const [key, val] of Object.entries(safeParams)) {
    if (usedInPath.has(key) || val === undefined) continue
    url.searchParams.set(key, typeof val === 'string' ? val : JSON.stringify(val))
  }
  return url
}

export async function executeSignedFetch(
  deps: SignedFetchDeps,
  input: PlatformSignedFetchInput,
  caller: SignedFetchCaller,
): Promise<PlatformSignedFetchOutput> {
  assertCallerAuthorizedForPackage(caller, input.packageId, deps.isExtensionOf)

  const tab = deps.resolveTab(input.tabId)
  if (tab === null) throw new GinkoError('NOT_FOUND', `找不到标签：${input.tabId}`)
  assertTabAccessibleForSignedFetch(tab, caller)

  const loaded = deps.getRunningPackage(input.packageId)
  if (loaded === undefined) {
    throw new GinkoError('PACKAGE_DEPENDENCY_MISSING', `平台包未启动或未通过验签：${input.packageId}`)
  }

  const endpoint = loaded.declarations.endpoints.get(input.endpointId)
  if (endpoint === undefined) {
    throw new GinkoError('NOT_FOUND', `平台包 ${input.packageId} 未声明端点：${input.endpointId}`)
  }
  if (endpoint.effect !== 'read') {
    throw new GinkoError('GRANT_DENIED', `platform_signedFetch 仅允许 effect=read 端点，已拒绝写端点：${endpoint.id}`)
  }
  if ((endpoint.method === 'GET' || endpoint.method === 'HEAD') && input.body !== undefined) {
    throw new GinkoError('INVALID_INPUT', `端点 ${endpoint.id} 为 ${endpoint.method}，禁止传 body`)
  }

  const allowedOrigins = new Set(loaded.manifest.origins)
  const url = buildDeclaredEndpointUrl(endpoint, input.params)
  if (!allowedOrigins.has(url.origin)) {
    throw new GinkoError('GRANT_DENIED', `端点 origin 不在包白名单内：${url.origin}`)
  }

  // 同源校验（fail-closed）：目标标签当前所在页面 origin 必须存在且严格等于目标端点 origin（防止在未知/异源页上错发 CSRF / 跨源请求）
  assertTabSameOriginForSignedFetch(tab.currentUrl, url.origin)

  let csrfToken: string | undefined
  let csrfHeader: string | undefined
  if (endpoint.csrf !== undefined && endpoint.csrf.source === 'cookie') {
    csrfToken = await deps.readCsrfCookie(tab.sessionId, url.origin, endpoint.csrf)
    csrfHeader = endpoint.csrf.header ?? 'x-csrftoken'
    // 读取 Cookie 异步返回后再次复核当前标签同源，缩小导航竞态窗口后再向主世界传递 CSRF Token
    const latestTab = deps.resolveTab(input.tabId)
    if (latestTab === null) throw new GinkoError('NOT_FOUND', `找不到标签：${input.tabId}`)
    assertTabSameOriginForSignedFetch(latestTab.currentUrl, url.origin)
  }

  const raw = await deps.runInMainWorld(tab.tabId, {
    transport: endpoint.transport ?? 'fetch',
    method: endpoint.method,
    url: url.toString(),
    expectedOrigin: url.origin,
    headers: endpoint.headers ?? {},
    ...(input.body === undefined ? {} : { body: input.body }),
    ...(csrfHeader !== undefined && csrfToken !== undefined && csrfToken !== '' ? { csrfHeader, csrfToken } : {}),
    timeoutMs: DEFAULT_SIGNED_FETCH_TIMEOUT_MS,
    maxBytes: endpoint.response.maxBytes,
    responseKind: endpoint.response.kind,
  })

  if (raw.error === 'origin_mismatch') {
    throw new GinkoError('GRANT_DENIED', `目标标签在签名请求执行前发生跨源导航，已拒绝执行 platform_signedFetch`, {
      endpointOrigin: url.origin,
      finalUrl: raw.finalUrl ?? '',
    })
  }
  if (raw.error === 'max_bytes_exceeded' || raw.bytes > endpoint.response.maxBytes) {
    throw new GinkoError(
      'EVIDENCE_REJECTED',
      `端点 ${endpoint.id} 响应超出字节上限（${endpoint.response.maxBytes}B）`,
      {
        bytes: raw.bytes,
        maxBytes: endpoint.response.maxBytes,
      },
    )
  }
  if (raw.error !== undefined && raw.status === 0) {
    throw new GinkoError('STAGE_UNAVAILABLE', `页内签名请求失败：${raw.error}`)
  }

  const finalOrigin = (() => {
    try {
      return new URL(raw.finalUrl ?? url.toString()).origin
    } catch {
      return ''
    }
  })()
  if (!allowedOrigins.has(finalOrigin)) {
    throw new GinkoError('EVIDENCE_REJECTED', `签名请求最终落点越出包白名单 origins：${finalOrigin || 'invalid'}`)
  }

  const contentType = raw.contentType ?? ''
  if (endpoint.response.kind !== 'json' && raw.isZip === true && typeof raw.base64 === 'string') {
    const buf = Buffer.from(raw.base64, 'base64')
    if (buf.byteLength > endpoint.response.maxBytes) {
      throw new GinkoError('EVIDENCE_REJECTED', `同步二进制导出超出字节上限（${endpoint.response.maxBytes}B）`)
    }
    const sha256 = createHash('sha256').update(buf).digest('hex')
    const clientDir = sanitizeSegment(caller.clientId ?? 'human', 'human')
    const runDir = join(deps.runsRoot(), `rpa-${clientDir}`, randomUUID())
    await mkdir(runDir, { recursive: true })
    const artifactPath = join(runDir, `${sanitizeSegment(endpoint.id, 'export')}.zip`)
    await writeFile(artifactPath, buf)
    return {
      status: raw.status,
      contentType,
      finalOrigin,
      bytes: buf.byteLength,
      untrusted: true,
      artifactPath,
      sha256,
    }
  }

  let parsedData: unknown
  if (endpoint.response.kind === 'base64') {
    parsedData = typeof raw.base64 === 'string' ? raw.base64 : Buffer.from(raw.text ?? '', 'utf8').toString('base64')
  } else {
    const rawText =
      raw.text ?? (typeof raw.base64 === 'string' ? Buffer.from(raw.base64, 'base64').toString('utf8') : '')
    parsedData = rawText
    if (endpoint.response.kind === 'json') {
      try {
        parsedData = JSON.parse(rawText)
      } catch {
        throw new GinkoError('EVIDENCE_REJECTED', `端点 ${endpoint.id} 声明返回 json 但响应无法解析`)
      }
    }
  }

  // 恢复 I27：对声明了 response.schema 且 HTTP 2xx 的响应真实执行预编译（缓存）JSON Schema 校验
  if (endpoint.response.schema !== undefined && raw.status >= 200 && raw.status < 300) {
    const responseSchema = loaded.declarations.schemas.get(endpoint.response.schema)
    if (responseSchema === undefined) {
      throw new GinkoError(
        'EVIDENCE_REJECTED',
        `端点 ${endpoint.id} 缺少已加载的响应 Schema：${endpoint.response.schema}`,
      )
    }
    try {
      getCompiledResponseSchemaValidator(responseSchema)(parsedData)
    } catch (error) {
      throw new GinkoError(
        'EVIDENCE_REJECTED',
        `端点 ${endpoint.id} 响应不符合声明 Schema（${endpoint.response.schema}）：${error instanceof Error ? error.message : String(error)}`,
        { endpointId: endpoint.id, schema: endpoint.response.schema },
      )
    }
  }

  return { status: raw.status, contentType, finalOrigin, bytes: raw.bytes, untrusted: true, data: parsedData }
}

// ── 2. platform_downloadFile（含 DNS 重绑定防护与请求超时）──────────────────

export type DownloadFetchResponseLike = {
  readonly status: number
  readonly ok: boolean
  readonly headers: { get(name: string): string | null }
  readonly body?: ReadableStream<Uint8Array> | null
  arrayBuffer(): Promise<ArrayBuffer>
}

export type DownloadDnsLookupFn = (hostname: string) => Promise<ReadonlyArray<{ address: string }>>

export type DownloadFileDeps = {
  readonly getRunningPackage: (packageId: string) => LoadedPackage | undefined
  readonly isExtensionOf?: (candidatePackageId: string, hostPackageId: string) => boolean
  readonly sessionFetch: (
    sessionId: string,
    url: string,
    init: { method: 'GET'; redirect: 'manual'; credentials: 'include'; signal?: AbortSignal },
  ) => Promise<DownloadFetchResponseLike>
  readonly anonymousFetch: (
    url: string,
    init: { method: 'GET'; redirect: 'manual'; credentials: 'omit'; signal?: AbortSignal },
  ) => Promise<DownloadFetchResponseLike>
  readonly lookupDns?: DownloadDnsLookupFn
  readonly runsRoot: () => string
  readonly maxBytes?: number
  readonly timeoutMs?: number
}

function isForbiddenIpv4(a: number, b: number): boolean {
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  return false
}

function parseIpv4Octets(text: string): [number, number, number, number] | null {
  const parts = text.split('.')
  if (parts.length !== 4) return null
  const nums: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const val = Number(part)
    if (val < 0 || val > 255) return null
    nums.push(val)
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!]
}

function parseIpv6Groups(raw: string): number[] | null {
  const withoutZone = raw.split('%')[0] ?? ''
  if (withoutZone === '') return null
  let addr = withoutZone
  const lastColon = addr.lastIndexOf(':')
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Octets(addr.slice(lastColon + 1))
    if (v4 === null) return null
    const hi = ((v4[0] << 8) | v4[1]).toString(16)
    const lo = ((v4[2] << 8) | v4[3]).toString(16)
    addr = `${addr.slice(0, lastColon)}:${hi}:${lo}`
  }
  const halves = addr.split('::')
  if (halves.length > 2) return null
  const parseSide = (side: string): number[] | null => {
    if (side === '') return []
    const out: number[] = []
    for (const part of side.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null
      out.push(Number.parseInt(part, 16))
    }
    return out
  }
  const left = parseSide(halves[0]!)
  const right = halves.length === 2 ? parseSide(halves[1]!) : []
  if (left === null || right === null) return null
  if (halves.length === 1) return left.length === 8 ? left : null
  const fill = 8 - left.length - right.length
  if (fill < 1) return null
  return [...left, ...Array.from({ length: fill }, () => 0), ...right]
}

export function isForbiddenHostOrIp(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (lower === '' || lower === 'localhost' || lower.endsWith('.localhost') || lower.endsWith('.local')) return true
  const v4 = parseIpv4Octets(lower)
  if (v4 !== null) return isForbiddenIpv4(v4[0], v4[1])
  if (lower.includes(':')) {
    const g = parseIpv6Groups(lower)
    if (g === null) return true
    const headZeros = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0
    if (headZeros && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true
    if (headZeros && (g[5] === 0xffff || g[5] === 0)) {
      return isForbiddenIpv4(g[6]! >> 8, g[6]! & 0xff)
    }
    if ((g[0]! & 0xfe00) === 0xfc00) return true
    if ((g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0) return true
    if ((g[0]! & 0xff00) === 0xff00) return true
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return isForbiddenIpv4(g[6]! >> 8, g[6]! & 0xff)
    }
  }
  return false
}

export function assertAllowedDownloadUrl(rawUrl: string, allowedHosts: ReadonlySet<string>): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new GinkoError('INVALID_INPUT', '下载 URL 非法')
  }
  if (parsed.protocol !== 'https:') {
    throw new GinkoError('EVIDENCE_REJECTED', `仅允许 https 下载，已拒绝协议：${parsed.protocol}`)
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    throw new GinkoError('EVIDENCE_REJECTED', `仅允许默认 443 端口下载，已拒绝非标准端口：${parsed.port}`)
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new GinkoError('EVIDENCE_REJECTED', '下载 URL 禁止携带 userinfo 凭据')
  }
  const host = parsed.hostname.toLowerCase()
  if (isForbiddenHostOrIp(host)) {
    throw new GinkoError('EVIDENCE_REJECTED', `下载目标命中受限内网/回环地址：${host}`)
  }
  if (!allowedHosts.has(host)) {
    throw new GinkoError('GRANT_DENIED', `下载域名不在平台包 download.allowedHosts 白名单内：${host}`, { host })
  }
  return parsed
}

async function assertResolvedDnsPublic(hostname: string, lookupFn?: DownloadDnsLookupFn): Promise<void> {
  if (lookupFn === undefined) return
  let records: ReadonlyArray<{ address: string }>
  try {
    records = await lookupFn(hostname)
  } catch {
    throw new GinkoError('EVIDENCE_REJECTED', `无法解析下载目标 DNS：${hostname}`, { host: hostname })
  }
  if (records.length === 0) {
    throw new GinkoError('EVIDENCE_REJECTED', `下载目标 DNS 无有效解析记录：${hostname}`, { host: hostname })
  }
  for (const rec of records) {
    if (isForbiddenHostOrIp(rec.address)) {
      throw new GinkoError(
        'EVIDENCE_REJECTED',
        `下载目标 ${hostname} 解析至受限内网/回环 IP（${rec.address}），疑似 DNS 重绑定，已拒绝`,
        { host: hostname },
      )
    }
  }
}

function safeDownloadFilename(suggested?: string, expectedSourceId?: string, mime = ''): string {
  const raw = suggested !== undefined && suggested.trim() !== '' ? basename(suggested.trim()) : ''
  const cleaned = raw.replace(/[^A-Za-z0-9_\u4e00-\u9fa5.-]/g, '_').replace(/^\.+/, '')
  const ext = extname(cleaned).toLowerCase()
  if (cleaned !== '' && /^\.[a-z0-9]{1,8}$/.test(ext)) return cleaned.slice(0, 120)
  const lowerMime = mime.toLowerCase()
  const fallbackExt = lowerMime.includes('csv')
    ? '.csv'
    : lowerMime.includes('spreadsheet') || lowerMime.includes('excel')
      ? '.xlsx'
      : lowerMime.includes('json')
        ? '.json'
        : lowerMime.includes('text/')
          ? '.txt'
          : '.bin'
  const stem = (expectedSourceId ?? 'artifact').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'artifact'
  return `${stem}${fallbackExt}`
}

async function writeResponseWithLimit(
  resp: DownloadFetchResponseLike,
  outPath: string,
  maxBytes: number,
): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash('sha256')
  let totalBytes = 0
  const fileStream = createWriteStream(outPath)

  const writeChunk = async (chunk: Uint8Array): Promise<void> => {
    totalBytes += chunk.byteLength
    if (totalBytes > maxBytes) {
      throw new GinkoError('EVIDENCE_REJECTED', `下载文件超出字节上限（${maxBytes}B）`, { bytes: totalBytes, maxBytes })
    }
    hash.update(chunk)
    if (!fileStream.write(chunk)) {
      await new Promise<void>((resolveDrain, rejectDrain) => {
        fileStream.once('drain', resolveDrain)
        fileStream.once('error', rejectDrain)
      })
    }
  }

  try {
    if (resp.body !== undefined && resp.body !== null) {
      const reader = resp.body.getReader()
      let completed = false
      try {
        for (;;) {
          const next = await reader.read()
          if (next.done) {
            completed = true
            break
          }
          if (next.value !== undefined && next.value.byteLength > 0) await writeChunk(next.value)
        }
      } finally {
        if (!completed) await reader.cancel().catch(() => undefined)
        reader.releaseLock()
      }
    } else {
      const buf = new Uint8Array(await resp.arrayBuffer())
      if (buf.byteLength > 0) await writeChunk(buf)
    }

    await new Promise<void>((resolveEnd, rejectEnd) => {
      fileStream.end(() => resolveEnd())
      fileStream.once('error', rejectEnd)
    })

    if (totalBytes === 0) throw new GinkoError('EVIDENCE_REJECTED', '下载文件为空（0 字节）')
    return { bytes: totalBytes, sha256: hash.digest('hex') }
  } catch (error) {
    fileStream.on('error', () => undefined)
    fileStream.destroy()
    await unlink(outPath).catch(() => undefined)
    throw error
  }
}

export async function executeDownloadFile(
  deps: DownloadFileDeps,
  input: PlatformDownloadFileInput,
  caller: SignedFetchCaller,
): Promise<PlatformDownloadFileOutput> {
  assertCallerAuthorizedForPackage(caller, input.packageId, deps.isExtensionOf)

  const loaded = deps.getRunningPackage(input.packageId)
  if (loaded === undefined) {
    throw new GinkoError('PACKAGE_DEPENDENCY_MISSING', `平台包未启动或未通过验签：${input.packageId}`)
  }
  const allowedHostsList = loaded.manifest.download?.allowedHosts ?? []
  if (allowedHostsList.length === 0) {
    throw new GinkoError('GRANT_DENIED', `平台包 ${input.packageId} 未声明 download.allowedHosts，禁止下载`)
  }
  const allowedHosts = new Set(allowedHostsList.map((host) => host.toLowerCase()))
  const allowedOrigins = new Set(loaded.manifest.origins)
  const maxBytes = deps.maxBytes ?? PLATFORM_DOWNLOAD_MAX_BYTES
  const timeoutMs = deps.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS

  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  timer.unref?.()

  try {
    let currentUrl = input.url
    for (let hop = 0; hop <= DOWNLOAD_MAX_REDIRECT_HOPS; hop += 1) {
      const parsed = assertAllowedDownloadUrl(currentUrl, allowedHosts)
      await assertResolvedDnsPublic(parsed.hostname.toLowerCase(), deps.lookupDns)
      const isSameOrigin = allowedOrigins.has(parsed.origin)
      let resp: DownloadFetchResponseLike
      try {
        resp = isSameOrigin
          ? await deps.sessionFetch(input.sessionId, parsed.toString(), {
              method: 'GET',
              redirect: 'manual',
              credentials: 'include',
              signal: controller.signal,
            })
          : await deps.anonymousFetch(parsed.toString(), {
              method: 'GET',
              redirect: 'manual',
              credentials: 'omit',
              signal: controller.signal,
            })
      } catch (error) {
        if (timedOut) {
          throw new GinkoError('WAIT_TIMEOUT', `受控下载超时（>${timeoutMs}ms）：${parsed.hostname}`, {
            host: parsed.hostname,
            timeoutMs,
          })
        }
        throw error
      }

      if (resp.status >= 300 && resp.status < 400) {
        const location = resp.headers.get('location')
        if (location === null || location.trim() === '') {
          throw new GinkoError('EVIDENCE_REJECTED', '下载重定向缺少 Location 头')
        }
        if (hop === DOWNLOAD_MAX_REDIRECT_HOPS) {
          throw new GinkoError('EVIDENCE_REJECTED', `下载重定向超过上限（${DOWNLOAD_MAX_REDIRECT_HOPS} 跳）`)
        }
        try {
          currentUrl = new URL(location, parsed).toString()
        } catch {
          throw new GinkoError('EVIDENCE_REJECTED', '下载重定向 Location URL 不可解析')
        }
        continue
      }

      if (!resp.ok) {
        throw new GinkoError('EVIDENCE_REJECTED', `下载失败：HTTP ${resp.status}`, {
          status: resp.status,
          host: parsed.hostname,
        })
      }

      const mime = resp.headers.get('content-type') ?? 'application/octet-stream'
      const clientDir = sanitizeSegment(caller.clientId ?? 'human', 'human')
      const runDir = join(deps.runsRoot(), `rpa-${clientDir}`, randomUUID())
      await mkdir(runDir, { recursive: true })
      const fileName = safeDownloadFilename(input.suggestedFilename, input.expectedSourceId, mime)
      const artifactPath = join(runDir, fileName)

      let written: { bytes: number; sha256: string }
      try {
        written = await writeResponseWithLimit(resp, artifactPath, maxBytes)
      } catch (error) {
        if (timedOut) {
          throw new GinkoError('WAIT_TIMEOUT', `受控下载流式读取超时（>${timeoutMs}ms）：${parsed.hostname}`, {
            host: parsed.hostname,
            timeoutMs,
          })
        }
        throw error
      }
      return {
        artifactPath,
        sha256: written.sha256,
        bytes: written.bytes,
        mime,
        finalHost: parsed.hostname.toLowerCase(),
      }
    }
    throw new GinkoError('EVIDENCE_REJECTED', `下载重定向超过上限（${DOWNLOAD_MAX_REDIRECT_HOPS} 跳）`)
  } finally {
    clearTimeout(timer)
  }
}

// ── 3. platform_identityProbe ──────────────────────────────────────────────

const CHALLENGE_URL_RE = /captcha|verify|challenge|\brisk\b|security/i
const LOGIN_URL_RE = /login|passport|signin|\bsso\b/i

export type IdentityProbeTabInfo = { readonly tabId: string; readonly url: string }
export type IdentityProbeWriteback = {
  readonly health: Exclude<PlatformIdentityHealth, 'unknown'>
  readonly identityFingerprint: string
}

export type IdentityProbeDeps = {
  readonly getRunningPackage: (packageId: string) => LoadedPackage | undefined
  readonly isExtensionOf?: (candidatePackageId: string, hostPackageId: string) => boolean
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

export function buildProbeIdentityFingerprint(
  packageId: string,
  identity: PlatformIdentityProbeOutput['identity'],
): string {
  if (identity === undefined) return 'unknown'
  const parts: string[] = []
  if (identity.entityId !== undefined) parts.push(`entity:${identity.entityId}`)
  if (identity.shopId !== undefined) parts.push(`shop:${identity.shopId}`)
  if (identity.accountId !== undefined) parts.push(`account:${identity.accountId}`)
  if (identity.subAccountId !== undefined) parts.push(`sub:${identity.subAccountId}`)
  if (identity.advertiserId !== undefined) parts.push(`advertiser:${identity.advertiserId}`)
  if (parts.length === 0) {
    if (identity.entityName !== undefined) parts.push(`entityName:${identity.entityName}`)
    if (identity.shopName !== undefined) parts.push(`shopName:${identity.shopName}`)
    if (identity.accountName !== undefined) parts.push(`accountName:${identity.accountName}`)
    if (identity.advertiserName !== undefined) parts.push(`advertiserName:${identity.advertiserName}`)
  }
  return parts.length > 0 ? `${packageId}:${parts.join('|')}` : 'unknown'
}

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
    if (caller.kind !== 'human') {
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
    if (caller.kind !== 'human') {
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
  extraFields: readonly string[] = [],
): PlatformIdentityProbeOutput['identity'] | undefined {
  if (!isRecord(raw)) return undefined
  const nested = isRecord(raw['data']) ? raw['data'] : raw
  const entityId = readStringField(nested, ['entity_id', 'entityId'])
  const entityName = readStringField(nested, ['entity_name', 'entityName'])
  const accountId = readStringField(nested, ['account_id', 'accountId', ...extraFields])
  const accountName = readStringField(nested, ['account_name', 'accountName'])
  const subAccountId = readStringField(nested, ['sub_account_id', 'subAccountId'])
  const subAccountName = readStringField(nested, ['sub_account_name', 'subAccountName'])
  // 兼容别名（支持下游过渡期清单声明）
  const shopId = readStringField(nested, ['shop_id', 'shopId'])
  const shopName = readStringField(nested, ['shop_name', 'shopName'])
  const advertiserId = readStringField(nested, ['advertiser_id', 'advertiserId', ...extraFields])
  const advertiserName = readStringField(nested, ['advertiser_name', 'advertiserName'])

  const identity: NonNullable<PlatformIdentityProbeOutput['identity']> = {
    ...(entityId === undefined ? {} : { entityId }),
    ...(entityName === undefined ? {} : { entityName }),
    ...(accountId === undefined ? {} : { accountId }),
    ...(accountName === undefined ? {} : { accountName }),
    ...(subAccountId === undefined ? {} : { subAccountId }),
    ...(subAccountName === undefined ? {} : { subAccountName }),
    ...(shopId === undefined ? {} : { shopId }),
    ...(shopName === undefined ? {} : { shopName }),
    ...(advertiserId === undefined ? {} : { advertiserId }),
    ...(advertiserName === undefined ? {} : { advertiserName }),
  }
  return Object.keys(identity).length > 0 ? identity : undefined
}

function extractQueryParamValue(href: string, queryParams: readonly string[]): string | undefined {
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

function inferReadIdentityEndpointId(loaded: LoadedPackage, href: string): string | undefined {
  let tabOrigin = ''
  try {
    tabOrigin = new URL(href).origin
  } catch {
    return undefined
  }
  for (const ep of loaded.declarations.endpoints.values()) {
    if (
      ep.effect === 'read' &&
      ep.method === 'GET' &&
      ep.origin === tabOrigin &&
      ep.response.kind === 'json' &&
      /(?:^|\.)(?:account_info|identity|entity_info|profile)$/i.test(ep.id)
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
  assertCallerAuthorizedForPackage(caller, input.packageId, deps.isExtensionOf)

  const checkedAt = deps.now()
  const loaded = deps.getRunningPackage(input.packageId)
  if (loaded === undefined) {
    throw new GinkoError('PACKAGE_DEPENDENCY_MISSING', `平台包未启动或未通过验签：${input.packageId}`)
  }

  const csrfPresent = await deps.hasCsrfCookie(input.sessionId, loaded.manifest.origins).catch(() => false)
  const tab = deps.resolveProbeTab(input.sessionId, caller, input.tabId)
  if (tab === null) return { health: 'unknown', csrfPresent, checkedAt }

  let tabOrigin = ''
  try {
    tabOrigin = new URL(tab.url).origin
  } catch {
    tabOrigin = ''
  }
  if (!loaded.manifest.origins.includes(tabOrigin)) {
    return { health: 'unknown', csrfPresent, checkedAt }
  }

  const urlHealth = classifyIdentityUrl(tab.url)
  if (urlHealth !== null) return { health: urlHealth, csrfPresent, href: tab.url.slice(0, 2_048), checkedAt }

  const extraJsonFields = [
    ...(loaded.manifest.identityProbe?.accountJsonFields ?? []),
    ...(loaded.manifest.identityProbe?.advertiserJsonFields ?? []),
  ]
  const extraQueryParams = [
    ...(loaded.manifest.identityProbe?.accountQueryParams ?? []),
    ...(loaded.manifest.identityProbe?.advertiserQueryParams ?? []),
  ]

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
      const identity = extractIdentityFromJson(res.data, extraJsonFields)
      if (identity === undefined) return { health: 'unknown', csrfPresent, href: tab.url.slice(0, 2_048), checkedAt }
      return { health: 'valid', csrfPresent, href: tab.url.slice(0, 2_048), identity, checkedAt }
    } catch (error) {
      if (error instanceof GinkoError && (error.code === 'NOT_LENT' || error.code === 'TAB_BUSY')) throw error
      return { health: 'unknown', csrfPresent, href: tab.url.slice(0, 2_048), checkedAt }
    }
  }

  const urlAccountId = extractQueryParamValue(tab.url, extraQueryParams)
  if (urlAccountId !== undefined && csrfPresent) {
    return {
      health: 'valid',
      csrfPresent,
      href: tab.url.slice(0, 2_048),
      identity: { accountId: urlAccountId, advertiserId: urlAccountId },
      checkedAt,
    }
  }

  return { health: 'unknown', csrfPresent, href: tab.url.slice(0, 2_048), checkedAt }
}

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

// ── 通用实体会话绑定表（守 I21，human-only / plugin_ui-only 写）──────────────

export const PKG_ENTITY_BINDINGS_SETTING_KEY = 'pkg.entityBindings'
export const LEGACY_DATA_BINDINGS_SETTING_KEY = 'data.bindings'

export type PackageEntityBindingRecord = {
  readonly packageId: string
  readonly entityRef: string
  readonly primarySessionId: string
  readonly sessionIds: string[]
  readonly scopeTag?: string
  readonly updatedAt: number
}
export type PackageEntityBinding = PackageEntityBindingRecord

const SCOPE_TAG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/

function uniqueNonEmptyStrings(primary: string, extra: readonly unknown[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const push = (val: unknown): void => {
    if (typeof val !== 'string') return
    const trimmed = val.trim()
    if (trimmed === '' || seen.has(trimmed)) return
    seen.add(trimmed)
    out.push(trimmed)
  }
  push(primary)
  for (const item of extra) push(item)
  return out
}

function parseBindingRecord(value: unknown, fallbackNow: number): PackageEntityBindingRecord | null {
  if (!isRecord(value)) return null
  const packageId = typeof value['packageId'] === 'string' ? value['packageId'].trim() : ''
  const entityRef = typeof value['entityRef'] === 'string' ? value['entityRef'].trim() : ''
  const primarySessionId = typeof value['primarySessionId'] === 'string' ? value['primarySessionId'].trim() : ''
  if (!isValidPackageId(packageId) || entityRef === '' || primarySessionId === '') return null
  const rawSessions = Array.isArray(value['sessionIds']) ? value['sessionIds'] : []
  const sessionIds = uniqueNonEmptyStrings(primarySessionId, rawSessions)
  const rawScopeTag = typeof value['scopeTag'] === 'string' ? value['scopeTag'].trim() : ''
  const scopeTag = rawScopeTag !== '' && SCOPE_TAG_PATTERN.test(rawScopeTag) ? rawScopeTag : undefined
  const rawUpdatedAt = value['updatedAt']
  const updatedAt = typeof rawUpdatedAt === 'number' && Number.isFinite(rawUpdatedAt) ? rawUpdatedAt : fallbackNow
  return {
    packageId,
    entityRef,
    primarySessionId,
    sessionIds,
    ...(scopeTag === undefined ? {} : { scopeTag }),
    updatedAt,
  }
}

function lockEvaluateBeforePersist(ctx: Context, sessionId: string, entityRef: string): void {
  const targetSession = ctx.core.store.getSession?.(sessionId) ?? null
  if (targetSession !== null && targetSession.policy.evaluate === true) {
    ctx.sessionHost?.sessions?.update(sessionId, {
      policy: { ...targetSession.policy, evaluate: false },
    })
    ctx.core.onAudit({ type: 'evaluate_locked_by_binding', sessionId, entityRef })
  }
}

export function readAllEntityBindings(ctx: Context): PackageEntityBindingRecord[] {
  const now = ctx.core.clock.now()
  const raw = ctx.core.store.getSetting(PKG_ENTITY_BINDINGS_SETTING_KEY)
  if (Array.isArray(raw) && raw.length > 0) {
    const out: PackageEntityBindingRecord[] = []
    for (const item of raw) {
      const parsed = parseBindingRecord(item, now)
      if (parsed !== null) out.push(parsed)
    }
    return out
  }
  // 历史 data.bindings 惰性迁移：落盘前先锁死 evaluate=false（守 I21）
  const rawLegacy = ctx.core.store.getSetting(LEGACY_DATA_BINDINGS_SETTING_KEY)
  if (!Array.isArray(rawLegacy) || rawLegacy.length === 0) return []
  const migrated: PackageEntityBindingRecord[] = []
  const seenRefs = new Set<string>()
  for (const item of rawLegacy) {
    if (!isRecord(item)) continue
    const packageId = typeof item['platform'] === 'string' ? item['platform'].trim() : ''
    const entityRef = typeof item['entityRef'] === 'string' ? item['entityRef'].trim() : ''
    const primarySessionId = typeof item['sessionId'] === 'string' ? item['sessionId'].trim() : ''
    if (!isValidPackageId(packageId) || entityRef === '' || primarySessionId === '' || seenRefs.has(entityRef)) continue
    seenRefs.add(entityRef)
    const adAccounts = Array.isArray(item['adAccounts']) ? item['adAccounts'] : []
    const extraSessions = adAccounts
      .map((a) => (isRecord(a) && typeof a['sessionId'] === 'string' ? a['sessionId'].trim() : ''))
      .filter((s) => s !== '')
    const sessionIds = uniqueNonEmptyStrings(primarySessionId, extraSessions)
    const createdAt =
      typeof item['createdAt'] === 'number' && Number.isFinite(item['createdAt']) ? item['createdAt'] : now
    for (const sid of sessionIds) lockEvaluateBeforePersist(ctx, sid, entityRef)
    migrated.push({ packageId, entityRef, primarySessionId, sessionIds, updatedAt: createdAt })
  }
  if (migrated.length > 0) {
    ctx.core.store.setSetting(PKG_ENTITY_BINDINGS_SETTING_KEY, migrated, now)
  }
  return migrated
}

export function readPackageEntityBindings(ctx: Context, packageId: string): PackageEntityBindingRecord[] {
  return readAllEntityBindings(ctx).filter((item) => item.packageId === packageId)
}

export function readLegacyBindingsJsonForPackage(ctx: Context, packageId: string): string | null {
  const rawLegacy = ctx.core.store.getSetting(LEGACY_DATA_BINDINGS_SETTING_KEY)
  if (!Array.isArray(rawLegacy) || rawLegacy.length === 0) return null
  const matching = rawLegacy.filter((item) => isRecord(item) && item['platform'] === packageId)
  return matching.length > 0 ? JSON.stringify(matching) : null
}

export function syncPackageEntityBindings(
  ctx: Context,
  packageId: string,
  bindings: readonly CompanionEntityBindingSyncItem[],
): PackageEntityBindingRecord[] {
  if (!isValidPackageId(packageId)) throw new GinkoError('INVALID_INPUT', `非法平台包 id：${packageId}`)
  const now = ctx.core.clock.now()
  const current = readAllEntityBindings(ctx)
  const otherPackages = current.filter((item) => item.packageId !== packageId)
  const otherRefOwners = new Map(otherPackages.map((item) => [item.entityRef, item]))

  const normalized: PackageEntityBindingRecord[] = []
  const seenRefs = new Set<string>()
  for (const item of bindings) {
    const entityRef = typeof item.entityRef === 'string' ? item.entityRef.trim() : ''
    const primarySessionId = typeof item.primarySessionId === 'string' ? item.primarySessionId.trim() : ''
    if (entityRef === '' || primarySessionId === '') {
      throw new GinkoError('INVALID_INPUT', '实体绑定项 entityRef 与 primarySessionId 不能为空')
    }
    if (seenRefs.has(entityRef)) continue
    const conflict = otherRefOwners.get(entityRef)
    if (conflict !== undefined) {
      throw new GinkoError('ENTITY_CONFLICT', `实体 ${entityRef} 已由包 ${conflict.packageId} 绑定`, {
        entityRef,
        existingPackageId: conflict.packageId,
      })
    }
    seenRefs.add(entityRef)
    let scopeTag: string | undefined
    if (item.scopeTag !== undefined) {
      if (typeof item.scopeTag !== 'string' || !SCOPE_TAG_PATTERN.test(item.scopeTag.trim())) {
        throw new GinkoError('INVALID_INPUT', `实体绑定项 scopeTag 非法：${String(item.scopeTag)}`)
      }
      scopeTag = item.scopeTag.trim()
    }
    const sessionIds = uniqueNonEmptyStrings(primarySessionId, Array.isArray(item.sessionIds) ? item.sessionIds : [])
    normalized.push({
      packageId,
      entityRef,
      primarySessionId,
      sessionIds,
      ...(scopeTag === undefined ? {} : { scopeTag }),
      updatedAt: now,
    })
  }

  for (const item of normalized) {
    for (const sid of item.sessionIds) lockEvaluateBeforePersist(ctx, sid, item.entityRef)
  }

  const next = [...otherPackages, ...normalized]
  ctx.core.store.setSetting(PKG_ENTITY_BINDINGS_SETTING_KEY, next, now)
  ctx.emit('ginko:packages/bindings-changed')
  return normalized
}

export function pruneDeletedSessionFromEntityBindings(ctx: Context, sessionId: string): boolean {
  const trimmed = sessionId.trim()
  if (trimmed === '') return false
  const current = readAllEntityBindings(ctx)
  let changed = false
  const next: PackageEntityBindingRecord[] = []
  for (const item of current) {
    if (item.primarySessionId === trimmed) {
      changed = true
      continue
    }
    const filteredSids = item.sessionIds.filter((sid) => sid !== trimmed)
    if (filteredSids.length !== item.sessionIds.length) {
      changed = true
      next.push({ ...item, sessionIds: filteredSids, updatedAt: ctx.core.clock.now() })
    } else {
      next.push(item)
    }
  }
  if (!changed) return false
  ctx.core.store.setSetting(PKG_ENTITY_BINDINGS_SETTING_KEY, next, ctx.core.clock.now())
  ctx.emit('ginko:packages/bindings-changed')
  return true
}

export function installPackageEntityBindings(ctx: Context): void {
  const resolvers = (ctx as Partial<Pick<Context, 'entityResolvers'>>).entityResolvers
  resolvers?.useDataEntityResolver((entityRef) => {
    const found = readAllEntityBindings(ctx).find((item) => item.entityRef === entityRef)
    if (found === undefined) return null
    return { sessionId: found.primarySessionId, sessionIds: found.sessionIds, packageId: found.packageId }
  })
  ctx.on('ginko:session/will-delete', (sessionId) => {
    pruneDeletedSessionFromEntityBindings(ctx, sessionId)
  })
}

// ── 瞬时 invoke_action Grant 覆盖层与伴生采集 Grant 对账 ────────────────────

type EphemeralGrantStore = { readonly byId: Map<string, Grant> }
const EPHEMERAL_STORES = new WeakMap<GrantService, EphemeralGrantStore>()

export function ensureEphemeralGrantOverlay(
  grants: GrantService | undefined,
  nowFn: () => number,
): EphemeralGrantStore | null {
  if (grants === undefined || typeof grants.listForClient !== 'function' || typeof grants.revoke !== 'function') {
    return null
  }
  const existing = EPHEMERAL_STORES.get(grants)
  if (existing !== undefined) return existing
  const store: EphemeralGrantStore = { byId: new Map() }
  const origListForClient = grants.listForClient.bind(grants)
  const origRevoke = grants.revoke.bind(grants)
  const origRevokeForSession =
    typeof grants.revokeForSession === 'function' ? grants.revokeForSession.bind(grants) : undefined

  grants.listForClient = (clientId: string): Grant[] => {
    const base = origListForClient(clientId)
    if (store.byId.size === 0) return base
    const now = nowFn()
    const extra: Grant[] = []
    for (const [id, grant] of store.byId) {
      if (grant.expiresAt !== null && grant.expiresAt <= now) store.byId.delete(id)
      else if (grant.clientId === clientId && grant.revokedAt === undefined) extra.push(grant)
    }
    return extra.length === 0 ? base : [...base, ...extra]
  }
  grants.revoke = (grantId: string): void => {
    if (!store.byId.delete(grantId)) origRevoke(grantId)
  }
  if (origRevokeForSession !== undefined) {
    grants.revokeForSession = (sessionId: string): number => {
      let removed = 0
      for (const [id, grant] of store.byId) {
        if (grant.scope.sessions.includes(sessionId)) {
          store.byId.delete(id)
          removed += 1
        }
      }
      return origRevokeForSession(sessionId) + removed
    }
  }
  EPHEMERAL_STORES.set(grants, store)
  return store
}

export function issueEphemeralInvokeActionGrant(input: {
  readonly grants: GrantService
  readonly nowFn: () => number
  readonly clientId: string
  readonly sessionId: string
  readonly origins: readonly string[]
  readonly timeoutMs?: number
}): { readonly grant: Grant; readonly revoke: () => void } {
  const sessionId = input.sessionId.trim()
  if (sessionId === '' || sessionId === '*') {
    throw new GinkoError('INVALID_INPUT', 'invoke_action 瞬时租约必须指定合法 sessionId')
  }
  const store = ensureEphemeralGrantOverlay(input.grants, input.nowFn)
  if (store === null) throw new GinkoError('STAGE_UNAVAILABLE', 'GrantService 未就绪，无法签发瞬时只读租约')
  const now = input.nowFn()
  const ttl = Math.min(Math.max(1, input.timeoutMs ?? INVOKE_ACTION_MAX_TIMEOUT_MS), INVOKE_ACTION_MAX_TIMEOUT_MS)
  const normalizedOrigins = [...new Set(input.origins.map((origin) => normalizeOriginPattern(origin)))]
  const grant: Grant = {
    id: `grant_ephemeral_${now.toString(36)}_${randomBytes(6).toString('hex')}`,
    clientId: input.clientId,
    scope: { sessions: [sessionId], origins: normalizedOrigins, entities: [] },
    capabilities: [...EPHEMERAL_INVOKE_ACTION_CAPABILITIES],
    constraints: {},
    presence: 'none',
    expiresAt: now + ttl,
    source: 'card',
    createdAt: now,
  }
  validateGrantShape(grant)
  store.byId.set(grant.id, grant)
  return { grant, revoke: () => void store.byId.delete(grant.id) }
}

function collectAllowedOriginsForHostAndExtensions(runtime: PackageRuntime, packageId: string): string[] {
  const loaded = runtime.getRunning(packageId)
  if (loaded === undefined) return []
  const origins = new Set<string>(loaded.manifest.origins)
  for (const host of loaded.manifest.download?.allowedHosts ?? []) {
    origins.add(`https://${host.trim().toLowerCase()}`)
  }
  for (const ext of runtime.listRunningExtensionsFor(packageId)) {
    for (const origin of ext.manifest.origins) origins.add(origin)
    for (const host of ext.manifest.download?.allowedHosts ?? []) {
      origins.add(`https://${host.trim().toLowerCase()}`)
    }
  }
  return [...origins]
}

function isCollectGrant(capabilities: readonly string[]): boolean {
  for (const cap of COMPANION_COLLECT_CAPABILITIES) {
    if (!capabilities.includes(cap)) return false
  }
  return true
}

function sameSet(actual: readonly string[], expected: ReadonlySet<string>): boolean {
  const actualSet = new Set(actual)
  if (actualSet.size !== expected.size) return false
  for (const item of expected) if (!actualSet.has(item)) return false
  return true
}

/** 为已托管伴生进程按自有绑定实体对账最小采集 Grant（合并已启动官方扩展模块的 origins/downloadHosts）。 */
export function ensureCompanionCollectGrantForBindings(
  ctx: Context,
  runtime: PackageRuntime,
  clientId: string | undefined,
  packageId: string | undefined,
  reconcile = false,
): void {
  if (clientId === undefined || clientId === '' || packageId === undefined || packageId === '') return
  const collectGrants = ctx.core.grants.listForClient(clientId).filter((grant) => isCollectGrant(grant.capabilities))
  const allowedOrigins = collectAllowedOriginsForHostAndExtensions(runtime, packageId)
  if (allowedOrigins.length === 0) {
    if (reconcile) {
      for (const stale of collectGrants) {
        try {
          ctx.core.grants.revoke(stale.id)
        } catch {}
      }
    }
    return
  }

  const sessions = new Set<string>()
  const entities = new Set<string>()
  for (const b of readPackageEntityBindings(ctx, packageId)) {
    const liveSids = b.sessionIds.filter((sid) => {
      try {
        ctx.sessionHost.sessions.get(sid)
        return true
      } catch {
        return false
      }
    })
    if (liveSids.length === 0) continue
    entities.add(b.entityRef)
    for (const sid of liveSids) sessions.add(sid)
  }

  const expectedOrigins = new Set(allowedOrigins.map((origin) => origin.toLowerCase()))
  if (reconcile) {
    const first = collectGrants[0]
    const exactMatch =
      sessions.size > 0 &&
      entities.size > 0 &&
      collectGrants.length === 1 &&
      first !== undefined &&
      first.scope.origins !== 'all' &&
      sameSet(first.scope.origins, expectedOrigins) &&
      sameSet(first.scope.sessions, sessions) &&
      sameSet(first.scope.entities, entities)
    if (exactMatch) return
    for (const stale of collectGrants) {
      try {
        ctx.core.grants.revoke(stale.id)
      } catch {}
    }
    if (sessions.size === 0 || entities.size === 0) return
  } else {
    if (sessions.size === 0 || entities.size === 0) return
    const alreadyCovered = collectGrants.some(
      (grant) =>
        grant.scope.origins !== 'all' &&
        [...expectedOrigins].every((origin) => grant.scope.origins.includes(origin)) &&
        [...sessions].every((sid) => grant.scope.sessions.includes(sid)) &&
        [...entities].every((ref) => grant.scope.entities.includes(ref)),
    )
    if (alreadyCovered) return
  }

  ctx.core.grants.createCompanionCollectGrant({
    clientId,
    sessions: [...sessions],
    origins: allowedOrigins,
    entities: [...entities],
    expiresAt: null,
  })
}

// ── 能力绑定（7 条伴生与声明式只读原语能力）──────────────────────────────────

function resolvePrimitiveCaller(invocation: InvocationContext, companionHost: CompanionHost): PrimitiveCaller {
  if (invocation.clientId === 'human') return { kind: 'human' }
  if (invocation.callerPackageId !== undefined) {
    return { kind: 'plugin_ui', clientId: invocation.clientId, packageId: invocation.callerPackageId }
  }
  const companionPkg = companionHost.resolveRunningPackageIdForClient(invocation.clientId)
  return {
    kind: 'client',
    clientId: invocation.clientId,
    ...(companionPkg === undefined ? {} : { packageId: companionPkg }),
  }
}

async function readCookieByDecl(ctx: Context, sessionId: string, origin: string, csrf: CsrfDecl): Promise<string> {
  const session = ctx.sessionHost.sessions.get(sessionId)
  const electronSession = await ctx.sessionHost.ensurePartition(session)
  const cookies = await electronSession.cookies.get({ url: origin, name: csrf.name })
  return cookies.find((cookie) => cookie.httpOnly !== true && cookie.value !== '')?.value ?? ''
}

async function hasAnyCsrfCookie(ctx: Context, sessionId: string, origins: readonly string[]): Promise<boolean> {
  const session = ctx.sessionHost.sessions.get(sessionId)
  const electronSession = await ctx.sessionHost.ensurePartition(session)
  for (const origin of origins) {
    const cookies = await electronSession.cookies.get({ url: origin })
    if (cookies.some((cookie) => /csrf/i.test(cookie.name) && cookie.value !== '')) return true
  }
  return false
}

export function bindCompanionCapabilities(ctx: Context, runtime: PackageRuntime, companionHost: CompanionHost): void {
  ensureEphemeralGrantOverlay(ctx.core.grants, () => ctx.core.clock.now())
  const runsRoot = (): string => join(ctx.core.paths.userDataDir, 'runs')

  const signedFetchDeps: SignedFetchDeps = {
    getRunningPackage: (packageId) => runtime.getRunning(packageId),
    isExtensionOf: (candidatePkg, hostPkg) => runtime.isRunningExtensionOf(candidatePkg, hostPkg),
    resolveTab: (tabId) => {
      try {
        const record = ctx.sessionHost.tabs.get(tabId)
        const found = ctx.sessionHost.findTab(tabId)
        const wc = found !== null ? found.runtime.webContentsFor(tabId) : null
        const currentUrl = wc !== null && typeof wc.getURL === 'function' ? wc.getURL() : undefined
        const ownerKind = record.owner === 'human' ? ('human' as const) : ('client' as const)
        const ownerClientId = record.owner === 'human' ? undefined : record.owner.clientId
        return {
          tabId: record.tabId,
          sessionId: record.sessionId,
          ...(currentUrl === undefined ? {} : { currentUrl }),
          owner: ownerKind,
          ...(ownerClientId === undefined ? {} : { ownerClientId }),
          ...(record.lend === undefined ? {} : { lendStatus: record.lend.status, lendClientId: record.lend.clientId }),
        }
      } catch {
        return null
      }
    },
    readCsrfCookie: (sessionId, origin, csrf) => readCookieByDecl(ctx, sessionId, origin, csrf),
    runInMainWorld: async (tabId, args) => {
      const found = ctx.sessionHost.findTab(tabId)
      if (found === null) throw new GinkoError('NOT_FOUND', `标签视图未挂载或已关闭：${tabId}`)
      return runMainWorldFetchTransient(found.runtime.webContentsFor(tabId), args)
    },
    runsRoot,
  }

  ctx.capabilities.bind('platform_signedFetch', async (input, invocation) =>
    executeSignedFetch(signedFetchDeps, input, resolvePrimitiveCaller(invocation, companionHost)),
  )

  ctx.capabilities.bind('platform_downloadFile', async (input, invocation) =>
    executeDownloadFile(
      {
        getRunningPackage: (packageId) => runtime.getRunning(packageId),
        isExtensionOf: (candidatePkg, hostPkg) => runtime.isRunningExtensionOf(candidatePkg, hostPkg),
        sessionFetch: async (sessionId, url, init) => {
          const session = ctx.sessionHost.sessions.get(sessionId)
          const electronSession = await ctx.sessionHost.ensurePartition(session)
          return electronSession.fetch(url, init)
        },
        anonymousFetch: (url, init) => fetch(url, init),
        lookupDns: (hostname) => dnsLookup(hostname, { all: true }),
        runsRoot,
      },
      input,
      resolvePrimitiveCaller(invocation, companionHost),
    ),
  )

  ctx.capabilities.bind('platform_identityProbe', async (input, invocation) =>
    executeIdentityProbe(
      {
        getRunningPackage: (packageId) => runtime.getRunning(packageId),
        isExtensionOf: (candidatePkg, hostPkg) => runtime.isRunningExtensionOf(candidatePkg, hostPkg),
        resolveProbeTab: (sessionId, caller, explicitTabId) =>
          resolveProbeTabForSession(
            ctx,
            runtime.getRunning(input.packageId)?.manifest.origins ?? [],
            signedFetchDeps.resolveTab,
            sessionId,
            caller,
            explicitTabId,
          ),
        hasCsrfCookie: (sessionId, origins) => hasAnyCsrfCookie(ctx, sessionId, origins),
        invokeSignedFetch: (req, caller) => executeSignedFetch(signedFetchDeps, req, caller),
        now: () => ctx.core.clock.now(),
        withSessionLock: (sessionId, fn) => ctx.sessionHost.sessionLocks.withSessionLock(sessionId, 'identity', fn),
        onProbeResult: (sessionId, probe) => applyIdentityProbeWriteback(ctx, sessionId, input.packageId, probe),
      },
      input,
      resolvePrimitiveCaller(invocation, companionHost),
    ),
  )

  ctx.capabilities.bind('rpa_companion_reportState', async (input, invocation) => {
    const callerClientId = invocation.clientId === 'human' ? undefined : invocation.clientId
    return companionHost.reportState(callerClientId, input)
  })

  // human-only（仅人工与经宿主签认的本包 plugin_ui 可写实体绑定；严禁伴生自签）
  ctx.capabilities.bind('rpa_companion_syncBindings', async (input, invocation) => {
    if (invocation.callerPackageId !== undefined && invocation.callerPackageId !== input.packageId) {
      throw new GinkoError(
        'GRANT_DENIED',
        `插件视图 ${invocation.callerPackageId} 无权修改 ${input.packageId} 的实体绑定`,
      )
    }
    const synced = syncPackageEntityBindings(ctx, input.packageId, input.bindings)
    return { ok: true, synced: synced.length }
  })

  ctx.capabilities.bind('rpa_companion_control', async (input) => {
    const managed = companionHost.getManagedIdentity(input.companionId)
    if (input.action === 'invoke_action') {
      const explicitSessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
      if (explicitSessionId !== '') {
        ctx.sessionHost.sessions.get(explicitSessionId)
        const origins =
          managed === undefined ? [] : collectAllowedOriginsForHostAndExtensions(runtime, managed.packageId)
        if (managed?.clientId === undefined || origins.length === 0) {
          throw new GinkoError('STAGE_UNAVAILABLE', `伴生进程 ${input.companionId} 未就绪，无法签发瞬时只读租约`)
        }
        const ephemeral = issueEphemeralInvokeActionGrant({
          grants: ctx.core.grants,
          nowFn: () => ctx.core.clock.now(),
          clientId: managed.clientId,
          sessionId: explicitSessionId,
          origins,
          timeoutMs: INVOKE_ACTION_MAX_TIMEOUT_MS,
        })
        try {
          return await companionHost.sendControl(input, { timeoutMs: INVOKE_ACTION_MAX_TIMEOUT_MS })
        } finally {
          ephemeral.revoke()
        }
      }
      return companionHost.sendControl(input, { timeoutMs: INVOKE_ACTION_MAX_TIMEOUT_MS })
    }
    if (
      input.action === 'update_plan' ||
      input.action === 'run_now' ||
      input.action === 'resume' ||
      input.action === 'sync_bindings'
    ) {
      ensureCompanionCollectGrantForBindings(ctx, runtime, managed?.clientId, managed?.packageId, true)
    }
    return companionHost.sendControl(input)
  })

  ctx.capabilities.bind('rpa_companion_status', async (input) => ({
    companions: companionHost.snapshot(input.companionId),
  }))

  const syncDownloadPolicies = (): void => {
    const raw = ctx.core.store.getSetting('pkg.downloadPolicies')
    const base = isRecord(raw) ? raw : {}
    const next: Record<string, { origins: string[]; allowedHosts: string[] }> = {}
    for (const snap of runtime.snapshot()) {
      const loaded = runtime.getRunning(snap.id)
      if (loaded === undefined) continue
      next[snap.id] = {
        origins: [...loaded.manifest.origins],
        allowedHosts: [...(loaded.manifest.download?.allowedHosts ?? [])],
      }
    }
    if (JSON.stringify(base) !== JSON.stringify(next)) {
      ctx.core.store.setSetting('pkg.downloadPolicies', next, ctx.core.clock.now())
    }
  }
  const syncAllCompanionGrants = (): void => {
    syncDownloadPolicies()
    for (const item of companionHost.snapshot()) {
      const managed = companionHost.getManagedIdentity(item.companionId)
      if (managed !== undefined) {
        ensureCompanionCollectGrantForBindings(ctx, runtime, managed.clientId, managed.packageId, true)
      }
    }
  }
  ctx.on('ginko:packages/changed', syncAllCompanionGrants)
  ctx.on('ginko:packages/bindings-changed', syncAllCompanionGrants)
  ctx.on('ginko:session/deleted', syncAllCompanionGrants)
}
