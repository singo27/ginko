#!/usr/bin/env node
/**
 * 构建 `@ginko/plugin-sdk` 标准 ESM + `.d.ts` 产物（供 `pnpm pack` 与跨仓消费）：
 * - 输入源码/配置与现有 `dist/` 全量 SHA-256 命中时 <15ms 短路跳过（`--no-cache` / `GINKO_NO_CACHE=1` 强制重编）；
 * - 进程内直接调用 TypeScript Compiler API 输出到临时 staging 目录，为相对导入补齐 `.js` 扩展名后原子切换至 `dist/`。
 */
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const scriptPath = fileURLToPath(import.meta.url)
const repoRoot = resolve(dirname(scriptPath), '..')
const pkgRoot = join(repoRoot, 'packages', 'plugin-sdk')
const distDir = join(pkgRoot, 'dist')
const cacheDir = join(repoRoot, 'node_modules', '.cache', 'ginko-check')
const cacheManifestPath = join(cacheDir, 'build-plugin-sdk-v1.json')

const RELATIVE_SPEC_RE = /((?:from|import)\s+['"]|import\(\s*['"])(\.\.?\/[^'"]+)(['"])/g

function toPosix(relPath) {
  return sep === '/' ? relPath : relPath.split(sep).join('/')
}

function collectFilesSorted(dir, baseDir = dir, out = []) {
  if (!existsSync(dir)) return out
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  )
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) collectFilesSorted(full, baseDir, out)
    else if (entry.isFile()) out.push({ abs: full, rel: toPosix(relative(baseDir, full)) })
  }
  return out
}

function hashFileInto(hash, label, absPath) {
  hash.update(label, 'utf8')
  hash.update('\0', 'utf8')
  if (!existsSync(absPath)) {
    hash.update('MISSING\n', 'utf8')
    return
  }
  const buf = readFileSync(absPath)
  hash.update(String(buf.length), 'utf8')
  hash.update('\0', 'utf8')
  hash.update(buf)
  hash.update('\n', 'utf8')
}

function resolveTsPkgJson() {
  const candidates = [
    join(pkgRoot, 'node_modules', 'typescript', 'package.json'),
    join(repoRoot, 'packages', 'contracts', 'node_modules', 'typescript', 'package.json'),
    join(repoRoot, 'packages', 'desktop-contracts', 'node_modules', 'typescript', 'package.json'),
    join(repoRoot, 'node_modules', 'typescript', 'package.json'),
  ]
  return candidates.find((p) => existsSync(p)) ?? candidates[0]
}

function computeInputSha256() {
  const hash = createHash('sha256')
  hash.update(`node=${process.version}\n`, 'utf8')
  for (const fixed of [
    ['script', scriptPath],
    ['tsPkg', resolveTsPkgJson()],
    ['tsconfig.base', join(repoRoot, 'tsconfig.base.json')],
    ['package.json', join(pkgRoot, 'package.json')],
    ['tsconfig.json', join(pkgRoot, 'tsconfig.json')],
    ['tsconfig.build.json', join(pkgRoot, 'tsconfig.build.json')],
  ]) {
    hashFileInto(hash, fixed[0], fixed[1])
  }
  for (const file of collectFilesSorted(join(pkgRoot, 'src'))) {
    hashFileInto(hash, `src/${file.rel}`, file.abs)
  }
  return hash.digest('hex')
}

function computeOutputSha256() {
  if (!existsSync(join(distDir, 'index.js')) || !existsSync(join(distDir, 'index.d.ts'))) return null
  const files = collectFilesSorted(distDir)
  if (files.length === 0) return null
  const hash = createHash('sha256')
  for (const file of files) hashFileInto(hash, `dist/${file.rel}`, file.abs)
  return hash.digest('hex')
}

function rewriteStageDir(stageDir) {
  const files = collectFilesSorted(stageDir)
  const relSet = new Set(files.map((item) => item.rel))
  for (const file of files) {
    if (!file.rel.endsWith('.js') && !file.rel.endsWith('.d.ts')) continue
    const raw = readFileSync(file.abs, 'utf8')
    const fileDir = dirname(file.abs)
    const next = raw.replace(RELATIVE_SPEC_RE, (whole, pre, spec, post) => {
      if (/\.(?:js|mjs|cjs|json)$/.test(spec)) return whole
      const candidateJs = toPosix(relative(stageDir, resolve(fileDir, `${spec}.js`)))
      if (relSet.has(candidateJs)) return `${pre}${spec}.js${post}`
      const candidateIndex = toPosix(relative(stageDir, resolve(fileDir, spec, 'index.js')))
      if (relSet.has(candidateIndex)) return `${pre}${spec}/index.js${post}`
      return whole
    })
    if (next !== raw) writeFileSync(file.abs, next, 'utf8')
  }
}

export function isPluginSdkBuildUpToDate() {
  if (!existsSync(cacheManifestPath)) return false
  try {
    const cached = JSON.parse(readFileSync(cacheManifestPath, 'utf8'))
    if (!cached || cached.inputSha256 !== computeInputSha256() || typeof cached.outputSha256 !== 'string') {
      return false
    }
    const currentOutputSha256 = computeOutputSha256()
    return currentOutputSha256 !== null && currentOutputSha256 === cached.outputSha256
  } catch {
    return false
  }
}

export function buildPluginSdk(options = {}) {
  const noCache =
    options.noCache === true || process.env['GINKO_NO_CACHE'] === '1' || process.env['GINKO_NO_CACHE'] === 'true'
  const inputSha256 = computeInputSha256()

  if (!noCache && existsSync(cacheManifestPath)) {
    try {
      const cached = JSON.parse(readFileSync(cacheManifestPath, 'utf8'))
      if (cached && cached.inputSha256 === inputSha256 && typeof cached.outputSha256 === 'string') {
        const currentOutputSha256 = computeOutputSha256()
        if (currentOutputSha256 !== null && currentOutputSha256 === cached.outputSha256) {
          return { skipped: true }
        }
      }
    } catch {
      // ignore corrupted cache
    }
  }

  const ts = createRequire(resolveTsPkgJson())('typescript')
  const stageDir = mkdtempSync(join(pkgRoot, `.dist-tmp-${String(process.pid)}-`))
  const trashDir = join(pkgRoot, `.dist-old-${String(process.pid)}-${String(Date.now())}`)

  try {
    const configPath = join(pkgRoot, 'tsconfig.build.json')
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile)
    if (configFile.error) {
      throw new Error(
        `tsconfig.build.json 解析失败：${ts.flattenDiagnosticMessageText(configFile.error.messageText, '\n')}`,
      )
    }
    const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, pkgRoot, { outDir: stageDir }, configPath)
    const program = ts.createProgram({
      rootNames: parsed.fileNames,
      options: parsed.options,
      configFileParsingDiagnostics: parsed.errors,
    })
    const emitResult = program.emit()
    const diagnostics = ts.sortAndDeduplicateDiagnostics([
      ...ts.getPreEmitDiagnostics(program),
      ...emitResult.diagnostics,
    ])
    if (diagnostics.length > 0) {
      const formatted = ts.formatDiagnosticsWithColorAndContext(diagnostics, {
        getCanonicalFileName: (fileName) => fileName,
        getCurrentDirectory: () => pkgRoot,
        getNewLine: () => '\n',
      })
      process.stderr.write(formatted)
      throw new Error(`@ginko/plugin-sdk 编译失败（${String(diagnostics.length)} 项诊断）`)
    }

    rewriteStageDir(stageDir)

    if (existsSync(distDir)) {
      try {
        renameSync(distDir, trashDir)
      } catch {
        // ignore concurrent swap
      }
    }
    try {
      renameSync(stageDir, distDir)
    } catch (error) {
      if (!existsSync(join(distDir, 'index.js'))) throw error
    }

    const outputSha256 = computeOutputSha256()
    if (outputSha256 !== null) {
      mkdirSync(cacheDir, { recursive: true })
      const tmpCache = join(cacheDir, `.build-plugin-sdk-${String(process.pid)}-${String(Date.now())}.tmp`)
      writeFileSync(tmpCache, `${JSON.stringify({ inputSha256, outputSha256 }, null, 2)}\n`, 'utf8')
      renameSync(tmpCache, cacheManifestPath)
    }
    return { skipped: false }
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
    rmSync(trashDir, { recursive: true, force: true })
  }
}

const isMain = process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  const noCache = process.argv.includes('--no-cache') || process.argv.includes('--force')
  try {
    buildPluginSdk({ noCache })
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
