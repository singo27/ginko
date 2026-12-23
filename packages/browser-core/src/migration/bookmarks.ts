/**
 * Chrome 书签迁移的纯解析层（M1a 步骤 6b）。
 *
 * 职责：把 Chrome 可导出的两种**只读快照**解析成与存储无关的扁平条目：
 * - Netscape Bookmark HTML（Chrome「导出书签」生成的文件）；
 * - Chrome 配置目录里的 `Bookmarks` JSON 文件。
 *
 * 边界：
 * - 本模块不碰文件系统、不依赖 Electron、不写库；只做「外部不可信输入 → 中间形状」；
 * - HTML 解析**永不抛错**（书签文件可能是浏览器导出 / 用户手改 / 截断文件），
 *   坏条目进 `errors[]`、被忽略条目进 `ignoredCount`，可解释；
 * - JSON 文本自身坏掉时才抛 `GinkoError('INVALID_INPUT')`（导入向导据此提示
 *   「文件不是合法 JSON」），结构缺字段时尽量解析并记 `errors[]`。
 *
 * 权威出处：`docs/decisions/01-foundation-and-architecture.md`（书签导入）、
 * `docs/product/product-design.md` §4；存储形状见 `src/core/store/types.ts`。
 */
import { GinkoError } from '../errors'
import { sanitizeFaviconDataUrl } from '../favicon'
import { newId } from '../ids'
import { BOOKMARK_MAX_NESTING } from '../limits'
import type { BookmarkRecord } from '../store/types'
import { isAllowedNavigationUrl, normalizeUrlForCompare, tryFastCanonicalHttpUrl, tryNormalizeOrigin } from '../url'
import { chromeTimeToUnixMs } from './history'

/**
 * 记录已由 `parseChromeBookmarksJson` 单趟验证为 `normalizeUrlForCompare(entry.url) === entry.url`
 * 的前 N 项前缀长度，供紧随其后的 `planBookmarkTreeImport` / `planBookmarkImport` 免除二次全串扫描。
 */
const VERIFIED_CANONICAL_PREFIX = new WeakMap<readonly ParsedBookmarkEntry[], number>()

/** 解析后的单条书签（无 id / sessionId / position，落库前由 planBookmarkImport 补全）。 */
export type ParsedBookmarkEntry = {
  url: string
  title: string
  /** 从根到当前文件夹的名字路径；根下的书签为空数组。 */
  folderPath: string[]
  /** Chrome 根归属；缺省按 toolbar（Phase A 兼容）。 */
  root?: import('../store/types').BookmarkRoot
  /** 书签创建时间（Unix 毫秒）；来源文件缺失 / 非法时为 null，由导入计划回退到 now。 */
  createdAt: number | null
  /** Chrome HTML 导出的合法光栅 `ICON="data:image/..."`（通过安全清洗后才保留）。 */
  iconDataUrl?: string
}

/** 可解释的解析错误（不中断导入，交给导入结果面板展示）。 */
export type ParsedBookmarkError = {
  message: string
  /** 出问题的条目或结构位置的简短上下文（已截断，不含敏感信息）。 */
  context?: string
}

/** 一次解析的完整结果。 */
export type ParsedBookmarks = {
  entries: ParsedBookmarkEntry[]
  /** 被忽略的条目数：非 http(s) URL、缺 HREF、超出嵌套上限。 */
  ignoredCount: number
  errors: ParsedBookmarkError[]
}

/** 文件夹嵌套深度上限（超出部分忽略并记一条 error，防止畸形文件拖垮解析）。 */
export const MAX_BOOKMARK_NESTING = BOOKMARK_MAX_NESTING

/** 错误上下文最长字符数（导入面板只做提示，不落大段原文）。 */
const MAX_CONTEXT_CHARS = 120

function truncateForContext(text: string): string {
  return text.length <= MAX_CONTEXT_CHARS ? text : `${text.slice(0, MAX_CONTEXT_CHARS)}…`
}

// ── HTML 实体反转义 ──────────────────────────────────────────────────────

/** 书签导出里常见的具名实体（未知实体原样保留，避免过度加工用户标题）。 */
const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
})

const HTML_ENTITY_PATTERN = /&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);/g

/**
 * 反转义 HTML 实体：`&amp; &quot; &apos; &#39; &#x27; &lt; &gt;` 与任意数字实体。
 * 单趟替换，因此 `&amp;lt;` 只解成 `&lt;`（不会二次解码）。
 */
function decodeHtmlEntities(raw: string): string {
  const amp = raw.indexOf('&')
  if (amp < 0 || raw.indexOf(';', amp + 2) < 0) return raw
  return raw.replace(HTML_ENTITY_PATTERN, (match: string, body: string): string => {
    if (body.startsWith('#')) {
      const isHex = body.startsWith('#x') || body.startsWith('#X')
      const digits = isHex ? body.slice(2) : body.slice(1)
      const codePoint = Number.parseInt(digits, isHex ? 16 : 10)
      if (!Number.isInteger(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return match
      if (codePoint >= 0xd800 && codePoint <= 0xdfff) return match
      return String.fromCodePoint(codePoint)
    }
    return NAMED_HTML_ENTITIES[body.toLowerCase()] ?? match
  })
}

/** 解实体 + 按 HTML 渲染语义压缩空白（标签间换行 / 缩进不算标题内容）。单趟快速路径同时检测实体与多空白。 */
function normalizeText(raw: string): string {
  const rawLen = raw.length
  if (rawLen === 0) return ''

  let seenAmp = false
  let maybeEntity = false
  let needsCollapse = false
  let prevSpace = true
  for (let i = 0; i < rawLen; i += 1) {
    const c = raw.charCodeAt(i)
    if (c > 32 && c < 127) {
      if (c === 38) seenAmp = true
      else if (c === 59 && seenAmp) maybeEntity = true
      prevSpace = false
    } else if (c === 32) {
      if (prevSpace) {
        needsCollapse = true
      }
      prevSpace = true
    } else if (
      c <= 32 ||
      c === 0x00a0 ||
      (c >= 0x1680 &&
        (c === 0x1680 ||
          (c >= 0x2000 && c <= 0x200a) ||
          c === 0x2028 ||
          c === 0x2029 ||
          c === 0x202f ||
          c === 0x205f ||
          c === 0x3000 ||
          c === 0xfeff))
    ) {
      needsCollapse = true
      prevSpace = true
    } else {
      prevSpace = false
    }
  }

  if (!maybeEntity && !needsCollapse && !prevSpace) return raw
  const decoded = maybeEntity ? decodeHtmlEntities(raw) : raw
  return decoded.replace(/\s+/g, ' ').trim()
}

// ── 极简 HTML 标签扫描（只够 Netscape 书签格式使用） ─────────────────────

const TAG_NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9:_-]*/
const ATTRIBUTE_PATTERN = /([a-zA-Z_:][a-zA-Z0-9_:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g
const EMPTY_ATTRIBUTES: ReadonlyMap<string, string> = new Map()

type ParsedHtmlTag = {
  /** 小写标签名（大小写混乱的导出也能解析）。 */
  name: string
  closing: boolean
  selfClosing: boolean
  /** 属性名小写、属性值已反转义。 */
  attributes: ReadonlyMap<string, string>
}

type HtmlCapture =
  | { kind: 'anchor'; parts: string[] }
  | { kind: 'heading'; parts: string[]; attributes: ReadonlyMap<string, string> }

type PendingHtmlAnchor = {
  href: string | null
  createdAt: number | null
  iconDataUrl: string | null
}

function parseHtmlAttributes(source: string): ReadonlyMap<string, string> {
  const attributes = new Map<string, string>()
  for (const match of source.matchAll(ATTRIBUTE_PATTERN)) {
    const name = (match[1] ?? '').toLowerCase()
    if (name === '') continue
    attributes.set(name, decodeHtmlEntities(match[2] ?? match[3] ?? match[4] ?? ''))
  }
  return attributes
}

function parseHtmlTag(body: string, closing: boolean): ParsedHtmlTag | null {
  const nameMatch = TAG_NAME_PATTERN.exec(body)
  if (nameMatch === null) return null
  const name = nameMatch[0].toLowerCase()
  // 自闭合标记必须是独立出现的 `/`（前面是空格）；否则无引号属性值末尾的 `/`
  // （如 HREF=https://example.com/）会被误判成自闭合。
  const selfClosing = !closing && /(?:^|\s)\/\s*$/.test(body)
  const attributes = closing ? EMPTY_ATTRIBUTES : parseHtmlAttributes(body.slice(nameMatch[0].length))
  return { name, closing, selfClosing, attributes }
}

/** 找标签结束的 `>`：属性值里允许出现 `>`（如 ICON="data:...>..."），引号内的不算。 */
function findHtmlTagEnd(html: string, from: number): number {
  let quote: '"' | "'" | null = null
  for (let index = from; index < html.length; index += 1) {
    const char = html.charAt(index)
    if (quote !== null) {
      if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '>') return index
  }
  return -1
}

/** `PERSONAL_TOOLBAR_FOLDER="true"` 标记书签栏根（Chrome 导出恒定写法）。 */
function isToolbarRootHeading(attributes: ReadonlyMap<string, string>): boolean {
  return (attributes.get('personal_toolbar_folder') ?? '').trim().toLowerCase() === 'true'
}

/** 解析 `ADD_DATE`（Unix 秒，Chrome 导出恒为十进制整数）；非法 / 非正值返回 null。 */
function parseAddDate(raw: string | undefined): number | null {
  if (raw === undefined) return null
  const text = raw.trim()
  if (!/^\d+$/.test(text)) return null
  const seconds = Number(text)
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return null
  const millis = seconds * 1000
  return Number.isSafeInteger(millis) ? millis : null
}

// ── Netscape Bookmark HTML 解析 ──────────────────────────────────────────

/**
 * 解析 Chrome / Firefox 导出的 Netscape 书签 HTML。
 *
 * 容错策略（外部不可信输入，永不抛错）：
 * - 标签名大小写不敏感；属性可单 / 双引号或无引号；
 * - `<A>` / `<H3>` 未闭合时，遇到下一个标签即按已完成处理；
 * - `<DL>` 未闭合时按文件截断处理，已解析条目照常返回并记一条可解释错误；
 * - 仅保留 `http:` / `https:` 目标（`javascript:` / `chrome:` / `place:` 等计入 ignoredCount）；
 * - 文件夹嵌套超过 `MAX_BOOKMARK_NESTING` 层后忽略更深内容并记一条错误。
 */
export function parseChromeBookmarksHtml(html: string): ParsedBookmarks {
  const entries: ParsedBookmarkEntry[] = []
  const errors: ParsedBookmarkError[] = []
  let ignoredCount = 0

  const pushError = (message: string, context?: string): void => {
    errors.push(context === undefined ? { message } : { message, context })
  }

  // ── 解析状态 ──
  let cursor = 0
  let capture: HtmlCapture | null = null
  let pendingAnchor: PendingHtmlAnchor | null = null
  /** 已解析出的 `<H3>` 文件夹名，等待紧随的 `<DL>` 打开其子层。 */
  let pendingFolderName: string | null = null
  /** 当前打开的 `<DL>` 层数（根 `<DL>` 记为 1）；与 folderStack 长度不一定相等（超限层不追踪）。 */
  let dlDepth = 0
  /** 每层文件夹名；根层与匿名层为空串（最终从 folderPath 中滤掉）。 */
  const folderStack: string[] = []
  /** 每层根归属（toolbar / other），与 folderStack 同步进出。 */
  const rootStack: Array<import('../store/types').BookmarkRoot> = []
  let pendingRoot: import('../store/types').BookmarkRoot | null = null
  let depthOverflowReported = false
  let allUrlsAlreadyCanonical = true

  const finalizeAnchor = (rawText: string): void => {
    const anchor = pendingAnchor
    if (anchor === null) return
    pendingAnchor = null
    const title = normalizeText(rawText)
    const href = anchor.href === null ? '' : anchor.href.trim()
    if (href === '') {
      ignoredCount += 1
      pushError('书签缺少 HREF 属性，已跳过', title === '' ? undefined : truncateForContext(title))
      return
    }
    const fastCanonical = tryFastCanonicalHttpUrl(href)
    if (fastCanonical === null) {
      if (!isAllowedNavigationUrl(href)) {
        // 非 http(s)（javascript: / chrome: / file: / place: 等）属于预期内忽略，不算错误。
        ignoredCount += 1
        return
      }
      allUrlsAlreadyCanonical = false
    } else if (fastCanonical !== href) {
      allUrlsAlreadyCanonical = false
    }
    entries.push({
      url: href,
      title: title === '' ? href : title,
      folderPath: folderStack.filter((name) => name !== ''),
      root: rootStack[rootStack.length - 1] ?? 'other',
      createdAt: anchor.createdAt,
      ...(anchor.iconDataUrl !== null ? { iconDataUrl: anchor.iconDataUrl } : {}),
    })
  }

  /** 任何标签都会结束当前文本捕获：这是 `<A>` / `<H3>` 未闭合时的兜底路径。 */
  const finalizeCapture = (): void => {
    const current = capture
    if (current === null) return
    capture = null
    const text = current.parts.join('')
    if (current.kind === 'anchor') {
      if (dlDepth > MAX_BOOKMARK_NESTING) {
        // 超深层内容已在上面的 openDl 里记过错误，这里只计数不重复报错。
        pendingAnchor = null
        ignoredCount += 1
        return
      }
      finalizeAnchor(text)
      return
    }
    // 书签栏根（PERSONAL_TOOLBAR_FOLDER="true"）不入栈：其直属条目 folder 为空串，
    // 与 JSON 导入 / 手动收藏的口径一致。`其他书签 / Other bookmarks` 在 Phase A
    // 暂保留标题作为前缀（Phase B 引入 root 列后再剥离）。
    const title = normalizeText(text)
    if (isToolbarRootHeading(current.attributes)) {
      pendingFolderName = null
      pendingRoot = 'toolbar'
      return
    }
    if (title === '其他书签' || title.toLowerCase() === 'other bookmarks') {
      pendingRoot = 'other'
      pendingFolderName = title || null
      return
    }
    pendingFolderName = title || null
    pendingRoot = null
  }

  const openDl = (): void => {
    dlDepth += 1
    if (dlDepth <= MAX_BOOKMARK_NESTING) {
      folderStack.push(pendingFolderName ?? '')
      const inherited = rootStack[rootStack.length - 1]
      rootStack.push(pendingRoot ?? inherited ?? 'other')
    } else if (!depthOverflowReported) {
      depthOverflowReported = true
      pushError(`书签文件夹嵌套超过 ${MAX_BOOKMARK_NESTING} 层，更深的内容已忽略`)
    }
    pendingFolderName = null
    pendingRoot = null
  }

  const closeDl = (): void => {
    if (dlDepth === 0) return
    dlDepth -= 1
    if (dlDepth < MAX_BOOKMARK_NESTING) {
      if (folderStack.length > 0) folderStack.pop()
      if (rootStack.length > 0) rootStack.pop()
    }
  }

  const startHeadingCapture = (attributes: ReadonlyMap<string, string>): void => {
    pendingFolderName = null
    capture = { kind: 'heading', parts: [], attributes }
  }

  const startAnchorCapture = (attributes: ReadonlyMap<string, string>, selfClosing: boolean): void => {
    // 上一个文件夹若没有子层（无 <DL>），到下一个 <A> 即告结束。
    pendingFolderName = null
    pendingAnchor = {
      href: attributes.get('href') ?? null,
      createdAt: parseAddDate(attributes.get('add_date')),
      iconDataUrl: sanitizeFaviconDataUrl(attributes.get('icon')),
    }
    if (selfClosing) {
      if (dlDepth > MAX_BOOKMARK_NESTING) {
        pendingAnchor = null
        ignoredCount += 1
        return
      }
      finalizeAnchor('')
      return
    }
    capture = { kind: 'anchor', parts: [] }
  }

  /**
   * 读取当前文本捕获。
   *
   * 用函数读取而不是直接 `capture !== null`：`capture` 只在闭包里被赋值，
   * TypeScript 的控制流分析看不到这些赋值，会把外层读取窄化成 `never`。
   */
  const readCapture = (): HtmlCapture | null => capture

  while (cursor < html.length) {
    const tagStart = html.indexOf('<', cursor)
    if (tagStart < 0) {
      readCapture()?.parts.push(html.slice(cursor))
      cursor = html.length
      break
    }
    if (tagStart > cursor) readCapture()?.parts.push(html.slice(cursor, tagStart))
    // Chrome 导出文件头部有一大段说明注释，整体跳过（注释里可能含伪标签）。
    if (html.startsWith('<!--', tagStart)) {
      const commentEnd = html.indexOf('-->', tagStart + 4)
      if (commentEnd < 0) {
        cursor = html.length
        break
      }
      cursor = commentEnd + 3
      continue
    }
    const tagEnd = findHtmlTagEnd(html, tagStart + 1)
    if (tagEnd < 0) {
      // 文件末尾残缺的 `<`，余下内容按文本处理。
      readCapture()?.parts.push(html.slice(tagStart))
      cursor = html.length
      break
    }
    const body = html.slice(tagStart + 1, tagEnd)
    cursor = tagEnd + 1
    if (body.startsWith('!') || body.startsWith('?')) continue
    const closing = body.startsWith('/')
    const tag = parseHtmlTag(closing ? body.slice(1) : body, closing)
    if (tag === null) {
      // 不是标签（标题里未转义的 `<`），按文本归还给当前捕获。
      readCapture()?.parts.push(html.slice(tagStart, cursor))
      continue
    }
    finalizeCapture()
    if (tag.name === 'dl') {
      if (tag.closing) closeDl()
      else openDl()
    } else if (tag.name === 'h3') {
      if (!tag.closing) startHeadingCapture(tag.attributes)
    } else if (tag.name === 'a') {
      if (!tag.closing) startAnchorCapture(tag.attributes, tag.selfClosing)
    } else if (tag.name === 'hr') {
      // 分隔线结束当前悬空文件夹名。
      pendingFolderName = null
    }
  }

  finalizeCapture()
  if (dlDepth > 0) {
    pushError('书签 HTML 存在未闭合的 <DL> 标签（已按容错处理，已解析条目仍然有效）')
  }
  if (allUrlsAlreadyCanonical && entries.length > 0) {
    VERIFIED_CANONICAL_PREFIX.set(entries, entries.length)
  }
  return { entries, ignoredCount, errors }
}

// ── Chrome `Bookmarks` JSON 解析 ─────────────────────────────────────────

/** Chrome 书签的三个根（JSON 里 root 节点名不算 folder）。 */
const CHROME_BOOKMARK_ROOT_KEYS = ['bookmark_bar', 'other', 'synced'] as const

type JsonRecord = Record<string, unknown>

function isJsonRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** `date_added`：Chrome 以「1601 起的微秒」字符串（老版本可能是 number）记录。 */
function parseChromeDateAdded(value: unknown): number | null {
  if (typeof value === 'string') {
    const rawLen = value.length
    if (rawLen === 0) return null
    const text = value.charCodeAt(0) > 32 && value.charCodeAt(rawLen - 1) > 32 ? value : value.trim()
    const len = text.length
    if (len <= 3 || len > 20) return null
    if (len <= 18) {
      const msEnd = len - 3
      let chromeMs = 0
      for (let i = 0; i < msEnd; i += 1) {
        const d = text.charCodeAt(i) - 48
        if (d < 0 || d > 9) return null
        chromeMs = chromeMs * 10 + d
      }
      for (let i = msEnd; i < len; i += 1) {
        const d = text.charCodeAt(i) - 48
        if (d < 0 || d > 9) return null
      }
      const unixMs = chromeMs - 11_644_473_600_000
      return unixMs > 0 && Number.isSafeInteger(unixMs) ? unixMs : null
    }
    for (let i = 0; i < len; i += 1) {
      const d = text.charCodeAt(i) - 48
      if (d < 0 || d > 9) return null
    }
    const millis = chromeTimeToUnixMs(BigInt(text))
    return millis > 0 ? millis : null
  }
  if (typeof value === 'number' || typeof value === 'bigint') {
    const millis = chromeTimeToUnixMs(value)
    return millis > 0 ? millis : null
  }
  return null
}

function rootForChromeKey(key: string): import('../store/types').BookmarkRoot {
  return key === 'bookmark_bar' ? 'toolbar' : 'other'
}

function parseChromeBookmarksJsonText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new GinkoError('INVALID_INPUT', `Chrome Bookmarks JSON 解析失败：${detail}`)
  }
}

/**
 * 解析 Chrome `Bookmarks` JSON（也接受已 `JSON.parse` 的对象）。
 *
 * - `roots.bookmark_bar` / `roots.other` / `roots.synced` 的节点名**不计入** folderPath；
 * - 缺少 `roots` 但顶层是对象时尽量解析：顶层 `bookmark_bar` / `other` / `synced`
 *   或带 `children` 的根节点都按根层级处理；
 * - 坏 JSON 文本 / 顶层不是对象 → 抛 `GinkoError('INVALID_INPUT')`；
 *   单个坏节点只记 `errors[]` 并跳过，不中断整体导入。
 */
export function parseChromeBookmarksJson(json: string | unknown): ParsedBookmarks {
  const value = typeof json === 'string' ? parseChromeBookmarksJsonText(json) : json
  if (!isJsonRecord(value)) {
    throw new GinkoError('INVALID_INPUT', 'Chrome Bookmarks JSON 顶层必须是对象')
  }

  const entries: ParsedBookmarkEntry[] = []
  const errors: ParsedBookmarkError[] = []
  let ignoredCount = 0
  let depthOverflowReported = false
  let allUrlsAlreadyCanonical = true

  const pushError = (message: string, context?: string): void => {
    errors.push(context === undefined ? { message } : { message, context })
  }

  /** 迭代统计子树里的 url 节点数（超深层整棵忽略时计入 ignoredCount；零递归、抗环与超深树）。 */
  const countUrlNodes = (rootNode: JsonRecord): number => {
    const visited = new WeakSet<object>()
    const stack: JsonRecord[] = [rootNode]
    let count = 0
    while (stack.length > 0) {
      const current = stack.pop()!
      if (visited.has(current)) continue
      visited.add(current)
      const children = Array.isArray(current.children) ? current.children : []
      const selfIsUrl = current.type === 'url' || (typeof current.url === 'string' && children.length === 0)
      if (selfIsUrl) count += 1
      for (const child of children) {
        if (isJsonRecord(child) && !visited.has(child)) stack.push(child)
      }
    }
    return count
  }

  const walkVisited = new WeakSet<object>()
  const indexStack: number[] = []

  const formatContext = (rootContext: string, extraIndex?: number): string => {
    let ctx = rootContext
    for (let i = 0; i < indexStack.length; i += 1) {
      ctx += `.children[${indexStack[i]!}]`
    }
    if (extraIndex !== undefined) ctx += `.children[${extraIndex}]`
    return ctx
  }

  const walkNode = (
    node: JsonRecord,
    parentPath: string[],
    rootContext: string,
    isRoot: boolean,
    root: import('../store/types').BookmarkRoot,
    depth: number,
  ): void => {
    const type = typeof node.type === 'string' ? node.type : ''
    const children = Array.isArray(node.children) ? node.children : null
    const looksLikeFolder = type === 'folder' || (type !== 'url' && children !== null)
    if (looksLikeFolder) {
      if (walkVisited.has(node)) return
      walkVisited.add(node)
      const rawName = typeof node.name === 'string' ? normalizeText(node.name) : ''
      const nextDepth = isRoot ? depth : depth + 1
      const folderPath = isRoot || rawName === '' ? parentPath : [...parentPath, rawName]
      if (nextDepth > MAX_BOOKMARK_NESTING || folderPath.length > MAX_BOOKMARK_NESTING) {
        if (!depthOverflowReported) {
          depthOverflowReported = true
          pushError(`书签文件夹嵌套超过 ${MAX_BOOKMARK_NESTING} 层，更深的内容已忽略`)
        }
        ignoredCount += countUrlNodes(node)
        return
      }
      if (children === null) return
      for (let index = 0; index < children.length; index += 1) {
        const child = children[index]
        if (!isJsonRecord(child)) {
          pushError('书签节点不是对象，已跳过', formatContext(rootContext, index))
          continue
        }
        indexStack.push(index)
        walkNode(child, folderPath, rootContext, false, root, nextDepth)
        indexStack.pop()
      }
      return
    }

    const rawUrl = typeof node.url === 'string' ? node.url : ''
    const url =
      rawUrl.length > 0 && (rawUrl.charCodeAt(0) <= 32 || rawUrl.charCodeAt(rawUrl.length - 1) <= 32)
        ? rawUrl.trim()
        : rawUrl
    const title = typeof node.name === 'string' ? normalizeText(node.name) : ''
    if (url === '') {
      if (type === 'url') {
        ignoredCount += 1
        pushError(
          'url 节点缺少 url 字段，已跳过',
          title === '' ? formatContext(rootContext) : truncateForContext(title),
        )
      } else {
        pushError('无法识别的书签节点（既无 url 也无 children），已跳过', formatContext(rootContext))
      }
      return
    }
    const fastCanonical = tryFastCanonicalHttpUrl(url)
    if (fastCanonical === null) {
      if (!isAllowedNavigationUrl(url)) {
        ignoredCount += 1
        return
      }
      allUrlsAlreadyCanonical = false
    } else if (fastCanonical !== url) {
      allUrlsAlreadyCanonical = false
    }
    entries.push({
      url,
      title: title === '' ? url : title,
      folderPath: parentPath,
      root,
      createdAt: parseChromeDateAdded(node.date_added),
    })
  }

  const roots = isJsonRecord(value.roots) ? value.roots : null
  if (roots !== null) {
    const knownKeys: string[] = CHROME_BOOKMARK_ROOT_KEYS.filter((key) => key in roots)
    const extraKeys = Object.keys(roots)
      .filter((key) => !(CHROME_BOOKMARK_ROOT_KEYS as readonly string[]).includes(key))
      .sort()
    const rootKeys = [...knownKeys, ...extraKeys]
    if (rootKeys.length === 0) {
      pushError('roots 对象为空，没有可导入的书签', 'roots')
    }
    for (const key of rootKeys) {
      const rootNode = roots[key]
      if (!isJsonRecord(rootNode)) {
        pushError('roots 下的根节点不是对象，已跳过', `roots.${key}`)
        continue
      }
      walkNode(rootNode, [], `roots.${key}`, true, rootForChromeKey(key), 0)
    }
  } else if (CHROME_BOOKMARK_ROOT_KEYS.some((key) => isJsonRecord(value[key]))) {
    // 容错：极少数工具会把三个根直接放在顶层（没有 roots 包装）。
    for (const key of CHROME_BOOKMARK_ROOT_KEYS) {
      const rootNode = value[key]
      if (isJsonRecord(rootNode)) walkNode(rootNode, [], key, true, rootForChromeKey(key), 0)
    }
  } else if (Array.isArray(value.children) || typeof value.url === 'string' || value.type === 'url') {
    // 容错：把顶层对象直接当作根节点（root 节点名不计入 folderPath）。
    walkNode(value, [], '$', true, 'other', 0)
  } else {
    pushError('未找到 roots 结构，也没有可解析的书签节点', '$')
  }

  if (allUrlsAlreadyCanonical && entries.length > 0) {
    VERIFIED_CANONICAL_PREFIX.set(entries, entries.length)
  }
  return { entries, ignoredCount, errors }
}

// ── 导入计划（解析结果 → 待落库书签行） ──────────────────────────────────

export type BookmarkImportPlanOptions = {
  parsed: ParsedBookmarks
  /** 导入目标身份。 */
  sessionId: string
  /** 目标身份已有书签 URL（用于跨批去重；调用方可用 `BookmarkStore.listBookmarkUrls`）。 */
  existingUrls: readonly string[]
  /** 当前时间（毫秒），用于缺省 createdAt 与默认 id 生成。 */
  now: number
  /** 注入 id 生成器（测试 / 确定性导入用）；默认 `newId('bm', now)`。 */
  idGenerator?: (now: number) => string
}

export type BookmarkImportPlan = {
  entries: BookmarkRecord[]
  /** 因与既有书签或本批前序条目 URL 重复而跳过的条数。 */
  duplicateCount: number
  /** 解析层记录的错误条数（传回结果面板）。 */
  errorCount: number
}

const defaultBookmarkIdGenerator = (now: number): string => newId('bm', now)

/** folderPath → 存储层 folder 字符串（多级用 `/` 连接；根为空串）。 */
function joinFolderPath(folderPath: readonly string[]): string {
  return folderPath
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .join('/')
}

/**
 * 把解析结果规划成可直接交给 `BookmarkStore.insertBookmark` 的行：
 * - 按 `normalizeUrlForCompare` 与既有 URL + 本批已接受 URL 去重；
 * - `folder` 为 folderPath 用 `/` 连接（根 = 空串）；
 * - `position` 按导入顺序在**同一 folder 内**从 0 递增；
 * - `createdAt` 优先用书签自身时间，缺失时回退 `now`。
 *
 * 本函数纯函数、不写库；调用方负责事务与用 `duplicateCount` / `errorCount` 出结果面板。
 */
export function planBookmarkImport(options: BookmarkImportPlanOptions): BookmarkImportPlan {
  const { parsed, sessionId, existingUrls, now } = options
  const generateId = options.idGenerator ?? defaultBookmarkIdGenerator

  const seenUrls = new Set<string>()
  for (const url of existingUrls) seenUrls.add(normalizeUrlForCompare(url))
  const nextPositionByFolder = new Map<string, number>()
  const entries: BookmarkRecord[] = []
  let duplicateCount = 0

  for (const entry of parsed.entries) {
    const compareKey = normalizeUrlForCompare(entry.url)
    if (seenUrls.has(compareKey)) {
      duplicateCount += 1
      continue
    }
    seenUrls.add(compareKey)
    const folder = joinFolderPath(entry.folderPath)
    const position = nextPositionByFolder.get(folder) ?? 0
    nextPositionByFolder.set(folder, position + 1)
    entries.push({
      id: generateId(now),
      sessionId,
      folder,
      title: entry.title,
      url: entry.url,
      position,
      createdAt: entry.createdAt ?? now,
    })
  }

  return { entries, duplicateCount, errorCount: parsed.errors.length }
}

// ── 树导入计划（schema v2）──────────────────────────────────────────────

const OTHER_ROOT_NAMES = new Set(['其他书签', 'other bookmarks'])

function isOtherRootName(name: string | undefined): boolean {
  return name !== undefined && OTHER_ROOT_NAMES.has(name.trim().toLowerCase())
}

export type BookmarkTreeImportPlanOptions = {
  parsed: ParsedBookmarks
  scope?: import('../store/types').BookmarkScope
  sessionId: string | null
  /** 目标作用域已有树节点（同父去重与文件夹复用）。 */
  existingNodes?: readonly import('../store/types').BookmarkNode[]
  now: number
  idGenerator?: (now: number) => string
}

export type BookmarkTreeImportPlan = {
  nodes: import('../store/types').NewBookmarkNode[]
  /** 同父重复 URL 跳过数。 */
  duplicates: number
  errorCount: number
  folderCount: number
  urlCount: number
  /** 按 origin 去重的安全光栅站点图标列表（用于导入时回填缺失缓存）。 */
  favicons: Array<{ origin: string; dataUrl: string }>
}

/**
 * 把解析结果规划为 `bookmark_nodes` 树：
 * - `toolbar` / `other` 双根；`other` 的源标题前缀（`其他书签`）在规划时剥离；
 * - 去重粒度 = 同一父文件夹内相同 URL（跨父允许重复）；
 * - 文件夹按路径复用（已有节点优先），节点按深度顺序输出以便外层依次插入。
 */
export function planBookmarkTreeImport(options: BookmarkTreeImportPlanOptions): BookmarkTreeImportPlan {
  const { parsed, now } = options
  const scope = options.scope ?? (options.sessionId === null ? 'global' : 'session')
  const sessionId = scope === 'global' ? null : options.sessionId
  const generateId = options.idGenerator ?? defaultBookmarkIdGenerator
  const existing = options.existingNodes ?? []

  type FolderSlot = {
    id: string
    nextPos: number
    smallUrls: string[] | null
    urlSet: Set<string> | null
  }

  const SMALL_URL_CAP = 48
  const folderKey = (root: string, path: readonly string[]): string =>
    path.length === 0 ? `${root}\x00` : `${root}\x00${path.join('\x00')}`

  const makeSlot = (id = ''): FolderSlot => ({ id, nextPos: 0, smallUrls: null, urlSet: null })
  const toolbarRootSlot: FolderSlot = makeSlot('')
  const otherRootSlot: FolderSlot = makeSlot('')
  const folderSlots = new Map<string, FolderSlot>([
    ['toolbar\x00', toolbarRootSlot],
    ['other\x00', otherRootSlot],
  ])

  const addSlotUrl = (slot: FolderSlot, normalizedUrl: string): boolean => {
    const set = slot.urlSet
    if (set !== null) {
      const prevSize = set.size
      set.add(normalizedUrl)
      return set.size !== prevSize
    }
    const list = slot.smallUrls
    if (list === null) {
      slot.smallUrls = [normalizedUrl]
      return true
    }
    const nLen = list.length
    const uLen = normalizedUrl.length
    const lastCh = uLen > 0 ? normalizedUrl.charCodeAt(uLen - 1) : -1
    for (let i = 0; i < nLen; i += 1) {
      const item = list[i]!
      if (item.length === uLen && (uLen === 0 || item.charCodeAt(uLen - 1) === lastCh) && item === normalizedUrl) {
        return false
      }
    }
    if (nLen < SMALL_URL_CAP) {
      list.push(normalizedUrl)
    } else {
      const upgraded = new Set<string>(list)
      upgraded.add(normalizedUrl)
      slot.urlSet = upgraded
      slot.smallUrls = null
    }
    return true
  }

  const getOrCreateSlot = (key: string, id = ''): FolderSlot => {
    let slot = folderSlots.get(key)
    if (slot === undefined) {
      slot = makeSlot(id)
      folderSlots.set(key, slot)
    } else if (id !== '' && slot.id === '') {
      slot.id = id
    }
    return slot
  }

  const nodes: import('../store/types').NewBookmarkNode[] = []
  const faviconsByOrigin = new Map<string, string>()
  let duplicateCount = 0
  let folderCount = 0
  let urlCount = 0

  if (existing.length > 0) {
    const existingById = new Map<string, import('../store/types').BookmarkNode>()
    for (let i = 0; i < existing.length; i += 1) {
      const n = existing[i]!
      if (n.kind === 'folder') existingById.set(n.id, n)
    }
    const existingFolderPathCache = new Map<string, string[]>()
    const existingSlotByNodeId = new Map<string, FolderSlot>()

    const getExistingFolderPath = (folderId: string): string[] => {
      if (folderId === '') return []
      const hit = existingFolderPathCache.get(folderId)
      if (hit !== undefined) return hit
      const folderNode = existingById.get(folderId)
      if (folderNode === undefined) return []
      const titles = pathOfNode(folderNode, existingById)
      existingFolderPathCache.set(folderId, titles)
      return titles
    }

    const resolveParentSlot = (root: import('../store/types').BookmarkRoot, parentId: string): FolderSlot => {
      if (parentId === '') return root === 'other' ? otherRootSlot : toolbarRootSlot
      const cached = existingSlotByNodeId.get(parentId)
      if (cached !== undefined) return cached
      const parentPath = getExistingFolderPath(parentId)
      const slot = getOrCreateSlot(folderKey(root, parentPath), parentId)
      existingSlotByNodeId.set(parentId, slot)
      return slot
    }

    for (let i = 0; i < existing.length; i += 1) {
      const node = existing[i]!
      const parentSlot = resolveParentSlot(node.root, node.parentId)
      if (node.position + 1 > parentSlot.nextPos) parentSlot.nextPos = node.position + 1
      if (node.kind === 'folder') {
        const selfPath = getExistingFolderPath(node.id)
        const selfSlot = getOrCreateSlot(folderKey(node.root, selfPath), node.id)
        existingSlotByNodeId.set(node.id, selfSlot)
      } else if (node.url !== null) {
        addSlotUrl(parentSlot, tryFastCanonicalHttpUrl(node.url) ?? normalizeUrlForCompare(node.url))
      }
    }
  }

  const folderRefCache = new WeakMap<readonly string[], { toolbar?: FolderSlot; other?: FolderSlot }>()

  const ensureFolderSlot = (
    root: import('../store/types').BookmarkRoot,
    path: readonly string[],
    key: string,
  ): FolderSlot => {
    const existingSlot = folderSlots.get(key)
    if (existingSlot !== undefined && existingSlot.id !== '') return existingSlot
    const parentPath = path.slice(0, -1)
    const parentSlot =
      parentPath.length === 0
        ? root === 'other'
          ? otherRootSlot
          : toolbarRootSlot
        : ensureFolderSlot(root, parentPath, folderKey(root, parentPath))
    const position = parentSlot.nextPos
    parentSlot.nextPos = position + 1
    const id = generateId(now)
    const slot = existingSlot ?? makeSlot(id)
    slot.id = id
    if (existingSlot === undefined) folderSlots.set(key, slot)
    folderCount += 1
    nodes.push({
      id,
      scope,
      sessionId,
      parentId: parentSlot.id,
      root,
      kind: 'folder',
      title: path[path.length - 1] ?? '',
      url: null,
      position,
      createdAt: now,
      updatedAt: now,
    })
    return slot
  }

  let lastFolderPath: readonly string[] | null = null
  let lastRoot: import('../store/types').BookmarkRoot | null = null
  let lastSlot: FolderSlot = toolbarRootSlot

  const resolveEntryFolderSlot = (
    root: import('../store/types').BookmarkRoot,
    folderPath: readonly string[],
  ): FolderSlot => {
    if (folderPath.length === 0) return root === 'other' ? otherRootSlot : toolbarRootSlot
    if (folderPath === lastFolderPath && root === lastRoot) return lastSlot
    let byRoot = folderRefCache.get(folderPath)
    let slot = byRoot?.[root]
    if (slot === undefined) {
      const key = folderKey(root, folderPath)
      slot = ensureFolderSlot(root, folderPath, key)
      if (byRoot === undefined) {
        byRoot = {}
        folderRefCache.set(folderPath, byRoot)
      }
      byRoot[root] = slot
    }
    lastFolderPath = folderPath
    lastRoot = root
    lastSlot = slot
    return slot
  }

  const parsedEntries = parsed.entries
  const verifiedPrefix = VERIFIED_CANONICAL_PREFIX.get(parsedEntries) ?? 0

  for (let i = 0; i < parsedEntries.length; i += 1) {
    const entry = parsedEntries[i]!
    if (entry.iconDataUrl !== undefined) {
      const origin = tryNormalizeOrigin(entry.url)
      if (origin !== null && !faviconsByOrigin.has(origin)) {
        faviconsByOrigin.set(origin, entry.iconDataUrl)
      }
    }
    const sourceRoot = entry.root ?? (isOtherRootName(entry.folderPath[0]) ? 'other' : 'toolbar')
    const folderPath =
      sourceRoot === 'other' && isOtherRootName(entry.folderPath[0]) ? entry.folderPath.slice(1) : entry.folderPath
    const slot = resolveEntryFolderSlot(sourceRoot, folderPath)
    const normalizedUrl =
      i < verifiedPrefix ? entry.url : (tryFastCanonicalHttpUrl(entry.url) ?? normalizeUrlForCompare(entry.url))
    if (!addSlotUrl(slot, normalizedUrl)) {
      duplicateCount += 1
      continue
    }
    const position = slot.nextPos
    slot.nextPos = position + 1
    urlCount += 1
    nodes.push({
      id: generateId(now),
      scope,
      sessionId,
      parentId: slot.id,
      root: sourceRoot,
      kind: 'url',
      title: entry.title,
      url: entry.url,
      position,
      createdAt: entry.createdAt ?? now,
      updatedAt: now,
    })
  }

  return {
    nodes,
    duplicates: duplicateCount,
    errorCount: parsed.errors.length,
    folderCount,
    urlCount,
    favicons: [...faviconsByOrigin.entries()].map(([origin, dataUrl]) => ({ origin, dataUrl })),
  }
}

/** 节点祖先路径（从根到自身；不含根虚拟层）。 */
function pathOfNode(
  node: import('../store/types').BookmarkNode,
  byId: ReadonlyMap<string, import('../store/types').BookmarkNode>,
): string[] {
  const path: string[] = []
  let current: import('../store/types').BookmarkNode | undefined = node
  const seen = new Set<string>()
  while (current !== undefined && !seen.has(current.id)) {
    seen.add(current.id)
    if (current.kind === 'folder' && current.title !== '') path.push(current.title)
    current = current.parentId === '' ? undefined : byId.get(current.parentId)
  }
  path.reverse()
  return path
}
