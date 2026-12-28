/**
 * 页面探针正文与标题大纲提取（`page_read`，纯逻辑，零 Electron / Node 依赖）。
 *
 * 纪律（decisions/0058、docs/design/02-control/mcp-protocol.md §3.3、security.md S1/I20）：
 * - 优先选取可见 `main`/`[role="main"]` 或唯一 `article`/`[role="article"]`，无则回退 `document.body`；
 * - 跳过 `script`/`style`/`noscript`/`template`/`nav`/`footer`（及 `role="navigation"`/`role="contentinfo"`）等噪音容器；
 * - 递归穿透开放 `ShadowRoot`；
 * - **S1/I20 硬脱敏**：隐藏域 `<input type="hidden">` 直接跳过；任何命中 `sensitivityOf(el) !== 'none'` 的元素或控件
 *   绝不把值或明文拼进 `content` 或 `headings`，原地替换为 `[REDACTED]`；
 * - `maxChars` 封顶 `PAGE_READ_MAX_CHARS`，准确回传 `truncated` 与 `omittedChars`。
 */
import { PAGE_READ_MAX_CHARS, type ProbeReadResult } from '@ginko/desktop-contracts'
import {
  extractTextExcluding,
  getComputedStyleCached,
  getTag,
  isElementInert,
  isElementNode,
  isElementVisible,
  isHiddenInput,
  normalizeText,
  sensitivityOf,
  visitComposedChildren,
} from './probe-dom'
import {
  safeChildNodes,
  safeDocumentBody,
  safeDocumentElement,
  safeGetAttribute,
  safeHasAttribute,
  safeNodeType,
  safeShadowRoot,
  safeTextContent,
} from './probe-safe-dom'

export type ReadOptions = {
  mode?: 'text' | 'outline'
  maxChars?: number
}

export type ReadMetadata = {
  docGen: string
  url: string
  origin: string
  title: string
}

const READ_MIN_MAX_CHARS = 256
const HEADING_MAX_CHARS = 200
const MAX_READ_HEADINGS = 200
const MAX_READ_DOM_DEPTH = 256
const TABLE_CELL_TAGS = new Set(['td', 'th'])

const READ_SKIP_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'head',
  'meta',
  'link',
  'title',
  'base',
  'svg',
  'canvas',
  'iframe',
  'object',
  'embed',
  'audio',
  'video',
  'param',
  'source',
  'track',
])

const READ_NOISE_TAGS = new Set(['nav', 'footer'])
const READ_NOISE_ROLES = new Set(['navigation', 'contentinfo'])

const FORM_CONTROL_TAGS = new Set(['input', 'textarea', 'select'])

const BLOCK_TAGS = new Set([
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'p',
  'div',
  'section',
  'article',
  'main',
  'header',
  'aside',
  'blockquote',
  'pre',
  'li',
  'ul',
  'ol',
  'dl',
  'dt',
  'dd',
  'tr',
  'table',
  'figcaption',
  'figure',
  'address',
  'details',
  'summary',
  'hr',
])

function headingLevelOf(element: Element): number | null {
  const tag = getTag(element)
  if (tag.length === 2 && tag[0] === 'h') {
    const level = Number(tag[1])
    if (level >= 1 && level <= 6) return level
  }
  const role = (safeGetAttribute(element, 'role') ?? '').trim().toLowerCase()
  if (role === 'heading') {
    const parsed = Number(safeGetAttribute(element, 'aria-level') ?? '2')
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 6) return parsed
    return 2
  }
  return null
}

function isNoiseContainer(element: Element): boolean {
  const tag = getTag(element)
  if (READ_NOISE_TAGS.has(tag)) return true
  const role = (safeGetAttribute(element, 'role') ?? '').trim().toLowerCase()
  return role !== '' && READ_NOISE_ROLES.has(role)
}

function findVisibleLandmarks(root: Element, win: Window, matcher: (el: Element) => boolean): Element[] {
  const matches: Element[] = []
  const visited = new Set<Element>()

  const walk = (element: Element, depth: number): void => {
    if (depth > MAX_READ_DOM_DEPTH) return
    if (visited.has(element)) return
    visited.add(element)
    const tag = getTag(element)
    if (READ_SKIP_TAGS.has(tag)) return
    if (isElementInert(element) || safeGetAttribute(element, 'aria-hidden') === 'true') return
    if (getComputedStyleCached(win, element).display === 'none') return

    if (matcher(element) && isElementVisible(element, win)) {
      matches.push(element)
      return
    }
    visitComposedChildren(element, (child) => walk(child, depth + 1))
  }

  walk(root, 0)
  return matches
}

function pickReadRoot(doc: Document, win: Window): Element | null {
  const fallback = safeDocumentBody(doc) ?? safeDocumentElement(doc)
  if (fallback === null) return null

  const mains = findVisibleLandmarks(fallback, win, (el) => {
    const tag = getTag(el)
    const role = (safeGetAttribute(el, 'role') ?? '').trim().toLowerCase()
    return tag === 'main' || role === 'main'
  })
  if (mains.length > 0) return mains[0]!

  const articles = findVisibleLandmarks(fallback, win, (el) => {
    const tag = getTag(el)
    const role = (safeGetAttribute(el, 'role') ?? '').trim().toLowerCase()
    return tag === 'article' || role === 'article'
  })
  if (articles.length === 1) return articles[0]!

  return fallback
}

function clampReadMaxChars(rawMaxChars: number | undefined): number {
  if (rawMaxChars === undefined || !Number.isFinite(rawMaxChars)) {
    return PAGE_READ_MAX_CHARS
  }
  return Math.min(PAGE_READ_MAX_CHARS, Math.max(READ_MIN_MAX_CHARS, Math.floor(rawMaxChars)))
}

function normalizeBodyOutput(chunks: string[]): string {
  const raw = chunks.join('')
  const lines = raw.split('\n').map((line) => line.replace(/[ \t\r\f\v]+/g, ' ').trim())
  const collapsed: string[] = []
  let consecutiveBlank = 0
  for (const line of lines) {
    if (line === '') {
      if (collapsed.length > 0 && consecutiveBlank === 0) {
        collapsed.push('')
      }
      consecutiveBlank += 1
      continue
    }
    consecutiveBlank = 0
    collapsed.push(line)
  }
  while (collapsed.length > 0 && collapsed[collapsed.length - 1] === '') {
    collapsed.pop()
  }
  return collapsed.join('\n')
}

function extractRootContent(
  root: Element,
  win: Window,
): { text: string; headings: Array<{ level: number; text: string }> } {
  const chunks: string[] = []
  const headings: Array<{ level: number; text: string }> = []
  const visited = new Set<Element>()

  const pushBlockBreak = (): void => {
    if (chunks.length > 0 && chunks[chunks.length - 1] !== '\n') {
      chunks.push('\n')
    }
  }

  const walkElement = (element: Element, isChosenRoot: boolean, depth: number): void => {
    if (depth > MAX_READ_DOM_DEPTH) return
    if (visited.has(element)) return
    visited.add(element)

    const tag = getTag(element)
    if (READ_SKIP_TAGS.has(tag)) return
    if (isHiddenInput(element)) return
    if (isElementInert(element) || safeGetAttribute(element, 'aria-hidden') === 'true') return
    if (!isChosenRoot && isNoiseContainer(element)) return

    const style = getComputedStyleCached(win, element) as CSSStyleDeclaration & { contentVisibility?: string }
    if (style.display === 'none' || style.contentVisibility === 'hidden') return
    if (safeGetAttribute(element, 'hidden') === 'until-found') return

    const selfVisible = style.visibility !== 'hidden' && style.visibility !== 'collapse'

    // S1/I20 硬脱敏：敏感元素 / 敏感控件整体替换为 `[REDACTED]`，绝不下钻读取明文或 value
    if (sensitivityOf(element) !== 'none') {
      const headingLevel = headingLevelOf(element)
      if (selfVisible) {
        if (headingLevel !== null) {
          if (headings.length < MAX_READ_HEADINGS) {
            headings.push({ level: headingLevel, text: '[REDACTED]' })
          }
          pushBlockBreak()
          chunks.push('[REDACTED]')
          pushBlockBreak()
        } else {
          if (BLOCK_TAGS.has(tag)) pushBlockBreak()
          chunks.push(' [REDACTED] ')
          if (BLOCK_TAGS.has(tag)) pushBlockBreak()
        }
      }
      return
    }

    // 非敏感表单控件（如 <select> 大量选项）不倾倒到正文中
    if (FORM_CONTROL_TAGS.has(tag)) return

    if (tag === 'br') {
      if (selfVisible) chunks.push('\n')
      return
    }

    const headingLevel = headingLevelOf(element)
    if (headingLevel !== null && selfVisible) {
      const headingText = normalizeText(extractTextExcluding(element, true, win, true)).slice(0, HEADING_MAX_CHARS)
      if (headingText !== '') {
        if (headings.length < MAX_READ_HEADINGS) {
          headings.push({ level: headingLevel, text: headingText })
        }
        pushBlockBreak()
        chunks.push(headingText)
        pushBlockBreak()
      }
      return
    }

    const isBlock = BLOCK_TAGS.has(tag)
    const isCell = TABLE_CELL_TAGS.has(tag)
    if (isBlock && selfVisible) pushBlockBreak()
    if (isCell && selfVisible) chunks.push(' ')

    // 闭合的 <details> 仅展示首个直接子 <summary>
    if (tag === 'details' && !safeHasAttribute(element, 'open')) {
      for (const child of safeChildNodes(element)) {
        if (isElementNode(child) && getTag(child) === 'summary') {
          walkElement(child, false, depth + 1)
          break
        }
      }
      if (isBlock && selfVisible) pushBlockBreak()
      return
    }

    // 先穿透开放 ShadowRoot，再遍历 Light DOM 子节点（保留文本节点与元素节点的文档序）
    const shadow = safeShadowRoot(element)
    if (shadow !== null) {
      for (const shadowChild of safeChildNodes(shadow)) {
        if (safeNodeType(shadowChild) === 3) {
          if (selfVisible) {
            const txt = safeTextContent(shadowChild)
            if (txt !== '') chunks.push(txt)
          }
        } else if (isElementNode(shadowChild)) {
          walkElement(shadowChild, false, depth + 1)
        }
      }
    }

    for (const child of safeChildNodes(element)) {
      if (safeNodeType(child) === 3) {
        if (selfVisible) {
          const txt = safeTextContent(child)
          if (txt !== '') chunks.push(txt)
        }
      } else if (isElementNode(child)) {
        walkElement(child, false, depth + 1)
      }
    }

    if (isCell && selfVisible) chunks.push(' ')
    if (isBlock && selfVisible) pushBlockBreak()
  }

  walkElement(root, true, 0)
  return {
    text: normalizeBodyOutput(chunks),
    headings,
  }
}

export function collectPageRead(
  doc: Document,
  win: Window,
  options: ReadOptions | undefined,
  meta: ReadMetadata,
): ProbeReadResult {
  const mode: 'text' | 'outline' = options?.mode === 'outline' ? 'outline' : 'text'
  const maxChars = clampReadMaxChars(options?.maxChars)

  const fallbackRoot = safeDocumentBody(doc) ?? safeDocumentElement(doc)
  const chosenRoot = pickReadRoot(doc, win)

  let extracted = chosenRoot !== null ? extractRootContent(chosenRoot, win) : { text: '', headings: [] }

  // 若选中的 main/article 恰好为空，优雅回退至 body
  if (
    extracted.text === '' &&
    extracted.headings.length === 0 &&
    chosenRoot !== null &&
    fallbackRoot !== null &&
    chosenRoot !== fallbackRoot
  ) {
    extracted = extractRootContent(fallbackRoot, win)
  }

  const fullContent =
    mode === 'outline' ? extracted.headings.map((h) => `${'#'.repeat(h.level)} ${h.text}`).join('\n') : extracted.text

  const truncated = fullContent.length > maxChars
  const content = truncated ? fullContent.slice(0, maxChars) : fullContent
  const omittedChars = truncated ? fullContent.length - maxChars : 0

  return {
    docGen: meta.docGen,
    url: meta.url,
    origin: meta.origin,
    title: meta.title,
    mode,
    content,
    headings: extracted.headings,
    truncated,
    omittedChars,
  }
}
