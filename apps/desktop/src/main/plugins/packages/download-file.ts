/**
 * 平台声明式受控流式下载执行器（`platform_downloadFile`，`docs/design/03-packages/companion-rpa.md` §3）。
 *
 * 安全硬约束（守 I11 / I24 / I27，堵死 v1 R2 下载外带 Cookie 漏洞）：
 * 1. 仅允许 `https:`，严禁 userinfo（`user:pass@`）与本机/回环/链路本地 SSRF 地址；
 * 2. 目标 `hostname` 必须精确命中已启动官方包的 `manifest.download.allowedHosts`（禁止通配符）；
 * 3. 逐跳跟随重定向（最多 5 跳），每一跳重跑前两道校验；
 * 4. 凭据隔离：仅当目标 `origin ∈ manifest.origins` 时经会话 `session.fetch(..., credentials:'include')`，
 *    跨域 CDN/OSS 一律走宿主无会话 `fetch(..., credentials:'omit')`；
 * 5. 流式写入 `<userData>/runs/rpa-<clientId>/<runId>/<safeName>` 边算 `sha256`，超上限或空文件立即中止并删半截文件。
 */
import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, unlink } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { GinkoError } from '@ginko/browser-core'
import {
  PLATFORM_DOWNLOAD_MAX_BYTES,
  type PlatformDownloadFileInput,
  type PlatformDownloadFileOutput,
} from '@ginko/desktop-contracts'
import type { LoadedPackage } from './loader'
import type { SignedFetchCaller } from './signed-fetch'

export const DOWNLOAD_MAX_REDIRECT_HOPS = 5

export type DownloadFetchResponseLike = {
  readonly status: number
  readonly ok: boolean
  readonly headers: { get(name: string): string | null }
  readonly body?: ReadableStream<Uint8Array> | null
  arrayBuffer(): Promise<ArrayBuffer>
}

export type DownloadFileDeps = {
  readonly getRunningPackage: (packageId: string) => LoadedPackage | undefined
  readonly sessionFetch: (
    sessionId: string,
    url: string,
    init: { method: 'GET'; redirect: 'manual'; credentials: 'include' },
  ) => Promise<DownloadFetchResponseLike>
  readonly anonymousFetch: (
    url: string,
    init: { method: 'GET'; redirect: 'manual'; credentials: 'omit' },
  ) => Promise<DownloadFetchResponseLike>
  readonly runsRoot: () => string
  readonly maxBytes?: number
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

function isForbiddenHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (lower === '' || lower === 'localhost' || lower.endsWith('.localhost') || lower.endsWith('.local')) return true
  const v4 = parseIpv4Octets(lower)
  if (v4 !== null) return isForbiddenIpv4(v4[0], v4[1])
  if (lower.includes(':')) {
    const g = parseIpv6Groups(lower)
    if (g === null) return true
    const headZeros = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0
    if (headZeros && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true
    if (headZeros && (g[5] === 0xffff || g[5] === 0)) return true
    if ((g[0]! & 0xfe00) === 0xfc00) return true
    if ((g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0) return true
    if ((g[0]! & 0xff00) === 0xff00) return true
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return isForbiddenIpv4(g[6]! >> 8, g[6]! & 0xff)
    }
  }
  return false
}

/** 校验单跳 URL 合法性并核对 `download.allowedHosts` 精确白名单。 */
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
  if (parsed.username !== '' || parsed.password !== '') {
    throw new GinkoError('EVIDENCE_REJECTED', '下载 URL 禁止携带 userinfo 凭据')
  }
  const host = parsed.hostname.toLowerCase()
  if (isForbiddenHost(host)) {
    throw new GinkoError('EVIDENCE_REJECTED', `下载目标命中受限内网/回环地址：${host}`)
  }
  if (!allowedHosts.has(host)) {
    throw new GinkoError('GRANT_DENIED', `下载域名不在平台包 download.allowedHosts 白名单内：${host}`, { host })
  }
  return parsed
}

function safeDownloadFilename(suggested?: string, expectedSourceId?: string, mime = ''): string {
  const raw = suggested !== undefined && suggested.trim() !== '' ? basename(suggested.trim()) : ''
  const cleaned = raw.replace(/[^A-Za-z0-9_\u4e00-\u9fa5.-]/g, '_').replace(/^\.+/, '')
  const fallbackExt = mime.toLowerCase().includes('csv') ? '.csv' : '.xlsx'
  if (cleaned !== '' && (extname(cleaned).toLowerCase() === '.xlsx' || extname(cleaned).toLowerCase() === '.csv')) {
    return cleaned.slice(0, 120)
  }
  const stem = (expectedSourceId ?? 'artifact').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'artifact'
  return `${stem}${fallbackExt}`
}

function sanitizeSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9_.-]/g, '_')
    .replace(/\.+/g, '.')
    .slice(0, 64)
  return cleaned === '' || cleaned === '.' ? fallback : cleaned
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
      throw new GinkoError('EVIDENCE_REJECTED', `下载文件超出字节上限（${maxBytes}B）`, {
        bytes: totalBytes,
        maxBytes,
      })
    }
    hash.update(chunk)
    if (!fileStream.write(chunk)) {
      await new Promise<void>((resolve, reject) => {
        fileStream.once('drain', resolve)
        fileStream.once('error', reject)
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
          if (next.value !== undefined && next.value.byteLength > 0) {
            await writeChunk(next.value)
          }
        }
      } finally {
        if (!completed) {
          await reader.cancel().catch(() => undefined)
        }
        reader.releaseLock()
      }
    } else {
      const buf = new Uint8Array(await resp.arrayBuffer())
      if (buf.byteLength > 0) await writeChunk(buf)
    }

    await new Promise<void>((resolve, reject) => {
      fileStream.end(() => resolve())
      fileStream.once('error', reject)
    })

    if (totalBytes === 0) {
      throw new GinkoError('EVIDENCE_REJECTED', '下载文件为空（0 字节）')
    }
    return { bytes: totalBytes, sha256: hash.digest('hex') }
  } catch (error) {
    fileStream.on('error', () => undefined)
    fileStream.destroy()
    await unlink(outPath).catch(() => undefined)
    throw error
  }
}

/** 执行一次受控流式下载（完整五道安全校验）。 */
export async function executeDownloadFile(
  deps: DownloadFileDeps,
  input: PlatformDownloadFileInput,
  caller: SignedFetchCaller,
): Promise<PlatformDownloadFileOutput> {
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

  let currentUrl = input.url
  for (let hop = 0; hop <= DOWNLOAD_MAX_REDIRECT_HOPS; hop += 1) {
    const parsed = assertAllowedDownloadUrl(currentUrl, allowedHosts)
    const isSameOrigin = allowedOrigins.has(parsed.origin)
    const resp = isSameOrigin
      ? await deps.sessionFetch(input.sessionId, parsed.toString(), {
          method: 'GET',
          redirect: 'manual',
          credentials: 'include',
        })
      : await deps.anonymousFetch(parsed.toString(), {
          method: 'GET',
          redirect: 'manual',
          credentials: 'omit',
        })

    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get('location')
      if (location === null || location.trim() === '') {
        throw new GinkoError('EVIDENCE_REJECTED', '下载重定向缺少 Location 头')
      }
      if (hop === DOWNLOAD_MAX_REDIRECT_HOPS) {
        throw new GinkoError('EVIDENCE_REJECTED', `下载重定向超过上限（${DOWNLOAD_MAX_REDIRECT_HOPS} 跳）`)
      }
      currentUrl = new URL(location, parsed).toString()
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

    const { bytes, sha256 } = await writeResponseWithLimit(resp, artifactPath, maxBytes)
    return {
      artifactPath,
      sha256,
      bytes,
      mime,
      finalHost: parsed.hostname.toLowerCase(),
    }
  }

  throw new GinkoError('EVIDENCE_REJECTED', `下载重定向超过上限（${DOWNLOAD_MAX_REDIRECT_HOPS} 跳）`)
}
