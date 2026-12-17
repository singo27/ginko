/**
 * Chrome 书签迁移解析层契约测试（M1a 步骤 6b）。
 *
 * 覆盖：真实 Chrome HTML 导出夹具、嵌套文件夹、HTML 实体与数字实体、坏 HREF /
 * 未闭合标签容错、非 http 忽略、ADD_DATE 解析、嵌套深度上限；Chrome `Bookmarks`
 * JSON（roots 三根、date_added 微秒换算、坏 JSON、缺 roots 容错、坏节点容错）；
 * planBookmarkImport（既有 / 批内去重、folder 拼接、position、idGenerator 注入）。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { GinkoError } from '../src/errors'
import {
  MAX_BOOKMARK_NESTING,
  parseChromeBookmarksHtml,
  parseChromeBookmarksJson,
  planBookmarkImport,
  planBookmarkTreeImport,
} from '../src/migration/bookmarks'
import type { ParsedBookmarkEntry, ParsedBookmarkError, ParsedBookmarks } from '../src/migration/bookmarks'

const FIXTURE_DIR = new URL('./fixtures/chrome/', import.meta.url)

function readFixture(name: string): string {
  return readFileSync(new URL(name, FIXTURE_DIR), 'utf8')
}

function makeParsed(entries: ParsedBookmarkEntry[], errors: ParsedBookmarkError[] = []): ParsedBookmarks {
  return { entries, ignoredCount: 0, errors }
}

function entryOf(
  url: string,
  folderPath: string[] = [],
  overrides: Partial<ParsedBookmarkEntry> = {},
): ParsedBookmarkEntry {
  return { url, title: url, folderPath, createdAt: null, ...overrides }
}

/** 生成 depth 层嵌套文件夹、每层各一条书签的 HTML（根 `<DL>` 记为第 1 层）。 */
function buildDeepHtml(depth: number): string {
  let html = '<DL><p>'
  for (let index = 0; index < depth; index += 1) {
    html += `<DT><H3>F${index}</H3><DL><p><DT><A HREF="https://example.com/${index}" ADD_DATE="1700000000">U${index}</A>`
  }
  for (let index = 0; index < depth; index += 1) html += '</DL><p>'
  return html
}

/** 生成 depth 层嵌套文件夹的 Chrome Bookmarks JSON（每层各一条书签 + 根一条）。 */
function buildDeepJson(depth: number): string {
  const root = { type: 'folder', name: 'Bookmarks bar', children: [] as unknown[] }
  root.children.push({ type: 'url', name: 'RootUrl', url: 'https://example.com/root' })
  let siblings = root.children
  for (let index = 1; index <= depth; index += 1) {
    const folder = { type: 'folder', name: `F${index}`, children: [] as unknown[] }
    folder.children.push({ type: 'url', name: `U${index}`, url: `https://example.com/${index}` })
    siblings.push(folder)
    siblings = folder.children
  }
  return JSON.stringify({ roots: { bookmark_bar: root } })
}

describe('parseChromeBookmarksHtml：真实 Chrome 导出夹具', () => {
  const parsed = parseChromeBookmarksHtml(readFixture('bookmarks.html'))

  it('解析出全部 http(s) 书签并按嵌套生成 folderPath', () => {
    expect(parsed.errors).toEqual([])
    expect(parsed.entries).toHaveLength(5)
    expect(parsed.ignoredCount).toBe(2)
    const byUrl = new Map(parsed.entries.map((entry) => [entry.url, entry]))
    expect(byUrl.get('https://fxg.portal-alpha.com/')).toMatchObject({
      title: '甲工作台后台',
      folderPath: [],
      createdAt: 1_700_000_100_000,
    })
    expect(byUrl.get('https://example.com/a?x=1&y=2')).toMatchObject({
      title: 'A & B 报表',
      folderPath: ['工作'],
      createdAt: 1_700_000_300_000,
    })
    expect(byUrl.get('http://localhost:3000/dashboard')).toMatchObject({
      folderPath: ['Other bookmarks'],
      createdAt: 1_700_000_700_000,
    })
  })

  it('实体反转义、空 ADD_DATE 为 null', () => {
    const byUrl = new Map(parsed.entries.map((entry) => [entry.url, entry]))
    expect(byUrl.get('https://example.com/quote')?.title).toBe(`"引号" '单引号' 'x'`)
    expect(byUrl.get('https://example.com/no-date')?.createdAt).toBeNull()
  })
})

describe('parseChromeBookmarksHtml：Chrome 根识别（Phase A）', () => {
  it('书签栏根不入栈；其他书签双写法保留标题前缀；含 / 的文件夹名原样保留', () => {
    const html = [
      '<DL><p>',
      '<DT><H3 PERSONAL_TOOLBAR_FOLDER="true">书签栏</H3>',
      '<DL><p>',
      '<DT><A HREF="https://a.example/">根直属</A>',
      '<DT><H3>CI/CD</H3>',
      '<DL><p><DT><A HREF="https://b.example/">子项</A></DL><p>',
      '</DL><p>',
      '<DT><H3>其他书签</H3>',
      '<DL><p><DT><A HREF="https://c.example/">中文其他</A></DL><p>',
      '<DT><H3>Other bookmarks</H3>',
      '<DL><p><DT><A HREF="https://d.example/">英文其他</A></DL><p>',
      '</DL><p>',
    ].join('')
    const byUrl = new Map(parseChromeBookmarksHtml(html).entries.map((entry) => [entry.url, entry]))
    expect(byUrl.get('https://a.example/')?.folderPath).toEqual([])
    expect(byUrl.get('https://b.example/')?.folderPath).toEqual(['CI/CD'])
    expect(byUrl.get('https://c.example/')?.folderPath).toEqual(['其他书签'])
    expect(byUrl.get('https://d.example/')?.folderPath).toEqual(['Other bookmarks'])
  })

  it('样本导入：书签栏不再成为 folder，顶层 15 个文件夹 + 3 条根直属 + AI++ 直属 8 条', () => {
    const html = readFileSync(new URL('./fixtures/chrome-bookmarks.sample.html', import.meta.url), 'utf8')
    const parsed = parseChromeBookmarksHtml(html)
    const plan = planBookmarkImport({ parsed, sessionId: 's1', existingUrls: [], now: 0 })
    const rootLevel = plan.entries.filter((entry) => entry.folder === '')
    expect(rootLevel).toHaveLength(3)
    expect(plan.entries.filter((entry) => entry.folder === 'AI++')).toHaveLength(8)
    const folders = new Set(plan.entries.map((entry) => entry.folder))
    // 15 个非根 folder 路径（根直属空串另计），且不再出现「书签栏」前缀。
    expect(folders.size - 1).toBe(15)
    expect(folders.has('书签栏')).toBe(false)
    expect([...folders].some((folder) => folder.startsWith('书签栏'))).toBe(false)
  })
})

describe('parseChromeBookmarksHtml：实体与数字实体', () => {
  it('反转义具名实体、十进制 / 十六进制数字实体，只在 URL 上按属性值解码', () => {
    const html = `<DL><p><DT><A HREF="https://example.com/?a=1&amp;b=2" ADD_DATE="1700000000">A &amp; B &lt;C&gt; &#39;q&#39; &#x27;h&#x27; &#20013;</A></DL><p>`
    const parsed = parseChromeBookmarksHtml(html)
    expect(parsed.entries).toHaveLength(1)
    expect(parsed.entries[0]?.url).toBe('https://example.com/?a=1&b=2')
    expect(parsed.entries[0]?.title).toBe(`A & B <C> 'q' 'h' 中`)
  })

  it('单引号属性、无引号属性、大小写混乱的标签均可解析', () => {
    const html = `<dL><P><dT><h3>Mixed</H3><Dl><p><dT><a href='https://example.com/single' add_date=1700000000>Single</a><dT><A HREF=https://example.com/bare>Bare</A></dl></dl>`
    const parsed = parseChromeBookmarksHtml(html)
    expect(parsed.entries.map((entry) => entry.url)).toEqual(['https://example.com/single', 'https://example.com/bare'])
    expect(parsed.entries[0]?.folderPath).toEqual(['Mixed'])
    expect(parsed.entries[0]?.createdAt).toBe(1_700_000_000_000)
  })

  it('无引号属性值以 / 结尾时不会误判为自闭合标签', () => {
    const html = '<DL><p><DT><A HREF=https://example.com/trailing/>带标题</A></DL><p>'
    const parsed = parseChromeBookmarksHtml(html)
    expect(parsed.entries[0]?.url).toBe('https://example.com/trailing/')
    expect(parsed.entries[0]?.title).toBe('带标题')
  })
})

describe('parseChromeBookmarksHtml：容错（外部不可信输入不抛错）', () => {
  it('未闭合的 <A> / <H3> / <DL> 按已完成处理并记可解释错误', () => {
    const html =
      '<DT><H3>目录</H3><DL><p><DT><A HREF="https://example.com/alpha">Alpha<DT><A HREF="https://example.com/beta">Beta</A><DT><A HREF="https://example.com/gamma">Gamma'
    const parsed = parseChromeBookmarksHtml(html)
    expect(parsed.entries.map((entry) => entry.url)).toEqual([
      'https://example.com/alpha',
      'https://example.com/beta',
      'https://example.com/gamma',
    ])
    expect(parsed.entries.map((entry) => entry.title)).toEqual(['Alpha', 'Beta', 'Gamma'])
    expect(parsed.entries.every((entry) => entry.folderPath.length === 1)).toBe(true)
    expect(parsed.errors.some((error) => error.message.includes('未闭合'))).toBe(true)
  })

  it('缺 HREF / 空 HREF / 非法 URL 计入 ignoredCount，非 http(s) 预期内忽略', () => {
    const html = [
      '<DL><p>',
      '<DT><A ADD_DATE="1700000000">无链接</A>',
      '<DT><A HREF="">空链接</A>',
      '<DT><A HREF="not a url">非法链接</A>',
      '<DT><A HREF="javascript:alert(1)">脚本</A>',
      '<DT><A HREF="file:///etc/passwd">本地文件</A>',
      '<DT><A HREF="https://example.com/ok">OK</A>',
      '</DL><p>',
    ].join('')
    const parsed = parseChromeBookmarksHtml(html)
    expect(parsed.entries.map((entry) => entry.url)).toEqual(['https://example.com/ok'])
    expect(parsed.ignoredCount).toBe(5)
    expect(parsed.errors.some((error) => error.message.includes('缺少 HREF'))).toBe(true)
    // 缺 HREF 的错误带标题上下文，便于结果面板定位。
    expect(parsed.errors.some((error) => error.context === '无链接')).toBe(true)
  })

  it('空标题回退到 URL；自闭合 <A/> 也能解析', () => {
    const html = '<DL><p><DT><A HREF="https://example.com/empty"></A><DT><A HREF="https://example.com/self"/></DL><p>'
    const parsed = parseChromeBookmarksHtml(html)
    expect(parsed.entries.map((entry) => entry.title)).toEqual([
      'https://example.com/empty',
      'https://example.com/self',
    ])
  })

  it('没有子 <DL> 的悬空 H3 不影响后续同级书签的 folderPath', () => {
    const html = '<DL><p><DT><H3>空文件夹</H3><DT><A HREF="https://example.com/root">root</A></DL><p>'
    const parsed = parseChromeBookmarksHtml(html)
    expect(parsed.entries).toHaveLength(1)
    expect(parsed.entries[0]?.folderPath).toEqual([])
  })

  it('ADD_DATE 非法 / 为 0 / 缺失时为 null，合法秒值乘 1000', () => {
    const html = [
      '<DL><p>',
      '<DT><A HREF="https://example.com/a" ADD_DATE="1700000000">a</A>',
      '<DT><A HREF="https://example.com/b" ADD_DATE="abc">b</A>',
      '<DT><A HREF="https://example.com/c" ADD_DATE="0">c</A>',
      '<DT><A HREF="https://example.com/d">d</A>',
      '</DL><p>',
    ].join('')
    const created = parseChromeBookmarksHtml(html).entries.map((entry) => entry.createdAt)
    expect(created).toEqual([1_700_000_000_000, null, null, null])
  })

  it('任意畸形输入都不抛错', () => {
    const inputs = [
      '',
      'plain text without tags',
      '<<<>>>',
      '<DL><p>',
      '<A HREF="https://example.com/x">x',
      '<H3>unclosed',
      '<!-- only a comment -->',
      '<DT><A HREF="https://example.com/x" ADD_DATE="99"',
    ]
    for (const input of inputs) {
      expect(() => parseChromeBookmarksHtml(input)).not.toThrow()
    }
  })

  it('嵌套超过上限后忽略更深内容，且只记一条错误', () => {
    const depth = 70
    const parsed = parseChromeBookmarksHtml(buildDeepHtml(depth))
    // 根 <DL> 记第 1 层，F0 的子层是第 2 层：最深可用书签在第 64 层，即 index 0..62。
    expect(parsed.entries).toHaveLength(MAX_BOOKMARK_NESTING - 1)
    expect(parsed.entries[0]?.folderPath).toEqual(['F0'])
    expect(parsed.entries.at(-1)?.folderPath).toHaveLength(MAX_BOOKMARK_NESTING - 1)
    expect(parsed.ignoredCount).toBe(depth - (MAX_BOOKMARK_NESTING - 1))
    expect(parsed.errors.filter((error) => error.message.includes('超过'))).toHaveLength(1)
  })
})

describe('parseChromeBookmarksJson：真实 Chrome Bookmarks 夹具', () => {
  const parsed = parseChromeBookmarksJson(readFixture('Bookmarks'))

  it('roots 三根递归、根节点名不计入 folderPath、date_added 微秒换算', () => {
    expect(parsed.errors).toEqual([])
    expect(parsed.ignoredCount).toBe(1)
    expect(parsed.entries).toHaveLength(3)
    const byUrl = new Map(parsed.entries.map((entry) => [entry.url, entry]))
    expect(byUrl.get('https://www.google.com/')).toMatchObject({
      title: 'Google',
      folderPath: [],
      createdAt: 1_609_459_200_000,
    })
    expect(byUrl.get('https://example.com/nested')).toMatchObject({
      title: 'Nested',
      folderPath: ['Work'],
    })
    expect(byUrl.get('https://example.org/')).toMatchObject({
      folderPath: [],
      createdAt: 1_609_459_200_010,
    })
  })

  it('date_added 为 number（老版本 Chrome）时同样换算', () => {
    const json = JSON.stringify({
      roots: {
        bookmark_bar: {
          type: 'folder',
          name: 'Bookmarks bar',
          children: [
            {
              type: 'url',
              name: 'Legacy',
              url: 'https://legacy.example/',
              date_added: 13_253_932_800_000_000,
            },
          ],
        },
      },
    })
    const parsed = parseChromeBookmarksJson(json)
    expect(parsed.entries[0]?.createdAt).toBe(1_609_459_200_000)
  })

  it('坏 JSON 文本 / 顶层不是对象时抛 INVALID_INPUT', () => {
    const parseBadJson = (): unknown => parseChromeBookmarksJson('{not valid json')
    expect(parseBadJson).toThrow(GinkoError)
    try {
      parseBadJson()
    } catch (error) {
      expect(error).toBeInstanceOf(GinkoError)
      expect((error as GinkoError).code).toBe('INVALID_INPUT')
    }
    expect(() => parseChromeBookmarksJson('[1, 2, 3]')).toThrow(GinkoError)
    expect(() => parseChromeBookmarksJson('null')).toThrow(GinkoError)
  })

  it('缺 roots 但顶层对象带 children 时按根节点递归解析', () => {
    const json = JSON.stringify({
      type: 'folder',
      name: 'My root',
      children: [
        {
          type: 'folder',
          name: 'Inbox',
          children: [
            {
              type: 'url',
              name: 'T',
              url: 'https://a.example/',
              date_added: '13253932800000000',
            },
          ],
        },
      ],
    })
    const parsed = parseChromeBookmarksJson(json)
    expect(parsed.errors).toEqual([])
    expect(parsed.entries).toEqual([
      {
        url: 'https://a.example/',
        title: 'T',
        folderPath: ['Inbox'],
        root: 'other',
        createdAt: 1_609_459_200_000,
      },
    ])
  })

  it('缺 roots 但顶层直接是三个根（无包装）时也能解析', () => {
    const json = JSON.stringify({
      bookmark_bar: {
        type: 'folder',
        name: 'Bookmarks bar',
        children: [
          { type: 'url', name: 'Wrapped', url: 'https://wrapped.example/' },
          {
            type: 'folder',
            name: 'Deep',
            children: [{ type: 'url', name: 'D', url: 'https://deep.example/' }],
          },
        ],
      },
    })
    const parsed = parseChromeBookmarksJson(json)
    expect(parsed.entries.map((entry) => [entry.url, entry.folderPath])).toEqual([
      ['https://wrapped.example/', []],
      ['https://deep.example/', ['Deep']],
    ])
  })

  it('name 为空时标题回退 URL', () => {
    const parsed = parseChromeBookmarksJson({
      roots: {
        bookmark_bar: {
          type: 'folder',
          name: 'Bookmarks bar',
          children: [{ type: 'url', name: '  ', url: 'https://fallback.example/' }],
        },
      },
    })
    expect(parsed.entries[0]?.title).toBe('https://fallback.example/')
  })

  it('坏节点只记 errors / ignoredCount，不影响其他书签', () => {
    const json = JSON.stringify({
      roots: {
        bookmark_bar: {
          type: 'folder',
          children: [
            null,
            'junk',
            { type: 'url', name: '缺 url' },
            { type: 'url', name: '脚本', url: 'javascript:alert(1)' },
            { type: 'url', name: 'OK', url: 'https://ok.example/' },
          ],
        },
      },
    })
    const parsed = parseChromeBookmarksJson(json)
    expect(parsed.entries.map((entry) => entry.url)).toEqual(['https://ok.example/'])
    expect(parsed.ignoredCount).toBe(2)
    expect(parsed.errors).toHaveLength(3)
  })

  it('roots 为空对象时给出可解释错误而不是崩溃', () => {
    const parsed = parseChromeBookmarksJson({ roots: {} })
    expect(parsed.entries).toEqual([])
    expect(parsed.errors.some((error) => error.message.includes('roots'))).toBe(true)
  })

  it('顶层对象没有任何书签结构时给出可解释错误而不是崩溃', () => {
    const parsed = parseChromeBookmarksJson({ version: 1, checksum: 'x' })
    expect(parsed.entries).toEqual([])
    expect(parsed.errors).toHaveLength(1)
  })

  it('JSON 嵌套超过上限后忽略更深子树并记一条错误', () => {
    const depth = MAX_BOOKMARK_NESTING + 6
    const parsed = parseChromeBookmarksJson(buildDeepJson(depth))
    expect(parsed.entries).toHaveLength(1 + MAX_BOOKMARK_NESTING)
    expect(parsed.ignoredCount).toBe(depth - MAX_BOOKMARK_NESTING)
    expect(parsed.errors.filter((error) => error.message.includes('超过'))).toHaveLength(1)
  })
})

describe('planBookmarkImport：去重 / folder / position / id', () => {
  const sessionId = 'ses_01h2xcejqtf2nbrexx3vqjhp41'
  const now = 1_700_000_000_000

  it('与既有书签按 normalizeUrlForCompare 去重（大小写 / 默认端口）', () => {
    const parsed = makeParsed([
      entryOf('https://Example.com:443/path', [], { title: 'exist' }),
      entryOf('https://example.com/new', ['A'], { title: 'new' }),
    ])
    const plan = planBookmarkImport({
      parsed,
      sessionId,
      existingUrls: ['https://example.com/path'],
      now,
    })
    expect(plan.duplicateCount).toBe(1)
    expect(plan.entries.map((entry) => entry.url)).toEqual(['https://example.com/new'])
    expect(plan.entries[0]?.id).toMatch(/^bm_[0-9a-hjkmnp-tv-z]{26}$/)
    expect(plan.entries[0]?.sessionId).toBe(sessionId)
  })

  it('本批内部去重；query 不同的 URL 视为不同书签（严格比对）', () => {
    const parsed = makeParsed([
      entryOf('https://example.com/a'),
      entryOf('https://example.com/b'),
      entryOf('https://example.com/a'),
      entryOf('https://example.com/s?q=1'),
      entryOf('https://example.com/s?q=2'),
    ])
    const plan = planBookmarkImport({ parsed, sessionId, existingUrls: [], now })
    expect(plan.entries.map((entry) => entry.url)).toEqual([
      'https://example.com/a',
      'https://example.com/b',
      'https://example.com/s?q=1',
      'https://example.com/s?q=2',
    ])
    expect(plan.duplicateCount).toBe(1)
  })

  it('folder 用 / 拼接，position 在同一 folder 内从 0 递增', () => {
    const parsed = makeParsed([
      entryOf('https://example.com/u1', ['工作', '报表']),
      entryOf('https://example.com/u2', ['工作', '报表']),
      entryOf('https://example.com/u3', ['工作']),
      entryOf('https://example.com/u4', []),
      entryOf('https://example.com/u5', ['工作', '报表']),
    ])
    const plan = planBookmarkImport({ parsed, sessionId, existingUrls: [], now })
    expect(plan.entries.map((entry) => ({ url: entry.url, folder: entry.folder, position: entry.position }))).toEqual([
      { url: 'https://example.com/u1', folder: '工作/报表', position: 0 },
      { url: 'https://example.com/u2', folder: '工作/报表', position: 1 },
      { url: 'https://example.com/u3', folder: '工作', position: 0 },
      { url: 'https://example.com/u4', folder: '', position: 0 },
      { url: 'https://example.com/u5', folder: '工作/报表', position: 2 },
    ])
  })

  it('createdAt 优先用书签自身时间，缺失回退 now；errorCount 传回解析错误数', () => {
    const parsed = makeParsed(
      [
        entryOf('https://example.com/a', [], { createdAt: 1_600_000_000_000 }),
        entryOf('https://example.com/b', [], { createdAt: null }),
      ],
      [{ message: '坏节点', context: 'x' }],
    )
    const plan = planBookmarkImport({ parsed, sessionId, existingUrls: [], now })
    expect(plan.entries.map((entry) => entry.createdAt)).toEqual([1_600_000_000_000, now])
    expect(plan.errorCount).toBe(1)
  })

  it('可注入 idGenerator（收到 now，按序生成）', () => {
    const parsed = makeParsed([entryOf('https://example.com/a'), entryOf('https://example.com/b')])
    const seeds: number[] = []
    const plan = planBookmarkImport({
      parsed,
      sessionId,
      existingUrls: [],
      now,
      idGenerator: (seed) => {
        seeds.push(seed)
        return `bm_fake_${seeds.length}`
      },
    })
    expect(plan.entries.map((entry) => entry.id)).toEqual(['bm_fake_1', 'bm_fake_2'])
    expect(seeds).toEqual([now, now])
  })

  it('HTML 中重复 URL 在规划阶段折叠（批内去重）', () => {
    const html = [
      '<DL><p>',
      '<DT><A HREF="https://dup.example/" ADD_DATE="1700000000">第一次</A>',
      '<DT><A HREF="https://dup.example/" ADD_DATE="1700000001">第二次</A>',
      '</DL><p>',
    ].join('')
    const parsed = parseChromeBookmarksHtml(html)
    expect(parsed.entries).toHaveLength(2)
    const plan = planBookmarkImport({ parsed, sessionId, existingUrls: [], now })
    expect(plan.entries).toHaveLength(1)
    expect(plan.duplicateCount).toBe(1)
  })

  it('端到端：HTML 夹具解析结果可直接规划为待落库行', () => {
    const parsed = parseChromeBookmarksHtml(readFixture('bookmarks.html'))
    const plan = planBookmarkImport({
      parsed,
      sessionId,
      existingUrls: ['https://example.com/no-date'],
      now,
    })
    expect(plan.entries).toHaveLength(4)
    expect(plan.duplicateCount).toBe(1)
    expect(plan.errorCount).toBe(0)
    expect(new Set(plan.entries.map((entry) => entry.folder))).toEqual(new Set(['', '工作', 'Other bookmarks']))
    // 同一 folder 的 position 从 0 连续递增。
    const workPositions = plan.entries.filter((entry) => entry.folder === '工作').map((entry) => entry.position)
    expect(workPositions).toEqual([0, 1])
  })

  it('提取并清洗 Chrome HTML ICON 属性；SVG/超长静默忽略，同父重复 URL 仍回填 favicons', () => {
    const validPng =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=='
    const svgIcon = `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}`
    const html = [
      '<DL><p>',
      '<DT><H3 PERSONAL_TOOLBAR_FOLDER="true">书签栏</H3>',
      '<DL><p>',
      `<DT><A HREF="https://shop.example/a" ICON="${validPng}">店 A</A>`,
      `<DT><A HREF="https://shop.example/b" ICON="${svgIcon}">店 B（SVG 忽略）</A>`,
      `<DT><A HREF="https://dup.example/1" ICON="${validPng}">重复项</A>`,
      '</DL><p>',
      '</DL><p>',
    ].join('')
    const parsed = parseChromeBookmarksHtml(html)
    expect(parsed.entries[0]?.iconDataUrl).toBe(validPng)
    expect(parsed.entries[1]?.iconDataUrl).toBeUndefined()

    const plan = planBookmarkTreeImport({
      parsed,
      sessionId,
      existingNodes: [
        {
          id: 'bm_existing',
          scope: 'session',
          sessionId,
          parentId: '',
          root: 'toolbar',
          kind: 'url',
          title: '已有',
          url: 'https://dup.example/1',
          position: 0,
          createdAt: now,
          updatedAt: now,
        },
      ],
      now,
    })
    expect(plan.duplicates).toBe(1)
    expect(plan.favicons).toEqual([
      { origin: 'https://shop.example', dataUrl: validPng },
      { origin: 'https://dup.example', dataUrl: validPng },
    ])
  })
})
