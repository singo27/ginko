/**
 * 能力对等静态断言（invariants I13、0027/0028）：
 *  1. 壳层业务调用 100% 命中能力注册表（壳层不存在绕过注册表的私有业务 IPC）；
 *  2. 全部非 human-only 能力 100% 出现在 MCP 工具面（buildToolList 生成）；
 *  3. human-only 能力 / 纯视图动作 100% 不出现在 MCP 工具面。
 *
 * 这是 CI 级门禁（随 vitest 执行），不依赖人工 grep。
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CapabilityRegistry, M1_CAPABILITY_SPECS, buildToolList } from '@ginko/control-plane'

/** 静态目录即可做对等断言，无需绑定 handler。 */
const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)
const capabilities = registry.list()
const registryIds = new Set<string>(capabilities.map((capability) => capability.id))

const SHELL_DIR = fileURLToPath(new URL('../../src/shell', import.meta.url))

/** 递归枚举壳层全部 `.vue` / `.ts`（拆分后任何一层新增文件都自动在扫描面内）。 */
function collectShellFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...collectShellFiles(path))
    else if (entry.isFile() && /\.(vue|ts)$/.test(entry.name)) out.push(path)
  }
  return out
}

function readShellSources(): { files: string[]; sources: string[] } {
  const files = collectShellFiles(SHELL_DIR)
  return { files, sources: files.map((file) => readFileSync(file, 'utf8')) }
}

/** 从壳层源码里提取所有能力调用 id（`invoke('x')` / `store.invoke('x')` / 泛型形式）。 */
function extractInvokedCapabilities(source: string): string[] {
  const found = new Set<string>()
  const pattern = /\binvoke(?:<[^>]*>)?\(\s*'([a-zA-Z][\w.]*)'/g
  for (const match of source.matchAll(pattern)) {
    const id = match[1]
    if (id !== undefined) found.add(id)
  }
  return [...found]
}

describe('能力对等静态断言', () => {
  it('壳层所有业务调用都在能力注册表中（I13 单向包含）', () => {
    const { files, sources } = readShellSources()
    // 扫描面下限：壳层已按组件 + composables 拆分，文件数明显多于拆分前的 2 个；
    // 递归过滤误伤 / 目录改名会让扫描面缩水，必须在这里硬失败（防「空扫假绿」）。
    expect(files.length).toBeGreaterThanOrEqual(20)
    const invoked = new Set<string>()
    for (const source of sources) {
      for (const id of extractInvokedCapabilities(source)) invoked.add(id)
    }
    // 壳层确实在调用能力（防空扫描假绿）
    expect(invoked.size).toBeGreaterThan(20)
    const missing = [...invoked].filter((id) => !registryIds.has(id))
    expect(missing, `壳层调用了未注册能力：${missing.join(', ')}`).toEqual([])
  })

  it('全部非 human-only 能力出现在全量 MCP 目录；外部默认收敛为 21 条；human-only 与纯视图动作不出现', () => {
    const allTools = buildToolList(capabilities, { includeHidden: true })
    const allToolNames = new Set(allTools.map((tool) => tool.name))
    for (const capability of capabilities) {
      if (capability.humanOnly || capability.viewAction) {
        expect(allToolNames.has(capability.id), `不应暴露：${capability.id}`).toBe(false)
      } else {
        expect(allToolNames.has(capability.id), `应暴露但缺失：${capability.id}`).toBe(true)
      }
    }
    const externalTools = buildToolList(capabilities, { includeCompanionOnly: false })
    expect(externalTools).toHaveLength(21)
    expect(externalTools.some((tool) => tool.name === 'bookmark_manage')).toBe(true)
    // 每个工具必须有非空 description 与对象 schema
    for (const tool of allTools) {
      expect(tool.description.length).toBeGreaterThan(0)
      expect(tool.inputSchema.type).toBe('object')
      expect(tool.inputSchema.additionalProperties).toBe(false)
    }
  })
})
