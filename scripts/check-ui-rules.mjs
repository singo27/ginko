#!/usr/bin/env node
/**
 * UI 样式纪律门禁（`docs/governance.md`、`docs/decisions/01-foundation-and-architecture.md` §6）：
 * 与 `scripts/check-docs.mjs` 同级，`pnpm run check` 串行执行。
 *
 *   node scripts/check-ui-rules.mjs            # 有违规退出 1；扫描面缩水退出 2
 *   node scripts/check-ui-rules.mjs --json     # 机器可读
 *   node scripts/check-ui-rules.mjs --root DIR # 仅测试门禁本身：把 DIR 当壳层根扫（默认 apps/desktop/src/shell）
 *
 * 六条规则：
 *   1. `.vue` 不写 `<style>` 块、不写静态 `style="…"`；
 *   2. 颜色字面量只许在 `apps/desktop/src/shell/styles.css` 与 `apps/desktop/src/shell/styles/*.css`（Tailwind 调色板类 / 白黑字面量同样算颜色）；
 *   3. `:style` 只给运行时度量的动态几何——白名单精确到**表达式**：只放行
 *      `scripts/ui-rules.config.json` 里逐条登记过的 `:style` 表达式；同文件新增表达式仍报；
 *   4. 类名合并只走 `cn()`：禁止手拼模板字符串、字符串相加、`:class="[…]"` 数组、`{{ }}` 插值；
 *   5. 全量禁止任意字号 `text-[<数字>px]`，改用 `@theme` 语义字号（`text-2xs`–`text-xl`）；
 *   6. 禁止 `.vue` 使用 `<Teleport>` 本地遮罩（一律走 Layer 4 `overlay`）与私挂 `window.addEventListener('keydown')`（统一经 `useShellKeyboard`）。
 *
 * 白名单两处，条目都必须是 `{ file, reason, allowed }`：
 *   - `dynamicStyleAllowlist`：`allowed` 是 `:style` 属性的表达式原文（不是文件级豁免）；
 *   - `colorAllowlist`：`allowed` 是被允许的具体颜色字面量（不是文件级豁免）。
 * 名单里的文件新增 `:style` / 色值仍会报；`allowed` 里的条目在文件中消失也会报（白名单失效要清理）。
 * 新增违规要改代码，不要顺手把表达式塞进白名单。
 *
 * 另断言扫描面下限（`.vue` / `.ts` / `.css` 最少各多少个）：目录改名、拷贝漏文件、
 * 过滤条件误伤都会让门禁「扫描 0 个文件然后通过」，必须在这里硬失败。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const rootFlagIndex = args.indexOf('--root')
const shellDir =
  rootFlagIndex >= 0 && args[rootFlagIndex + 1]
    ? resolve(process.cwd(), args[rootFlagIndex + 1])
    : join(repoRoot, 'apps', 'desktop', 'src', 'shell')
const stylesFile = join(shellDir, 'styles.css')
const stylesDir = join(shellDir, 'styles')
const configPath = join(repoRoot, 'scripts', 'ui-rules.config.json')

function isShellStylesheetSource(path) {
  return path === stylesFile || dirname(path) === stylesDir
}

function configError(message) {
  process.stderr.write(`ui-rules.config.json: ${message}\n`)
  process.exit(2)
}

const config = JSON.parse(readFileSync(configPath, 'utf8'))

/**
 * 白名单条目格式：`{ file, reason, allowed[] }`。
 * `allowed` 是**表达式/字面量级**放行（动态几何是 `:style` 表达式原文，颜色是具体色值），
 * 不是「这个文件随便写」；条目缺理由 = 配置非法，直接失败。
 */
function allowlistOf(rawEntries, label) {
  if (!Array.isArray(rawEntries)) configError(`${label} 必须是数组`)
  const out = new Map()
  for (const entry of rawEntries) {
    if (typeof entry !== 'object' || entry === null || !String(entry.file || '').trim()) {
      configError(`${label} 条目必须带 file: ${JSON.stringify(entry)}`)
    }
    if (!String(entry.reason || '').trim()) {
      configError(`${label} 条目必须写 reason（白名单是允许的技术债，不是合规）: ${JSON.stringify(entry)}`)
    }
    if (
      !Array.isArray(entry.allowed) ||
      entry.allowed.length === 0 ||
      entry.allowed.some((item) => typeof item !== 'string' || item.trim() === '')
    ) {
      configError(
        `${label} 条目必须带非空 allowed[]（放行到表达式/字面量级，不许文件级豁免）: ${JSON.stringify(entry)}`,
      )
    }
    const file = relative(shellDir, join(shellDir, entry.file)).split('\\').join('/')
    if (out.has(file)) configError(`${label} 文件重复登记: ${file}`)
    out.set(file, { reason: String(entry.reason).trim(), allowed: new Set(entry.allowed) })
  }
  return out
}

const dynamicStyleAllowlist = allowlistOf(config.dynamicStyleAllowlist ?? [], 'dynamicStyleAllowlist')
const colorAllowlist = allowlistOf(config.colorAllowlist ?? [], 'colorAllowlist')

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walk(path, out)
    else if (entry.isFile()) out.push(path)
  }
  return out
}

const files = walk(shellDir)
const rel = (path) => relative(shellDir, path).split('\\').join('/')
const isTest = (path) => path.includes('__tests__') || path.includes('.test.')
const vueFiles = files.filter((path) => path.endsWith('.vue'))
const tsFiles = files.filter((path) => path.endsWith('.ts') && !isTest(path))
const cssFiles = files.filter((path) => path.endsWith('.css'))

/**
 * 扫描面下限（`.vue` / `.ts` / `.css` 各至少多少个）。
 * 实测数只许涨、不许无声缩——目录被改名 / 拷贝漏文件 / 过滤误伤会让门禁扫更少文件还「通过」。
 * 真要缩减扫描面：显式改这里的数字，并在改它的提交里说明为什么（降规模本身要被审查）。
 */
const MIN_SCANNED_FILES = { vue: 30, ts: 17, css: 1 }
const scanned = { vue: vueFiles.length, ts: tsFiles.length, css: cssFiles.length }
const shortfalls = Object.entries(MIN_SCANNED_FILES).filter(([kind, min]) => scanned[kind] < min)
if (shortfalls.length > 0) {
  const detail = shortfalls.map(([kind, min]) => `${kind}: 扫到 ${scanned[kind]}，下限 ${min}`).join('；')
  process.stderr.write(`UI 样式纪律检查失败：扫描面缩水（${detail}）\n`)
  process.stderr.write('--- 目录/过滤条件变化会让门禁静默少扫文件；确认后显式调整 MIN_SCANNED_FILES 并说明理由。\n')
  process.exit(2)
}

const violations = []
const report = (path, rule, detail) => violations.push({ file: rel(path), rule, detail })

const HEX = /#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?\b|#[0-9a-fA-F]{3}\b/g
const COLOR_FN = /\b(?:rgb|rgba|hsl|hsla)\(\s*[\d.]/g
const PALETTE =
  /\b(?:text|bg|border|ring|fill|stroke)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}\b/g
const ABSOLUTE = /\b(?:text|bg|border|ring|fill|stroke)-(?:white|black)\b/g

/** 收集颜色字面量（保留出现行号，违规能定位到行/表达式）。 */
function colorOffenders(source) {
  const out = []
  for (const pattern of [HEX, COLOR_FN, PALETTE, ABSOLUTE]) {
    for (const match of source.matchAll(pattern)) {
      out.push({ token: match[0].trim(), line: lineOf(source, match.index ?? 0) })
    }
  }
  return out
}

function lineOf(source, index) {
  let line = 1
  for (let i = 0; i < index; i += 1) if (source.charCodeAt(i) === 10) line += 1
  return line
}

const STYLE_ATTR = /:style\s*=\s*(?:"([^"]*)"|'([^']*)')/g

/** `:style` 出现位置与表达式原文（表达式级白名单的匹配单位）。 */
function styleExpressions(source) {
  const out = []
  for (const match of source.matchAll(STYLE_ATTR)) {
    out.push({ expr: match[1] ?? match[2] ?? '', line: lineOf(source, match.index ?? 0) })
  }
  return out
}

/** 颜色按表达式级白名单过滤：文件在名单里也只放行 `allowed` 里登记过的具体字面量。 */
function checkColors(path, source) {
  const entry = colorAllowlist.get(rel(path))
  const offenders = colorOffenders(source)
  if (!entry) {
    for (const { token, line } of offenders) {
      report(path, 'color-literal', `L${line} 颜色只许在 styles.css：${token}`)
    }
    return
  }
  const seen = new Set()
  for (const { token, line } of offenders) {
    seen.add(token)
    if (!entry.allowed.has(token)) {
      report(path, 'color-literal', `L${line} 白名单文件也只放行登记过的色值；新增颜色仍报：${token}`)
    }
  }
  for (const token of entry.allowed) {
    if (!seen.has(token)) {
      report(path, 'stale-color-allowlist', `白名单登记的颜色已不在文件里（清理 ui-rules.config.json）：${token}`)
    }
  }
}

for (const path of vueFiles) {
  const source = readFileSync(path, 'utf8')
  if (/<style[\s>]/.test(source)) report(path, 'vue-style-block', '组件里不允许 <style> 块，样式走 styles.css')
  if (/\sstyle=["']/.test(source)) report(path, 'static-style', '静态 style 属性应改成组件类')
  if (/<\s*Teleport\b/.test(source)) {
    report(path, 'vue-teleport', '禁止使用 <Teleport> 在 chrome 内自绘本地遮罩，浮层统一走 Layer 4 overlay')
  }
  if (/window\.addEventListener\(\s*['"]keydown['"]/.test(source)) {
    report(
      path,
      'window-keydown-listener',
      '禁止组件私挂 window keydown 监听，统一走 useShellKeyboard 或局部容器 @keydown',
    )
  }
  for (const match of source.matchAll(/\btext-\[(\d+(?:\.\d+)?)px\]/g)) {
    report(
      path,
      'font-size-literal',
      `L${lineOf(source, match.index ?? 0)} 字号只许 @theme 语义字号（text-2xs..text-xl）：${match[0]}`,
    )
  }
  const expressions = styleExpressions(source)
  const styleEntry = dynamicStyleAllowlist.get(rel(path))
  if (expressions.length > 0 && !styleEntry) {
    for (const { expr, line } of expressions) {
      report(
        path,
        'inline-style',
        `L${line} :style 只给动态几何；新增要在 scripts/ui-rules.config.json 登记表达式与理由：${expr}`,
      )
    }
  } else if (styleEntry) {
    const seen = new Set()
    for (const { expr, line } of expressions) {
      seen.add(expr)
      if (!styleEntry.allowed.has(expr)) {
        report(path, 'inline-style', `L${line} 白名单文件也只放行登记过的表达式；新增表达式仍报：${expr}`)
      }
    }
    for (const expr of styleEntry.allowed) {
      if (!seen.has(expr)) {
        report(path, 'stale-style-allowlist', `白名单登记的表达式已不在文件里（清理 ui-rules.config.json）：${expr}`)
      }
    }
  }
  if (/:class="`[^"]*\$\{[^"]*\}[^"]*`"/.test(source) || /:class="[^"]*'\s*\+/.test(source)) {
    report(path, 'class-string', '类名合并只走 cn()，禁止手拼模板字符串或字符串相加')
  }
  if (/:class="\[/.test(source)) report(path, 'class-array', '类名合并只走 cn()，禁止 :class="[…]" 数组')
  if (/\bclass="[^"]*\{\{/.test(source))
    report(path, 'class-interpolation', '类名不要用 {{ }} 插值，改走 :class + cn()')
  checkColors(path, source)
}

for (const path of tsFiles) {
  checkColors(path, readFileSync(path, 'utf8'))
}

/** 极简 CSS 声明扫描：注释先剥掉，再按 `prop: value;` 取声明；选择器不参与判断。 */
function cssDeclarations(source) {
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, '')
  const out = []
  for (const block of stripped.split('}')) {
    const colon = block.lastIndexOf('{')
    if (colon < 0) continue
    const body = block.slice(colon + 1)
    const selector = block.slice(0, colon).split('{').pop()?.trim() ?? ''
    for (const declaration of body.split(';')) {
      const index = declaration.indexOf(':')
      if (index < 0) continue
      out.push({
        selector,
        prop: declaration.slice(0, index).trim(),
        value: declaration.slice(index + 1).trim(),
      })
    }
  }
  return out
}

for (const path of cssFiles) {
  if (isShellStylesheetSource(path)) continue // styles.css 与 styles/*.css 是壳层颜色真源
  const source = readFileSync(path, 'utf8')
  const entry = colorAllowlist.get(rel(path))
  const seen = new Set()
  for (const decl of cssDeclarations(source)) {
    const tokens = [...(decl.value.match(HEX) ?? []), ...(decl.value.match(COLOR_FN) ?? []).map((item) => item.trim())]
    if (tokens.length === 0) continue
    const allowed = entry ? entry.allowed : new Set()
    const unexpected = [...new Set(tokens)].filter((token) => !allowed.has(token))
    for (const token of unexpected) {
      report(path, 'css-color-literal', `{${decl.selector}} ${decl.prop}: ${decl.value}（色值 ${token} 未登记）`)
    }
    for (const token of tokens) seen.add(token)
  }
  for (const token of entry?.allowed ?? []) {
    if (!seen.has(token)) {
      report(path, 'stale-color-allowlist', `白名单登记的颜色已不在文件里（清理 ui-rules.config.json）：${token}`)
    }
  }
}

if (rootFlagIndex < 0) {
  const pagesDir = join(repoRoot, 'apps', 'desktop', 'src', 'pages')
  const pagesTheme = join(pagesDir, 'shared', 'theme.css')
  for (const path of walk(pagesDir).filter((file) => file.endsWith('.css'))) {
    if (path === pagesTheme) continue
    const source = readFileSync(path, 'utf8')
    if (!source.includes('#') && !source.includes('rgb') && !source.includes('hsl')) continue
    const relPage = relative(pagesDir, path).split('\\').join('/')
    for (const decl of cssDeclarations(source)) {
      const tokens = [
        ...(decl.value.match(HEX) ?? []),
        ...(decl.value.match(COLOR_FN) ?? []).map((item) => item.trim()),
      ]
      for (const token of [...new Set(tokens)]) {
        violations.push({
          file: `pages/${relPage}`,
          rule: 'css-color-literal',
          detail: `{${decl.selector}} ${decl.prop}: ${decl.value}（色值 ${token} 应引用 shared/theme.css 变量）`,
        })
      }
    }
  }
}

/** 名单里指向的文件已不存在（改名/删除后白名单失效）——同属必须清理的漂移。 */
for (const [allowKind, allowlist] of [
  ['stale-style-allowlist', dynamicStyleAllowlist],
  ['stale-color-allowlist', colorAllowlist],
]) {
  for (const file of allowlist.keys()) {
    if (!existsSync(join(shellDir, file))) {
      violations.push({ file, rule: allowKind, detail: '白名单指向的文件已不存在，请清理 ui-rules.config.json' })
    }
  }
}

if (process.argv.includes('--json')) {
  process.stdout.write(`${JSON.stringify({ scanned, minScanned: MIN_SCANNED_FILES, violations }, null, 2)}\n`)
} else if (violations.length === 0) {
  process.stdout.write(`UI 样式纪律检查通过：${scanned.vue} 个 .vue、${scanned.ts} 个 .ts、${scanned.css} 个 .css\n`)
} else {
  for (const item of violations) process.stdout.write(`${item.file} [${item.rule}] ${item.detail}\n`)
  process.stdout.write(`\n共 ${violations.length} 处违规（规则见 docs/governance.md）\n`)
}
process.exit(violations.length === 0 ? 0 : 1)
