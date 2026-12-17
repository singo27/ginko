/**
 * `pnpm run dev` 内置本地签名插件商店（`decisions/0064`、`docs/design/03-packages/packages.md`）。
 *
 * 职责：
 * 1. 在系统缓存目录 `<cache>/Ginko-Dev/dev-store/keys` 自动复用或生成本地开发 Ed25519 密钥对（私钥绝不入仓）；
 * 2. 复用 `scripts/pkg-tool.mjs build-registry` 将插件源目录（默认 `examples/hello-plugin`，支持 `GINKO_DEV_PACKAGES_DIR`）打包签名到原子快照目录，并维护单调递增 `seq`
 *    （同时对齐 `<userData>/packages/registry.json` 的 `lastCatalogSeq`，避免触发防降级拦截）；
 * 3. 在 `127.0.0.1` 启动回环静态 HTTP 服务：`/` 托管 `apps/store-web/`，`/v1/*` 托管签名目录（带 ETag / 304）；
 * 4. 监听插件源目录与 `GINKO_DEV_PLUGINS_DIR` 构建产物变更，防抖自动重签并 `seq + 1`，桌面端「检查更新」即可完整联调安装/升级/回滚。
 */
import { execFile } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, watch, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { extname, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { DEFAULT_DEV_STORE_PORT } from './dev-paths.mjs'

const execFileAsync = promisify(execFile)

export const DEV_STORE_KEY_ID = 'ginko-dev-local'

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.sig': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.gpkg': 'application/octet-stream',
  '.gz': 'application/gzip',
  '.tgz': 'application/gzip',
}

/**
 * 确保本地开发 Ed25519 密钥对与 `trust-roots.json` 存在（零私钥入仓）。
 * @param {string} keysDir
 */
export function ensureDevSigningKeys(keysDir) {
  mkdirSync(keysDir, { recursive: true })
  const privateKeyPath = join(keysDir, 'private.pem')
  const publicKeyPath = join(keysDir, 'public.pem')
  const trustRootsFile = join(keysDir, 'trust-roots.json')

  let publicPem
  if (existsSync(privateKeyPath) && existsSync(publicKeyPath)) {
    publicPem = readFileSync(publicKeyPath, 'utf8')
  } else {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    writeFileSync(publicKeyPath, publicPem, { mode: 0o644 })
    writeFileSync(privateKeyPath, privatePem, { mode: 0o600 })
  }

  writeFileSync(trustRootsFile, `${JSON.stringify({ [DEV_STORE_KEY_ID]: publicPem }, null, 2)}\n`, { mode: 0o644 })
  return {
    keyId: DEV_STORE_KEY_ID,
    privateKeyPath,
    publicKeyPath,
    trustRootsFile,
    publicPem,
  }
}

/**
 * 计算下一次构建使用的单调 `seq`，并同步参考 `userData/packages/registry.json` 中的 `lastCatalogSeq`。
 * @param {{ seqFile: string; userDataDir?: string; bump: boolean }} options
 * @returns {number}
 */
export function computeNextDevSeq({ seqFile, userDataDir, bump }) {
  let savedSeq = 0
  if (existsSync(seqFile)) {
    try {
      const parsed = JSON.parse(readFileSync(seqFile, 'utf8'))
      if (typeof parsed?.seq === 'number' && Number.isInteger(parsed.seq) && parsed.seq >= 0) {
        savedSeq = parsed.seq
      }
    } catch {
      savedSeq = 0
    }
  }

  let userDataSeq = 0
  if (userDataDir) {
    const registryPath = join(userDataDir, 'packages', 'registry.json')
    if (existsSync(registryPath)) {
      try {
        const parsed = JSON.parse(readFileSync(registryPath, 'utf8'))
        if (
          typeof parsed?.lastCatalogSeq === 'number' &&
          Number.isInteger(parsed.lastCatalogSeq) &&
          parsed.lastCatalogSeq >= 0
        ) {
          userDataSeq = parsed.lastCatalogSeq
        }
      } catch {
        userDataSeq = 0
      }
    }
  }

  const base = Math.max(savedSeq, userDataSeq)
  const next = bump || base === 0 ? base + 1 : base
  mkdirSync(resolve(seqFile, '..'), { recursive: true })
  writeFileSync(seqFile, `${JSON.stringify({ seq: next }, null, 2)}\n`, 'utf8')
  return next
}

/**
 * @param {string} rootDir
 * @param {string} rawPath
 * @returns {string | null}
 */
function resolveSafeStaticFile(rootDir, rawPath) {
  let decoded
  try {
    decoded = decodeURIComponent(rawPath)
  } catch {
    return null
  }
  const normalized = decoded.replace(/^\/+/, '')
  const candidate = resolve(rootDir, normalized === '' ? 'index.html' : normalized)
  const root = resolve(rootDir)
  if (candidate !== root && !candidate.startsWith(`${root}${sep}`)) return null
  if (!existsSync(candidate) || !statSync(candidate).isFile()) return null
  return candidate
}

/**
 * 递归收集目录（用于 Linux 不支持 `fs.watch({ recursive: true })` 时的降级监听）。
 * @param {string} root
 * @param {string[]} [out]
 */
function collectDirectories(root, out = []) {
  if (!existsSync(root)) return out
  out.push(root)
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory() && !entry.name.startsWith('.')) {
      collectDirectories(join(root, entry.name), out)
    }
  }
  return out
}

/**
 * @param {import('node:http').Server} server
 * @param {number} preferredPort
 */
async function listenLoopback(server, preferredPort) {
  const tryListen = (port) =>
    new Promise((resolvePromise, rejectPromise) => {
      const onError = (error) => {
        server.off('listening', onListening)
        rejectPromise(error)
      }
      const onListening = () => {
        server.off('error', onError)
        const addr = server.address()
        if (addr === null || typeof addr === 'string') {
          rejectPromise(new Error('无法获取本地商店服务端口'))
          return
        }
        resolvePromise(addr.port)
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, '127.0.0.1')
    })

  if (preferredPort > 0) {
    try {
      return await tryListen(preferredPort)
    } catch (error) {
      if (error?.code !== 'EADDRINUSE') throw error
    }
  }
  return tryListen(0)
}

/**
 * 启动本地签名插件商店 + 静态网页商店服务，并监听插件源目录自动增量重签。
 *
 * @param {{
 *   monorepoRoot: string
 *   cacheDir: string
 *   userDataDir?: string
 *   officialPackagesDir?: string
 *   pluginsDir?: string
 *   storeWebDir?: string
 *   preferredPort?: number
 *   watchSource?: boolean
 *   onRebuilt?: (info: { seq: number; durationMs: number; registryDir: string }) => void
 *   onError?: (error: unknown) => void
 * }} options
 */
export async function startDevStoreServer(options) {
  const monorepoRoot = resolve(options.monorepoRoot)
  const pkgToolPath = join(monorepoRoot, 'scripts', 'pkg-tool.mjs')
  const envPackagesDir = process.env.GINKO_DEV_PACKAGES_DIR?.trim()
  const defaultPackagesDir = join(monorepoRoot, 'examples', 'hello-plugin')
  const officialPackagesDir = resolve(options.officialPackagesDir ?? (envPackagesDir || defaultPackagesDir))
  const envPluginsDir = process.env.GINKO_DEV_PLUGINS_DIR?.trim()
  const pluginsDir = resolve(options.pluginsDir ?? (envPluginsDir || resolve(officialPackagesDir, '..', 'plugins')))
  const storeWebDir = resolve(options.storeWebDir ?? join(monorepoRoot, 'apps', 'store-web'))
  const storeRoot = join(resolve(options.cacheDir), 'dev-store')
  const keysDir = join(storeRoot, 'keys')
  const buildsDir = join(storeRoot, 'builds')
  const seqFile = join(storeRoot, 'seq.json')

  const keys = ensureDevSigningKeys(keysDir)
  mkdirSync(buildsDir, { recursive: true })

  let currentSeq = 0
  let currentRegistryDir = ''
  let buildQueue = Promise.resolve()

  const runBuild = async (bump) => {
    const startedAt = Date.now()
    const seq = computeNextDevSeq({ seqFile, userDataDir: options.userDataDir, bump })
    const outDir = join(buildsDir, `seq-${seq}-${Date.now()}`)
    mkdirSync(outDir, { recursive: true })
    try {
      await execFileAsync(
        process.execPath,
        [
          pkgToolPath,
          'build-registry',
          '--src',
          officialPackagesDir,
          '--plugins-dir',
          pluginsDir,
          '--out',
          outDir,
          '--key',
          keys.privateKeyPath,
          '--key-id',
          keys.keyId,
          '--seq',
          String(seq),
        ],
        { cwd: monorepoRoot },
      )
    } catch (error) {
      rmSync(outDir, { recursive: true, force: true })
      throw error
    }

    const previousDir = currentRegistryDir
    currentRegistryDir = outDir
    currentSeq = seq
    if (previousDir !== '' && previousDir !== outDir) {
      rmSync(previousDir, { recursive: true, force: true })
    }
    // 清理历史上残留的旧快照目录
    for (const entry of readdirSync(buildsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const full = join(buildsDir, entry.name)
      if (full !== currentRegistryDir) rmSync(full, { recursive: true, force: true })
    }

    const durationMs = Date.now() - startedAt
    return { seq, durationMs, registryDir: currentRegistryDir }
  }

  const enqueueBuild = (bump) => {
    const next = buildQueue.then(() => runBuild(bump))
    buildQueue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  await enqueueBuild(false)

  const server = createServer((req, res) => {
    const method = req.method ?? 'GET'
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Method Not Allowed')
      return
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = url.pathname

    let filePath = null
    let isRegistryAsset = false
    if (pathname === '/v1' || pathname.startsWith('/v1/')) {
      isRegistryAsset = true
      const rel = pathname === '/v1' ? '' : pathname.slice('/v1/'.length)
      if (rel !== '' && currentRegistryDir !== '') {
        filePath = resolveSafeStaticFile(currentRegistryDir, rel)
      }
    } else {
      filePath = resolveSafeStaticFile(storeWebDir, pathname)
    }

    if (filePath === null) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Not Found')
      return
    }

    const content = readFileSync(filePath)
    const contentType = MIME_BY_EXT[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
    const etag = `"${createHash('sha256').update(content).digest('hex').slice(0, 16)}"`

    if (isRegistryAsset && req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' })
      res.end()
      return
    }

    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': String(content.length),
      ETag: etag,
      'Cache-Control': 'no-cache',
    })
    if (method === 'HEAD') res.end()
    else res.end(content)
  })

  const port = await listenLoopback(server, options.preferredPort ?? DEFAULT_DEV_STORE_PORT)
  const baseUrl = `http://127.0.0.1:${port}`
  const registryUrl = `${baseUrl}/v1`
  const webStoreUrl = baseUrl

  /** @type {import('node:fs').FSWatcher[]} */
  const watchers = []
  let debounceTimer = null

  const scheduleRebuild = () => {
    if (debounceTimer !== null) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      void enqueueBuild(true)
        .then((info) => options.onRebuilt?.(info))
        .catch((error) => options.onError?.(error))
    }, 300)
  }

  function mountTreeWatcher(targetDir, filterRel) {
    if (!existsSync(targetDir)) return
    const onFsEvent = (_event, filename) => {
      if (typeof filename === 'string') {
        const norm = filename.replaceAll('\\', '/')
        if (norm.startsWith('.') || norm.includes('/.') || norm.includes('node_modules')) return
        if (filterRel && !filterRel(norm)) return
      }
      scheduleRebuild()
    }
    try {
      watchers.push(watch(targetDir, { recursive: true }, onFsEvent))
    } catch {
      // Linux 部分环境不支持 recursive watch：退化为逐子目录监听。
      for (const dir of collectDirectories(targetDir)) {
        if (dir.includes(`${sep}node_modules`)) continue
        watchers.push(watch(dir, onFsEvent))
      }
    }
  }

  if (options.watchSource !== false) {
    mountTreeWatcher(officialPackagesDir)
    if (existsSync(pluginsDir) && pluginsDir !== officialPackagesDir) {
      mountTreeWatcher(
        pluginsDir,
        (relPath) => relPath === 'dist' || relPath.startsWith('dist/') || relPath.includes('/dist/'),
      )
    }
  }

  const close = async () => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    for (const watcher of watchers) {
      try {
        watcher.close()
      } catch {
        /* 忽略关闭异常 */
      }
    }
    watchers.length = 0
    await new Promise((resolvePromise) => {
      server.close(() => resolvePromise(undefined))
    })
  }

  return {
    port,
    baseUrl,
    registryUrl,
    webStoreUrl,
    trustRootsFile: keys.trustRootsFile,
    keyId: keys.keyId,
    officialPackagesRel: relative(monorepoRoot, officialPackagesDir),
    getSeq: () => currentSeq,
    rebuildNow: () => enqueueBuild(true),
    close,
  }
}
