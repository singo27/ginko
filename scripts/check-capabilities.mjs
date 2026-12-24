#!/usr/bin/env node
/**
 * 能力层（MCP 工具）文档-代码一致性门禁（零依赖，与 `scripts/check-docs.mjs` 同级）：
 * 把四处真源钉在一起，任一处漂移都让 `pnpm run check` 失败：
 *   1. `packages/control-plane/src/capability-catalog.ts`：`M1_CAPABILITY_SPECS` 块的 id / humanOnly / viewAction；
 *   2. `packages/control-plane/src/tool-schemas.ts`：`TOOL_INPUT_SCHEMAS` 顶层键（暴露工具的输入 Schema）；
 *   3. `docs/design/02-control/mcp-protocol.md` §3.1 表首列工具名（兼容 `` `a.b` `` 与 `` `a.b` / `c.d` ``）；
 *   4. `docs/state/status.md` 声称的「精确暴露 **N** 工具」与「注册表 **N** 能力」（找不到则跳过）；
 *   5. `apps/desktop/src/main/plugins/mount.ts` 的 16+1 插件装配与各插件 `ownedCapabilities`：
 *      并集必须恰等于目录 152 条、无跨插件重复，且 8 `required` + 8 `optional` + 1 自测；
 *   6. `mcp-protocol.md` §3.1 末列「档位」与目录 `tier` 逐行一致。
 *
 * 解析纪律（宁可报「解析异常」硬失败，也不静默放过）：
 * - capability-catalog.ts 先定位 `M1_CAPABILITY_SPECS` 数组体，再用行级状态机：
 *   `^  {$` 开始、`^  },$`（精确两空格）结束，不做跨块贪心正则；
 *   解析完自检「块数 ≥ 90、每块都有四空格字符串字面量 id、id 不重复」，否则 exit 1。
 * - tool-schemas.ts 先跳过字符串 / 注释做花括号配对，只取 `TOOL_INPUT_SCHEMAS` 对象体，再按两空格缩进取顶层键
 *   （键值写成 `{...}` 或 `emptyInputSchema()` 都识别，避免把 HUMAN_AND_VIEW_SCHEMAS 的键混进来）。
 * - md 表只扫 `### 3.1` 到 `### 3.2` 之间、首列含反引号的表格行，反引号内的工具名全部取出并校验形态。
 *
 * 用法：node scripts/check-capabilities.mjs
 * 退出码：0 全部一致；1 任一不一致或解析异常。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CAPABILITIES_FILE = 'packages/control-plane/src/capability-catalog.ts'
const SCHEMAS_FILE = 'packages/control-plane/src/tool-schemas.ts'
const PROTOCOL_FILE = 'docs/design/02-control/mcp-protocol.md'
const STATUS_FILE = 'docs/state/status.md'
const MIN_CAPABILITY_BLOCKS = 90
/** 能力目录精确条数（`docs/design/host-composition.md` §6.2 的 168 分解）；删改能力必须同步改这里。 */
const EXPECTED_CAPABILITIES = 168
const TOOL_NAME_PATTERN = /^[a-z][A-Za-z0-9]*(_[A-Za-z0-9]+)+$/
const MOUNT_FILE = 'apps/desktop/src/main/plugins/mount.ts'
const PLUGINS_DIR = 'apps/desktop/src/main/plugins'
const KNOWN_TIERS = new Set(['read', 'system', 'act', 'act.lent', 'platform.write', 'data.write'])
const EXPECTED_BUILTIN_PLUGINS = 16
const EXPECTED_REQUIRED_PLUGINS = 8
const EXPECTED_OPTIONAL_PLUGINS = 8

const parseProblems = []
const mismatches = []

function readSource(file) {
  try {
    return readFileSync(join(ROOT, file), 'utf8')
  } catch (error) {
    parseProblems.push(`读取失败：${file}（${error.message}）`)
    return null
  }
}

function addParseProblem(file, line, message) {
  parseProblems.push(`${file}${line === null ? '' : `:${line}`} 解析异常：${message}`)
}

function lineOf(source, index) {
  return source.slice(0, index).split('\n').length
}

/** 从 `start` 处的引号跳到闭合引号（跳过转义；模板字符串整体视为字符串）。 */
function skipQuoted(source, start) {
  const quote = source[start]
  for (let index = start + 1; index < source.length; index += 1) {
    const char = source[index]
    if (char === '\\') index += 1
    else if (char === quote) return index
  }
  return source.length - 1
}

/** 取 `export const <name> = [...]` 的数组体：字符串 / 注释感知的方括号配对。 */
function extractArrayBody(source, name) {
  const declaration = new RegExp(`export const ${name}\\b`).exec(source)
  if (declaration === null) return null
  // 先跳到 `=` 再找数组起点：类型标注里的 `CommandName[]` 也含 `[`，不能误判为数组体。
  const equals = source.indexOf('=', declaration.index + declaration[0].length)
  if (equals === -1) return null
  const bracketStart = source.indexOf('[', equals)
  if (bracketStart === -1) return null
  let depth = 0
  for (let index = bracketStart; index < source.length; index += 1) {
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
      const commentEnd = source.indexOf('*/', index + 2)
      index = commentEnd === -1 ? source.length : commentEnd + 1
      continue
    }
    if (char === '[') depth += 1
    else if (char === ']') {
      depth -= 1
      if (depth === 0) return { body: source.slice(bracketStart + 1, index), line: lineOf(source, bracketStart) }
    }
  }
  return null
}

/** 取 `export const <name> = {...}` 的对象体：字符串 / 注释感知的花括号配对，不靠正则截断。 */
function extractObjectBody(source, name) {
  const declaration = new RegExp(`export const ${name}\\b`).exec(source)
  if (declaration === null) return null
  const braceStart = source.indexOf('{', declaration.index + declaration[0].length)
  if (braceStart === -1) return null
  let depth = 0
  for (let index = braceStart; index < source.length; index += 1) {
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
      const commentEnd = source.indexOf('*/', index + 2)
      index = commentEnd === -1 ? source.length : commentEnd + 1
      continue
    }
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return { body: source.slice(braceStart + 1, index), line: lineOf(source, braceStart) }
    }
  }
  return null
}

/** 行级状态机：在 `M1_CAPABILITY_SPECS` 数组体内按精确两空格 `{` / `},` 切块。 */
function parseCapabilities(source) {
  const extracted = extractArrayBody(source, 'M1_CAPABILITY_SPECS')
  if (extracted === null) {
    addParseProblem(CAPABILITIES_FILE, null, '未能定位 `M1_CAPABILITY_SPECS` 数组体（方括号配对失败）')
    return []
  }
  const lines = extracted.body.split('\n')
  const blocks = []
  let current = null

  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = extracted.line + index
    if (/^ {2}\{\s*$/.test(lines[index])) {
      if (current !== null) {
        addParseProblem(CAPABILITIES_FILE, current.startLine, `能力块未闭合即开始新块（第 ${lineNumber} 行）`)
      }
      current = { startLine: lineNumber, lines: [] }
      continue
    }
    if (current === null) continue
    current.lines.push(lines[index])
    if (/^ {2}\},\s*$/.test(lines[index])) {
      blocks.push(parseCapabilityBlock(current))
      current = null
    }
  }
  if (current !== null) addParseProblem(CAPABILITIES_FILE, current.startLine, '能力块到数组结束仍未闭合')

  if (blocks.length < MIN_CAPABILITY_BLOCKS) {
    addParseProblem(
      CAPABILITIES_FILE,
      null,
      `仅解析到 ${blocks.length} 个能力块（期望至少 ${MIN_CAPABILITY_BLOCKS} 个）`,
    )
  }
  const seen = new Set()
  for (const block of blocks) {
    if (block.id === null) continue
    if (seen.has(block.id)) addParseProblem(CAPABILITIES_FILE, block.startLine, `能力 id 重复：${block.id}`)
    seen.add(block.id)
  }
  return blocks
}

function parseCapabilityBlock(block) {
  const text = block.lines.join('\n')
  const idMatch = /^ {4}id: '([^']+)',\s*$/m.exec(text)
  if (idMatch === null) {
    addParseProblem(CAPABILITIES_FILE, block.startLine, "缺少字符串字面量 `id: '...'`")
    return { id: null, tier: null, startLine: block.startLine, humanOnly: false, viewAction: false }
  }
  const tierMatch = /^ {4}tier: '([^']+)',\s*$/m.exec(text)
  if (tierMatch === null) addParseProblem(CAPABILITIES_FILE, block.startLine, '缺少字符串字面量 `tier: ...`')
  return {
    id: idMatch[1],
    tier: tierMatch === null ? null : tierMatch[1],
    startLine: block.startLine,
    humanOnly: /\bhumanOnly: true\b/.test(text),
    viewAction: /\bviewAction: true\b/.test(text),
  }
}

/** `TOOL_INPUT_SCHEMAS` 顶层键（两空格缩进），忽略对象体内的嵌套键。 */
function parseToolSchemas(source) {
  const extracted = extractObjectBody(source, 'TOOL_INPUT_SCHEMAS')
  if (extracted === null) {
    addParseProblem(SCHEMAS_FILE, null, '未能定位 `TOOL_INPUT_SCHEMAS` 对象体（花括号配对失败）')
    return []
  }
  const keys = []
  for (const match of extracted.body.matchAll(/^ {2}(?:'([^']+)'|"([^"]+)"|([A-Za-z0-9_]+)):/gm)) {
    keys.push(match[1] ?? match[2] ?? match[3])
  }
  if (keys.length === 0) {
    addParseProblem(SCHEMAS_FILE, extracted.line, "TOOL_INPUT_SCHEMAS 顶层键解析为空（期望形如 `  'a_b': ...`）")
  }
  const seen = new Set()
  for (const key of keys) {
    if (seen.has(key)) addParseProblem(SCHEMAS_FILE, extracted.line, `TOOL_INPUT_SCHEMAS 键重复：${key}`)
    seen.add(key)
  }
  return keys
}

/** §3.1 表首列工具名 + 末列档位；一行多工具用 ` / ` 分隔（如 bookmark_add / bookmark_remove）。 */
function parseProtocolTools(source) {
  const lines = source.split('\n')
  const startIndex = lines.findIndex((line) => /^###\s+3\.1(?:\s|$)/.test(line))
  const endIndex =
    startIndex === -1 ? -1 : lines.findIndex((line, index) => index > startIndex && /^###\s+3\.2(?:\s|$)/.test(line))
  if (startIndex === -1 || endIndex === -1) {
    addParseProblem(
      PROTOCOL_FILE,
      startIndex === -1 ? null : startIndex + 1,
      '未找到 `### 3.1` 到 `### 3.2` 之间的工具表',
    )
    return []
  }
  const tools = []
  for (let index = startIndex + 1; index < endIndex; index += 1) {
    const row = lines[index].trim()
    if (!row.startsWith('|')) continue
    const cells = row.slice(1).split('|')
    const firstCell = cells[0]
    if (!firstCell.includes('`')) continue // 表头 / 分隔行 / 空行
    const lastCell = cells.length >= 2 ? cells[cells.length - 2] : ''
    const tierTokens = [...lastCell.matchAll(/`([^`]+)`/g)]
      .map((match) => match[1].trim())
      .filter((token) => KNOWN_TIERS.has(token))
    // `act` / `act.lent` 并列表示「基础档 + 借出后审计档」，主档取 act；其余只允许单一档位。
    const primaryTier =
      tierTokens.includes('act') && tierTokens.includes('act.lent')
        ? 'act'
        : tierTokens.length === 1
          ? tierTokens[0]
          : null
    if (primaryTier === null) {
      addParseProblem(PROTOCOL_FILE, index + 1, `末列无法解析唯一档位（得到：${tierTokens.join(', ') || '空'}）`)
      continue
    }
    for (const match of firstCell.matchAll(/`([^`]+)`/g)) {
      const name = match[1].trim()
      if (!TOOL_NAME_PATTERN.test(name)) {
        addParseProblem(PROTOCOL_FILE, index + 1, `首列反引号内容不是合法工具名：\`${name}\``)
        continue
      }
      tools.push({ name, tier: primaryTier })
    }
  }
  if (tools.length === 0) addParseProblem(PROTOCOL_FILE, startIndex + 1, '§3.1 表未提取到任何工具名')
  const seen = new Set()
  for (const tool of tools) {
    if (seen.has(tool.name)) addParseProblem(PROTOCOL_FILE, startIndex + 1, `§3.1 工具名重复：${tool.name}`)
    seen.add(tool.name)
  }
  return tools
}

/** status.md 的「精确暴露 **N** 工具」；缺失即报解析失败（防静默跳过）。 */
function parseStatusClaim(source) {
  const match = /暴露 \*\*(\d+)\*\* 工具/.exec(source)
  if (match === null) {
    addParseProblem(STATUS_FILE, null, '未匹配到「暴露 **N** 工具」（正则或文案漂移）')
    return null
  }
  return Number(match[1])
}

/** status.md 的「注册表 **N** 能力」；缺失即报解析失败（防静默跳过）。 */
function parseStatusCatalogClaim(source) {
  const match = /注册表 \*\*(\d+)\*\* 能力/.exec(source)
  if (match === null) {
    addParseProblem(STATUS_FILE, null, '未匹配到「注册表 **N** 能力」（正则或文案漂移）')
    return null
  }
  return Number(match[1])
}

/** 解析 mount.ts 的插件装配条目（id / required / ownedCapabilities 常量名）。 */
function parseMountEntries(source) {
  const entries = []
  const pattern =
    /\{[^{}]*?id:\s*'([^']+)'[^{}]*?required:\s*(true|false)[^{}]*?ownedCapabilities:\s*([A-Za-z0-9_]+)[^{}]*?\}/g
  for (const match of source.matchAll(pattern)) {
    entries.push({ id: match[1], required: match[2] === 'true', capabilitiesConst: match[3] })
  }
  if (entries.length === 0) addParseProblem(MOUNT_FILE, null, '未能解析 BUILTIN_PLUGINS / SELF_TEST_PLUGIN_ENTRY 条目')
  const seen = new Set()
  for (const entry of entries) {
    if (seen.has(entry.id)) addParseProblem(MOUNT_FILE, null, `插件 id 重复：${entry.id}`)
    seen.add(entry.id)
  }
  return entries
}

/** 读取插件目录源码并解析其 ownedCapabilities 常量数组。 */
function parseOwnedCapabilities(entry) {
  let matchedConst = false
  const names = []
  for (const file of readdirSafe(join(ROOT, PLUGINS_DIR, entry.id))) {
    if (!file.endsWith('.ts')) continue
    const abs = join(PLUGINS_DIR, entry.id, file)
    const source = readSource(abs)
    if (source === null || !source.includes(entry.capabilitiesConst)) continue
    if (!new RegExp(`export const ${entry.capabilitiesConst}\\b`).test(source)) continue
    matchedConst = true
    const extracted = extractArrayBody(source, entry.capabilitiesConst)
    if (extracted === null) {
      addParseProblem(abs, null, `未能定位 ${entry.capabilitiesConst} 数组体`)
      continue
    }
    for (const match of extracted.body.matchAll(/'([^']+)'/g)) names.push(match[1])
  }
  if (!matchedConst) addParseProblem(MOUNT_FILE, null, `插件 ${entry.id} 未找到导出常量 ${entry.capabilitiesConst}`)
  return names
}

function readdirSafe(dir) {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

const capabilitiesSource = readSource(CAPABILITIES_FILE)
const schemasSource = readSource(SCHEMAS_FILE)
const protocolSource = readSource(PROTOCOL_FILE)
const statusSource = readSource(STATUS_FILE)
const mountSource = readSource(MOUNT_FILE)

const blocks = capabilitiesSource === null ? [] : parseCapabilities(capabilitiesSource)
const schemaKeys = schemasSource === null ? [] : parseToolSchemas(schemasSource)
const protocolTools = protocolSource === null ? [] : parseProtocolTools(protocolSource)
const statusClaim = statusSource === null ? null : parseStatusClaim(statusSource)
const statusCatalogClaim = statusSource === null ? null : parseStatusCatalogClaim(statusSource)
const mountEntries = mountSource === null ? [] : parseMountEntries(mountSource)
const ownedByPlugin = mountEntries.map((entry) => ({ entry, capabilities: parseOwnedCapabilities(entry) }))

if (parseProblems.length > 0) {
  console.error(`check-capabilities: 解析异常（${parseProblems.length} 处，先修解析再谈一致性）`)
  for (const problem of parseProblems) console.error(`  - ${problem}`)
  process.exit(1)
}

const exposed = blocks.filter((block) => !block.humanOnly && !block.viewAction).map((block) => block.id)
const exposedSet = new Set(exposed)
const schemaSet = new Set(schemaKeys)
const protocolSet = new Set(protocolTools.map((tool) => tool.name))
const catalogIds = new Set(blocks.map((block) => block.id))
const catalogTierById = new Map(blocks.map((block) => [block.id, block.tier]))
const allOwned = new Set()
for (const { capabilities } of ownedByPlugin) {
  for (const id of capabilities) {
    if (allOwned.has(id)) mismatches.push(`能力被多个插件重复声明：\`${id}\``)
    allOwned.add(id)
  }
}

if (exposed.length === 0) {
  mismatches.push('暴露集合为空：没有任何非 humanOnly / 非 viewAction 能力')
}
for (const id of exposed) {
  if (!schemaSet.has(id)) mismatches.push(`能力暴露但缺 Schema：\`${id}\``)
}
for (const key of schemaKeys) {
  if (!exposedSet.has(key)) mismatches.push(`Schema 存在但工具不可见：\`${key}\``)
}
for (const tool of protocolTools) {
  if (!exposedSet.has(tool.name)) mismatches.push(`§3.1 文档有、代码无：\`${tool.name}\``)
  const codeTier = catalogTierById.get(tool.name)
  if (codeTier !== undefined && codeTier !== tool.tier) {
    mismatches.push(`§3.1 档位漂移：\`${tool.name}\` 文档 ${tool.tier} / 目录 ${codeTier}`)
  }
}
for (const id of exposed) {
  if (!protocolSet.has(id)) mismatches.push(`§3.1 代码有、文档无：\`${id}\``)
}
if (statusClaim !== null && statusClaim !== exposed.length) {
  mismatches.push(`${STATUS_FILE} 声称精确暴露 ${statusClaim} 工具，实际暴露 ${exposed.length}`)
}
if (statusCatalogClaim !== null && statusCatalogClaim !== blocks.length) {
  mismatches.push(`${STATUS_FILE} 声称注册表 ${statusCatalogClaim} 能力，实际 ${blocks.length}`)
}

// 插件装配与能力归属（host-composition.md §6 / §10.3）
const builtinEntries = mountEntries.filter((entry) => entry.id !== 'self-test')
const requiredEntries = builtinEntries.filter((entry) => entry.required)
const optionalEntries = builtinEntries.filter((entry) => !entry.required)
if (builtinEntries.length !== EXPECTED_BUILTIN_PLUGINS) {
  mismatches.push(`常驻插件数应为 ${EXPECTED_BUILTIN_PLUGINS}，实际 ${builtinEntries.length}（${MOUNT_FILE}）`)
}
if (requiredEntries.length !== EXPECTED_REQUIRED_PLUGINS) {
  mismatches.push(`required 插件数应为 ${EXPECTED_REQUIRED_PLUGINS}，实际 ${requiredEntries.length}`)
}
if (optionalEntries.length !== EXPECTED_OPTIONAL_PLUGINS) {
  mismatches.push(`optional 插件数应为 ${EXPECTED_OPTIONAL_PLUGINS}，实际 ${optionalEntries.length}`)
}
if (!mountEntries.some((entry) => entry.id === 'self-test')) {
  mismatches.push(`缺少按需自测插件 self-test（${MOUNT_FILE}）`)
}
for (const id of allOwned) {
  if (!catalogIds.has(id)) mismatches.push(`插件声明了目录中不存在的能力：\`${id}\``)
}
for (const id of catalogIds) {
  if (!allOwned.has(id)) mismatches.push(`目录能力没有任何插件声明归属：\`${id}\``)
}
if (allOwned.size !== blocks.length) {
  mismatches.push(`插件归属能力并集 ${allOwned.size} ≠ 目录 ${blocks.length}`)
}
if (blocks.length !== EXPECTED_CAPABILITIES) {
  mismatches.push(
    `能力目录应为 ${EXPECTED_CAPABILITIES} 条，实际 ${blocks.length}（删改能力须同步 host-composition §6.2 与状态面板）`,
  )
}

if (mismatches.length > 0) {
  console.error(`check-capabilities: 失败（${mismatches.length} 处不一致）`)
  for (const mismatch of mismatches) console.error(`  - ${mismatch}`)
  process.exit(1)
}

// §3.1 表 32 行、33 个工具名（bookmark_add / bookmark_remove 同行）；输出沿用「行」= 工具名条目数。
console.log(
  `check-capabilities: ok（目录 ${blocks.length} / 暴露 ${exposed.length} / §3.1 ${protocolTools.length} 行一致）`,
)
