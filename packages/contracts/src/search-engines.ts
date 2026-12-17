/**
 * 默认搜索引擎清单（单一真源）：设置页下拉、地址栏占位符、main 侧默认模板都从这里取。
 *
 * 纪律：模板必须包含 `%s`（查询占位符）且为 `https://`；用户自定义模板仍由
 * `settings.update` 校验（`plugins/preferences`），本文件只定义内置四档与展示名。
 */
export type SearchEngine = {
  /** 稳定 id（仅用于列表 key 与日志，不进用户可见文案以外的契约）。 */
  id: 'bing' | 'google' | 'baidu' | 'duckduckgo'
  /** 用户可见名称（设置页与地址栏占位符共用）。 */
  name: string
  /** 搜索 URL 模板，`%s` 为查询占位符。 */
  template: string
}

export const SEARCH_ENGINES: readonly SearchEngine[] = [
  { id: 'bing', name: 'Bing', template: 'https://www.bing.com/search?q=%s' },
  { id: 'google', name: 'Google', template: 'https://www.google.com/search?q=%s' },
  { id: 'baidu', name: '百度', template: 'https://www.baidu.com/s?wd=%s' },
  { id: 'duckduckgo', name: 'DuckDuckGo', template: 'https://duckduckgo.com/?q=%s' },
]

/** 未设置偏好时的默认搜索模板（与清单第一项一致）。 */
export const DEFAULT_SEARCH_ENGINE_TEMPLATE = SEARCH_ENGINES[0]!.template

/**
 * 模板 → 展示名：命中内置引擎返回其名称，自定义模板返回泛称「搜索引擎」。
 * 只用于占位符 / 设置回显，不做 URL 解析。
 */
export function searchEngineName(template: string): string {
  return SEARCH_ENGINES.find((engine) => engine.template === template)?.name ?? '搜索引擎'
}

/** 校验搜索模板是否为合法 https:// 且包含 `%s` 占位符。 */
function isValidSearchTemplate(template: string): boolean {
  if (!template.includes('%s') || !template.startsWith('https://')) return false
  try {
    const parsed = new URL(template.replace('%s', 'test'))
    return parsed.protocol === 'https:' && parsed.hostname.length > 0
  } catch {
    return false
  }
}

/** 把查询词拼进模板（`%s` 占位且必须为 `https://`；模板非法时按默认 Bing 处理，绝不吞掉查询）。 */
export function buildSearchUrl(template: string, query: string): string {
  const effective = isValidSearchTemplate(template) ? template : DEFAULT_SEARCH_ENGINE_TEMPLATE
  return effective.replace('%s', encodeURIComponent(query.trim()))
}
