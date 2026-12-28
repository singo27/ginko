/** 个人数据展示纯函数单测：下载过滤（trim / 大小写 / 文件名 / URL / 主机名）与历史按日分组。 */
import { describe, expect, it } from 'vitest'
import type { DownloadSummary, HistorySummary } from '@ginko/desktop-contracts'
import { filterDownloads } from '../../src/shell/downloads-view'
import { groupHistoryByDay } from '../../src/shell/history-view'

function download(
  overrides: Partial<DownloadSummary> & Pick<DownloadSummary, 'id' | 'fileName' | 'url'>,
): DownloadSummary {
  return {
    sessionId: 'session-1',
    state: 'completed',
    receivedBytes: 1,
    totalBytes: 1,
    savePath: `/tmp/ginko-downloads/${overrides.fileName}`,
    startedAt: 1,
    ...overrides,
  }
}

const downloads: DownloadSummary[] = [
  download({
    id: 'd1',
    fileName: 'Quarterly-Report.PDF',
    url: 'https://cdn.example.com/files/report.pdf?token=abc',
  }),
  download({
    id: 'd2',
    fileName: 'song.mp3',
    url: 'https://media.other.net/audio/song.mp3',
  }),
  // 坏 URL：主机名解析为空，但文件名仍应可搜索
  download({ id: 'd3', fileName: 'archive.zip', url: 'not a url' }),
]

function idsOf(query: string): string[] {
  return filterDownloads(downloads, query).map((entry) => entry.id)
}

describe('下载记录过滤（filterDownloads）', () => {
  it('空查询与纯空白查询返回全部记录', () => {
    expect(filterDownloads(downloads, '')).toEqual(downloads)
    expect(filterDownloads(downloads, '')).toHaveLength(3)
    expect(filterDownloads(downloads, '   ')).toEqual(downloads)
    expect(filterDownloads([], '')).toEqual([])
  })

  it('查询先 trim 再匹配，前后空白不影响结果', () => {
    expect(idsOf('  report  ')).toEqual(['d1'])
    expect(idsOf('\tMP3\n')).toEqual(['d2'])
  })

  it('文件名匹配大小写不敏感', () => {
    expect(idsOf('quarterly-report')).toEqual(['d1'])
    expect(idsOf('ARCHIVE')).toEqual(['d3'])
  })

  it('原始 URL 命中（含路径与查询串）', () => {
    expect(idsOf('/audio/song')).toEqual(['d2'])
    expect(idsOf('token=abc')).toEqual(['d1'])
  })

  it('主机名命中且大小写不敏感', () => {
    expect(idsOf('EXAMPLE.COM')).toEqual(['d1'])
    expect(idsOf('media.other.net')).toEqual(['d2'])
  })

  it('无匹配返回空数组，且不修改入参', () => {
    expect(idsOf('nothing-matches-this')).toEqual([])
    expect(downloads).toHaveLength(3)
  })

  it('坏 URL 不抛错（主机名为空），仍可按文件名命中', () => {
    expect(() => filterDownloads(downloads, 'not-a-url')).not.toThrow()
    expect(idsOf('not a url')).toEqual(['d3'])
  })
})

function entry(id: number, visitedAt: number, title = `页面 ${id}`): HistorySummary {
  return { id, url: `https://example.com/${id}`, title, visitedAt }
}

/** 本地日期文案（与分组实现同一口径；这里只用于断言「一天一组」的组顺序）。 */
function dayLabel(timestamp: number): string {
  return new Date(timestamp).toLocaleDateString('zh-CN', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  })
}

// 用本地时间构造，避免测试机时区影响「哪一天」的判定。
const DAY_NEWEST = new Date(2026, 0, 5, 10, 0).getTime()
const DAY_MIDDLE = new Date(2026, 0, 4, 22, 30).getTime()
const DAY_OLDEST = new Date(2025, 11, 31, 8, 0).getTime()

describe('浏览历史按日分组（groupHistoryByDay）', () => {
  it('空数组返回空分组', () => {
    expect(groupHistoryByDay([])).toEqual([])
  })

  it('相邻同一天合并成一组，并保留组内输入顺序', () => {
    const groups = groupHistoryByDay([
      entry(1, DAY_NEWEST),
      entry(2, DAY_NEWEST + 60_000),
      entry(3, DAY_MIDDLE),
      entry(4, DAY_OLDEST),
    ])
    expect(groups).toHaveLength(3)
    expect(groups.map((group) => group.entries.map((item) => item.id))).toEqual([[1, 2], [3], [4]])
  })

  it('分组顺序跟随输入顺序（新的在前），组键为本地日期文案', () => {
    const groups = groupHistoryByDay([entry(1, DAY_NEWEST), entry(2, DAY_MIDDLE), entry(3, DAY_OLDEST)])
    expect(groups.map((group) => group.key)).toEqual([dayLabel(DAY_NEWEST), dayLabel(DAY_MIDDLE), dayLabel(DAY_OLDEST)])
  })

  it('单条输入产出一个分组', () => {
    const groups = groupHistoryByDay([entry(1, DAY_MIDDLE)])
    expect(groups).toHaveLength(1)
    expect(groups[0]?.key).toBe(dayLabel(DAY_MIDDLE))
    expect(groups[0]?.entries).toHaveLength(1)
  })

  it('非相邻的同一天不合并（只在相邻同日合并，保持输入顺序）', () => {
    const groups = groupHistoryByDay([entry(1, DAY_NEWEST), entry(2, DAY_MIDDLE), entry(3, DAY_NEWEST)])
    expect(groups).toHaveLength(3)
    expect(groups.map((group) => group.entries.map((item) => item.id))).toEqual([[1], [2], [3]])
  })
})
