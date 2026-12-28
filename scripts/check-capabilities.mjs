#!/usr/bin/env node
/**
 * 能力层代码自洽门禁（代码对代码唯一真源，不再对中文 Markdown 正文做脆弱正则反爬）：
 *   1. `packages/control-plane/src/capability-catalog.ts` 的暴露能力集合 100% 等于
 *      `packages/control-plane/src/tool-schemas.ts` 的 `TOOL_INPUT_SCHEMAS` 顶层键（零遗漏、零孤儿）；
 *   2. 若存在 `apps/desktop/src/main/plugins/mount.ts`，校验各模块 `ownedCapabilities` 无重复且与目录 1:1 闭合。
 *
 * 用法：node scripts/check-capabilities.mjs
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CAPABILITIES_FILE = 'packages/control-plane/src/capability-catalog.ts'
const SCHEMAS_FILE = 'packages/control-plane/src/tool-schemas.ts'
const MOUNT_FILE = 'apps/desktop/src/main/plugins/mount.ts'
const PLUGINS_DIR = 'apps/desktop/src/main/plugins'

const parseProblems = []
const mismatches = []

function readSource(file) {
  const abs = join(ROOT, file)
  if (!existsSync(abs)) return null
  return readFileSync(abs, 'utf8')
}

function addParseProblem(file, line, message) {
  parseProblems.push(`${file}${line === null ? '' : `:${line}`} 解析异常：${message}`)
}

function lineOf(source, index) {
  return source.slice(0, index).split('\n').length
}

function skipQuoted(source, start) {
  const quote = source[start]
  for (let index = start + 1; index < source.length; index += 1) {
    const char = source[index]
    if (char === '\\') index += 1
    else if (char === quote) return index
  }
  return source.length - 1
}

function extractDelimitedBody(source, name, openChar, closeChar) {
  const declaration = new RegExp(`export const ${name}\\b`).exec(source)
  if (declaration === null) return null
  const equals = source.indexOf('=', declaration.index + declaration[0].length)
  if (equals === -1) return null
  const start = source.indexOf(openChar, equals)
  if (start === -1) return null
  let depth = 0
  for (let index = start; index < source.length; index += 1) {
    const char = source[index]
    if (char === "'" || char === '"' || char === '`') {
      index = skipQuoted(source, index)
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
    if (char === openChar) depth += 1
    else if (char === closeChar) {
      depth -= 1
      if (depth === 0) return { body: source.slice(start + 1, index), line: lineOf(source, start) }
    }
  }
  return null
}

function parseCapabilities(source) {
  const extracted = extractDelimitedBody(source, 'M1_CAPABILITY_SPECS', '[', ']')
  if (extracted === null) {
    addParseProblem(CAPABILITIES_FILE, null, '未能定位 M1_CAPABILITY_SPECS 数组体')
    return []
  }
  const blocks = []
  let depth = 0
  let start = -1
  const body = extracted.body
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipQuoted(body, i)
      continue
    }
    if (ch === '/' && body[i + 1] === '/') {
      const nl = body.indexOf('\n', i + 2)
      i = nl === -1 ? body.length : nl
      continue
    }
    if (ch === '/' && body[i + 1] === '*') {
      const end = body.indexOf('*/', i + 2)
      i = end === -1 ? body.length : end + 1
      continue
    }
    if (ch === '{') {
      if (depth === 0) start = i
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0 && start !== -1) {
        const chunk = body.slice(start, i + 1)
        const idMatch = /\bid:\s*'([^']+)'/.exec(chunk)
        const tierMatch = /\btier:\s*'([^']+)'/.exec(chunk)
        if (idMatch !== null) {
          blocks.push({
            id: idMatch[1],
            tier: tierMatch ? tierMatch[1] : null,
            humanOnly: /\bhumanOnly:\s*true\b/.test(chunk),
            viewAction: /\bviewAction:\s*true\b/.test(chunk),
          })
        }
        start = -1
      }
    }
  }
  const seen = new Set()
  for (const b of blocks) {
    if (seen.has(b.id)) addParseProblem(CAPABILITIES_FILE, extracted.line, `能力 id 重复：${b.id}`)
    seen.add(b.id)
  }
  return blocks
}

function parseToolSchemas(source) {
  const extracted = extractDelimitedBody(source, 'TOOL_INPUT_SCHEMAS', '{', '}')
  if (extracted === null) {
    addParseProblem(SCHEMAS_FILE, null, '未能定位 TOOL_INPUT_SCHEMAS 对象体')
    return []
  }
  const keys = []
  const body = extracted.body
  let depth = 0
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipQuoted(body, i)
      continue
    }
    if (ch === '/' && body[i + 1] === '/') {
      const nl = body.indexOf('\n', i + 2)
      i = nl === -1 ? body.length : nl
      continue
    }
    if (ch === '/' && body[i + 1] === '*') {
      const end = body.indexOf('*/', i + 2)
      i = end === -1 ? body.length : end + 1
      continue
    }
    if (ch === '{' || ch === '[' || ch === '(') {
      depth += 1
      continue
    }
    if (ch === '}' || ch === ']' || ch === ')') {
      depth -= 1
      continue
    }
    if (depth === 0 && (i === 0 || body[i - 1] === '\n')) {
      const lineEnd = body.indexOf('\n', i)
      const line = body.slice(i, lineEnd === -1 ? body.length : lineEnd)
      const m = /^\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z0-9_]+))\s*:/.exec(line)
      if (m !== null) keys.push(m[1] ?? m[2] ?? m[3])
    }
  }
  const seen = new Set()
  for (const key of keys) {
    if (seen.has(key)) addParseProblem(SCHEMAS_FILE, extracted.line, `TOOL_INPUT_SCHEMAS 键重复：${key}`)
    seen.add(key)
  }
  return keys
}

function parseMountEntries(source) {
  const entries = []
  const pattern =
    /\{[^{}]*?id:\s*'([^']+)'[^{}]*?required:\s*(true|false)[^{}]*?ownedCapabilities:\s*([A-Za-z0-9_]+)[^{}]*?\}/g
  for (const match of source.matchAll(pattern)) {
    entries.push({ id: match[1], required: match[2] === 'true', capabilitiesConst: match[3] })
  }
  return entries
}

function parseOwnedCapabilities(entry) {
  const dir = join(ROOT, PLUGINS_DIR, entry.id)
  if (!existsSync(dir)) return []
  const names = []
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.ts')) continue
    const rel = join(PLUGINS_DIR, entry.id, file)
    const source = readSource(rel)
    if (source === null || !new RegExp(`export const ${entry.capabilitiesConst}\\b`).test(source)) continue
    const extracted = extractDelimitedBody(source, entry.capabilitiesConst, '[', ']')
    if (extracted === null) {
      addParseProblem(rel, null, `未能定位 ${entry.capabilitiesConst} 数组体`)
      continue
    }
    for (const match of extracted.body.matchAll(/'([^']+)'/g)) names.push(match[1])
  }
  return names
}

const capabilitiesSource = readSource(CAPABILITIES_FILE)
const schemasSource = readSource(SCHEMAS_FILE)
const mountSource = readSource(MOUNT_FILE)

if (capabilitiesSource === null) addParseProblem(CAPABILITIES_FILE, null, '文件不存在')
if (schemasSource === null) addParseProblem(SCHEMAS_FILE, null, '文件不存在')

const blocks = capabilitiesSource === null ? [] : parseCapabilities(capabilitiesSource)
const schemaKeys = schemasSource === null ? [] : parseToolSchemas(schemasSource)

if (parseProblems.length > 0) {
  console.error(`check-capabilities: 解析异常（${parseProblems.length} 处）`)
  for (const problem of parseProblems) console.error(`  - ${problem}`)
  process.exit(1)
}

const exposed = blocks.filter((b) => !b.humanOnly && !b.viewAction).map((b) => b.id)
const exposedSet = new Set(exposed)
const schemaSet = new Set(schemaKeys)
const catalogIds = new Set(blocks.map((b) => b.id))

for (const id of exposed) {
  if (!schemaSet.has(id)) mismatches.push(`能力暴露但缺 Schema：\`${id}\``)
}
for (const key of schemaKeys) {
  if (!exposedSet.has(key)) mismatches.push(`Schema 存在但工具不可见：\`${key}\``)
}

if (mountSource !== null) {
  const mountEntries = parseMountEntries(mountSource)
  if (mountEntries.length > 0) {
    const allOwned = new Set()
    for (const entry of mountEntries) {
      for (const id of parseOwnedCapabilities(entry)) {
        if (allOwned.has(id)) mismatches.push(`能力被多个模块重复声明：\`${id}\``)
        allOwned.add(id)
      }
    }
    for (const id of allOwned) {
      if (!catalogIds.has(id)) mismatches.push(`模块声明了目录中不存在的能力：\`${id}\``)
    }
    for (const id of catalogIds) {
      if (!allOwned.has(id)) mismatches.push(`目录能力没有任何模块声明归属：\`${id}\``)
    }
  }
}

if (mismatches.length > 0) {
  console.error(`check-capabilities: 失败（${mismatches.length} 处不一致）`)
  for (const mismatch of mismatches) console.error(`  - ${mismatch}`)
  process.exit(1)
}

console.log(`check-capabilities: ok（目录 ${blocks.length} / 暴露 ${exposed.length}，代码真源 1:1 闭合）`)
