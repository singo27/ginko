#!/usr/bin/env node
/**
 * 文档阅读成本报告（只读，不参与 `pnpm run check`）。
 *
 * 目的：把「按任务阅读量」变成可复核的数字，而不是感觉：
 *   1. 逐篇字节 / 预算 / 余量 / §0 速览大小；
 *   2. `docs/README.md` §3 任务路由表每行的「节级阅读量」与声明上限；
 *   3. `doc-budgets.json.sets` 集合预算（如 new-session）的实际求和；
 *   4. 活跃文档总量与超预算清单。
 *
 * 用法：node scripts/doc-metrics.mjs [--json]
 * 退出码：0 报告成功（超预算只报告，不失败；硬门禁在 check:docs）。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const AS_JSON = process.argv.includes('--json')

function toRel(full) {
  return relative(ROOT, full).split(sep).join('/')
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) walk(full, out)
    else if (name.endsWith('.md')) out.push(toRel(full))
  }
  return out
}

function globToRegExp(pattern) {
  const escaped = pattern
    .split('')
    .map((ch) => (ch === '*' ? '\u0000' : ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('')
  return new RegExp('^' + escaped.split('\u0000').join('[^/]*') + '$')
}

const budgets = JSON.parse(readFileSync(join(ROOT, 'scripts', 'doc-budgets.json'), 'utf8'))
const defaults = Object.entries(budgets.defaults ?? {}).map(([pattern, limit]) => ({
  pattern,
  limit,
  re: globToRegExp(pattern),
}))
const overrides = budgets.overrides ?? {}

function limitFor(doc) {
  if (overrides[doc] !== undefined) return { limit: overrides[doc], source: 'override' }
  const hit = defaults.find((entry) => entry.re.test(doc))
  return hit === undefined ? null : { limit: hit.limit, source: hit.pattern }
}

/**
 * 活跃文档 = 每次任务可能路由到的现行层：product / design / specs / state / governance / docs 地图 + 根入口。
 * `docs/decisions`、`docs/research`、`docs/archive` 属 L2 知识库/冻结区，按编号检索，不计入活跃总量。
 */
const ACTIVE_PREFIXES = [
  'docs/product/',
  'docs/design/',
  'docs/specs/',
  'docs/state/',
  'docs/governance.md',
  'docs/overview.md',
  'docs/README.md',
]
const active = walk(join(ROOT, 'docs')).filter((doc) => ACTIVE_PREFIXES.some((prefix) => doc.startsWith(prefix)))
const rootDocs = ['AGENTS.md', 'README.md'].filter((doc) => statSync(join(ROOT, doc), { throwIfNoEntry: false }))
const all = [...rootDocs, ...active].sort()

const sizeOf = (doc) => readFileSync(join(ROOT, doc)).length
const textOf = (doc) => readFileSync(join(ROOT, doc), 'utf8')

/** 找 §0 速览块（`## 0.` 到下一个 `## `）。 */
function summarySize(text) {
  const match = /^##\s+0\.\s.*$/m.exec(text)
  if (match === null) return null
  const rest = text.slice(match.index)
  const next = /^##\s+/m.exec(rest.slice(match[0].length))
  const block = next === null ? rest : rest.slice(0, match[0].length + next.index)
  return Buffer.byteLength(block)
}

/** 取文档内某个数字章节的行区间（含标题行与子节）。 */
function sectionRange(text, num) {
  const lines = text.split('\n')
  const escaped = num.replace(/\./g, '\\.')
  const startRe = new RegExp(`^(#{2,4})\\s+${escaped}(?:\\.|、|\\s)`)
  let start = -1
  let level = 0
  for (let index = 0; index < lines.length; index += 1) {
    const hit = startRe.exec(lines[index])
    if (hit !== null) {
      start = index
      level = hit[1].length
      break
    }
  }
  if (start === -1) return null
  let end = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    const hit = /^(#{2,4})\s+/.exec(lines[index])
    if (hit !== null && hit[1].length <= level) {
      end = index
      break
    }
  }
  return { start, end, bytes: Buffer.byteLength(lines.slice(start, end).join('\n') + '\n') }
}

/** 合并重叠行区间，避免同篇既列 §3 又列 §3.1 时重复计数。 */
function mergedBytes(text, sections) {
  const ranges = sections
    .map((num) => sectionRange(text, num))
    .filter(Boolean)
    .sort((a, b) => a.start - b.start)
  const merged = []
  for (const range of ranges) {
    const last = merged.at(-1)
    if (last !== undefined && range.start <= last.end) last.end = Math.max(last.end, range.end)
    else merged.push({ start: range.start, end: range.end })
  }
  return merged.reduce(
    (sum, range) => sum + Buffer.byteLength(text.split('\n').slice(range.start, range.end).join('\n') + '\n'),
    0,
  )
}

/** 展开章节标记列表（支持 `§2–§8` / `§2-§8` 区间与单个 `§3.1`）。 */
function parseSectionTokens(fragment) {
  const nums = []
  const rangeRe = /§\s*(\d+)\s*[–-]\s*§?\s*(\d+)/g
  const consumed = []
  for (const match of fragment.matchAll(rangeRe)) {
    const start = Number(match[1])
    const end = Number(match[2])
    if (Number.isInteger(start) && Number.isInteger(end) && end >= start && end - start <= 30) {
      for (let current = start; current <= end; current += 1) nums.push(String(current))
      consumed.push([match.index ?? 0, (match.index ?? 0) + match[0].length])
    }
  }
  for (const match of fragment.matchAll(/§\s*(\d+(?:\.\d+)*)/g)) {
    const pos = match.index ?? 0
    if (consumed.some(([from, to]) => pos >= from && pos < to)) continue
    nums.push(match[1])
  }
  return [...new Set(nums)]
}

/** 解析路由单元格里的相对路径（支持 `*.md` 与 `docs/design/02-control/mcp-protocol.md` 前缀简写）。 */
function resolveRouteDoc(target) {
  const prefixes = target.startsWith('docs/')
    ? [join(ROOT, target)]
    : [
        join(ROOT, 'docs', target),
        join(ROOT, 'docs', 'design', target),
        join(ROOT, 'docs', 'state', target),
        join(ROOT, 'docs', 'specs', target),
        join(ROOT, 'docs', 'product', target),
      ]
  for (const candidate of prefixes) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  // 支持 `docs/design/02-control/mcp-protocol.md` 或 `docs/design/03-packages/companion-rpa.md` 简写匹配同前缀 .md 文件。
  if (!target.endsWith('.md')) {
    const normalized = target.startsWith('docs/') ? target.slice('docs/'.length) : target
    const dirRel = normalized.includes('/') ? normalized.slice(0, normalized.lastIndexOf('/')) : ''
    const base = normalized.includes('/') ? normalized.slice(normalized.lastIndexOf('/') + 1) : normalized
    const dirAbs = join(ROOT, 'docs', dirRel)
    if (existsSync(dirAbs) && statSync(dirAbs).isDirectory()) {
      const hit = readdirSync(dirAbs).find((name) => name.startsWith(`${base}-`) && name.endsWith('.md'))
      if (hit !== undefined) return join(dirAbs, hit)
    }
  }
  return undefined
}

/** 解析 docs/README.md §3 任务路由表。 */
function parseRoutes() {
  const mapPath = join(ROOT, 'docs', 'README.md')
  const text = readFileSync(mapPath, 'utf8')
  const lines = text.split('\n')
  const start = lines.findIndex((line) => /^##\s+3\./.test(line))
  const end = start === -1 ? -1 : lines.findIndex((line, index) => index > start && /^##\s+4\./.test(line))
  const rows = []
  if (start === -1) return rows
  for (const line of lines.slice(start, end === -1 ? lines.length : end)) {
    if (!line.startsWith('|') || /^\|\s*[-: ]+\|/.test(line)) continue
    const cells = line
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.trim())
    if (cells.length < 2 || cells[0].includes('任务') || cells[1]?.includes('必读')) continue
    const refs = []
    for (const part of cells[1].split(/[；;]/)) {
      const segment = part.trim()
      if (segment === '') continue
      const docMatch = /`([^`]+)`(.*)/.exec(segment)
      if (docMatch !== null) {
        const target = docMatch[1].trim()
        const nums = parseSectionTokens(docMatch[2])
        if (nums.length === 0) continue
        refs.push({ target, abs: resolveRouteDoc(target), nums })
        continue
      }
      if (segment.startsWith('本页')) {
        const nums = parseSectionTokens(segment)
        if (nums.length > 0) refs.push({ target: 'docs/README.md', abs: mapPath, nums })
      }
    }
    const capMatch = /≤?\s*([\d.]+)\s*(KB|B)/i.exec(cells[2] ?? '')
    const cap =
      capMatch === null ? null : Math.round(Number(capMatch[1]) * (capMatch[2].toUpperCase() === 'KB' ? 1024 : 1))
    let bytes = 0
    const missing = []
    for (const ref of refs) {
      if (ref.abs === undefined) {
        missing.push(ref.target)
        continue
      }
      try {
        const sectionText = readFileSync(ref.abs, 'utf8')
        const sectionBytes = mergedBytes(sectionText, ref.nums)
        if (sectionBytes === 0) missing.push(`${ref.target}(§${ref.nums.join(',')})`)
        bytes += sectionBytes
      } catch {
        missing.push(ref.target)
      }
    }
    rows.push({
      task: cells[0].replace(/\*\*/g, ''),
      bytes,
      cap,
      missing,
      refs: refs.map((ref) => `${ref.target} §${ref.nums.join('、§')}`),
    })
  }
  return rows
}

const rows = all.map((doc) => {
  const size = sizeOf(doc)
  const limit = limitFor(doc)
  const summary = summarySize(textOf(doc))
  return {
    doc,
    size,
    limit: limit?.limit ?? null,
    headroom: limit === null ? null : limit.limit - size,
    summary,
  }
})

const activeBytes = rows.reduce((sum, row) => sum + row.size, 0)
const over = rows.filter((row) => row.limit !== null && row.size > row.limit)
const summaryRows = rows.filter((row) => row.summary !== null)

const sets = Object.entries(budgets.sets ?? {}).map(([name, spec]) => {
  const files = spec.files ?? []
  const sum = files.reduce((total, doc) => total + (existsSync(join(ROOT, doc)) ? sizeOf(doc) : 0), 0)
  return { name, files, sum, limit: spec.limit ?? null, over: spec.limit !== undefined && sum > spec.limit }
})

const routes = parseRoutes()

if (AS_JSON) {
  console.log(JSON.stringify({ activeBytes, rows, sets, routes }, null, 2))
} else {
  console.log(`活跃文档：${rows.length} 篇 / ${activeBytes}B（${(activeBytes / 1024).toFixed(1)}KB）`)
  console.log(
    `§0 速览：${summaryRows.length}/${rows.length} 篇有；最大 ${Math.max(0, ...summaryRows.map((row) => row.summary))}B`,
  )
  console.log('')
  console.log('| 文档 | 字节 | 预算 | 余量 | §0 |')
  console.log('| --- | ---: | ---: | ---: | ---: |')
  for (const row of [...rows].sort((a, b) => b.size - a.size)) {
    console.log(`| ${row.doc} | ${row.size} | ${row.limit ?? '—'} | ${row.headroom ?? '—'} | ${row.summary ?? '—'} |`)
  }
  console.log('')
  for (const set of sets) {
    const flag = set.over ? ' ❌超限' : ''
    console.log(`集合 ${set.name}：${set.sum}B / ${set.limit ?? '—'}B${flag}  [${set.files.join(', ')}]`)
  }
  console.log('')
  console.log('| 任务 | 节级阅读量 | 声明上限 | 结果 |')
  console.log('| --- | ---: | ---: | --- |')
  for (const route of routes) {
    const flag = route.cap === null ? '无上限' : route.bytes <= route.cap ? 'ok' : '❌超限'
    const missing = route.missing.length > 0 ? `（缺节：${route.missing.join('; ')}）` : ''
    console.log(`| ${route.task} | ${route.bytes} | ${route.cap ?? '—'} | ${flag}${missing} |`)
  }
  if (over.length > 0) {
    console.log('')
    console.log(`超预算 ${over.length} 篇：${over.map((row) => row.doc).join(', ')}`)
  }
}

process.exit(0)
