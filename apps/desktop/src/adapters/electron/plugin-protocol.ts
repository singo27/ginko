/**
 * `ginko-pkg://<packageId>/...` 受控自定义协议与无 Cookie 隔离分区初始化。
 *
 * 安全红线：
 * - 每个插件视图使用独立无持久化网页 Cookie 的内存分区 `session.fromPartition('ginko-pkg:' + packageId)`；
 * - 分区级 `pkgSession.protocol.handle('ginko-pkg', ...)` 严格锁定 `url.hostname === packageId`，禁止跨包读取资源；
 * - `resolve` + `sep` 前缀防 `..` 路径穿越；所有响应强制携带严格 CSP 与 `X-Content-Type-Options: nosniff`；
 * - 分区设备权限同步/异步全拒（fail-closed）。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { extname, join, resolve, sep } from 'node:path'
import { session, type Session as ElectronSession } from 'electron'
import { PACKAGE_ID_PATTERN } from '@ginko/contracts'

export const PLUGIN_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
}

export type ResolvePluginUiRootOptions = {
  readonly userDataDir: string
  readonly isPackaged?: boolean
  readonly appPath?: string
  readonly activeVersion?: string
  readonly env?: NodeJS.ProcessEnv
  readonly resourcesPath?: string
}

const SAFE_VERSION_SEGMENT_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/

function isSafeVersionSegment(version: string): boolean {
  return SAFE_VERSION_SEGMENT_RE.test(version) && !version.includes('..')
}

function readActiveVersionFromRegistry(packagesDir: string, packageId: string): string | null {
  const registryPath = join(packagesDir, 'registry.json')
  if (!existsSync(registryPath)) return null
  try {
    const parsed = JSON.parse(readFileSync(registryPath, 'utf8')) as {
      activeVersions?: Record<string, unknown>
    } | null
    const ver = parsed?.activeVersions?.[packageId]
    if (typeof ver !== 'string') return null
    const trimmed = ver.trim()
    return isSafeVersionSegment(trimmed) ? trimmed : null
  } catch {
    return null
  }
}

function findInstalledUiDir(userDataDir: string, packageId: string, explicitActiveVer?: string): string | null {
  const packagesDir = resolve(join(userDataDir, 'packages'))
  if (!existsSync(packagesDir)) return null
  const activeVer =
    explicitActiveVer !== undefined
      ? isSafeVersionSegment(explicitActiveVer.trim())
        ? explicitActiveVer.trim()
        : null
      : readActiveVersionFromRegistry(packagesDir, packageId)
  if (activeVer !== null) {
    const candidate = resolve(join(packagesDir, `${packageId}@${activeVer}`, 'ui'))
    if (candidate.startsWith(`${packagesDir}${sep}`) && existsSync(candidate)) return candidate
  }
  try {
    const prefix = `${packageId}@`
    const matches = readdirSync(packagesDir)
      .filter((name) => name.startsWith(prefix) && isSafeVersionSegment(name.slice(prefix.length)))
      .sort()
      .reverse()
    for (const dirName of matches) {
      const candidate = resolve(join(packagesDir, dirName, 'ui'))
      if (candidate.startsWith(`${packagesDir}${sep}`) && existsSync(candidate)) return candidate
    }
  } catch {
    // 目录不可读忽略
  }
  return null
}

/**
 * 按优先级解析插件静态 UI 根目录（守 I24 / S8）：
 * - 生产打包态（`isPackaged !== false`，默认 fail-closed）**仅允许**已验签安装目录 `<userData>/packages/<id>@<activeVer>/ui`，硬忽略一切环境变量与本地未验签目录；
 * - 非打包开发态（`isPackaged === false`）按 `GINKO_PLUGIN_UI_DIR_<ID>` → 已安装包目录 → `GINKO_DEV_PLUGINS_DIR` → monorepo `../../plugins/<id>/dist/ui` 顺序解析。
 */
export function resolvePluginUiRoot(packageId: string, options: ResolvePluginUiRootOptions): string | null {
  if (!PACKAGE_ID_PATTERN.test(packageId)) return null
  const isDevMode = options.isPackaged === false
  const env = options.env ?? process.env

  if (isDevMode) {
    const envKey = `GINKO_PLUGIN_UI_DIR_${packageId.toUpperCase().replace(/-/g, '_')}`
    const envDir = env[envKey]?.trim()
    if (envDir !== undefined && envDir !== '' && existsSync(envDir)) {
      return resolve(envDir)
    }
  }

  const installedUi = findInstalledUiDir(options.userDataDir, packageId, options.activeVersion)
  if (installedUi !== null) return installedUi

  if (!isDevMode) return null

  const devPluginsDir = env['GINKO_DEV_PLUGINS_DIR']?.trim()
  if (devPluginsDir !== undefined && devPluginsDir !== '') {
    const extDevUi = resolve(devPluginsDir, packageId, 'dist', 'ui')
    if (existsSync(extDevUi)) return extDevUi
  }

  if (typeof options.appPath === 'string' && options.appPath !== '') {
    const devUi = resolve(options.appPath, '../../plugins', packageId, 'dist', 'ui')
    if (existsSync(devUi)) return devUi
  }

  return null
}

function responseWithCsp(body: BodyInit | null, status: number, contentType = 'text/plain; charset=utf-8'): Response {
  return new Response(body, {
    status,
    headers: {
      'content-type': contentType,
      'content-security-policy': PLUGIN_CSP,
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    },
  })
}

/** 处理单次 `ginko-pkg://` 请求，强制同包隔离、防 `..` 路径穿越与严格 CSP。 */
export async function servePluginProtocolRequest(
  expectedPackageId: string,
  requestUrl: string,
  resolveRoot: (packageId: string) => string | null,
): Promise<Response> {
  if (!PACKAGE_ID_PATTERN.test(expectedPackageId)) {
    return responseWithCsp('Invalid package id', 400)
  }
  let parsed: URL
  try {
    parsed = new URL(requestUrl)
  } catch {
    return responseWithCsp('Invalid URL', 400)
  }
  if (parsed.protocol !== 'ginko-pkg:' || parsed.hostname !== expectedPackageId) {
    return responseWithCsp('Cross-package access denied', 403)
  }

  const rawPathMatch = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*([^?#]*)/i.exec(requestUrl)
  if (rawPathMatch !== null) {
    let rawPath = rawPathMatch[1] ?? ''
    try {
      rawPath = decodeURIComponent(rawPath)
    } catch {
      return responseWithCsp('Malformed path', 400)
    }
    if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(rawPath)) {
      return responseWithCsp('Path traversal denied', 403)
    }
  }

  let decodedPath: string
  try {
    decodedPath = decodeURIComponent(parsed.pathname)
  } catch {
    return responseWithCsp('Malformed path', 400)
  }
  if (decodedPath.includes('\0')) {
    return responseWithCsp('Invalid path', 400)
  }

  const rootDir = resolveRoot(expectedPackageId)
  if (rootDir === null) {
    return responseWithCsp(`Plugin UI assets not found for "${expectedPackageId}"`, 404)
  }

  const resolvedRoot = resolve(rootDir)
  let realRoot: string
  try {
    realRoot = await realpath(resolvedRoot)
  } catch {
    return responseWithCsp(`Plugin UI assets not found for "${expectedPackageId}"`, 404)
  }
  const relPath = decodedPath.replace(/^\/+/, '') || 'index.html'
  const candidate = resolve(resolvedRoot, relPath)
  if (candidate !== resolvedRoot && !candidate.startsWith(`${resolvedRoot}${sep}`)) {
    return responseWithCsp('Path traversal denied', 403)
  }

  try {
    const st = await stat(candidate)
    const targetFile = st.isDirectory() ? join(candidate, 'index.html') : candidate
    if (targetFile !== resolvedRoot && !targetFile.startsWith(`${resolvedRoot}${sep}`)) {
      return responseWithCsp('Path traversal denied', 403)
    }
    // BR-PLG1：对目标文件做 realpath 校验，彻底阻止符号链接逃逸 ui 根目录读取任意宿主文件。
    const realTarget = await realpath(targetFile)
    if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${sep}`)) {
      return responseWithCsp('Path traversal denied', 403)
    }
    const buf = await readFile(realTarget)
    const mime = MIME_BY_EXT[extname(targetFile).toLowerCase()] ?? 'application/octet-stream'
    return responseWithCsp(new Uint8Array(buf), 200, mime)
  } catch {
    return responseWithCsp('Not Found', 404)
  }
}

const registeredSessions = new WeakSet<object>()

/**
 * 获取并幂等初始化 `ginko-pkg:<packageId>` 内存隔离分区：
 * 注册 `ginko-pkg` 协议处理器，并强制关闭全部设备权限请求与检查。
 */
export function ensurePluginPartitionSession(
  packageId: string,
  resolveRoot: (pkgId: string) => string | null,
): ElectronSession | null {
  if (!PACKAGE_ID_PATTERN.test(packageId)) return null
  if (typeof session?.fromPartition !== 'function') return null
  const pkgSession = session.fromPartition(`ginko-pkg:${packageId}`)
  if (!registeredSessions.has(pkgSession)) {
    registeredSessions.add(pkgSession)
    pkgSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false))
    pkgSession.setPermissionCheckHandler(() => false)
    if (typeof pkgSession.protocol?.handle === 'function') {
      pkgSession.protocol.handle('ginko-pkg', (request) =>
        servePluginProtocolRequest(packageId, request.url, resolveRoot),
      )
    }
  }
  return pkgSession
}
