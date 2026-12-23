#!/usr/bin/env node
/**
 * 文档门禁（零依赖）：
 *   1. 索引覆盖：docs/ 下每篇 .md 在**所属索引**出现恰好一次——
 *      主地图 docs/README.md；docs/decisions/** → decisions/README.md；docs/archive/** → archive/README.md；
 *      索引文件自身在主地图登记；索引不得指向不存在的文件。
 *   2. 每篇文档里的相对 Markdown 链接都能解析到存在的文件。
 *   3. `§N` / `§N.M` 章节引用指向目标文件真实存在的数字标题（docs/research/ 与 docs/archive/ 冻结区豁免）。
 *   4. docs/README.md 中的「N 篇」计数与目录实际文件数一致。
 *   5. 决策文件与 decisions/README.md 索引一一对应；禁止新增旧扁平路径与「0001–0027」连续编号声明。
 *   6. 文档体积预算（docs/archive/** 冻结区豁免）：超限即失败。
 *   7. 受管文档（docs/product/、docs/design/、docs/specs/）文首 8 行含「定位」「不管」，且第 7 行附近有合法 `状态：` 枚举。
 *   8. 生命周期：docs/specs/ 内出现 `状态：已完成` 即失败（必须移入 docs/archive/specs/）。
 *   9. 交付材料纪律：正式文档（除 research/、archive/）禁止引用 `temp/` 与主机绝对路径（/Users/、/home/）。
 *  10. 文档即代码：`apps` / `packages` 源码注释里引用的 `docs/**.md` 必须存在。
 *  11. 双向可解析（文档 → 代码）：活跃文档与模块 `README.md` 引用的仓库源码路径必须真实存在。
 *
 * 用法：node scripts/check-docs.mjs
 * 退出码：0 通过；1 有问题。
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join, dirname, resolve, relative, sep, basename } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DOCS = join(ROOT, 'docs')
const ARCHIVE_INDEX = join(DOCS, 'archive', 'README.md')

/** 旧扁平路径 → 现行路径（只用于给出明确报错，不视为通过）。 */
const LEGACY_PATHS = new Map([
  ['docs/design/control-plane.md', 'docs/design/02-control/control-plane.md'],
  ['docs/design/mcp-control-plane.md', 'docs/design/02-control/mcp-protocol.md'],
  ['docs/design/session-model.md', 'docs/design/01-browser/session-model.md'],
  ['docs/design/tab-model.md', 'docs/design/01-browser/tab-model.md'],
  ['docs/design/browser-shell.md', 'docs/design/01-browser/browser-shell.md'],
  ['docs/design/script-runtime.md', 'docs/design/03-packages/script-runtime.md'],
  ['docs/design/security.md', 'docs/design/02-control/security.md'],
  ['docs/design/lineage.md', 'docs/decisions/README.md'],
  ['docs/product/vision.md', 'docs/product/product-design.md'],
  ['docs/product/scenarios.md', 'docs/product/product-design.md'],
  ['docs/state/open-questions.md', 'docs/state/status.md'],
  ['docs/design/01-browser/shell-renderers.md', 'docs/design/01-browser/window-and-surface.md'],
  ['docs/design/01-browser/ui-atlas.md', 'docs/design/01-browser/browser-shell.md'],
  ['docs/design/02-control/control-plane-storage.md', 'docs/design/02-control/control-plane.md'],
  ['docs/design/02-control/write-gate-and-audit.md', 'docs/design/02-control/control-plane.md'],
  ['docs/design/03-packages/script-runtime.md', 'docs/design/03-packages/packages.md'],
])

/** 受管文档目录（正文需文首元信息 + 状态枚举）。 */
const MANAGED_DIRS = ['docs/product/', 'docs/design/', 'docs/specs/']
/** 状态枚举（`docs/design/` 可用「M1 现行 + M2 草案」等组合，故只校验首个词）。 */
const STATUS_WORDS = new Set(['草案', '现行', '已完成', '待开工', '进行中', '已归档', '冻结'])

function budgetBytes(relPath) {
  const cached = texts.get(relPath)
  if (cached !== undefined) return Buffer.byteLength(cached, 'utf8')
  return readFileSync(join(ROOT, relPath)).length
}

/** 递归收集 docs 下的 .md，返回仓库相对路径（统一 / 分隔）。 */
function collectDocs(dir = DOCS, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) collectDocs(full, out)
    else if (entry.isFile() && entry.name.endsWith('.md')) out.push(toRel(full))
  }
  return out
}

function toRel(full) {
  return relative(ROOT, full).split(sep).join('/')
}

function read(relPath) {
  return readFileSync(join(ROOT, relPath), 'utf8')
}

/** 文档所属索引文件（仓库相对路径）。 */
function indexFor(doc) {
  if (doc === 'docs/README.md' || doc === 'docs/decisions/README.md' || doc === 'docs/archive/README.md') {
    return 'docs/README.md'
  }
  if (doc.startsWith('docs/decisions/')) return 'docs/decisions/README.md'
  if (doc.startsWith('docs/archive/')) return 'docs/archive/README.md'
  return 'docs/README.md'
}

/** 主地图：表格首列反引号里的 `docs/...md` 路径。 */
function mainMapEntries(text) {
  const out = []
  const re = /^\|\s*`(docs\/[^`\s]+\.md)`/gm
  let m
  while ((m = re.exec(text)) !== null) {
    if (m[1].includes('<') || m[1].includes('*')) continue
    out.push(m[1])
  }
  return out
}

/** 决策索引：表格首格 `](NN-slug.md)` 或 `](NNNN-slug.md)` 逐条登记；元文件在索引任意位置出现 ≥1 次即可。 */
function decisionsIndexEntries(text) {
  const out = []
  for (const line of text.split('\n')) {
    const cell = line.startsWith('|') ? (line.split('|')[1] ?? '') : ''
    for (const m of cell.matchAll(/\]\((\d{2,4}-[A-Za-z0-9_.-]+\.md)\)/g)) out.push(`docs/decisions/${m[1]}`)
  }
  const meta = new Set()
  for (const m of text.matchAll(/\]\((lineage|errata)\.md\)/g)) meta.add(m[1])
  for (const name of meta) out.push(`docs/decisions/${name}.md`)
  return out
}

/** 归档索引：反引号或 Markdown 链接里的 `docs/archive/...md` 绝对仓库路径。 */
function archiveIndexEntries(text) {
  const set = new Set()
  for (const m of text.matchAll(/`(docs\/archive\/[^`\s]+\.md)`/g)) set.add(m[1])
  for (const m of text.matchAll(/\]\((?:\.\/)?([A-Za-z0-9_./-]+\.md)\)/g)) {
    const target = resolve(dirname(join(ROOT, 'docs/archive/README.md')), m[1])
    if (target.startsWith(join(ROOT, 'docs/archive'))) set.add(toRel(target))
  }
  return [...set]
}

const errors = []

/** 取一篇文档里的相对链接目标（跳过 http、mailto、站内锚点、绝对路径）。 */
function linksOf(text) {
  const out = []
  const re = /\]\(([^)\s]+)\)/g
  let m
  while ((m = re.exec(text)) !== null) {
    let target = m[1].trim()
    if (!target) continue
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue
    if (target.startsWith('#')) continue
    if (target.startsWith('/')) continue
    target = target.split('#')[0]
    if (!target) continue
    out.push(target)
  }
  return out
}

/** 数字章节标题集合（## / ### / ####）。 */
function headingsOf(text) {
  const set = new Set()
  const re = /^#{2,4}\s+(\d+(?:\.\d+)*)[.、]?\s/gm
  let m
  while ((m = re.exec(text)) !== null) set.add(m[1])
  return set
}

const docs = collectDocs().sort()
const byBase = new Map()
for (const d of docs) {
  const b = basename(d)
  if (!byBase.has(b)) byBase.set(b, [])
  byBase.get(b).push(d)
}
const texts = new Map()
for (const doc of docs) texts.set(doc, read(doc))

// ---- 1. 索引覆盖：每篇恰好一次 + 索引目标存在 ----
const indexCounts = new Map([
  ['docs/README.md', new Map()],
  ['docs/decisions/README.md', new Map()],
  ['docs/archive/README.md', new Map()],
])
function addCount(index, path) {
  const counts = indexCounts.get(index)
  counts.set(path, (counts.get(path) ?? 0) + 1)
}
for (const path of mainMapEntries(texts.get('docs/README.md'))) addCount('docs/README.md', path)
for (const path of decisionsIndexEntries(texts.get('docs/decisions/README.md')))
  addCount('docs/decisions/README.md', path)
if (existsSync(ARCHIVE_INDEX)) {
  for (const path of archiveIndexEntries(texts.get('docs/archive/README.md'))) {
    addCount('docs/archive/README.md', path)
  }
}
for (const doc of docs) {
  // 总地图文件自身不需要被自己登记；其余索引文件（decisions/archive README）仍须在主地图出现一次。
  if (doc === 'docs/README.md') continue
  const index = indexFor(doc)
  const n = indexCounts.get(index)?.get(doc) ?? 0
  if (n === 0) errors.push(`未登记进 ${index}：${doc}`)
  if (n > 1) errors.push(`在 ${index} 里出现 ${n} 次：${doc}`)
}
for (const [index, counts] of indexCounts) {
  for (const path of counts.keys()) {
    if (!existsSync(join(ROOT, path))) errors.push(`${index} 登记了不存在的文件：${path}`)
  }
}

// ---- 2. 相对链接存在 ----
function collectModuleReadmes() {
  const out = []
  for (const parent of ['apps', 'packages']) {
    const base = join(ROOT, parent)
    if (!existsSync(base)) continue
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const rel = `${parent}/${entry.name}/README.md`
      if (existsSync(join(ROOT, rel))) out.push(rel)
    }
  }
  if (existsSync(join(ROOT, 'examples/README.md'))) out.push('examples/README.md')
  return out.sort()
}
const moduleReadmes = collectModuleReadmes()
const rootReadmes = ['AGENTS.md', 'README.md', 'README.zh-CN.md'].filter((name) => existsSync(join(ROOT, name)))
for (const doc of [...docs, ...rootReadmes, ...moduleReadmes]) {
  const text = texts.get(doc) ?? read(doc)
  for (const target of linksOf(text)) {
    const full = resolve(dirname(join(ROOT, doc)), target)
    if (!existsSync(full)) errors.push(`链接失效：${doc} → ${target}`)
  }
}

// ---- 2.5 文档内反引号文档引用存在性（research / archive 冻结区豁免）----
/** 反引号里的 token 是否像「文档文件引用」（排除目录、占位符、URL 与通配符）。 */
const NON_REPO_DOC_BASENAMES = new Set(['skill.md', 'DETAIL.md']) // 平台包/生成物约定文件，不是本仓文档
/**
 * 本机生成物（gitignored，见 `docs/governance.md` §9）：文档会写它们的输出路径，
 * 但干净检出时不存在，不得当作仓库文档校验。
 */
const GENERATED_DOC_PREFIXES = ['apps/desktop/test-results/']

function looksLikeDocRef(token) {
  if (token === '' || token === '.md' || token.endsWith('/') || /[\s*<>{}#]/.test(token)) return false
  if (/^https?:/.test(token)) return false
  if (token.startsWith('v1/')) return false // v1 为同工作区只读快照，跨仓路径不属本仓
  if (GENERATED_DOC_PREFIXES.some((prefix) => token.startsWith(prefix))) return false
  if (NON_REPO_DOC_BASENAMES.has(basename(token))) return false
  return token.endsWith('.md') || /(^|\/)(archive\/)?specs\/\d{4}$/.test(token)
}

const LIVE_SPECS_DIR = resolve(DOCS, 'specs')
const ARCHIVE_SPECS_DIR = resolve(DOCS, 'archive', 'specs')
const LIVE_SPECS_NAMES = existsSync(LIVE_SPECS_DIR) ? readdirSync(LIVE_SPECS_DIR) : []
const ARCHIVE_SPECS_NAMES = existsSync(ARCHIVE_SPECS_DIR) ? readdirSync(ARCHIVE_SPECS_DIR) : []

function existsFileOrSpecGlob(base) {
  if (existsSync(base)) return true
  if (/\/\d{4}$/.test(base)) {
    const dir = dirname(base)
    const prefix = basename(base)
    if (dir === LIVE_SPECS_DIR) return LIVE_SPECS_NAMES.some((name) => name.startsWith(prefix))
    if (dir === ARCHIVE_SPECS_DIR) return ARCHIVE_SPECS_NAMES.some((name) => name.startsWith(prefix))
    if (existsSync(dir)) return readdirSync(dir).some((name) => name.startsWith(prefix))
  }
  return false
}

function resolveDocRef(fromDoc, token) {
  const fromDir = dirname(join(ROOT, fromDoc))
  const candidates = []
  if (token.startsWith('docs/')) candidates.push(resolve(ROOT, token))
  if (token.startsWith('../') || token.startsWith('./')) candidates.push(resolve(fromDir, token))
  candidates.push(resolve(fromDir, token))
  if (/^(01-browser|02-control|03-packages)\//.test(token)) candidates.push(resolve(DOCS, 'design', token))
  candidates.push(resolve(DOCS, token))
  candidates.push(resolve(ROOT, token))
  if (/(^|\/)(archive\/)?specs\/\d{4}$/.test(token)) {
    const slot = basename(token)
    candidates.push(resolve(DOCS, 'specs', slot))
    candidates.push(resolve(DOCS, 'archive', 'specs', slot))
  }
  if (!token.includes('/')) {
    for (const hit of byBase.get(token) ?? []) candidates.push(join(ROOT, hit))
  }
  return candidates.some(existsFileOrSpecGlob)
}

for (const doc of docs) {
  if (doc.startsWith('docs/research/') || doc.startsWith('docs/archive/') || doc.startsWith('docs/decisions/')) {
    continue
  }
  for (const match of texts.get(doc).matchAll(/`([^`\n]+)`/g)) {
    const token = match[1].trim()
    if (!looksLikeDocRef(token)) continue
    if (!resolveDocRef(doc, token)) {
      errors.push(`文档引用不存在：${doc} → \`${token}\``)
      continue
    }
    // 已归档规格必须写 archive 路径（治理 §6：归档后全仓更新引用）
    if (/(^|\/)(?:archive\/)?specs\/\d{4}$/.test(token) && !token.includes('archive/')) {
      const slot = basename(token)
      const liveHit = existsFileOrSpecGlob(resolve(DOCS, 'specs', slot))
      if (!liveHit) errors.push(`引用已归档规格应写 archive 路径：${doc} → \`${token}\``)
    }
  }
}

// ---- 3. § 引用解析（research / archive 冻结区豁免） ----
const headingCache = new Map()
function headingsFor(absPath) {
  let cached = headingCache.get(absPath)
  if (cached === undefined) {
    const raw = texts.get(toRel(absPath)) ?? readFileSync(absPath, 'utf8')
    cached = headingsOf(raw)
    headingCache.set(absPath, cached)
  }
  return cached
}
function resolveRef(fromAbs, refPath) {
  const candidates = []
  const push = (p) => {
    if (p && existsSync(p)) candidates.push(p)
  }
  if (refPath.startsWith('docs/')) {
    push(resolve(ROOT, refPath))
  } else if (refPath.startsWith('../') || refPath.startsWith('./')) {
    push(resolve(dirname(fromAbs), refPath))
  } else if (/^(01-browser|02-control|03-packages)\//.test(refPath)) {
    push(resolve(DOCS, 'design', refPath))
  } else if (refPath.includes('/')) {
    push(resolve(dirname(fromAbs), refPath))
    push(resolve(DOCS, refPath))
    push(resolve(ROOT, refPath))
  } else {
    push(resolve(dirname(fromAbs), refPath))
    const hits = byBase.get(refPath) ?? []
    if (hits.length === 1) push(join(ROOT, hits[0]))
    else for (const h of hits) push(join(ROOT, h))
  }
  return [...new Set(candidates)]
}
const refRe = /`([^`\n]+?\.md)`[^\n]{0,8}?§\s*(\d+(?:\.\d+)*)(?:\s*[、,，]\s*§\s*(\d+(?:\.\d+)*))?/g
const seenRefs = new Set()
for (const doc of docs) {
  if (doc.startsWith('docs/research/') || doc.startsWith('docs/archive/')) continue
  const fromAbs = join(ROOT, doc)
  for (const m of texts.get(doc).matchAll(refRe)) {
    const refPath = m[1].trim()
    const nums = [m[2], m[3]].filter(Boolean)
    for (const num of nums) {
      const key = `${doc}|${refPath}|${num}`
      if (seenRefs.has(key)) continue
      seenRefs.add(key)
      const hits = resolveRef(fromAbs, refPath)
      if (hits.length === 0) {
        const legacy = LEGACY_PATHS.get(refPath)
        errors.push(
          legacy
            ? `旧扁平路径：${doc} → ${refPath}（应改为 ${legacy}）`
            : `§ 引用目标文件不存在：${doc} → ${refPath} §${num}`,
        )
        continue
      }
      const ok = hits.some((h) => {
        const set = headingsFor(h)
        return set.has(num) || [...set].some((x) => x.startsWith(num + '.'))
      })
      if (!ok) {
        errors.push(`§ 章节不存在：${doc} → ${refPath} §${num}（目标：${hits.map((h) => toRel(h)).join(', ')}）`)
      }
    }
  }
}

// ---- 3.5 `specs/000N` 简写 + §N 的章节校验（research / archive / decisions 豁免）----
function specShorthandHits(token) {
  const slot = basename(token)
  const hits = []
  for (const name of LIVE_SPECS_NAMES) {
    if (name.startsWith(slot) && name.endsWith('.md')) hits.push(join(LIVE_SPECS_DIR, name))
  }
  for (const name of ARCHIVE_SPECS_NAMES) {
    if (name.startsWith(slot) && name.endsWith('.md')) hits.push(join(ARCHIVE_SPECS_DIR, name))
  }
  return hits
}
const shorthandRefRe = /`((?:docs\/)?(?:archive\/)?specs\/\d{4})`[^\n]{0,8}?§\s*(\d+(?:\.\d+)*)/g
for (const doc of docs) {
  if (doc.startsWith('docs/research/') || doc.startsWith('docs/archive/') || doc.startsWith('docs/decisions/')) continue
  for (const m of texts.get(doc).matchAll(shorthandRefRe)) {
    const hits = specShorthandHits(m[1])
    if (hits.length === 0) continue // 存在性由 §2.5 负责报错
    const ok = hits.some((h) => {
      const set = headingsFor(h)
      return set.has(m[2]) || [...set].some((x) => x.startsWith(m[2] + '.'))
    })
    if (!ok) errors.push(`§ 章节不存在：${doc} → \`${m[1]}\` §${m[2]}（目标：${hits.map((h) => toRel(h)).join(', ')}）`)
  }
}

// ---- 3.7 §0 速览（页内分层）----
const SUMMARY_DIRS = ['docs/product/', 'docs/design/']
const SUMMARY_MIN_BYTES = 400
const SUMMARY_MAX_BYTES = 1600
for (const doc of docs) {
  if (!SUMMARY_DIRS.some((prefix) => doc.startsWith(prefix))) continue
  if (doc.endsWith('/README.md')) continue
  const text = texts.get(doc)
  const hit = /^##\s+0\.\s/m.exec(text)
  if (hit === null) {
    errors.push(`缺少 §0 速览：${doc}（product/design 受管文档需在状态行后写 ## 0.）`)
    continue
  }
  const firstSection = /^##\s+1\.\s/m.exec(text)
  if (firstSection !== null && hit.index > firstSection.index) {
    errors.push(`§0 速览必须在 §1 之前：${doc}`)
  }
  const rest = text.slice(hit.index)
  const next = /^##\s+/m.exec(rest.slice(hit[0].length))
  const block = next === null ? rest : rest.slice(0, hit[0].length + next.index)
  const size = Buffer.byteLength(block)
  if (size < SUMMARY_MIN_BYTES) errors.push(`§0 速览过短：${doc} ${size}B < ${SUMMARY_MIN_BYTES}B`)
  if (size > SUMMARY_MAX_BYTES) errors.push(`§0 速览超长：${doc} ${size}B > ${SUMMARY_MAX_BYTES}B`)
  if (!block.includes('§')) errors.push(`§0 速览缺少 § 路由：${doc}`)
}

// ---- 3.8 任务路由表（docs/README.md §3）----
const routeText = texts.get('docs/README.md')
const routeLines = routeText.split('\n')
const routeStart = routeLines.findIndex((line) => /^##\s+3\./.test(line))
const routeEnd = routeStart === -1 ? -1 : routeLines.findIndex((line, i) => i > routeStart && /^##\s+4\./.test(line))
if (routeStart === -1) {
  errors.push('docs/README.md 缺少 §3「任务路由」')
} else {
  let routeRows = 0
  for (const line of routeLines.slice(routeStart, routeEnd === -1 ? routeLines.length : routeEnd)) {
    if (!line.startsWith('|') || /^\|\s*[-: ]+\|/.test(line)) continue
    const cells = line
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.trim())
    if (cells[0].includes('任务') || cells[1]?.includes('必读')) continue
    if (/^`?docs\//.test(cells[0])) errors.push(`任务路由首列不得是文档路径（会被地图重复登记）：${line}`)
    const refs = [...(cells[1] ?? '').matchAll(/`([^`]+\.md)`([^`]*)/g)]
    if (refs.length === 0) {
      errors.push(`任务路由缺少 \`file.md\` §N：${line}`)
      continue
    }
    let valid = false
    for (const ref of refs) {
      const nums = [...ref[2].matchAll(/§\s*(\d+(?:\.\d+)*)/g)].map((m) => m[1])
      if (nums.length === 0) continue
      const hits = resolveRef(join(ROOT, 'docs/README.md'), ref[1].trim())
      if (hits.length === 0) {
        errors.push(`任务路由指向不存在的文件：${ref[1].trim()}`)
        continue
      }
      for (const num of nums) {
        const ok = hits.some((abs) => {
          const set = headingsFor(abs)
          return set.has(num) || [...set].some((x) => x.startsWith(num + '.'))
        })
        if (!ok) errors.push(`任务路由 § 不存在：${ref[1].trim()} §${num}`)
        else valid = true
      }
    }
    if (valid) routeRows += 1
  }
  if (routeRows < 10) errors.push(`docs/README.md §3 任务路由不足 10 行（实际 ${routeRows}）`)
}

// ---- 3.9 集合预算（入口层总量）----
const budgetSpec = JSON.parse(readFileSync(join(ROOT, 'scripts', 'doc-budgets.json'), 'utf8'))
for (const [name, set] of Object.entries(budgetSpec.sets ?? {})) {
  const files = set.files ?? []
  if (files.length === 0 || set.limit === undefined) {
    errors.push(`集合预算 ${name} 缺 files 或 limit`)
    continue
  }
  let sum = 0
  for (const doc of files) {
    if (!existsSync(join(ROOT, doc))) {
      errors.push(`集合预算 ${name} 指向不存在的文件：${doc}`)
      continue
    }
    sum += budgetBytes(doc)
  }
  if (sum > set.limit) errors.push(`集合预算 ${name} 超限：${sum}B > ${set.limit}B（${files.join(' + ')}）`)
}

// ---- 4. 「N 篇」计数声明与目录实际数一致 ----
const mapText = texts.get('docs/README.md')
for (const [dir, count] of [
  ['docs/product', docs.filter((d) => d.startsWith('docs/product/')).length],
  ['docs/design', docs.filter((d) => d.startsWith('docs/design/')).length],
  ['docs/specs', docs.filter((d) => d.startsWith('docs/specs/')).length],
]) {
  const label = basename(dir) + '/'
  for (const line of mapText.split('\n')) {
    if (!line.includes(label)) continue
    const m = line.match(/共\s*(\d+)\s*篇|（\s*(\d+)\s*篇/)
    if (!m) continue
    const declared = Number(m[1] ?? m[2])
    if (declared !== count) errors.push(`篇数声明不符：docs/README.md 说 ${label} 共 ${declared} 篇，实际 ${count} 篇`)
  }
}

// ---- 5. 决策文件与索引一一对应 + 禁止连续编号声明 ----
const decDir = join(DOCS, 'decisions')
const decFiles = readdirSync(decDir)
  .filter((n) => /^\d{2,4}-.*\.md$/.test(n))
  .sort()
const decFileSet = new Set(decFiles)
const decIndexEntries = new Set(
  decisionsIndexEntries(texts.get('docs/decisions/README.md')).map((p) => p.split('/').pop()),
)
for (const f of decFiles) if (!decIndexEntries.has(f)) errors.push(`决策未登记索引：docs/decisions/${f}`)
for (const f of decIndexEntries) {
  if (decFileSet.has(f)) continue
  if (!existsSync(join(decDir, f))) errors.push(`决策索引指向不存在的文件：docs/decisions/${f}`)
}

for (const doc of docs) {
  if (doc.startsWith('docs/research/') || doc.startsWith('docs/archive/')) continue
  // 治理宪章与总地图按职责需要描述 temp/ 与主机路径规则本身，不作为「引用临时材料」处理
  if (doc === 'docs/governance.md' || doc === 'docs/README.md') continue
  const text = texts.get(doc)
  const claimsCompleteness = /(全部就位|现行（\s*`?0001`?\s*[–-]\s*`?0027`?|共\s*27\s*条)/.test(text)
  if (claimsCompleteness && /0001\s*[–-]\s*0027/.test(text)) {
    errors.push(`禁止连续编号声明：${doc} 以「0001–0027」声称完整/连续（编号不连续，见 docs/decisions/README.md）`)
  }
}

// ---- 6. 文档体积预算（docs/archive/** 冻结区不设预算） ----
const budgetPath = join(ROOT, 'scripts', 'doc-budgets.json')
function globToRegExp(pattern) {
  const escaped = pattern
    .split('')
    .map((ch) => (ch === '*' ? '\u0000' : ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('')
  return new RegExp('^' + escaped.split('\u0000').join('[^/]*') + '$')
}
if (!existsSync(budgetPath)) {
  errors.push('缺少 scripts/doc-budgets.json（文档体积预算，见 docs/governance.md §4.1）')
} else {
  const spec = JSON.parse(readFileSync(budgetPath, 'utf8'))
  const overrides = spec.overrides ?? {}
  const defaults = spec.defaults ?? {}
  const compiledDefaults = Object.entries(defaults).map(([pattern, limit]) => ({
    pattern,
    limit,
    re: globToRegExp(pattern),
  }))
  const budgeted = [...docs, 'AGENTS.md'].filter((d) => !d.startsWith('docs/archive/') && d !== 'docs/code-map.md')
  for (const doc of budgeted) {
    if (overrides[doc] !== undefined) continue
    const size = budgetBytes(doc)
    const hit = compiledDefaults.find((entry) => entry.re.test(doc))
    if (hit === undefined) {
      errors.push(`缺少文档预算档位：${doc}（在 scripts/doc-budgets.json 的 defaults/overrides 补一条）`)
      continue
    }
    if (size > hit.limit) {
      errors.push(`超出文档预算：${doc} ${size}B > ${hit.limit}B（模式 ${hit.pattern}）`)
    }
  }
  for (const [doc, limit] of Object.entries(overrides)) {
    if (!existsSync(join(ROOT, doc))) {
      errors.push(`预算 overrides 指向不存在的文件：${doc}`)
      continue
    }
    const size = budgetBytes(doc)
    if (size > limit) errors.push(`超出文档预算：${doc} ${size}B > ${limit}B（override）`)
  }
}

// ---- 7/8. 受管文档文首元信息 + 状态枚举 + 生命周期 ----
for (const doc of docs) {
  const isManaged = MANAGED_DIRS.some((prefix) => doc.startsWith(prefix)) && !doc.endsWith('/README.md')
  if (!isManaged) continue
  const head = texts.get(doc).split('\n').slice(0, 10).join('\n')
  if (!head.includes('定位')) errors.push(`缺少文首「定位」元信息：${doc}`)
  if (!head.includes('不管')) errors.push(`缺少文首「不管」元信息：${doc}`)
  const statusLine = texts
    .get(doc)
    .split('\n')
    .find((l) => /^状态[：:]\s*/.test(l))
  const word = statusLine?.match(/^状态[：:]\s*([^\s（(。]+)/)?.[1]
  if (!statusLine) {
    errors.push(`缺少文首「状态：」行：${doc}`)
  } else if (!STATUS_WORDS.has(word)) {
    errors.push(`状态词不合法：${doc}「${word}」（允许：${[...STATUS_WORDS].join(' / ')}）`)
  } else if (doc.startsWith('docs/specs/') && word === '已完成') {
    errors.push(`已完成规格应移入 docs/archive/specs/ 并登记归档索引：${doc}`)
  }
}

// ---- 9. 临时材料与主机绝对路径禁令（research / archive 冻结区豁免） ----
for (const doc of docs) {
  if (doc.startsWith('docs/research/') || doc.startsWith('docs/archive/')) continue
  // 治理宪章与总地图按职责需要描述 temp/ 与主机路径规则本身，不作为「引用临时材料」处理。
  if (doc === 'docs/governance.md' || doc === 'docs/README.md') continue
  const text = texts.get(doc)
  if (/(^|[^A-Za-z0-9_])temp\//m.test(text)) {
    errors.push(`正式文档引用 temp/（gitignored 临时上下文）：${doc}（改指仓库内夹具或 docs/archive/）`)
  }
  const abs = text.match(/\/Users\/[A-Za-z]|\/home\/[A-Za-z]/)
  if (abs !== null) errors.push(`正式文档出现主机绝对路径（${abs[0]}…）：${doc}（改为仓库相对路径或「v1 快照」描述）`)
}

// ---- 10. 文档即代码：源码注释里引用的 docs/**.md 必须存在 ----
function walkCode(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue
      walkCode(full, out)
    } else if (entry.isFile() && /\.(ts|vue|mjs|cjs|mts)$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}
function listDirOrEmpty(dir) {
  return existsSync(dir) ? readdirSync(dir) : []
}

/** 扫描面：`apps/<app>/{src,tests,scripts}`、`packages/<pkg>/{src,tests}`、根 `scripts/` 与根配置文件。 */
const codeRoots = []
for (const app of listDirOrEmpty(join(ROOT, 'apps'))) {
  for (const sub of ['src', 'tests', 'scripts']) {
    const dir = join(ROOT, 'apps', app, sub)
    if (existsSync(dir)) codeRoots.push(dir)
  }
}
for (const pkg of listDirOrEmpty(join(ROOT, 'packages'))) {
  for (const sub of ['src', 'tests']) {
    const dir = join(ROOT, 'packages', pkg, sub)
    if (existsSync(dir)) codeRoots.push(dir)
  }
}
codeRoots.push(join(ROOT, 'scripts'))
const rootConfigFiles = ['.dependency-cruiser.cjs'].map((name) => join(ROOT, name)).filter((file) => existsSync(file))

/** 代码注释里的引用：完整 `docs/**.md` 路径，或 `specs/000N` 简写（含 archive）。 */
function codeDocRefExists(token) {
  if (token.startsWith('docs/') && existsFileOrSpecGlob(resolve(ROOT, token))) return true
  const slot = basename(token)
  return (
    existsFileOrSpecGlob(resolve(DOCS, 'specs', slot)) || existsFileOrSpecGlob(resolve(DOCS, 'archive', 'specs', slot))
  )
}

const codeDocRefRe = /docs\/[A-Za-z0-9_./-]+\.md|(?:docs\/)?(?:archive\/)?specs\/\d{4}/g
for (const file of [...codeRoots.flatMap((root) => walkCode(root)), ...rootConfigFiles]) {
  if (toRel(file) === 'scripts/check-docs.mjs') continue // 本脚本内含旧扁平路径映射表，属规则数据
  const text = readFileSync(file, 'utf8')
  if (!text.includes('docs/') && !text.includes('specs/')) continue
  const seen = new Set()
  for (const match of text.matchAll(codeDocRefRe)) {
    const token = match[0]
    if (token === 'docs/DETAIL.md') continue // dev harness 生成物内部路径，不是本仓文档
    if (/[<>{}*]|\.\.\./.test(token) || seen.has(token)) continue
    seen.add(token)
    if (!codeDocRefExists(token)) {
      const hint = token.startsWith('docs/') ? token : `docs/archive/specs/${basename(token)}`
      errors.push(`代码注释引用的文档不存在：${toRel(file)} → ${token}（归档路径示例：${hint}）`)
      continue
    }
    // 活目录已归档的规格必须写 archive 路径
    if (/(^|\/)(?:archive\/)?specs\/\d{4}$/.test(token) && !token.includes('archive/')) {
      const slot = basename(token)
      if (!existsFileOrSpecGlob(resolve(DOCS, 'specs', slot))) {
        errors.push(`代码注释应改归档路径：${toRel(file)} → ${token}（docs/archive/specs/${slot}…）`)
      }
    }
    // 同一行内 `docs/...md` §N：章节必须存在
    const tail = text.slice(match.index + token.length, match.index + token.length + 12)
    const sectionMatch = /^`?\s*§\s*(\d+(?:\.\d+)*)/.exec(tail)
    if (sectionMatch !== null && token.endsWith('.md')) {
      const abs = resolve(ROOT, token)
      if (existsSync(abs)) {
        const set = headingsFor(abs)
        const ok = set.has(sectionMatch[1]) || [...set].some((x) => x.startsWith(sectionMatch[1] + '.'))
        if (!ok) errors.push(`代码注释 § 章节不存在：${toRel(file)} → ${token} §${sectionMatch[1]}`)
      }
    }
  }
}

// ---- 11. 双向可解析：活跃文档与模块卡片引用的仓库代码路径必须存在 ----
function stripFencedBlocks(md) {
  return md.replace(/^```[\s\S]*?^```/gm, '')
}
const CODE_PATH_PREFIX_RE = /^(?:apps|packages|scripts|examples)\//
const IGNORED_CODE_PATH_RE = /(?:^|\/)(?:dist|out|node_modules|test-results|release|coverage)(?:\/|$)/
const NON_PATH_TOKENS = new Set(['packages/changed', 'packages/bindings-changed'])
const codePathDocs = [
  ...docs.filter(
    (d) => !d.startsWith('docs/archive/') && !d.startsWith('docs/research/') && !d.startsWith('docs/decisions/'),
  ),
  'AGENTS.md',
  ...moduleReadmes,
]
for (const doc of codePathDocs) {
  const body = stripFencedBlocks(texts.get(doc) ?? read(doc))
  const docDir = dirname(join(ROOT, doc))
  const seen = new Set()
  for (const match of body.matchAll(/`([^`\n]+)`/g)) {
    const token = match[1].trim()
    if (!CODE_PATH_PREFIX_RE.test(token)) continue
    if (/[\s*<>{}?|]/.test(token) || token.includes('...')) continue
    if (IGNORED_CODE_PATH_RE.test(token) || token.startsWith('apps/desktop/packages/')) continue
    const cleaned = token
      .split('#')[0]
      .replace(/:\d+(?:-\d+)?$/, '')
      .replace(/\/+$/, '')
    if (cleaned === '' || NON_PATH_TOKENS.has(cleaned) || seen.has(cleaned)) continue
    seen.add(cleaned)
    if (!existsSync(join(ROOT, cleaned)) && !existsSync(resolve(docDir, cleaned))) {
      errors.push(`文档引用的代码路径不存在：${doc} → \`${token}\``)
    }
  }
}

if (errors.length > 0) {
  console.error(`check-docs: ${errors.length} 个问题`)
  for (const e of errors) console.error(`  - ${e}`)
  process.exit(1)
}
console.log(
  `check-docs: ok（${docs.length} 篇文档，主地图 ${indexCounts.get('docs/README.md').size} 条，决策 ${decFiles.length} 条，归档 ${indexCounts.get('docs/archive/README.md').size} 条，§ 引用全部可解析）`,
)
