#!/usr/bin/env node
/**
 * 宿主组合层与不变量安全门禁：
 *   1. 强制解析 `apps/desktop/src/main/bedrock/types.ts` 的 `interface HostEvents` 声明（缺失即失败），
 *      校验主进程代码中全部 `ginko:*` 内部事件均有声明；
 *   2. 强安全不变量静态扫描：
 *      - I1：`session.fromPartition`（除 `plugin-protocol.ts` 内存隔离视图）与 `persist:` 分区字面量必须为 0；
 *      - I14：零模型 SDK 依赖、零主流模型服务域名出站；
 *      - 开源边界红线：开源仓运行时源码与依赖禁止商业平台硬编码词与私有数据核/引擎依赖
 *        （`douyin`/`qianchuan`/`doudian`/`taobao`/`pinduoduo`/`jinritemai`/中文商业平台名、`@ginko/data-core`、
 *        `@ginko/rpa-kit`、`@duckdb/node-api`/`duckdb`、`ginko-plugins/`、`SOURCE_DATE_BASES`/`payment_day`/`stat_day`/`agw-js-conv`）。
 *
 * 注意：已取消机械的 350/400 行文件切分红线与脆弱文档正则反爬；模块边界由 dependency-cruiser 强制。
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const EVENTS_FILE = 'apps/desktop/src/main/bedrock/types.ts'
const MAIN_SRC = 'apps/desktop/src/main'

const FORBIDDEN_MODEL_DEP_PATTERN =
  /^(?:openai|@anthropic-ai\/sdk|@google\/generative-ai|@google\/genai|@mistralai\/.*|groq-sdk|ollama|@aws-sdk\/client-bedrock.*|@ai-sdk\/.*|ai)$/i
const FORBIDDEN_MODEL_HOST_PATTERN =
  /api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com|api\.deepseek\.com|openrouter\.ai\/api|api\.groq\.com|bedrock-runtime\.[a-z0-9-]+\.amazonaws\.com/i
const FORBIDDEN_PRIVATE_DEP_PATTERN = /^(?:@ginko\/data-core|@ginko\/rpa-kit|@duckdb\/node-api|duckdb)$/i
const FORBIDDEN_OPEN_CORE_SOURCE_PATTERNS = [
  { label: '商业平台标识', re: /\b(?:douyin|qianchuan|doudian|taobao|pinduoduo|jinritemai)\b/i },
  { label: '中文商业平台名', re: /抖音|抖店|千川|淘宝|拼多多/ },
  { label: '私有数据核/跨仓路径/DuckDB', re: /@ginko\/data-core|@ginko\/rpa-kit|@duckdb\/node-api|ginko-plugins\//i },
  { label: '私有领域 ETL 常量', re: /\b(?:SOURCE_DATE_BASES|payment_day|stat_day|agw-js-conv)\b/ },
]

const IPC_CHANNELS = new Set([
  'ginko:shield-input',
  'ginko:shield-state',
  'ginko:shield-hint',
  'ginko:invoke',
  'ginko:hello',
  'ginko:out',
])

const errors = []

function readIfExists(rel) {
  const abs = join(ROOT, rel)
  return existsSync(abs) ? readFileSync(abs, 'utf8') : null
}

function extractEventsBody(source) {
  const decl = /interface\s+HostEvents\s*\{/.exec(source)
  if (decl === null) return null
  const start = decl.index + decl[0].length - 1
  let depth = 0
  for (let index = start; index < source.length; index += 1) {
    const char = source[index]
    if (char === "'" || char === '"' || char === '`') {
      const quote = char
      for (index += 1; index < source.length; index += 1) {
        if (source[index] === '\\') index += 1
        else if (source[index] === quote) break
      }
      continue
    }
    if (char === '/' && source[index + 1] === '/') {
      const newline = source.indexOf('\n', index + 2)
      index = newline === -1 ? source.length : newline
      continue
    }
    if (char === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2)
      index = end === -1 ? source.length : end + 1
      continue
    }
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return source.slice(start + 1, index)
    }
  }
  return null
}

function listDirOrEmpty(dir) {
  return existsSync(dir) ? readdirSync(dir) : []
}

function walkSourceFiles(dir, exts, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue
      walkSourceFiles(full, exts, out)
    } else if (entry.isFile() && exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full)
    }
  }
  return out
}

function walkTs(dir, out = []) {
  return walkSourceFiles(dir, ['.ts'], out)
}

function relative(from, abs) {
  return abs.startsWith(from + '/') ? abs.slice(from.length + 1) : abs
}

const desktopSrcFiles = walkTs(join(ROOT, 'apps/desktop/src'))
const mainPrefix = `${join(ROOT, MAIN_SRC)}/`

// ---- 1. 内部事件声明一致性（强制解析 interface HostEvents，禁止静默空转）----
let declaredCount = 0
let usedCount = 0
const eventsSource = readIfExists(EVENTS_FILE)
const eventsBody = eventsSource === null ? null : extractEventsBody(eventsSource)
if (eventsBody === null) {
  errors.push(`未能定位 ${EVENTS_FILE} 中的 interface HostEvents 声明`)
} else {
  const declared = new Set([...eventsBody.matchAll(/'ginko:[^']+'/g)].map((m) => m[0].slice(1, -1)))
  declaredCount = declared.size
  if (declaredCount === 0) {
    errors.push(`${EVENTS_FILE} 中的 interface HostEvents 未声明任何 ginko:* 事件`)
  }
  for (const file of desktopSrcFiles) {
    if (!file.startsWith(mainPrefix)) continue
    const source = readFileSync(file, 'utf8')
    if (!source.includes("'ginko:")) continue
    for (const match of source.matchAll(/\b(?:emit|serial|parallel|bail|waterfall|on|once)\(\s*'(ginko:[^']+)'/g)) {
      usedCount += 1
      const name = match[1]
      if (!declared.has(name) && !IPC_CHANNELS.has(name)) {
        errors.push(`未声明的内部事件：${relative(ROOT, file)} → ${name}`)
      }
    }
  }
}

// ---- 2. 不变量静态扫描（I1 / I14 / 开源红线）----
const I1_FROM_PARTITION_EXEMPT_FILES = new Set(['apps/desktop/src/adapters/electron/plugin-protocol.ts'])

let fromPartitionHits = 0
let redlineHits = 0
const allRuntimeTsFiles = [
  ...desktopSrcFiles,
  ...listDirOrEmpty(join(ROOT, 'packages')).flatMap((pkg) => walkTs(join(ROOT, `packages/${pkg}/src`))),
]
const allOpenCoreScanFiles = [
  ...walkSourceFiles(join(ROOT, 'apps/desktop/src'), ['.ts', '.vue', '.js', '.html']),
  ...walkSourceFiles(join(ROOT, 'apps/store-web'), ['.ts', '.js', '.html']),
  ...listDirOrEmpty(join(ROOT, 'packages')).flatMap((pkg) =>
    walkSourceFiles(join(ROOT, `packages/${pkg}/src`), ['.ts', '.js']),
  ),
]
for (const file of allRuntimeTsFiles) {
  const relFile = relative(ROOT, file)
  const source = readFileSync(file, 'utf8')
  if (source.includes('fromPartition') || source.includes('persist:')) {
    const codeOnly = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
    const i1Pattern = I1_FROM_PARTITION_EXEMPT_FILES.has(relFile)
      ? /['"`]persist:/g
      : /\.fromPartition\s*\(|['"`]persist:/g
    const hits = codeOnly.match(i1Pattern)
    if (hits !== null) {
      fromPartitionHits += hits.length
      errors.push(`I1：禁止使用 session.fromPartition 或 persist: 分区字面量（${relFile}）`)
    }
  }
  if (FORBIDDEN_MODEL_HOST_PATTERN.test(source)) {
    errors.push(`I14：源码出现模型服务域名（${relFile}）`)
  }
}
for (const file of allOpenCoreScanFiles) {
  const relFile = relative(ROOT, file)
  const source = readFileSync(file, 'utf8')
  for (const rule of FORBIDDEN_OPEN_CORE_SOURCE_PATTERNS) {
    const hit = rule.re.exec(source)
    if (hit !== null) {
      redlineHits += 1
      errors.push(`开源红线：${relFile} 命中禁用${rule.label}（${hit[0]}）`)
    }
  }
}

const packageFiles = [
  'package.json',
  ...listDirOrEmpty(join(ROOT, 'apps')).map((app) => `apps/${app}/package.json`),
  ...listDirOrEmpty(join(ROOT, 'packages')).map((pkg) => `packages/${pkg}/package.json`),
]
for (const rel of packageFiles) {
  if (!existsSync(join(ROOT, rel))) continue
  const manifest = JSON.parse(readFileSync(join(ROOT, rel), 'utf8'))
  for (const dep of Object.keys({
    ...manifest.dependencies,
    ...manifest.devDependencies,
    ...manifest.optionalDependencies,
    ...manifest.peerDependencies,
  })) {
    if (FORBIDDEN_MODEL_DEP_PATTERN.test(dep)) errors.push(`I14：依赖树含模型 SDK（${rel} → ${dep}）`)
    if (FORBIDDEN_PRIVATE_DEP_PATTERN.test(dep)) {
      redlineHits += 1
      errors.push(`开源红线：依赖树含私有/重型引擎依赖（${rel} → ${dep}）`)
    }
  }
}

if (errors.length > 0) {
  console.error(`check-host-composition: 失败（${errors.length} 处违规）`)
  for (const error of errors) console.error(`  - ${error}`)
  process.exit(1)
}
console.log(
  `check-host-composition: ok（事件 ${declaredCount} 声明 / ${usedCount} 使用点；I1 fromPartition=${fromPartitionHits}，I14 模型 SDK/域名为 0，开源红线违规=${redlineHits}）`,
)
