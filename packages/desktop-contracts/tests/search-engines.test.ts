/** 默认搜索引擎单一真源：模板合法性、展示名与查询拼接。 */
import { describe, expect, it } from 'vitest'
import { buildSearchUrl, DEFAULT_SEARCH_ENGINE_TEMPLATE, SEARCH_ENGINES, searchEngineName } from '../src/search-engines'

describe('默认搜索引擎清单', () => {
  it('每档模板都是 https 且包含 %s，id / 名称唯一', () => {
    const ids = new Set<string>()
    const names = new Set<string>()
    for (const engine of SEARCH_ENGINES) {
      expect(engine.template.startsWith('https://'), engine.id).toBe(true)
      expect(engine.template.includes('%s'), engine.id).toBe(true)
      expect(ids.has(engine.id), `重复 id：${engine.id}`).toBe(false)
      expect(names.has(engine.name), `重复名称：${engine.name}`).toBe(false)
      ids.add(engine.id)
      names.add(engine.name)
    }
    expect(SEARCH_ENGINES.length).toBe(4)
  })

  it('默认模板与清单第一项一致（设置页 / main 回退不会漂移）', () => {
    expect(DEFAULT_SEARCH_ENGINE_TEMPLATE).toBe(SEARCH_ENGINES[0]?.template)
  })

  it('展示名命中内置模板，自定义模板返回泛称', () => {
    expect(searchEngineName(SEARCH_ENGINES[2]!.template)).toBe('百度')
    expect(searchEngineName('https://example.com/search?q=%s')).toBe('搜索引擎')
  })

  it('查询按 encodeURIComponent 拼接；非法模板回落默认 Bing', () => {
    expect(buildSearchUrl(SEARCH_ENGINES[1]!.template, '  四杏 浏览器 ')).toBe(
      'https://www.google.com/search?q=%E5%9B%9B%E6%9D%8F%20%E6%B5%8F%E8%A7%88%E5%99%A8',
    )
    expect(buildSearchUrl('https://example.com/no-placeholder', 'x')).toBe('https://www.bing.com/search?q=x')
  })
})
