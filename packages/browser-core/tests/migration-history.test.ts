/**
 * Chrome 历史迁移映射层契约测试（M1a 步骤 6b）。
 *
 * 覆盖：Chrome/WebKit 时间（1601 起微秒）→ Unix 毫秒（number / bigint 两条路径、
 * 已知换算例 13253932800000000 → 1609459200000、非法值归 0）；历史行映射的排序 /
 * limit（默认 5000、最大 20000、最小 1）、相邻同 URL 去重、非 http 过滤、空 url 统计、
 * 空标题兜底；summarizeHistoryImport 汇总。
 */
import { describe, expect, it } from 'vitest'
import {
  CHROME_EPOCH_OFFSET_MS,
  CHROME_HISTORY_IMPORT_DEFAULT_LIMIT,
  CHROME_HISTORY_IMPORT_MAX_LIMIT,
  chromeTimeToUnixMs,
  clampHistoryImportLimit,
  mapChromeHistoryRows,
  summarizeHistoryImport,
} from '../src/migration/history'
import type { ChromeHistoryRow } from '../src/migration/history'

const CHROME_EPOCH_OFFSET_BIGINT = 11_644_473_600_000n

/** Unix 毫秒 → Chrome 微秒（bigint 无损）。 */
function toChromeTime(unixMs: number): bigint {
  return (BigInt(unixMs) + CHROME_EPOCH_OFFSET_BIGINT) * 1000n
}

function row(url: string, title: string, unixMs: number): ChromeHistoryRow {
  return { url, title, last_visit_time: toChromeTime(unixMs) }
}

describe('chromeTimeToUnixMs：Chrome/WebKit 时间换算', () => {
  it('已知例：13253932800000000 → 1609459200000（2021-01-01T00:00:00Z）', () => {
    expect(chromeTimeToUnixMs(13_253_932_800_000_000)).toBe(1_609_459_200_000)
    expect(chromeTimeToUnixMs(13_253_932_800_000_000n)).toBe(1_609_459_200_000)
    expect(CHROME_EPOCH_OFFSET_MS).toBe(11_644_473_600_000)
    expect(new Date(1_609_459_200_000).toISOString()).toBe('2021-01-01T00:00:00.000Z')
  })

  it('任务书样例 13253760000000000 实为 2020-12-30（按 1601 偏移换算，保留回归锚点）', () => {
    // 11644473600000ms 偏移下：13253760000000000µs / 1000 - 偏移 = 1609286400000ms。
    expect(chromeTimeToUnixMs(13_253_760_000_000_000)).toBe(1_609_286_400_000)
    expect(new Date(1_609_286_400_000).toISOString()).toBe('2020-12-30T00:00:00.000Z')
  })

  it('微秒余数向下截断到毫秒', () => {
    const base = 13_253_932_800_000_000n
    expect(chromeTimeToUnixMs(base + 999n)).toBe(1_609_459_200_000)
    expect(chromeTimeToUnixMs(base + 1_000n)).toBe(1_609_459_200_001)
  })

  it('number 与 bigint 两条路径在同一时刻结果一致', () => {
    const samples = [1_500_000_000_000, 1_609_459_200_000, 1_700_000_000_000]
    for (const unixMs of samples) {
      const chrome = toChromeTime(unixMs)
      expect(chromeTimeToUnixMs(chrome)).toBe(unixMs)
      expect(chromeTimeToUnixMs(Number(chrome))).toBe(unixMs)
    }
  })

  it('非法 / 非正 / 早于原点的值返回 0', () => {
    expect(chromeTimeToUnixMs(0)).toBe(0)
    expect(chromeTimeToUnixMs(-1)).toBe(0)
    expect(chromeTimeToUnixMs(Number.NaN)).toBe(0)
    expect(chromeTimeToUnixMs(Number.POSITIVE_INFINITY)).toBe(0)
    expect(chromeTimeToUnixMs(0n)).toBe(0)
    expect(chromeTimeToUnixMs(-1n)).toBe(0)
    // 1601 原点自身换算成 Unix 0 → 按「非正值」返回 0。
    expect(chromeTimeToUnixMs(11_644_473_600_000_000n)).toBe(0)
    // 早于 1970 的微秒（如 1 毫秒）也归 0。
    expect(chromeTimeToUnixMs(1_000n)).toBe(0)
  })

  it('超出安全整数范围的值返回 0（防止纳秒级脏数据污染排序）', () => {
    expect(chromeTimeToUnixMs(10n ** 20n)).toBe(0)
    expect(chromeTimeToUnixMs(1e20)).toBe(0)
  })
})

describe('clampHistoryImportLimit：limit 边界', () => {
  it('缺省用默认值，非法值退回默认值', () => {
    expect(clampHistoryImportLimit(undefined)).toBe(CHROME_HISTORY_IMPORT_DEFAULT_LIMIT)
    expect(clampHistoryImportLimit(Number.NaN)).toBe(CHROME_HISTORY_IMPORT_DEFAULT_LIMIT)
    expect(clampHistoryImportLimit(Number.POSITIVE_INFINITY)).toBe(CHROME_HISTORY_IMPORT_DEFAULT_LIMIT)
  })

  it('最小 1、最大 20000、小数向下取整', () => {
    expect(clampHistoryImportLimit(0)).toBe(1)
    expect(clampHistoryImportLimit(-10)).toBe(1)
    expect(clampHistoryImportLimit(2.9)).toBe(2)
    expect(clampHistoryImportLimit(1_000_000)).toBe(CHROME_HISTORY_IMPORT_MAX_LIMIT)
  })
})

describe('mapChromeHistoryRows：排序与 limit', () => {
  const sessionId = 'ses_01h2xcejqtf2nbrexx3vqjhp41'
  const now = 1_800_000_000_000

  it('按 visitedAt 降序，空 title 用 url 兜底', () => {
    const rows = [
      row('https://a.example/', 'A', 1_600_000_000_000),
      row('https://b.example/', 'B', 1_700_000_000_000),
      row('https://c.example/', '', 1_500_000_000_000),
    ]
    const result = mapChromeHistoryRows(rows, { sessionId, now })
    expect(result.entries.map((entry) => entry.url)).toEqual([
      'https://b.example/',
      'https://a.example/',
      'https://c.example/',
    ])
    expect(result.entries.map((entry) => entry.visitedAt)).toEqual([
      1_700_000_000_000, 1_600_000_000_000, 1_500_000_000_000,
    ])
    expect(result.entries[2]?.title).toBe('https://c.example/')
    expect(result.entries.every((entry) => entry.sessionId === sessionId)).toBe(true)
  })

  it('取排序后的前 limit 条；limit 最小收敛为 1', () => {
    const rows = [
      row('https://a.example/', 'A', 1_600_000_000_000),
      row('https://b.example/', 'B', 1_700_000_000_000),
      row('https://c.example/', 'C', 1_500_000_000_000),
    ]
    expect(mapChromeHistoryRows(rows, { sessionId, now, limit: 2 }).entries.map((e) => e.url)).toEqual([
      'https://b.example/',
      'https://a.example/',
    ])
    expect(mapChromeHistoryRows(rows, { sessionId, now, limit: 0 }).entries).toHaveLength(1)
  })

  it('缺省 limit = 5000', () => {
    const rows = Array.from({ length: CHROME_HISTORY_IMPORT_DEFAULT_LIMIT + 500 }, (_, index) =>
      row(`https://example.com/${index}`, `T${index}`, 1_600_000_000_000 + index),
    )
    expect(mapChromeHistoryRows(rows, { sessionId, now }).entries).toHaveLength(CHROME_HISTORY_IMPORT_DEFAULT_LIMIT)
  })

  it('limit 超过硬上限时最多返回 20000 条', () => {
    const total = CHROME_HISTORY_IMPORT_MAX_LIMIT + 50
    const rows = Array.from({ length: total }, (_, index) =>
      row(`https://example.com/${index}`, `T${index}`, 1_600_000_000_000 + index),
    )
    const result = mapChromeHistoryRows(rows, { sessionId, now, limit: total * 10 })
    expect(result.entries).toHaveLength(CHROME_HISTORY_IMPORT_MAX_LIMIT)
  })
})

describe('mapChromeHistoryRows：去重与过滤', () => {
  const sessionId = 'ses_01h2xcejqtf2nbrexx3vqjhp41'
  const now = 1_800_000_000_000

  it('排序后相邻的同 URL 只保留最新一条，计入 skippedDuplicate', () => {
    const rows = [
      row('https://dup.example/', '新', 1_700_000_003_000),
      row('https://dup.example/', '旧', 1_700_000_002_000),
      row('https://other.example/', '其他', 1_700_000_001_000),
    ]
    const result = mapChromeHistoryRows(rows, { sessionId, now })
    expect(result.entries.map((entry) => entry.title)).toEqual(['新', '其他'])
    expect(result.skippedDuplicate).toBe(1)
  })

  it('非相邻的重复 URL 不折叠（只做排序后相邻去重）', () => {
    const rows = [
      row('https://a.example/', 'A新', 1_700_000_004_000),
      row('https://b.example/', 'B', 1_700_000_003_000),
      row('https://a.example/', 'A旧', 1_700_000_002_000),
    ]
    const result = mapChromeHistoryRows(rows, { sessionId, now })
    expect(result.entries.map((entry) => entry.title)).toEqual(['A新', 'B', 'A旧'])
    expect(result.skippedDuplicate).toBe(0)
  })

  it('重复判定使用 normalizeUrlForCompare（大小写 host / 默认端口归一）', () => {
    const rows = [
      { url: 'https://Example.com:443/x', title: '新', last_visit_time: toChromeTime(1_700_000_002_000) },
      { url: 'https://example.com/x', title: '旧', last_visit_time: toChromeTime(1_700_000_001_000) },
    ]
    const result = mapChromeHistoryRows(rows, { sessionId, now })
    expect(result.entries).toHaveLength(1)
    expect(result.entries[0]?.url).toBe('https://Example.com:443/x')
    expect(result.skippedDuplicate).toBe(1)
  })

  it('非 http(s) 行计入 skippedNonHttp', () => {
    const rows = [
      row('file:///etc/passwd', 'F', 1_700_000_001_000),
      row('javascript:alert(1)', 'J', 1_700_000_002_000),
      row('chrome://history', 'C', 1_700_000_003_000),
      row('https://ok.example/', 'OK', 1_700_000_004_000),
    ]
    const result = mapChromeHistoryRows(rows, { sessionId, now })
    expect(result.entries.map((entry) => entry.url)).toEqual(['https://ok.example/'])
    expect(result.skippedNonHttp).toBe(3)
    expect(result.skippedEmpty).toBe(0)
  })

  it('空 url / 纯空白 url 计入 skippedEmpty；时间非法的行也视为不可用行', () => {
    const rows: ChromeHistoryRow[] = [
      { url: '', title: 'empty', last_visit_time: toChromeTime(1_700_000_001_000) },
      { url: '   ', title: 'blank', last_visit_time: toChromeTime(1_700_000_002_000) },
      { url: 'https://bad-time.example/', title: 'zero', last_visit_time: 0 },
      { url: 'https://ok.example/', title: 'OK', last_visit_time: toChromeTime(1_700_000_004_000) },
    ]
    const result = mapChromeHistoryRows(rows, { sessionId, now })
    expect(result.entries.map((entry) => entry.url)).toEqual(['https://ok.example/'])
    expect(result.skippedEmpty).toBe(3)
    expect(result.skippedNonHttp).toBe(0)
  })

  it('空输入返回空结果', () => {
    expect(mapChromeHistoryRows([], { sessionId, now })).toEqual({
      entries: [],
      skippedNonHttp: 0,
      skippedEmpty: 0,
      skippedDuplicate: 0,
    })
  })
})

describe('summarizeHistoryImport：结果面板汇总', () => {
  const sessionId = 'ses_01h2xcejqtf2nbrexx3vqjhp41'
  const now = 1_800_000_000_000

  it('汇总 imported / skippedNonHttp / skippedEmpty（固定形状）', () => {
    const rows = [
      row('https://a.example/', 'A', 1_700_000_001_000),
      row('https://dup.example/', 'D1', 1_700_000_002_000),
      row('https://dup.example/', 'D2', 1_700_000_002_500),
      { url: 'chrome://settings', title: 'C', last_visit_time: toChromeTime(1_700_000_003_000) },
      { url: '', title: 'empty', last_visit_time: toChromeTime(1_700_000_004_000) },
    ]
    const result = mapChromeHistoryRows(rows, { sessionId, now })
    expect(summarizeHistoryImport(rows, result)).toEqual({
      imported: 2,
      skippedNonHttp: 1,
      skippedEmpty: 1,
    })
  })
})
