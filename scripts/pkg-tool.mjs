#!/usr/bin/env node
/**
 * Ginko 官方插件打包与 Ed25519 离线签名工具（`decisions/0064`）。
 *
 * 子命令：
 *   1. keygen --out <dir>
 *      生成 Ed25519 公私钥对（private.pem 仅离线保存，严禁入仓；public.pem 编入 trust-roots.ts）。
 *   2. build-registry --src <packages-src-dir> --out <static-out-dir> --key <private.pem>
 *                     [--showcase-src <showcase-packages-dir>] [--plugins-dir <plugins-dir>]
 *                     [--no-plugin-assets] [--no-runtimes] [--key-id ginko-official-2026] [--seq 1]
 *      校验全部官方插件源码，自动合并同版本 `plugins/<id>/dist/{ui,companion}` 构建产物（不含 `.map`），
 *      确定性打包为 `.gpkg`，生成签名 `.meta.json`、`catalog.json` 与 `catalog.json.sig`；
 *      若传入 `--showcase-src`，仅提取其展示与权限摘要元数据以 `access: 'private'`、`versions: []`
 *      写入公开 `catalog.json`（零 `.gpkg` 拷贝或路径暴露）。
 *   3. verify-registry --dir <static-out-dir> --pub <public.pem>
 *      离线校验整个静态商店产物的 Ed25519 签名、橱窗条目合规性与双哈希完整性。
 *   4. sign-release --version <semver> --release-url <https-url> --out <latest.json> --key <private.pem>
 *                   [--key-id ginko-official-2026] [--published-at <iso>] [--notes <text>|--notes-file <path>]
 *                   [--assets-json <path>]
 *      生成并签名供桌面端 `app_checkUpdate` 校验的静态客户端更新清单 `latest.json`。
 *   5. verify-release --file <latest.json> --pub <public.pem>
 *      离线校验客户端更新清单 `latest.json` 的 Ed25519 签名。
 */
import { execFileSync } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const sdkDistPath = join(ROOT, 'packages/plugin-sdk/dist/index.js')

let cachedRegistryDeps = null
async function loadRegistryBuildDeps() {
  if (cachedRegistryDeps !== null) return cachedRegistryDeps
  if (!existsSync(sdkDistPath)) {
    execFileSync(process.execPath, [join(ROOT, 'scripts/build-plugin-sdk.mjs')], { stdio: 'inherit' })
  }
  const sdk = await import(pathToFileURL(sdkDistPath).href)
  const requireFromDesktop = createRequire(join(ROOT, 'apps/desktop/package.json'))
  const { load: loadYaml } = requireFromDesktop('js-yaml')
  cachedRegistryDeps = {
    MAX_PACKAGE_ARCHIVE_BYTES: sdk.MAX_PACKAGE_ARCHIVE_BYTES,
    MAX_PACKAGE_FILES: sdk.MAX_PACKAGE_FILES,
    MAX_PACKAGE_UNPACKED_BYTES: sdk.MAX_PACKAGE_UNPACKED_BYTES,
    validatePlatformPackageManifest: sdk.validatePlatformPackageManifest,
    loadYaml,
  }
  return cachedRegistryDeps
}

const DIR_PATTERN = /^([a-z][a-z0-9-]*)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/
const PKG_ID_PATTERN = /^[a-z][a-z0-9-]*$/
const AUTHOR_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const AUTHOR_FIELDS = new Set(['id', 'name', 'contact', 'url'])
const ACCESS_VALUES = new Set(['public', 'private'])
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const DEFAULT_STORE_KEY_ID = 'ginko-official-2026'
const DEFAULT_RELEASE_KEY_ID = 'ginko-official-2026'
const RELEASE_ASSET_ALLOWED_KEYS = new Set(['file', 'url', 'platform', 'arch', 'sha256', 'size'])
const RELEASE_ASSET_IDENT_RE = /^[A-Za-z0-9_-]{1,32}$/
const RELEASE_ASSET_SHA256_RE = /^[0-9a-f]{64}$/i
const NUMERIC_IDENT_RE = /^\d+$/
const TAR_BLOCK = 512

function parseArgs(argv) {
  const command = argv[0]
  const flags = {}
  const multiFlags = {}
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i]
    if (token.startsWith('--')) {
      const key = token.slice(2)
      const next = argv[i + 1]
      let value = 'true'
      if (next !== undefined && !next.startsWith('--')) {
        value = next
        i += 1
      }
      flags[key] = value
      if (!multiFlags[key]) multiFlags[key] = []
      multiFlags[key].push(value)
    }
  }
  return { command, flags, multiFlags }
}

function validateAuthor(rawAuthor, label) {
  if (rawAuthor === undefined) return undefined
  if (!rawAuthor || typeof rawAuthor !== 'object' || Array.isArray(rawAuthor)) {
    throw new Error(`${label}.author 必须是对象`)
  }
  for (const key of Object.keys(rawAuthor)) {
    if (!AUTHOR_FIELDS.has(key)) {
      throw new Error(`${label}.author 包含未知字段：${key}`)
    }
  }
  const id = typeof rawAuthor.id === 'string' ? rawAuthor.id.trim() : ''
  if (!AUTHOR_ID_PATTERN.test(id) || id.includes('..')) {
    throw new Error(`${label}.author.id 非法：${String(rawAuthor.id)}`)
  }
  const name = typeof rawAuthor.name === 'string' ? rawAuthor.name.trim() : ''
  if (name === '' || [...name].length > 128) {
    throw new Error(`${label}.author.name 必须是 1–128 字符的非空字符串`)
  }
  let contact
  if (rawAuthor.contact !== undefined) {
    if (
      typeof rawAuthor.contact !== 'string' ||
      rawAuthor.contact.trim() === '' ||
      [...rawAuthor.contact.trim()].length > 256 ||
      /[\0\r\n]/.test(rawAuthor.contact)
    ) {
      throw new Error(`${label}.author.contact 必须是 1–256 字符且不含控制字符的非空字符串`)
    }
    contact = rawAuthor.contact.trim()
  }
  let url
  if (rawAuthor.url !== undefined) {
    if (typeof rawAuthor.url !== 'string' || rawAuthor.url.trim() === '' || [...rawAuthor.url.trim()].length > 512) {
      throw new Error(`${label}.author.url 必须是合法的 https://、http:// 或 mailto: URL`)
    }
    const rawUrlStr = rawAuthor.url.trim()
    let parsed
    try {
      parsed = new URL(rawUrlStr)
    } catch {
      throw new Error(`${label}.author.url 不可解析：${rawAuthor.url}`)
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:' && parsed.protocol !== 'mailto:') {
      throw new Error(`${label}.author.url 仅允许 https://、http:// 或 mailto: 协议：${rawAuthor.url}`)
    }
    url = rawUrlStr
  }
  return {
    id,
    name,
    ...(contact !== undefined ? { contact } : {}),
    ...(url !== undefined ? { url } : {}),
  }
}

function validateAccess(rawAccess, label) {
  if (rawAccess === undefined) return 'public'
  if (typeof rawAccess !== 'string' || !ACCESS_VALUES.has(rawAccess)) {
    throw new Error(`${label}.access 必须为 'public' 或 'private'（收到：${String(rawAccess)}）`)
  }
  return rawAccess
}

function validateManifestForBuild(rawManifest, entryName, validatePlatformPackageManifest) {
  const label = `${entryName}/package.yaml`
  if (!rawManifest || typeof rawManifest !== 'object' || Array.isArray(rawManifest)) {
    throw new Error(`${label} 必须是 YAML 对象`)
  }
  const author = validateAuthor(rawManifest.author, label)
  const access = validateAccess(rawManifest.access, label)

  let validated = validatePlatformPackageManifest(rawManifest)
  if (
    !validated.ok &&
    validated.issues.length > 0 &&
    validated.issues.every(
      (item) => item.code === 'invalid-manifest' && (item.path === 'author' || item.path === 'access'),
    )
  ) {
    const stripped = { ...rawManifest }
    delete stripped.author
    delete stripped.access
    validated = validatePlatformPackageManifest(stripped)
  }
  if (!validated.ok) {
    throw new Error(`${label} 契约校验失败：${validated.issues.map((i) => i.message).join('；')}`)
  }
  const manifest = validated.manifest
  if (`${manifest.id}@${manifest.version}` !== entryName) {
    throw new Error(`目录名 ${entryName} 与 manifest 身份不一致`)
  }
  if (!manifest.display) throw new Error(`${entryName} 缺少 display 元数据`)
  const normalizedAuthor = manifest.author !== undefined ? validateAuthor(manifest.author, label) : author
  const normalizedAccess = manifest.access !== undefined ? validateAccess(manifest.access, label) : access
  return {
    ...manifest,
    access: normalizedAccess,
    ...(normalizedAuthor !== undefined ? { author: normalizedAuthor } : {}),
  }
}

function buildDisplayEntry(display) {
  return {
    name: display.name,
    shortBadge: display.shortBadge,
    accent: display.accent,
    description: display.description,
    category: display.category ?? 'tools',
    ...(display.comingSoon === true ? { comingSoon: true } : {}),
    portals: display.portals,
    ...(display.scripts ? { scripts: display.scripts } : {}),
  }
}

function buildRiskSummary(manifest, pkgDir, options = {}) {
  const hasCompanion = options.hasCompanion === true || existsSync(join(pkgDir, 'companion', 'companion.json'))
  const hasNativeRuntimes = Array.isArray(manifest.nativeRuntimes) && manifest.nativeRuntimes.length > 0
  return {
    origins: manifest.origins ?? [],
    downloadHosts: manifest.download?.allowedHosts ?? [],
    writeActions: [],
    hasCompanion,
    ...(manifest.extendsPackage ? { extendsPackage: manifest.extendsPackage } : {}),
    ...(hasNativeRuntimes ? { hasNativeRuntimes: true } : {}),
  }
}

function collectFilesSorted(dir, prefix = '', options = {}) {
  const results = []
  const skipDot = options.skipDot === true
  const skipMaps = options.skipMaps === true
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  )
  for (const entry of entries) {
    if (skipDot && entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    const st = lstatSync(full)
    if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) {
      throw new Error(`禁止打包符号链接或特殊文件：${rel}`)
    }
    if (st.isDirectory()) results.push(...collectFilesSorted(full, rel, options))
    else {
      if (skipMaps && entry.name.endsWith('.map')) continue
      results.push({ rel, abs: full })
    }
  }
  return results
}

function readJsonIfExists(filePath) {
  if (!existsSync(filePath)) return null
  return JSON.parse(readFileSync(filePath, 'utf8'))
}

function collectPluginDistEntries(pkgDir, manifest, pluginsRoot) {
  if (!pluginsRoot) return { entries: [], hasUi: false, hasCompanion: false, hasExtension: false }
  const pluginDir = join(pluginsRoot, manifest.id)
  if (!existsSync(pluginDir)) return { entries: [], hasUi: false, hasCompanion: false, hasExtension: false }

  const entries = []
  let hasUi = false
  let hasCompanion = false
  let hasExtension = false

  const pluginPkg = readJsonIfExists(join(pluginDir, 'package.json'))
  const pluginPkgVersion = typeof pluginPkg?.version === 'string' ? pluginPkg.version.trim() : null

  const uiDistDir = join(pluginDir, 'dist', 'ui')
  if (!existsSync(join(pkgDir, 'ui')) && pluginPkgVersion === manifest.version && existsSync(uiDistDir)) {
    const uiEntries = collectFilesSorted(uiDistDir, 'ui', { skipDot: true, skipMaps: true })
    if (uiEntries.length > 0) {
      entries.push(...uiEntries)
      hasUi = true
    }
  }

  const companionDistDir = join(pluginDir, 'dist', 'companion')
  const companionManifestPath = join(companionDistDir, 'companion.json')
  if (!existsSync(join(pkgDir, 'companion')) && existsSync(companionManifestPath)) {
    const comp = readJsonIfExists(companionManifestPath)
    const compEntry = typeof comp?.entry === 'string' ? comp.entry.trim() : ''
    if (
      comp &&
      comp.packageId === manifest.id &&
      comp.version === manifest.version &&
      compEntry !== '' &&
      !isAbsolute(compEntry)
    ) {
      const resolvedCompRoot = resolve(companionDistDir)
      const resolvedEntry = resolve(resolvedCompRoot, compEntry)
      if (
        (resolvedEntry.startsWith(`${resolvedCompRoot}/`) || resolvedEntry.startsWith(`${resolvedCompRoot}\\`)) &&
        existsSync(resolvedEntry)
      ) {
        const compEntries = collectFilesSorted(companionDistDir, 'companion', { skipDot: true, skipMaps: true })
        if (compEntries.length > 0) {
          entries.push(...compEntries)
          hasCompanion = true
        }
      }
    }
  }

  const extensionDistDir = join(pluginDir, 'dist', 'extension')
  if (
    manifest.extendsPackage &&
    !existsSync(join(pkgDir, 'extension')) &&
    pluginPkgVersion === manifest.version &&
    existsSync(extensionDistDir)
  ) {
    const extEntries = collectFilesSorted(extensionDistDir, 'extension', { skipDot: true, skipMaps: true })
    if (extEntries.length > 0) {
      entries.push(...extEntries)
      hasExtension = true
    }
  }

  return { entries, hasUi, hasCompanion, hasExtension }
}

function collectMergedPackageEntries(pkgDir, manifest, pluginsRoot, includePluginAssets) {
  const baseEntries = collectFilesSorted(pkgDir)
  const pluginAssets = includePluginAssets
    ? collectPluginDistEntries(pkgDir, manifest, pluginsRoot)
    : { entries: [], hasUi: false, hasCompanion: false, hasExtension: false }
  const merged = [...baseEntries, ...pluginAssets.entries].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  const seen = new Set()
  for (const item of merged) {
    if (seen.has(item.rel)) throw new Error(`包内出现重复路径：${item.rel}`)
    seen.add(item.rel)
  }
  if (includePluginAssets) {
    if (manifest.extendsPackage && manifest.extensionEntry && !seen.has(manifest.extensionEntry)) {
      throw new Error(
        `扩展包 ${manifest.id}@${manifest.version} 声明了 extensionEntry=${manifest.extensionEntry}，但打包产物中未找到该文件`,
      )
    }
    if (Array.isArray(manifest.nativeRuntimes)) {
      for (const ref of manifest.nativeRuntimes) {
        if (!seen.has(ref.manifestPath)) {
          throw new Error(
            `平台包 ${manifest.id}@${manifest.version} 声明了 nativeRuntimes[].manifestPath=${ref.manifestPath}，但打包产物中未找到该文件`,
          )
        }
      }
    }
  }
  return {
    entries: merged,
    hasUi: pluginAssets.hasUi,
    hasCompanion: pluginAssets.hasCompanion,
    hasExtension: pluginAssets.hasExtension,
  }
}

function computeEntriesHash(entries) {
  const hash = createHash('sha256')
  for (const entry of entries) {
    const content = readFileSync(entry.abs)
    hash.update(entry.rel, 'utf8')
    hash.update('\0', 'utf8')
    hash.update(String(content.length), 'utf8')
    hash.update('\0', 'utf8')
    hash.update(content)
  }
  return hash.digest('hex')
}

function buildTarHeader(relPath, size) {
  const header = Buffer.alloc(TAR_BLOCK)
  const bytes = Buffer.byteLength(relPath, 'utf8')
  let name = relPath
  let prefix = ''
  if (bytes > 100) {
    const slash = relPath.lastIndexOf('/')
    if (slash <= 0) throw new Error(`文件路径过长，超出 ustar 限制：${relPath}`)
    prefix = relPath.slice(0, slash)
    name = relPath.slice(slash + 1)
    if (Buffer.byteLength(name, 'utf8') > 100 || Buffer.byteLength(prefix, 'utf8') > 155) {
      throw new Error(`文件路径过长，超出 ustar 限制：${relPath}`)
    }
  }
  header.write(name, 0, 100, 'utf8')
  header.write('0000644\0', 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
  header.write('00000000000\0', 136, 12, 'ascii')
  header.fill(0x20, 148, 156)
  header[156] = 48
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  if (prefix !== '') header.write(prefix, 345, 155, 'utf8')
  let checksum = 0
  for (const b of header) checksum += b
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
}

function packGpkgFromEntries(entries, limits) {
  if (entries.length > limits.MAX_PACKAGE_FILES) {
    throw new Error(`包文件数 ${entries.length} 超过上限 ${limits.MAX_PACKAGE_FILES}`)
  }
  const dirSha256 = computeEntriesHash(entries)
  const chunks = []
  let unpackedBytes = 0
  for (const entry of entries) {
    const content = readFileSync(entry.abs)
    unpackedBytes += content.length
    if (unpackedBytes > limits.MAX_PACKAGE_UNPACKED_BYTES) {
      throw new Error(`包解压总字节 ${unpackedBytes} 超过上限 ${limits.MAX_PACKAGE_UNPACKED_BYTES}`)
    }
    chunks.push(buildTarHeader(entry.rel, content.length))
    chunks.push(content)
    const rem = content.length % TAR_BLOCK
    if (rem !== 0) chunks.push(Buffer.alloc(TAR_BLOCK - rem))
  }
  chunks.push(Buffer.alloc(TAR_BLOCK * 2))
  const archive = gzipSync(Buffer.concat(chunks), { level: 9 })
  archive[4] = 0
  archive[5] = 0
  archive[6] = 0
  archive[7] = 0
  archive[9] = 3
  if (archive.length > limits.MAX_PACKAGE_ARCHIVE_BYTES) {
    throw new Error(`包体大小 ${archive.length} 超过上限 ${limits.MAX_PACKAGE_ARCHIVE_BYTES}`)
  }
  const archiveSha256 = createHash('sha256').update(archive).digest('hex')
  return { archive, archiveSha256, dirSha256, unpackedBytes, fileCount: entries.length }
}

function canonicalReleaseMetaPayload(meta) {
  const ordered = {
    archiveSha256: meta.archiveSha256,
    dirSha256: meta.dirSha256,
    id: meta.id,
    ...(meta.minAppVersion === undefined ? {} : { minAppVersion: meta.minAppVersion }),
    publishedAt: meta.publishedAt,
    schemaVersion: meta.schemaVersion,
    sdk: meta.sdk,
    version: meta.version,
  }
  return Buffer.from(JSON.stringify(ordered), 'utf8')
}

function assertAllowedReleaseUrl(rawUrl, label) {
  let parsed
  try {
    parsed = new URL(String(rawUrl ?? '').trim())
  } catch {
    throw new Error(`${label} URL 非法：${String(rawUrl)}`)
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error(`${label} 禁止携带 URL 凭据（userinfo）`)
  }
  const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost'
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new Error(`${label} 仅允许 https://（或本机回环 http://127.0.0.1 / localhost）：${String(rawUrl)}`)
  }
  return parsed.toString()
}

function canonicalizeReleaseAssets(rawAssets) {
  if (rawAssets === undefined || rawAssets === null) return undefined
  if (!Array.isArray(rawAssets)) throw new Error('release assets 必须是数组')
  const normalized = rawAssets.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('release assets 条目必须是对象')
    }
    for (const key of Object.keys(item)) {
      if (!RELEASE_ASSET_ALLOWED_KEYS.has(key)) {
        throw new Error(`release assets 包含未知字段：${key}`)
      }
    }
    const file = typeof item.file === 'string' ? item.file.trim() : ''
    const rawUrl = typeof item.url === 'string' ? item.url.trim() : ''
    if (file === '' || rawUrl === '') throw new Error('release assets 条目缺少 file 或 url')
    const url = assertAllowedReleaseUrl(rawUrl, `release asset ${file}`)
    let platform
    if (item.platform !== undefined) {
      if (typeof item.platform !== 'string' || !RELEASE_ASSET_IDENT_RE.test(item.platform.trim())) {
        throw new Error(`release asset ${file} 的 platform 字段非法`)
      }
      platform = item.platform.trim()
    }
    let arch
    if (item.arch !== undefined) {
      if (typeof item.arch !== 'string' || !RELEASE_ASSET_IDENT_RE.test(item.arch.trim())) {
        throw new Error(`release asset ${file} 的 arch 字段非法`)
      }
      arch = item.arch.trim()
    }
    let sha256
    if (item.sha256 !== undefined) {
      if (typeof item.sha256 !== 'string' || !RELEASE_ASSET_SHA256_RE.test(item.sha256.trim())) {
        throw new Error(`release asset ${file} 的 sha256 必须是 64 位十六进制串`)
      }
      sha256 = item.sha256.trim().toLowerCase()
    }
    let size
    if (item.size !== undefined) {
      if (typeof item.size !== 'number' || !Number.isSafeInteger(item.size) || item.size < 0) {
        throw new Error(`release asset ${file} 的 size 必须是非负安全整数`)
      }
      size = item.size
    }
    return {
      ...(arch !== undefined ? { arch } : {}),
      file,
      ...(platform !== undefined ? { platform } : {}),
      ...(sha256 !== undefined ? { sha256 } : {}),
      ...(size !== undefined ? { size } : {}),
      url,
    }
  })
  normalized.sort((a, b) => {
    const ka = `${a.platform ?? ''}\0${a.arch ?? ''}\0${a.file}\0${a.url}`
    const kb = `${b.platform ?? ''}\0${b.arch ?? ''}\0${b.file}\0${b.url}`
    return ka < kb ? -1 : ka > kb ? 1 : 0
  })
  return normalized
}

function canonicalAppReleaseUpdatePayload(manifest) {
  const canonicalAssets =
    Array.isArray(manifest.assets) && manifest.assets.length > 0
      ? canonicalizeReleaseAssets(manifest.assets)
      : undefined
  const ordered = {
    ...(canonicalAssets !== undefined ? { assets: canonicalAssets } : {}),
    latestVersion: manifest.latestVersion,
    ...(manifest.notes !== undefined ? { notes: manifest.notes } : {}),
    ...(manifest.publishedAt !== undefined ? { publishedAt: manifest.publishedAt } : {}),
    releaseUrl: manifest.releaseUrl,
  }
  return Buffer.from(JSON.stringify(ordered), 'utf8')
}

function compareSemver(a, b) {
  const parse = (v) => {
    const plus = v.indexOf('+')
    const withoutBuild = plus === -1 ? v : v.slice(0, plus)
    const dash = withoutBuild.indexOf('-')
    return {
      core: (dash === -1 ? withoutBuild : withoutBuild.slice(0, dash)).split('.').map((n) => Number.parseInt(n, 10)),
      pre: dash === -1 ? '' : withoutBuild.slice(dash + 1),
    }
  }
  const l = parse(a)
  const r = parse(b)
  for (let i = 0; i < Math.max(l.core.length, r.core.length); i += 1) {
    const d = (l.core[i] ?? 0) - (r.core[i] ?? 0)
    if (d !== 0) return d
  }
  if (l.pre === r.pre) return 0
  if (l.pre === '') return 1
  if (r.pre === '') return -1
  const lIds = l.pre.split('.')
  const rIds = r.pre.split('.')
  const minLen = Math.min(lIds.length, rIds.length)
  for (let i = 0; i < minLen; i += 1) {
    const x = lIds[i]
    const y = rIds[i]
    if (x === y) continue
    const xNum = NUMERIC_IDENT_RE.test(x)
    const yNum = NUMERIC_IDENT_RE.test(y)
    if (xNum && yNum) return Number(x) < Number(y) ? -1 : 1
    if (xNum) return -1
    if (yNum) return 1
    return x < y ? -1 : 1
  }
  return lIds.length === rIds.length ? 0 : lIds.length < rIds.length ? -1 : 1
}

function runKeygen(flags) {
  const outDir = resolve(flags.out ?? '.')
  mkdirSync(outDir, { recursive: true })
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  writeFileSync(join(outDir, 'public.pem'), pubPem, { mode: 0o644 })
  writeFileSync(join(outDir, 'private.pem'), privPem, { mode: 0o600 })
  console.log(`pkg-tool keygen: 已生成 ${join(outDir, 'public.pem')} 与 ${join(outDir, 'private.pem')}`)
}

function parseRevokedList(rawList) {
  if (!Array.isArray(rawList)) throw new Error('revoked 列表必须是 JSON 数组')
  const seen = new Set()
  return rawList.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`revoked[${idx}] 必须是对象`)
    }
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (!PKG_ID_PATTERN.test(id)) throw new Error(`revoked[${idx}].id 非法：${String(item.id)}`)
    const version = item.version === undefined ? undefined : String(item.version).trim()
    if (version !== undefined && !SEMVER_PATTERN.test(version)) {
      throw new Error(`revoked[${idx}].version 非法：${version}`)
    }
    const reason = typeof item.reason === 'string' ? item.reason.trim() : ''
    if (reason === '') throw new Error(`revoked[${idx}].reason 必须是非空字符串`)
    const revokedAt = typeof item.revokedAt === 'string' ? item.revokedAt.trim() : ''
    if (revokedAt === '') throw new Error(`revoked[${idx}].revokedAt 必须是非空字符串`)
    const key = `${id}@${version ?? '*'}`
    if (seen.has(key)) throw new Error(`revoked 含重复吊销项：${key}`)
    seen.add(key)
    return {
      id,
      ...(version === undefined ? {} : { version }),
      reason,
      revokedAt,
    }
  })
}

async function runBuildRegistry(flags, multiFlags = {}) {
  const deps = await loadRegistryBuildDeps()
  const { loadYaml, validatePlatformPackageManifest } = deps
  const defaultSrc = join(ROOT, 'examples/hello-plugin')
  const srcRoot = resolve(flags.src ?? defaultSrc)
  if (!existsSync(srcRoot)) {
    throw new Error(`插件源目录不存在：${srcRoot}（请通过 --src <dir> 指定有效的 <id>@<semver> 插件包父目录）`)
  }
  const rawShowcaseDirs =
    multiFlags['showcase-src'] ?? (flags['showcase-src'] !== undefined ? [flags['showcase-src']] : [])
  const showcaseRoots = rawShowcaseDirs.map((raw) => {
    if (typeof raw !== 'string' || raw.trim() === '' || raw === 'true') {
      throw new Error('--showcase-src 必须指定有效的橱窗插件源目录')
    }
    const dir = resolve(raw)
    if (!existsSync(dir)) {
      throw new Error(`橱窗插件源目录不存在：${dir}`)
    }
    return dir
  })

  const outRoot = resolve(flags.out ?? join(ROOT, 'dist-registry/v1'))
  const includePluginAssets = flags['no-plugin-assets'] !== 'true'
  const includeRuntimes = includePluginAssets && flags['no-runtimes'] !== 'true'
  const pluginsRoot = flags['plugins-dir'] ? resolve(flags['plugins-dir']) : resolve(srcRoot, '..', 'plugins')
  const keyPath = flags.key ? resolve(flags.key) : undefined
  const keyPem =
    keyPath !== undefined
      ? readFileSync(keyPath, 'utf8')
      : (process.env['GINKO_STORE_SIGNING_KEY'] ?? process.env['GINKO_PKG_SIGNING_KEY'])
  if (!keyPem) {
    throw new Error('缺少商店签名私钥：请传入 --key <private.pem> 或设置环境变量 GINKO_STORE_SIGNING_KEY')
  }
  const keyId =
    (flags['key-id'] ?? process.env['GINKO_STORE_KEY_ID'] ?? DEFAULT_STORE_KEY_ID).trim() || DEFAULT_STORE_KEY_ID
  const seq = Number.parseInt(flags.seq ?? '1', 10)
  if (!Number.isInteger(seq) || seq < 0) throw new Error('--seq 必须是非负整数')

  const privateKey = createPrivateKey(keyPem)
  const publishedAt = flags['published-at'] ?? new Date().toISOString()
  mkdirSync(outRoot, { recursive: true })

  const grouped = new Map()
  const entries = readdirSync(srcRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

  for (const entry of entries) {
    if (!DIR_PATTERN.test(entry.name)) throw new Error(`非法官方插件目录名：${entry.name}`)
    const pkgDir = join(srcRoot, entry.name)
    const rawManifest = loadYaml(readFileSync(join(pkgDir, 'package.yaml'), 'utf8'))
    const manifest = validateManifestForBuild(rawManifest, entry.name, validatePlatformPackageManifest)

    const merged = collectMergedPackageEntries(pkgDir, manifest, pluginsRoot, includePluginAssets)
    const { archive, archiveSha256, dirSha256 } = packGpkgFromEntries(merged.entries, deps)
    const relArtifact = `packages/${manifest.id}/${entry.name}.gpkg`
    const relMeta = `packages/${manifest.id}/${entry.name}.meta.json`
    const absArtifact = join(outRoot, relArtifact)
    const absMeta = join(outRoot, relMeta)
    mkdirSync(dirname(absArtifact), { recursive: true })
    writeFileSync(absArtifact, archive)

    const metaBody = {
      schemaVersion: 1,
      id: manifest.id,
      version: manifest.version,
      sdk: 1,
      ...(manifest.compatibility?.minAppVersion ? { minAppVersion: manifest.compatibility.minAppVersion } : {}),
      publishedAt,
      archiveSha256,
      dirSha256,
    }
    const metaSig = sign(null, canonicalReleaseMetaPayload(metaBody), privateKey).toString('base64')
    const signedMeta = { ...metaBody, algorithm: 'ed25519', keyId, signature: metaSig }
    writeFileSync(absMeta, `${JSON.stringify(signedMeta, null, 2)}\n`, 'utf8')

    const changelogPath = join(pkgDir, 'CHANGELOG.md')
    const changelog = existsSync(changelogPath) ? readFileSync(changelogPath, 'utf8').trim() : '官方正式版发布'
    const versionEntry = {
      version: manifest.version,
      sdk: 1,
      ...(manifest.compatibility?.minAppVersion ? { minAppVersion: manifest.compatibility.minAppVersion } : {}),
      publishedAt,
      changelog,
      artifactUrl: relArtifact,
      metaUrl: relMeta,
      sizeBytes: archive.length,
      archiveSha256,
      dirSha256,
      summary: buildRiskSummary(manifest, pkgDir, { hasCompanion: merged.hasCompanion }),
    }

    const list = grouped.get(manifest.id) ?? []
    list.push({ manifest, versionEntry })
    grouped.set(manifest.id, list)

    if (includeRuntimes && pluginsRoot) {
      const runtimesDir = join(pluginsRoot, manifest.id, 'dist', 'runtimes')
      if (existsSync(runtimesDir)) {
        const outRuntimesDir = join(outRoot, 'runtimes')
        mkdirSync(outRuntimesDir, { recursive: true })
        for (const rt of readdirSync(runtimesDir, { withFileTypes: true })) {
          if (rt.name.startsWith('.') || rt.name.endsWith('.json')) continue
          const srcFile = join(runtimesDir, rt.name)
          const st = lstatSync(srcFile)
          if (st.isSymbolicLink() || !st.isFile()) {
            throw new Error(`禁止在插件 runtimes 目录放置符号链接或子目录：${manifest.id}/${rt.name}`)
          }
          copyFileSync(srcFile, join(outRuntimesDir, rt.name))
        }
      }
    }
  }

  const showcaseGrouped = new Map()
  for (const showcaseRoot of showcaseRoots) {
    const showcaseEntries = readdirSync(showcaseRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

    for (const entry of showcaseEntries) {
      if (!DIR_PATTERN.test(entry.name)) throw new Error(`非法橱窗插件目录名：${entry.name}`)
      const pkgDir = join(showcaseRoot, entry.name)
      const rawManifest = loadYaml(readFileSync(join(pkgDir, 'package.yaml'), 'utf8'))
      const manifest = validateManifestForBuild(rawManifest, entry.name, validatePlatformPackageManifest)
      if (grouped.has(manifest.id)) {
        throw new Error(`橱窗插件 ${manifest.id} 与 --src 打包插件 id 冲突`)
      }
      const list = showcaseGrouped.get(manifest.id) ?? []
      if (list.some((item) => item.manifest.version === manifest.version)) {
        throw new Error(`橱窗插件存在重复版本：${manifest.id}@${manifest.version}`)
      }
      const showcaseHasCompanion =
        existsSync(join(pkgDir, 'companion', 'companion.json')) ||
        (includePluginAssets &&
          Boolean(pluginsRoot) &&
          existsSync(join(pluginsRoot, manifest.id, 'dist', 'companion', 'companion.json')))
      list.push({ manifest, summary: buildRiskSummary(manifest, pkgDir, { hasCompanion: showcaseHasCompanion }) })
      showcaseGrouped.set(manifest.id, list)
    }
  }

  const packages = []
  for (const id of [...grouped.keys()].sort()) {
    const items = grouped.get(id).sort((a, b) => compareSemver(b.manifest.version, a.manifest.version))
    const latest = items[0]
    packages.push({
      id,
      kind: latest.manifest.kind,
      access: latest.manifest.access ?? 'public',
      latest: latest.manifest.version,
      ...(latest.manifest.author !== undefined ? { author: latest.manifest.author } : {}),
      display: buildDisplayEntry(latest.manifest.display),
      versions: items.map((item) => item.versionEntry),
    })
  }

  for (const id of [...showcaseGrouped.keys()].sort()) {
    const items = showcaseGrouped.get(id).sort((a, b) => compareSemver(b.manifest.version, a.manifest.version))
    const latest = items[0]
    packages.push({
      id,
      kind: latest.manifest.kind,
      access: 'private',
      latest: latest.manifest.version,
      ...(latest.manifest.author !== undefined ? { author: latest.manifest.author } : {}),
      display: buildDisplayEntry(latest.manifest.display),
      summary: latest.summary,
      versions: [],
    })
  }

  packages.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

  const revokedPath = flags.revoked
    ? resolve(flags.revoked)
    : existsSync(join(srcRoot, 'revoked.json'))
      ? join(srcRoot, 'revoked.json')
      : undefined
  const revoked =
    revokedPath !== undefined ? parseRevokedList(JSON.parse(readFileSync(revokedPath, 'utf8'))) : undefined

  const catalog = {
    schemaVersion: 1,
    seq,
    publishedAt,
    packages,
    ...(revoked !== undefined ? { revoked } : {}),
  }
  const catalogBytes = Buffer.from(`${JSON.stringify(catalog, null, 2)}\n`, 'utf8')
  const catalogSig = sign(null, catalogBytes, privateKey).toString('base64')
  writeFileSync(join(outRoot, 'catalog.json'), catalogBytes)
  writeFileSync(
    join(outRoot, 'catalog.json.sig'),
    `${JSON.stringify({ algorithm: 'ed25519', keyId, signature: catalogSig }, null, 2)}\n`,
    'utf8',
  )
  console.log(
    `pkg-tool build-registry: 输出 ${packages.length} 个官方插件（packaged=${grouped.size}, showcase=${showcaseGrouped.size}, seq=${seq}）→ ${outRoot}`,
  )
}

function loadVerifyPublicKeyResolver(flags) {
  if (flags['pub-ring']) {
    const raw = JSON.parse(readFileSync(resolve(flags['pub-ring']), 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`--pub-ring 必须是 JSON 对象（keyId -> SPKI PEM）：${flags['pub-ring']}`)
    }
    const keys = new Map()
    for (const [keyId, pem] of Object.entries(raw)) {
      if (typeof pem !== 'string' || pem.trim() === '') {
        throw new Error(`--pub-ring 中 ${keyId} 缺少有效 PEM`)
      }
      keys.set(keyId, createPublicKey(pem))
    }
    return (keyId, label) => {
      const key = typeof keyId === 'string' ? keys.get(keyId) : undefined
      if (!key) throw new Error(`${label} 使用了公钥环中未注册的 keyId：${String(keyId)}`)
      return key
    }
  }
  if (!flags.pub) {
    throw new Error('缺少验签公钥：请传入 --pub <public.pem> 或 --pub-ring <trust-roots.json>')
  }
  const singleKey = createPublicKey(readFileSync(resolve(flags.pub), 'utf8'))
  return () => singleKey
}

function runVerifyRegistry(flags) {
  const dir = resolve(flags.dir ?? join(ROOT, 'dist-registry/v1'))
  const resolvePubKey = loadVerifyPublicKeyResolver(flags)

  const catalogBytes = readFileSync(join(dir, 'catalog.json'))
  const catalogSig = JSON.parse(readFileSync(join(dir, 'catalog.json.sig'), 'utf8'))
  if (
    !verify(
      null,
      catalogBytes,
      resolvePubKey(catalogSig.keyId, 'catalog.json'),
      Buffer.from(catalogSig.signature, 'base64'),
    )
  ) {
    throw new Error('catalog.json Ed25519 签名校验失败')
  }
  const catalog = JSON.parse(catalogBytes.toString('utf8'))
  if (!Array.isArray(catalog.packages)) {
    throw new Error('catalog.packages 必须是数组')
  }
  if (catalog.revoked !== undefined) {
    parseRevokedList(catalog.revoked)
  }
  const seenIds = new Set()
  let verifiedVersions = 0
  let verifiedShowcases = 0
  for (const pkg of catalog.packages) {
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
      throw new Error('catalog.packages 包含非对象条目')
    }
    if (typeof pkg.id !== 'string' || !PKG_ID_PATTERN.test(pkg.id)) {
      throw new Error(`catalog.packages 含非法包 id：${String(pkg.id)}`)
    }
    if (seenIds.has(pkg.id)) {
      throw new Error(`catalog.packages 含重复包 id：${pkg.id}`)
    }
    seenIds.add(pkg.id)
    if (typeof pkg.latest !== 'string' || !SEMVER_PATTERN.test(pkg.latest)) {
      throw new Error(`${pkg.id} 的 latest 版本号非法：${String(pkg.latest)}`)
    }
    const label = `catalog.packages[${pkg.id}]`
    const access = validateAccess(pkg.access, label)
    validateAuthor(pkg.author, label)
    if (!Array.isArray(pkg.versions)) {
      throw new Error(`${pkg.id} 的 versions 必须是数组`)
    }
    if (pkg.versions.length === 0) {
      if (access !== 'private') {
        throw new Error(`${pkg.id} 为公开包（access=${access}），versions 不能为空`)
      }
      if ('artifactUrl' in pkg || 'metaUrl' in pkg) {
        throw new Error(`橱窗包 ${pkg.id} 不得暴露 artifactUrl 或 metaUrl`)
      }
      const leakedDir = join(dir, 'packages', pkg.id)
      if (existsSync(leakedDir)) {
        const leakedFiles = readdirSync(leakedDir).filter(
          (name) => name.endsWith('.gpkg') || name.endsWith('.meta.json'),
        )
        if (leakedFiles.length > 0) {
          throw new Error(`橱窗包 ${pkg.id} 目录下禁止存在打包产物：${leakedFiles.join(', ')}`)
        }
      }
      verifiedShowcases += 1
      continue
    }
    for (const ver of pkg.versions) {
      const meta = JSON.parse(readFileSync(join(dir, ver.metaUrl), 'utf8'))
      if (meta.id !== pkg.id || meta.version !== ver.version) {
        throw new Error(`${pkg.id}@${ver.version} meta.json 身份不匹配（${meta.id}@${meta.version}）`)
      }
      if (
        !verify(
          null,
          canonicalReleaseMetaPayload(meta),
          resolvePubKey(meta.keyId, `${pkg.id}@${ver.version}.meta.json`),
          Buffer.from(meta.signature, 'base64'),
        )
      ) {
        throw new Error(`${pkg.id}@${ver.version} meta.json Ed25519 签名校验失败`)
      }
      const archive = readFileSync(join(dir, ver.artifactUrl))
      const actualSha = createHash('sha256').update(archive).digest('hex')
      if (actualSha !== meta.archiveSha256 || actualSha !== ver.archiveSha256) {
        throw new Error(`${pkg.id}@${ver.version} archiveSha256 不匹配`)
      }
      verifiedVersions += 1
    }
  }
  console.log(
    `pkg-tool verify-registry: ok（seq=${catalog.seq}，已验签 ${verifiedVersions} 个版本，showcase=${verifiedShowcases}，revoked=${catalog.revoked?.length ?? 0}）`,
  )
}

function inferReleaseAssetMeta(fileName) {
  const lower = fileName.toLowerCase()
  const platform = lower.endsWith('.dmg')
    ? 'darwin'
    : lower.endsWith('.exe')
      ? 'win32'
      : lower.endsWith('.appimage') || lower.endsWith('.deb')
        ? 'linux'
        : undefined
  const arch =
    lower.includes('arm64') || lower.includes('aarch64')
      ? 'arm64'
      : lower.includes('x64') || lower.includes('amd64') || lower.includes('x86_64')
        ? 'x64'
        : platform === 'win32'
          ? 'x64'
          : undefined
  return { platform, arch }
}

function collectReleaseAssetsFromDir(dirPath, baseUrl) {
  const absDir = resolve(dirPath)
  const cleanBase = assertAllowedReleaseUrl(
    String(baseUrl ?? '')
      .trim()
      .replace(/\/+$/, ''),
    '--base-url',
  ).replace(/\/+$/, '')
  const exts = ['.appimage', '.deb', '.dmg', '.exe']
  const files = readdirSync(absDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && exts.some((ext) => entry.name.toLowerCase().endsWith(ext)))
    .map((entry) => entry.name)
    .sort()
  if (files.length === 0) {
    throw new Error(`--from-dir 目录中未找到任何客户端安装包（.AppImage/.deb/.dmg/.exe）：${absDir}`)
  }
  return files.map((file) => {
    const abs = join(absDir, file)
    const content = readFileSync(abs)
    const { platform, arch } = inferReleaseAssetMeta(file)
    return {
      file,
      ...(platform !== undefined ? { platform } : {}),
      ...(arch !== undefined ? { arch } : {}),
      size: content.length,
      sha256: createHash('sha256').update(content).digest('hex'),
      url: `${cleanBase}/${encodeURIComponent(file)}`,
    }
  })
}

function runSignRelease(flags) {
  const rawVersion = (flags.version ?? '').trim().replace(/^v/i, '')
  if (!SEMVER_PATTERN.test(rawVersion)) {
    throw new Error(`--version 必须是合法 semver（收到：${flags.version ?? 'empty'}）`)
  }
  const releaseUrl = assertAllowedReleaseUrl(flags['release-url'], '--release-url')
  const keyPath = flags.key ? resolve(flags.key) : undefined
  const keyPem =
    keyPath !== undefined
      ? readFileSync(keyPath, 'utf8')
      : (process.env['GINKO_RELEASE_SIGNING_KEY'] ?? process.env['GINKO_PKG_SIGNING_KEY'])
  if (!keyPem) {
    throw new Error('缺少发版签名私钥：请传入 --key <private.pem> 或设置环境变量 GINKO_RELEASE_SIGNING_KEY')
  }
  const keyId =
    (flags['key-id'] ?? process.env['GINKO_RELEASE_KEY_ID'] ?? DEFAULT_RELEASE_KEY_ID).trim() || DEFAULT_RELEASE_KEY_ID
  const publishedAt = (flags['published-at'] ?? new Date().toISOString()).trim()
  const rawNotes = flags['notes-file']
    ? readFileSync(resolve(flags['notes-file']), 'utf8')
    : typeof flags.notes === 'string'
      ? flags.notes
      : ''
  const notes = rawNotes.trim() !== '' ? rawNotes.trim().slice(0, 4_000) : undefined
  const assets = flags['from-dir']
    ? collectReleaseAssetsFromDir(flags['from-dir'], flags['base-url'])
    : flags['assets-json']
      ? JSON.parse(readFileSync(resolve(flags['assets-json']), 'utf8'))
      : undefined
  if (assets !== undefined && !Array.isArray(assets)) {
    throw new Error('--assets-json 内容必须是 JSON 数组')
  }

  const canonicalAssets = assets !== undefined ? canonicalizeReleaseAssets(assets) : undefined
  const payload = {
    latestVersion: rawVersion,
    releaseUrl,
    ...(publishedAt !== '' ? { publishedAt } : {}),
    ...(notes !== undefined ? { notes } : {}),
    ...(canonicalAssets !== undefined && canonicalAssets.length > 0 ? { assets: canonicalAssets } : {}),
  }
  const privateKey = createPrivateKey(keyPem)
  const signature = sign(null, canonicalAppReleaseUpdatePayload(payload), privateKey).toString('base64')
  const manifest = {
    ...payload,
    signature: {
      algorithm: 'ed25519',
      keyId,
      signature,
    },
  }
  const outFile = resolve(flags.out ?? join(ROOT, 'dist-registry/releases/latest.json'))
  mkdirSync(dirname(outFile), { recursive: true })
  writeFileSync(outFile, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  console.log(`pkg-tool sign-release: 已签名 v${rawVersion} 更新清单（keyId=${keyId}）→ ${outFile}`)
}

function runVerifyRelease(flags) {
  const file = resolve(flags.file ?? join(ROOT, 'dist-registry/releases/latest.json'))
  const resolvePubKey = loadVerifyPublicKeyResolver(flags)
  const body = JSON.parse(readFileSync(file, 'utf8'))
  const latestVersion = String(body.latestVersion ?? '')
    .trim()
    .replace(/^v/i, '')
  if (!SEMVER_PATTERN.test(latestVersion)) throw new Error(`latest.json 版本号非法：${body.latestVersion}`)
  const releaseUrl = assertAllowedReleaseUrl(body.releaseUrl, 'latest.json releaseUrl')
  const publishedAt =
    typeof body.publishedAt === 'string' && body.publishedAt.trim() !== '' ? body.publishedAt.trim() : undefined
  const notes =
    typeof body.notes === 'string' && body.notes.trim() !== '' ? body.notes.trim().slice(0, 4_000) : undefined
  const sig = body.signature
  if (!sig || sig.algorithm !== 'ed25519' || typeof sig.signature !== 'string') {
    throw new Error('latest.json 缺少合法 ed25519 signature 字段')
  }
  const canonicalAssets = body.assets !== undefined ? canonicalizeReleaseAssets(body.assets) : undefined
  const ok = verify(
    null,
    canonicalAppReleaseUpdatePayload({
      latestVersion,
      releaseUrl,
      ...(publishedAt !== undefined ? { publishedAt } : {}),
      ...(notes !== undefined ? { notes } : {}),
      ...(canonicalAssets !== undefined && canonicalAssets.length > 0 ? { assets: canonicalAssets } : {}),
    }),
    resolvePubKey(sig.keyId, 'latest.json'),
    Buffer.from(sig.signature, 'base64'),
  )
  if (!ok) throw new Error('latest.json Ed25519 签名校验失败')
  console.log(`pkg-tool verify-release: ok（latestVersion=${latestVersion}, keyId=${sig.keyId}）`)
}

const { command, flags, multiFlags } = parseArgs(process.argv.slice(2))
if (command === 'keygen') runKeygen(flags)
else if (command === 'build-registry') await runBuildRegistry(flags, multiFlags)
else if (command === 'verify-registry') runVerifyRegistry(flags)
else if (command === 'sign-release') runSignRelease(flags)
else if (command === 'verify-release') runVerifyRelease(flags)
else {
  console.error(
    '用法：node scripts/pkg-tool.mjs <keygen|build-registry|verify-registry|sign-release|verify-release> ...',
  )
  process.exit(1)
}
