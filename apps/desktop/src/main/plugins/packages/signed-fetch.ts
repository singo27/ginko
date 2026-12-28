/**
 * 平台声明式只读签名请求执行器（`platform_signedFetch`，`docs/design/03-packages/companion-rpa.md` §3）。
 *
 * 五道硬校验（守 I4 / I21 / I23 / I24 / I27）：
 * 1. `tabId` 必须是调用方自有标签（②/③）或有效借出中的 ① 标签，严禁触碰未借出人标签；
 * 2. `packageId` 必须处于已启动且通过 I24 哈希校验的运行态；
 * 3. `endpointId` 必须在包声明 `endpoints.yaml` 中存在且 `effect === 'read'`（写端点一律 `GRANT_DENIED`）；
 * 4. 校验 `params` / `body` 符合端点 Schema、拼装 URL 后强制校验 `url.origin === endpoint.origin ∈ manifest.origins`；
 * 5. main 侧注入 CSRF 头（明文绝不进日志与返回值），单次调用瞬时 attach CDP → `Runtime.callFunctionOn` → 立即 detach
 *    （Phase 0 实测确认：常驻挂 CDP 会触发站点反调试卡屏），返回后验 `finalUrl.origin ∈ origins` 与 `bytes ≤ maxBytes`。
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { GinkoError } from '@ginko/browser-core'
import type {
  CsrfDecl,
  EndpointDecl,
  PlatformSignedFetchInput,
  PlatformSignedFetchOutput,
} from '@ginko/desktop-contracts'
import { validateAgainstJsonSchema } from '@ginko/control-plane'
import type { LoadedPackage } from './loader'
import type { MainWorldFetchArgs, MainWorldFetchRawResult } from './signed-fetch-cdp'

export {
  MAIN_WORLD_SIGNED_FETCH_FN,
  runMainWorldFetchTransient,
  type MainWorldFetchArgs,
  type MainWorldFetchRawResult,
} from './signed-fetch-cdp'

export const DEFAULT_SIGNED_FETCH_TIMEOUT_MS = 30_000
const PLACEHOLDER_RE = /\{([A-Za-z0-9_]+)\}/g

export type SignedFetchCaller = {
  readonly kind: 'human' | 'client'
  readonly clientId?: string
}

export type ResolvedSignedFetchTab = {
  readonly tabId: string
  readonly sessionId: string
  readonly owner: 'human' | 'client'
  readonly ownerClientId?: string
  readonly lendStatus?: string
  readonly lendClientId?: string
}

export type SignedFetchDeps = {
  readonly getRunningPackage: (packageId: string) => LoadedPackage | undefined
  readonly resolveTab: (tabId: string) => ResolvedSignedFetchTab | null
  readonly readCsrfCookie: (sessionId: string, origin: string, csrf: CsrfDecl) => Promise<string>
  readonly runInMainWorld: (tabId: string, args: MainWorldFetchArgs) => Promise<MainWorldFetchRawResult>
  readonly runsRoot: () => string
}

/** 校验标签归属或有效借出（守 I4：客户端禁触未借出人类 ① 标签）。 */
function assertTabAccessibleForSignedFetch(tab: ResolvedSignedFetchTab, caller: SignedFetchCaller): void {
  if (caller.kind === 'human') return
  const cid = caller.clientId
  if (cid === undefined || cid === '') {
    throw new GinkoError('PAIRING_INVALID', '缺少调用客户端身份')
  }
  if (tab.owner === 'client' && tab.ownerClientId === cid) return
  if (tab.owner === 'human' && tab.lendStatus === 'active' && tab.lendClientId === cid) return
  if (tab.owner === 'human') {
    throw new GinkoError('NOT_LENT', '无法在未借出的人类标签上执行 platform_signedFetch；请先 tab_open 自有后台标签')
  }
  throw new GinkoError('TAB_BUSY', '目标标签属于其他客户端，禁止执行 platform_signedFetch')
}

/** 按端点声明拼装最终 URL 并强制校验 origin 零逃逸。 */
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

function sanitizeSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9_.-]/g, '_')
    .replace(/\.+/g, '.')
    .slice(0, 64)
  return cleaned === '' || cleaned === '.' ? fallback : cleaned
}

/** 执行一次声明式只读签名请求（完整五道安全校验）。 */
export async function executeSignedFetch(
  deps: SignedFetchDeps,
  input: PlatformSignedFetchInput,
  caller: SignedFetchCaller,
): Promise<PlatformSignedFetchOutput> {
  const tab = deps.resolveTab(input.tabId)
  if (tab === null) {
    throw new GinkoError('NOT_FOUND', `找不到标签：${input.tabId}`)
  }
  assertTabAccessibleForSignedFetch(tab, caller)

  const loaded = deps.getRunningPackage(input.packageId)
  if (loaded === undefined) {
    throw new GinkoError('PACKAGE_DEPENDENCY_MISSING', `平台包未启动或未通过验签：${input.packageId}`)
  }

  const endpoint = loaded.declarations?.endpoints.get(input.endpointId)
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

  let csrfToken: string | undefined
  let csrfHeader: string | undefined
  if (endpoint.csrf !== undefined && endpoint.csrf.source === 'cookie') {
    csrfToken = await deps.readCsrfCookie(tab.sessionId, url.origin, endpoint.csrf)
    csrfHeader = endpoint.csrf.header ?? 'x-csrftoken'
  }

  const raw = await deps.runInMainWorld(tab.tabId, {
    transport: endpoint.transport ?? 'fetch',
    method: endpoint.method,
    url: url.toString(),
    headers: endpoint.headers ?? {},
    ...(input.body === undefined ? {} : { body: input.body }),
    ...(csrfHeader !== undefined && csrfToken !== undefined && csrfToken !== '' ? { csrfHeader, csrfToken } : {}),
    timeoutMs: DEFAULT_SIGNED_FETCH_TIMEOUT_MS,
    maxBytes: endpoint.response.maxBytes,
    responseKind: endpoint.response.kind,
  })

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
    const artifactPath = join(runDir, `${sanitizeSegment(endpoint.id, 'export')}.xlsx`)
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

  const rawText = raw.text ?? (typeof raw.base64 === 'string' ? Buffer.from(raw.base64, 'base64').toString('utf8') : '')
  let parsedData: unknown = rawText
  if (endpoint.response.kind === 'json') {
    try {
      parsedData = JSON.parse(rawText)
    } catch {
      throw new GinkoError('EVIDENCE_REJECTED', `端点 ${endpoint.id} 声明返回 json 但响应无法解析`)
    }
  }

  return {
    status: raw.status,
    contentType,
    finalOrigin,
    bytes: raw.bytes,
    untrusted: true,
    data: parsedData,
  }
}
