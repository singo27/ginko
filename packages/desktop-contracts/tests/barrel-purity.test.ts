/**
 * `@ginko/desktop-contracts` 纯度与 barrel 完整性守卫（`docs/governance.md`、`docs/decisions/0033`）。
 *
 * 两条断言：
 *  1. **纯度**：`src/` 源码零 `node:` / `electron` / `vue` / `pinia` 导入。与 depcruise 的
 *     `contracts-is-pure` 同口径，但这里是**包内自证**——把 contracts 单独拷进别的工程时也能拦；
 *  2. **barrel 完整**：`src/index.ts` 覆盖 `src/` 下每个模块，且不指向已删除的模块。
 *     新增模块忘了导出会当场失败，而不是等到别处 import 不到才发现。
 *
 * 运行：`pnpm --filter @ginko/desktop-contracts test`
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const SRC_DIR = fileURLToPath(new URL('../src', import.meta.url))
const BARREL = join(SRC_DIR, 'index.ts')

/** 递归收集 `src/` 下的 .ts 文件（相对 SRC_DIR、统一 / 分隔）。 */
function collectSources(dir = SRC_DIR, prefix = ''): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) out.push(...collectSources(join(dir, entry.name), rel))
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(rel)
  }
  return out
}

/** 去掉块注释与行注释，避免把注释里的模块名当成导入。 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
}

/** 每条 import / export-from / import() / require() 的模块说明符。 */
function specifiersOf(source: string): string[] {
  const stripped = stripComments(source)
  const patterns = [
    /(?:^|[^\w$.])(?:import|export)\s+(?:[^'"()]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]
  const found = new Set<string>()
  for (const pattern of patterns) {
    pattern.lastIndex = 0
    for (const match of stripped.matchAll(pattern)) {
      const specifier = match[1]
      if (specifier !== undefined) found.add(specifier)
    }
  }
  return [...found]
}

/** 禁止在 contracts 源码里出现的模块（含子路径）。 */
const FORBIDDEN = [/^node:/, /^electron($|\/)/, /^vue($|\/)/, /^pinia($|\/)/]

describe('@ginko/desktop-contracts 纯度', () => {
  const sources = collectSources()

  it('src 至少有 5 个模块（防空扫假绿）', () => {
    expect(sources.length).toBeGreaterThanOrEqual(5)
  })

  it('src 源码不得导入 node 内建 / electron / vue / pinia', () => {
    const violations: string[] = []
    for (const rel of sources) {
      const text = readFileSync(join(SRC_DIR, rel), 'utf8')
      for (const specifier of specifiersOf(text)) {
        if (FORBIDDEN.some((pattern) => pattern.test(specifier))) {
          violations.push(`${rel} → ${specifier}`)
        }
      }
    }
    expect(violations, `contracts 必须保持纯协议包：${violations.join('；')}`).toEqual([])
  })

  it('src 源码不得使用 require() / process.binding 之类旁路加载', () => {
    const violations: string[] = []
    for (const rel of sources) {
      const text = stripComments(readFileSync(join(SRC_DIR, rel), 'utf8'))
      if (/\brequire\s*\(/.test(text)) violations.push(`${rel} ← require(...)`)
      if (/process\.binding\s*\(/.test(text)) violations.push(`${rel} ← process.binding(...)`)
    }
    expect(violations).toEqual([])
  })
})

describe('@ginko/desktop-contracts barrel 完整性', () => {
  const barrel = readFileSync(BARREL, 'utf8')
  const exported = new Set([...barrel.matchAll(/export\s+\*\s+from\s+'\.\/([^']+)'/g)].map((match) => `${match[1]}.ts`))
  const modules = collectSources().filter((rel) => rel !== 'index.ts')

  it('index.ts 覆盖 src 下每个模块（新增模块必须导出）', () => {
    const missing = modules.filter((rel) => !exported.has(rel))
    expect(missing, `以下模块未从 index.ts 导出：${missing.join(', ')}`).toEqual([])
  })

  it('index.ts 不指向已不存在的模块', () => {
    const stale = [...exported].filter((rel) => !modules.includes(rel))
    expect(stale, `index.ts 导出了不存在的模块：${stale.join(', ')}`).toEqual([])
  })
})
