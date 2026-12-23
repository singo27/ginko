#!/usr/bin/env node
/**
 * 宿主组合层契约门禁（`docs/design/host-composition.md` §5 / §10.3）：
 * 把「内部事件词汇」与「文件行数」两类无类型兜底的契约钉死：
 *   1. `apps/desktop/src/main/bedrock/types.ts` 的 `interface Events` 声明是内部事件唯一真源；
 *      代码里 `emit/serial/on('ginko:…')` 字面量必须已声明，IPC 通道（拦截层/握手/出站）走白名单；
 *   2. 每个已声明事件必须在 `host-composition.md` §5.2 词汇表出现（全名或末段名）；
 *      §5.2 里写的「分组/全名」事件不得是未声明也未登记的幽灵；
 *   3. 文件行数：Bedrock 单文件 ≤ 400、插件单文件 ≤ 350（`0009` 验收判据）；
 *   4. 不变量静态扫描（I1/I14）：`fromPartition` 调用点必须为 0；禁止模型 SDK 依赖与模型域名出站。
 *
 * 用法：node scripts/check-host-composition.mjs
 * 退出码：0 通过；1 任一不一致或解析异常。
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const EVENTS_FILE = 'apps/desktop/src/main/bedrock/types.ts'
const HOST_DOC = 'docs/design/host-composition.md'
const MAIN_SRC = 'apps/desktop/src/main'
const BEDROCK_MAX_LINES = 400
const PLUGIN_MAX_LINES = 350
/** 非 Cordis 事件的 `ginko:` 通道：拦截层/握手/出站/入站（见 host-composition §5.1/§5.2）。 */
const FORBIDDEN_MODEL_DEP_PATTERN = /(^|\/)(openai|@anthropic-ai\/sdk|@google\/generative-ai|@mistralai\/)/i
const FORBIDDEN_MODEL_HOST_PATTERN = /api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com/i
const IPC_CHANNELS = new Set([
  'ginko:shield-input',
  'ginko:shield-state',
  'ginko:shield-hint',
  'ginko:invoke',
  'ginko:hello',
  'ginko:out',
])

const errors = []
const parseProblems = []

function fail(file, message) {
  parseProblems.push(`${file}：${message}`)
}

function read(rel) {
  const abs = join(ROOT, rel)
  if (!existsSync(abs)) {
    fail(rel, '文件不存在')
    return null
  }
  return readFileSync(abs, 'utf8')
}

/** 取 `interface Events { ... }` 块体（字符串/注释感知的花括号配对）。 */
function extractEventsBody(source) {
  const decl = /interface\s+Events\s*\{/.exec(source)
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

function walkTs(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkTs(full, out)
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full)
  }
  return out
}

const tsSourceCache = new Map()
function readTsCached(absFile) {
  let cached = tsSourceCache.get(absFile)
  if (cached === undefined) {
    cached = readFileSync(absFile, 'utf8')
    tsSourceCache.set(absFile, cached)
  }
  return cached
}

function countLines(text) {
  let lines = 1
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lines += 1
  }
  return lines
}

const desktopSrcFiles = walkTs(join(ROOT, 'apps/desktop/src'))
const mainPrefix = `${join(ROOT, MAIN_SRC)}/`
const bedrockPrefix = `${join(ROOT, 'apps/desktop/src/main/bedrock')}/`
const pluginsPrefix = `${join(ROOT, 'apps/desktop/src/main/plugins')}/`

// ---- 1. 已声明事件 ----
const eventsSource = read(EVENTS_FILE)
const eventsBody = eventsSource === null ? null : extractEventsBody(eventsSource)
if (eventsBody === null) fail(EVENTS_FILE, '未找到 `interface Events { ... }` 声明块')
const declared = new Set([...(eventsBody ?? '').matchAll(/'ginko:[^']+'/g)].map((m) => m[0].slice(1, -1)))
if (declared.size < 15) fail(EVENTS_FILE, `解到 ${declared.size} 个事件（期望 ≥ 15，解析可能失效）`)

// ---- 2. 代码使用点必须已声明或属 IPC 白名单 ----
const used = new Set()
for (const file of desktopSrcFiles) {
  if (!file.startsWith(mainPrefix)) continue
  const source = readTsCached(file)
  if (!source.includes("'ginko:")) continue
  for (const match of source.matchAll(/\b(?:emit|serial|parallel|bail|waterfall|on|once)\(\s*'(ginko:[^']+)'/g)) {
    used.add(match[1])
    const name = match[1]
    if (!declared.has(name) && !IPC_CHANNELS.has(name)) {
      errors.push(`未声明的内部事件：${relative(ROOT, file)} → ${name}`)
    }
  }
}

// ---- 3. 文档 §5.2 词汇表双向一致（按分组前缀展开全名，禁短名绕过）----
const docSource = read(HOST_DOC)
const docEvents = new Set()
const DOC_ANNOTATION_TOKENS = new Set(['ginko:', 'ginko:*', 'serial'])
if (docSource !== null) {
  const lines = docSource.split('\n')
  const start = lines.findIndex((line) => /^###\s+5\.2\s/.test(line))
  const end = start === -1 ? -1 : lines.findIndex((line, i) => i > start && /^###\s+5\.3\s/.test(line))
  if (start === -1 || end === -1) fail(HOST_DOC, '未找到 §5.2 / §5.3 边界')
  else {
    let currentDomain = null
    for (const match of lines
      .slice(start + 1, end)
      .join('\n')
      .matchAll(/`([^`\n]+)`/g)) {
      const raw = match[1].trim()
      if (DOC_ANNOTATION_TOKENS.has(raw)) continue
      const suffix = raw.startsWith('ginko:') ? raw.slice('ginko:'.length) : raw
      if (suffix.includes('/')) {
        currentDomain = suffix.split('/')[0]
        docEvents.add(`ginko:${suffix}`)
      } else if (currentDomain !== null) {
        docEvents.add(`ginko:${currentDomain}/${suffix}`)
      } else {
        errors.push(`${HOST_DOC} §5.2 出现无域前缀的事件名：${raw}`)
      }
    }
  }
}
for (const name of declared) {
  if (!docEvents.has(name)) errors.push(`${HOST_DOC} §5.2 缺少已声明事件：${name}`)
}
for (const docEvent of docEvents) {
  if (!declared.has(docEvent) && !IPC_CHANNELS.has(docEvent)) {
    errors.push(`${HOST_DOC} §5.2 列出了未声明的幽灵事件：${docEvent}`)
  }
}

// ---- 4. 行数门禁 ----
function checkLineBudget(prefix, maxLines) {
  for (const file of desktopSrcFiles) {
    if (!file.startsWith(prefix)) continue
    const lines = countLines(readTsCached(file))
    if (lines > maxLines) errors.push(`文件超行数上限：${relative(ROOT, file)} ${lines} > ${maxLines}`)
  }
}
checkLineBudget(bedrockPrefix, BEDROCK_MAX_LINES)
checkLineBudget(pluginsPrefix, PLUGIN_MAX_LINES)

function relative(from, abs) {
  return abs.startsWith(from + '/') ? abs.slice(from.length + 1) : abs
}

// ---- 5. 不变量静态扫描（I1 / I14）----
/**
 * I1 `.fromPartition(` 显式文件豁免白名单：
 * - `apps/desktop/src/adapters/electron/plugin-protocol.ts`：用于承载独立领域插件受控前端 `ginko-pkg:<packageId>`
 *   的无持久化网页 Cookie 隔离内存分区（非 `persist:` 持久化浏览身份分区，浏览身份仍 100% 走 `session.fromPath`）。
 * 注意：该文件仍受 `persist:` 分区字面量与 I14 模型域名禁令约束。
 */
const I1_FROM_PARTITION_EXEMPT_FILES = new Set(['apps/desktop/src/adapters/electron/plugin-protocol.ts'])

let fromPartitionHits = 0
const allRuntimeTsFiles = [
  ...desktopSrcFiles,
  ...listDirOrEmpty(join(ROOT, 'packages')).flatMap((pkg) => walkTs(join(ROOT, `packages/${pkg}/src`))),
]
for (const file of allRuntimeTsFiles) {
  const relFile = relative(ROOT, file)
  const source = readTsCached(file)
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
const packageFiles = [
  'package.json',
  ...listDirOrEmpty(join(ROOT, 'apps')).map((app) => `apps/${app}/package.json`),
  ...listDirOrEmpty(join(ROOT, 'packages')).map((pkg) => `packages/${pkg}/package.json`),
]
for (const rel of packageFiles) {
  if (!existsSync(join(ROOT, rel))) continue
  const manifest = JSON.parse(readFileSync(join(ROOT, rel), 'utf8'))
  for (const dep of Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })) {
    if (FORBIDDEN_MODEL_DEP_PATTERN.test(dep)) errors.push(`I14：依赖树含模型 SDK（${rel} → ${dep}）`)
  }
}

if (parseProblems.length > 0) {
  console.error(`check-host-composition: 解析异常（${parseProblems.length} 处）`)
  for (const problem of parseProblems) console.error(`  - ${problem}`)
  process.exit(1)
}
if (errors.length > 0) {
  console.error(`check-host-composition: 失败（${errors.length} 处不一致）`)
  for (const error of errors) console.error(`  - ${error}`)
  process.exit(1)
}
console.log(
  `check-host-composition: ok（事件 ${declared.size} 声明 / ${used.size} 使用点；行数 Bedrock ≤ ${BEDROCK_MAX_LINES} / 插件 ≤ ${PLUGIN_MAX_LINES}；I1 fromPartition=${fromPartitionHits}，I14 模型 SDK/域名为 0）`,
)
