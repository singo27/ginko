#!/usr/bin/env node
// 构建 `@ginko/contracts` 标准 ESM + `.d.ts` 产物（供 `pnpm pack` / 外部仓库直接消费）：
// 1. 先计算输入源码/配置/编译器版本与现有 `dist/` 全量文件的 SHA-256 指纹；完全命中时 <15ms 短路跳过（`--no-cache` / `GINKO_NO_CACHE=1` 强制重编）；
// 2. 进程内直接调用 TypeScript Compiler API 输出到独立临时目录 `.dist-tmp-<pid>-<rand>`，免除二次 `node tsc` 子进程冷启动并防并发读半成品；
// 3. 基于内存产物表为无后缀相对导入（含 `.d.ts` 内联 `import('./foo').Bar`）补齐 `.js` 扩展名；
// 4. 原子切换至 `dist/` 并落盘双端 SHA-256 校验清单。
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
const pkgRoot = join(repoRoot, 'packages', 'contracts')
const distDir = join(pkgRoot, 'dist')
const cacheDir = join(repoRoot, 'node_modules', '.cache', 'ginko-check')
const cacheManifestPath = join(cacheDir, 'build-contracts-v1.json')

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
    if (entry.isDirectory()) {
      collectFilesSorted(full, baseDir, out)
    } else if (entry.isFile()) {
      out.push({ abs: full, rel: toPosix(relative(baseDir, full)) })
    }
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

function computeInputSha256() {
  const hash = createHash('sha256')
  hash.update(`node=${process.version}\n`, 'utf8')
  for (const fixed of [
    ['script', scriptPath],
    ['tsPkg', join(pkgRoot, 'node_modules', 'typescript', 'package.json')],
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
  if (!existsSync(join(distDir, 'index.js')) || !existsSync(join(distDir, 'index.d.ts'))) {
    return null
  }
  const files = collectFilesSorted(distDir)
  if (files.length === 0) return null
  const hash = createHash('sha256')
  for (const file of files) {
    hashFileInto(hash, `dist/${file.rel}`, file.abs)
  }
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

export function isContractsBuildUpToDate() {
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

export function buildContracts(options = {}) {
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
      // 缓存损坏直接回退完整重编
    }
  }

  const ts = createRequire(join(pkgRoot, 'package.json'))('typescript')
  const stageDir = mkdtempSync(join(pkgRoot, `.dist-tmp-${String(process.pid)}-`))
  const trashDir = join(pkgRoot, `.dist-old-${String(process.pid)}-${String(Date.now())}`)

  try {
    const configPath = join(pkgRoot, 'tsconfig.build.json')
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile)
    if (configFile.error) {
      const message = ts.flattenDiagnosticMessageText(configFile.error.messageText, '\n')
      throw new Error(`tsconfig.build.json 解析失败：${message}`)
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
      throw new Error(`@ginko/contracts 编译失败（${String(diagnostics.length)} 项诊断）`)
    }

    rewriteStageDir(stageDir)

    if (existsSync(distDir)) {
      try {
        renameSync(distDir, trashDir)
      } catch {
        // 并发进程正在切换，忽略并尝试落盘或复用已落盘产物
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
      const tmpCache = join(cacheDir, `.build-contracts-${String(process.pid)}-${String(Date.now())}.tmp`)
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
    buildContracts({ noCache })
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
