/**
 * 页面探针 DOM 检查、可见性过滤、Shadow DOM 递归与可动作性命中求解（纯逻辑，零 Electron / Node 依赖）。
 *
 * 纪律（security.md S1/S5、invariants I20/I22、docs/design/02-control/mcp-protocol.md）：
 * - 严禁 eval、严禁向页面 `window` 暴露任何属性、严禁把敏感元素明文流出；
 * - 敏感元素值恒为 `[REDACTED]`；遮挡者摘要同样过 `sensitivityOf` 判定。
 */
import type { ProbeResolveResult, ProbeSensitivity } from '@ginko/desktop-contracts'
import {
  safeChildNodes,
  safeDocumentBody,
  safeDocumentElement,
  safeElementChildren,
  safeElementFromPoint,
  safeGetAttribute,
  safeGetBoundingClientRect,
  safeGetElementById,
  safeGetRootNode,
  safeHasAttribute,
  safeIsConnected,
  safeNodeType,
  safeOwnerDocument,
  safeParentNode,
  safeQuerySelector,
  safeQuerySelectorAll,
  safeShadowHost,
  safeShadowRoot,
  safeTagName,
  safeTextContent,
} from './probe-safe-dom'

export type FocusMode = 'none' | 'focus' | 'select-all'

export type SnapshotMode = 'interactive' | 'full'

export type RectBox = {
  x: number
  y: number
  width: number
  height: number
}

export type OccludedBySummary = {
  tag: string
  role: string
  name: string
}

export type SnapshotCandidate = {
  element: Element
  forcedRole?: string
  truncatedChildren?: number
}

export type SnapshotCandidateWalkMeta = {
  sawOpenShadowRoot: boolean
  truncatedChildren?: number
}

export type CollectSnapshotCandidatesOptions = {
  rootElement?: Element
  maxDepth?: number
}

type ProbePassCache = {
  styles: WeakMap<Element, CSSStyleDeclaration>
  chainHidden: WeakMap<Element, boolean>
  sensitivity: WeakMap<Element, ProbeSensitivity>
  labelsByRoot: WeakMap<Document | ShadowRoot, Map<string, Element[]>>
}

let activePassCache: ProbePassCache | null = null

/**
 * 在单次只读探针遍历（snapshot / read / sensitive-rects / wait-check / find-text）周期内启用
 * `WeakMap` 记忆化，将深层 DOM 上的 `getComputedStyle`、祖先可见性上溯、`sensitivityOf` 与
 * `label[for]` 反查统一收敛到严格线性 `O(N)`，调用退出即释放。
 */
export function withProbePassCache<T>(fn: () => T): T {
  if (activePassCache !== null) return fn()
  activePassCache = {
    styles: new WeakMap(),
    chainHidden: new WeakMap(),
    sensitivity: new WeakMap(),
    labelsByRoot: new WeakMap(),
  }
  try {
    return fn()
  } finally {
    activePassCache = null
  }
}

export function getComputedStyleCached(win: Window, element: Element): CSSStyleDeclaration {
  if (activePassCache === null) return win.getComputedStyle(element)
  const cached = activePassCache.styles.get(element)
  if (cached !== undefined) return cached
  const computed = win.getComputedStyle(element)
  activePassCache.styles.set(element, computed)
  return computed
}

function lookupLabelsByForId(root: Document | ShadowRoot, id: string): Iterable<Element> | null {
  if (activePassCache === null) {
    return safeQuerySelectorAll(root, `label[for="${escapeCssIdent(id)}"]`)
  }
  let index = activePassCache.labelsByRoot.get(root)
  if (index === undefined) {
    index = new Map()
    const allLabels = safeQuerySelectorAll(root, 'label[for]')
    if (allLabels !== null) {
      for (const label of allLabels) {
        const forAttr = safeGetAttribute(label, 'for')
        if (forAttr === null || forAttr === '') continue
        let bucket = index.get(forAttr)
        if (bucket === undefined) {
          bucket = []
          index.set(forAttr, bucket)
        }
        bucket.push(label)
      }
    }
    activePassCache.labelsByRoot.set(root, index)
  }
  return index.get(id) ?? null
}

/** 敏感语义判定（control-plane §8 的最小覆盖集；非编辑容器排除纯布局 `*-card` 误判，表单/可编辑控件仍对任意 `card` 子串保持 fail-closed）。 */
const SENSITIVE_PATTERNS: Array<{ kind: ProbeSensitivity; pattern: RegExp }> = [
  { kind: 'password', pattern: /password|passwd|pwd|密码/i },
  { kind: 'otp', pattern: /otp|one-?time|verification|captcha|验证码|动态码|安全码/i },
  { kind: 'id', pattern: /id[-_ ]?card|identity|证件|身份证|护照/i },
  {
    kind: 'payment',
    pattern:
      /(?:credit|debit|bank|pay(?:ment)?)[-_ ]?card|card[-_ ]?(?:no|num|number|holder|cvv|cvc|exp|pin)|\bcvv\b|\bcvc\b|credit|pay|结算|支付|银行卡|卡号/i,
  },
  { kind: 'address', pattern: /address|地址|收货人|收件人/i },
  // 一次性令牌 / 会话凭据：隐藏域与预填文本都不得进快照（与「敏感元素值已脱敏」的承诺对齐）。
  {
    kind: 'secret',
    pattern:
      /token|secret|csrf|xsrf|authenticity|session[-_]?id|api[-_]?key|access[-_]?key|credential|bearer|jwt|passport/i,
  },
]

/** 遍历时直接剪枝的非渲染标签（不调 `getComputedStyle`）。 */
const SKIP_SUBTREE_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'head',
  'meta',
  'link',
  'title',
  'base',
  'param',
  'source',
  'track',
  'br',
  'hr',
  'wbr',
])

/** SVG 内部图形叶子标签：跳过 `cursor:pointer` 扫描，避免无谓的 `getComputedStyle` 放大。 */
const SVG_LEAF_TAGS = new Set([
  'path',
  'circle',
  'rect',
  'line',
  'polyline',
  'polygon',
  'ellipse',
  'g',
  'defs',
  'use',
  'symbol',
  'clippath',
  'mask',
  'lineargradient',
  'radialgradient',
  'stop',
  'tspan',
  'text',
  'textpath',
  'filter',
  'fegaussianblur',
  'feoffset',
  'feblend',
  'fecolormatrix',
  'pattern',
  'marker',
  'image',
])

/** 不应作为 `cursor:pointer` 可点容器整体收编的文档/列表/表格根标签。 */
const NON_CLICKABLE_CONTAINER_TAGS = new Set([
  'html',
  'body',
  'head',
  'form',
  'ul',
  'ol',
  'dl',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'colgroup',
  'fieldset',
  'iframe',
  'frame',
  'frameset',
])

/** 明确表达交互语义的 ARIA role（用于区分真正控件与 `dialog`/`navigation` 等容器 role）。 */
const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'option',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'slider',
  'spinbutton',
  'treeitem',
])

const NATIVE_INTERACTIVE_TAGS = new Set(['a', 'button', 'input', 'select', 'textarea'])

/** `'interactive'` 默认模式保留的轻量结构上下文（标题 / 表单标签 / 折叠摘要），避免被段落与表格单元格淹没。 */
const INTERACTIVE_CONTEXT_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'label', 'summary'])

const TEXT_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'li', 'td', 'th', 'label', 'summary'])

/** `'full'` 模式额外暴露的结构地标/容器标签（便于调用方获取容器 `ref` 后通过 `rootRef` 限定子树采集）。 */
const FULL_LANDMARK_TAGS = new Set([
  'dialog',
  'nav',
  'main',
  'section',
  'article',
  'aside',
  'form',
  'table',
  'ul',
  'ol',
])

const LANDMARK_CONTAINER_ROLES = new Set([
  'dialog',
  'alertdialog',
  'region',
  'navigation',
  'main',
  'form',
  'search',
  'tabpanel',
  'tablist',
  'menu',
  'menubar',
  'toolbar',
  'tree',
  'grid',
  'row',
  'group',
])

const CONTROL_TAGS = new Set(['input', 'textarea', 'select'])

/** HTML 规范中可与 `<label>` 关联的控件标签（防 `sensitivityOf` 在普通 div/span/td 上全树扫 `label[for]`）。 */
const LABELABLE_TAGS = new Set(['button', 'input', 'meter', 'output', 'progress', 'select', 'textarea'])

function escapeCssIdent(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value)
  }
  return value.replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`)
}

export function getTag(element: Element): string {
  return safeTagName(element).toLowerCase()
}

function getInputType(element: Element): string {
  return (safeGetAttribute(element, 'type') ?? 'text').toLowerCase()
}

export function isFileInput(element: Element): boolean {
  return getTag(element) === 'input' && getInputType(element) === 'file'
}

export function isHiddenInput(element: Element): boolean {
  return getTag(element) === 'input' && getInputType(element) === 'hidden'
}

export function isCheckboxOrRadio(element: Element): boolean {
  if (getTag(element) !== 'input') return false
  const type = getInputType(element)
  return type === 'checkbox' || type === 'radio'
}

export function isElementContentEditable(element: Element): boolean {
  const attr = safeGetAttribute(element, 'contenteditable')
  if (attr === 'true' || attr === '') return true
  if (attr === 'false') return false
  return Boolean((element as HTMLElement).isContentEditable)
}

function isContentEditableRoot(element: Element): boolean {
  const attr = safeGetAttribute(element, 'contenteditable')
  return attr === 'true' || attr === ''
}

const NON_TEXT_INPUT_TYPES = new Set([
  'checkbox',
  'radio',
  'button',
  'submit',
  'reset',
  'file',
  'image',
  'hidden',
  'range',
  'color',
])

export function isElementEditable(element: Element): boolean {
  const tag = getTag(element)
  if (tag === 'input') return !NON_TEXT_INPUT_TYPES.has(getInputType(element))
  return tag === 'textarea' || isElementContentEditable(element)
}

export function isElementInert(element: Element): boolean {
  return safeHasAttribute(element, 'inert') || Boolean((element as HTMLElement & { inert?: boolean }).inert)
}

/** 沿组合树上溯父节点：普通节点走 `parentNode`，`ShadowRoot` 跨越 `.host`。 */
export function getComposedParent(node: Node): Node | null {
  const parent = safeParentNode(node)
  if (parent !== null) return parent
  return safeShadowHost(node)
}

/** 组合树包含判定（可穿透 `ShadowRoot.host` 边界，带防环守卫）。 */
export function composedContains(ancestor: Node, descendant: Node): boolean {
  const visited = new Set<Node>()
  let current: Node | null = descendant
  while (current !== null && !visited.has(current)) {
    if (current === ancestor) return true
    visited.add(current)
    current = getComposedParent(current)
  }
  return false
}

export function isElementNode(node: Node | null): node is Element {
  if (node === null || typeof node !== 'object') return false
  return safeTagName(node as Element) !== ''
}

function getRootForQuery(element: Element): Document | ShadowRoot | null {
  const root = safeGetRootNode(element)
  if (root !== null && typeof (root as Document | ShadowRoot).querySelectorAll === 'function') {
    return root as Document | ShadowRoot
  }
  return safeOwnerDocument(element)
}

function getElementByIdInRoot(root: Document | ShadowRoot | null, id: string): Element | null {
  if (root === null || id === '') return null
  const byId = safeGetElementById(root as Document, id)
  if (byId !== null) return byId
  try {
    return safeQuerySelector(root, `#${escapeCssIdent(id)}`)
  } catch {
    return null
  }
}

/** 查找与表单控件关联的所有 `<label>`（同根 `label[for]` + 包裹祖先 `<label>` + 原生 `.labels`）。 */
export function findAssociatedLabels(element: Element): Element[] {
  const tag = getTag(element)
  if (!LABELABLE_TAGS.has(tag) && !tag.includes('-')) return []

  const results: Element[] = []
  const seen = new Set<Element>()
  const add = (candidate: Element | null | undefined): void => {
    if (candidate === null || candidate === undefined || seen.has(candidate)) return
    if (getTag(candidate) !== 'label') return
    seen.add(candidate)
    results.push(candidate)
  }

  const id = safeGetAttribute(element, 'id')
  if (id !== null && id !== '') {
    const root = getRootForQuery(element)
    if (root !== null) {
      try {
        const matched = lookupLabelsByForId(root, id)
        if (matched !== null) {
          for (const label of matched) {
            add(label)
          }
        }
      } catch {
        // 选择器异常时降级继续查祖先 label
      }
    }
  }

  const visitedParents = new Set<Node>([element])
  let cur: Node | null = safeParentNode(element)
  while (cur !== null && !visitedParents.has(cur)) {
    visitedParents.add(cur)
    if (isElementNode(cur) && getTag(cur) === 'label') {
      add(cur)
      break
    }
    cur = safeParentNode(cur)
  }

  const nativeLabels = (element as HTMLInputElement).labels
  if (
    nativeLabels !== null &&
    nativeLabels !== undefined &&
    typeof (nativeLabels as { length?: unknown }).length === 'number'
  ) {
    for (const label of Array.from(nativeLabels)) {
      add(label)
    }
  }

  return results
}

const MAX_DOM_WALK_DEPTH = 256

export function extractTextExcluding(
  node: Node,
  skipControls: boolean,
  win?: Window,
  redactSensitive = false,
  depth = 0,
): string {
  if (depth > MAX_DOM_WALK_DEPTH) return ''
  if (safeNodeType(node) === 3) {
    return safeTextContent(node)
  }
  if (isElementNode(node)) {
    const tag = getTag(node)
    if (SKIP_SUBTREE_TAGS.has(tag) || SVG_LEAF_TAGS.has(tag)) return ''
    if (skipControls && CONTROL_TAGS.has(tag)) return ''
    if (isElementInert(node) || safeGetAttribute(node, 'aria-hidden') === 'true') return ''
    if (win !== undefined) {
      const style = getComputedStyleCached(win, node)
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
        return ''
      }
    }
    if (redactSensitive && sensitivityOf(node) !== 'none') {
      return ' [REDACTED] '
    }
  }
  let acc = ''
  for (const child of safeChildNodes(node)) {
    acc += extractTextExcluding(child, skipControls, win, redactSensitive, depth + 1)
  }
  if (isElementNode(node) && acc.trim() === '') {
    const shadow = safeShadowRoot(node)
    if (shadow !== null) {
      for (const child of safeChildNodes(shadow)) {
        acc += extractTextExcluding(child, skipControls, win, redactSensitive, depth + 1)
      }
    }
  }
  return acc
}

export function normalizeText(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim()
}

export function sensitivityOf(element: Element): ProbeSensitivity {
  const cached = activePassCache?.sensitivity.get(element)
  if (cached !== undefined) return cached
  const computed = computeSensitivityOf(element)
  activePassCache?.sensitivity.set(element, computed)
  return computed
}

function computeSensitivityOf(element: Element): ProbeSensitivity {
  const tag = getTag(element)
  const type = (safeGetAttribute(element, 'type') ?? '').toLowerCase()
  const hints = [
    safeGetAttribute(element, 'type') ?? '',
    safeGetAttribute(element, 'name') ?? '',
    safeGetAttribute(element, 'id') ?? '',
    safeGetAttribute(element, 'autocomplete') ?? '',
    safeGetAttribute(element, 'placeholder') ?? '',
    safeGetAttribute(element, 'aria-label') ?? '',
  ].join(' ')
  if (tag === 'input' && type === 'password') {
    return 'password'
  }
  // 隐藏域常承载 CSRF / session / api key：值一律脱敏，也参与截图遮罩矩形。
  if (tag === 'input' && type === 'hidden') {
    return 'secret'
  }
  const editableControl = CONTROL_TAGS.has(tag) || isElementContentEditable(element)
  for (const { kind, pattern } of SENSITIVE_PATTERNS) {
    if (pattern.test(hints)) return kind
  }
  if (editableControl && /card/i.test(hints)) return 'payment'
  // 关联 label 文本（兼容 ShadowRoot 与包裹 label）
  for (const label of findAssociatedLabels(element)) {
    const labelText = normalizeText(extractTextExcluding(label, true))
    if (labelText === '') continue
    for (const { kind, pattern } of SENSITIVE_PATTERNS) {
      if (pattern.test(labelText)) return kind
    }
    if (editableControl && /card/i.test(labelText)) return 'payment'
  }
  const ariaAutocomplete = (safeGetAttribute(element, 'autocomplete') ?? '').toLowerCase()
  if (ariaAutocomplete.startsWith('cc-')) return 'payment'
  if (ariaAutocomplete === 'one-time-code') return 'otp'
  return 'none'
}

export function roleOf(element: Element, forcedRole?: string): string {
  const explicit = safeGetAttribute(element, 'role')
  if (explicit !== null && explicit.trim() !== '') return explicit.trim()
  if (forcedRole !== undefined && forcedRole !== '') return forcedRole
  const tag = getTag(element)
  switch (tag) {
    case 'a':
      return 'link'
    case 'button':
      return 'button'
    case 'input': {
      const type = getInputType(element)
      if (type === 'checkbox') return 'checkbox'
      if (type === 'radio') return 'radio'
      if (type === 'submit' || type === 'button' || type === 'reset') return 'button'
      if (type === 'search') return 'searchbox'
      return 'textbox'
    }
    case 'select':
      return 'combobox'
    case 'textarea':
      return 'textbox'
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6':
      return 'heading'
    case 'ul':
    case 'ol':
      return 'list'
    case 'li':
      return 'listitem'
    case 'table':
      return 'table'
    case 'dialog':
      return 'dialog'
    case 'nav':
      return 'navigation'
    case 'main':
      return 'main'
    case 'form':
      return 'form'
    case 'section':
      return 'region'
    case 'img':
      return 'img'
    default:
      return 'generic'
  }
}

export function accessibleName(element: Element, win?: Window): string {
  const ariaLabel = safeGetAttribute(element, 'aria-label')
  if (ariaLabel !== null && ariaLabel.trim() !== '') return ariaLabel.trim().slice(0, 120)

  const labelledBy = safeGetAttribute(element, 'aria-labelledby')
  if (labelledBy !== null && labelledBy.trim() !== '') {
    const root = getRootForQuery(element)
    const text = labelledBy
      .trim()
      .split(/\s+/)
      .map((id) => {
        const refEl = getElementByIdInRoot(root, id)
        if (refEl === null) return ''
        if (sensitivityOf(refEl) !== 'none') return '[REDACTED]'
        return normalizeText(extractTextExcluding(refEl, true, win, true))
      })
      .filter((part) => part !== '')
      .join(' ')
      .trim()
    if (text !== '') return text.slice(0, 120)
  }

  const tag = getTag(element)
  if (CONTROL_TAGS.has(tag)) {
    for (const label of findAssociatedLabels(element)) {
      if (sensitivityOf(label) !== 'none') return '[REDACTED]'
      const labelText = normalizeText(extractTextExcluding(label, true, win, true))
      if (labelText !== '') return labelText.slice(0, 120)
    }
    const placeholder = safeGetAttribute(element, 'placeholder')
    if (placeholder !== null && placeholder.trim() !== '') return placeholder.trim().slice(0, 120)
    const name = safeGetAttribute(element, 'name')
    if (name !== null && name.trim() !== '') return name.trim().slice(0, 120)
    const title = safeGetAttribute(element, 'title')
    if (title !== null && title.trim() !== '') return title.trim().slice(0, 120)
    return ''
  }

  if (tag === 'img') {
    const alt = safeGetAttribute(element, 'alt')
    if (alt !== null) return alt.trim().slice(0, 120)
    const title = safeGetAttribute(element, 'title')
    if (title !== null && title.trim() !== '') return title.trim().slice(0, 120)
    return ''
  }

  // 非表单控件自身命中敏感规则时，正文内容即敏感明文（如 contenteditable 卡号、OTP 标题、API Key 容器），原地脱敏（S1 / I20）
  if (sensitivityOf(element) !== 'none') {
    return '[REDACTED]'
  }

  const text = normalizeText(extractTextExcluding(element, true, win, true))
  if (text !== '') return text.slice(0, 120)

  const title = safeGetAttribute(element, 'title')
  if (title !== null && title.trim() !== '') return title.trim().slice(0, 120)

  return ''
}

export function valueOf(element: Element, sensitivity: ProbeSensitivity): string | undefined {
  if (sensitivity !== 'none') return '[REDACTED]'
  const tag = getTag(element)
  if (CONTROL_TAGS.has(tag)) {
    const value = (element as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement).value
    if (typeof value === 'string' && value !== '') return value.slice(0, 200)
  }
  return undefined
}

/**
 * 遮挡者脱敏摘要（S1 / I20 / 规格 0016 §4.2）：
 * - 遮挡节点本身敏感时 `name` 恒为 `[REDACTED]`；
 * - 遮挡容器（如无 `aria-label` 的 `role="dialog"`）内部存在敏感后代或 `aria-labelledby` 指向敏感节点时，
 *   对敏感目标/后代原地替换为 `[REDACTED]`，严禁将敏感明文拼进 `occludedBy.name`；
 * - 最长截断至 80 字符。
 */
export function extractOccludedBySummary(element: Element, win?: Window): OccludedBySummary {
  const tag = getTag(element)
  const role = roleOf(element)
  if (sensitivityOf(element) !== 'none') {
    return { tag, role, name: '[REDACTED]' }
  }

  const ariaLabel = safeGetAttribute(element, 'aria-label')
  if (ariaLabel !== null && ariaLabel.trim() !== '') {
    return { tag, role, name: ariaLabel.trim().slice(0, 80) }
  }

  const labelledBy = safeGetAttribute(element, 'aria-labelledby')
  if (labelledBy !== null && labelledBy.trim() !== '') {
    const root = getRootForQuery(element)
    const text = labelledBy
      .trim()
      .split(/\s+/)
      .map((id) => {
        const refEl = getElementByIdInRoot(root, id)
        if (refEl === null) return ''
        if (sensitivityOf(refEl) !== 'none') return '[REDACTED]'
        return normalizeText(extractTextExcluding(refEl, true, win, true))
      })
      .filter((part) => part !== '')
      .join(' ')
      .trim()
    if (text !== '') {
      return { tag, role, name: text.slice(0, 80) }
    }
  }

  if (CONTROL_TAGS.has(tag)) {
    for (const label of findAssociatedLabels(element)) {
      if (sensitivityOf(label) !== 'none') return { tag, role, name: '[REDACTED]' }
      const labelText = normalizeText(extractTextExcluding(label, true, win, true))
      if (labelText !== '') return { tag, role, name: labelText.slice(0, 80) }
    }
    const placeholder = safeGetAttribute(element, 'placeholder')
    if (placeholder !== null && placeholder.trim() !== '') return { tag, role, name: placeholder.trim().slice(0, 80) }
    const nameAttr = safeGetAttribute(element, 'name')
    if (nameAttr !== null && nameAttr.trim() !== '') return { tag, role, name: nameAttr.trim().slice(0, 80) }
  }

  if (tag === 'img') {
    const alt = safeGetAttribute(element, 'alt')
    if (alt !== null && alt.trim() !== '') {
      const altText = alt.trim()
      const altSensitive = SENSITIVE_PATTERNS.some(({ pattern }) => pattern.test(altText))
      return { tag, role, name: altSensitive ? '[REDACTED]' : altText.slice(0, 80) }
    }
  }

  const sanitizedText = normalizeText(extractTextExcluding(element, true, win, true))
  if (sanitizedText !== '') {
    return { tag, role, name: sanitizedText.slice(0, 80) }
  }

  const title = safeGetAttribute(element, 'title')
  if (title !== null && title.trim() !== '') {
    const titleText = title.trim()
    const titleSensitive = SENSITIVE_PATTERNS.some(({ pattern }) => pattern.test(titleText))
    return { tag, role, name: titleSensitive ? '[REDACTED]' : titleText.slice(0, 80) }
  }

  return { tag, role, name: '' }
}

/**
 * 判断元素是否可见：
 * - 排除自身或任意组合祖先为 `inert`、`aria-hidden="true"`、`display: none` 的节点；
 * - 排除 `visibility: hidden` / `collapse`（CSS 继承属性，支持子节点显式 `visibility: visible` 覆盖）；
 * - 排除零尺寸节点（`width <= 0 || height <= 0`）。
 */
function isChainHiddenCached(element: Element, win: Window, visited: Set<Node>): boolean {
  const cached = activePassCache?.chainHidden.get(element)
  if (cached !== undefined) return cached
  if (visited.has(element)) return false
  visited.add(element)
  let hidden =
    isElementInert(element) ||
    safeGetAttribute(element, 'aria-hidden') === 'true' ||
    getComputedStyleCached(win, element).display === 'none'
  if (!hidden) {
    let parent: Node | null = getComposedParent(element)
    while (parent !== null && !visited.has(parent)) {
      if (isElementNode(parent)) {
        hidden = isChainHiddenCached(parent, win, visited)
        break
      }
      visited.add(parent)
      parent = getComposedParent(parent)
    }
  }
  activePassCache?.chainHidden.set(element, hidden)
  return hidden
}

export function isElementVisible(element: Element, win: Window): boolean {
  if (!safeIsConnected(element)) return false
  const selfStyle = getComputedStyleCached(win, element)
  if (selfStyle.display === 'none') return false
  if (selfStyle.visibility === 'hidden' || selfStyle.visibility === 'collapse') return false
  if (isChainHiddenCached(element, win, new Set())) return false

  const rect = safeGetBoundingClientRect(element)
  return rect.width > 0 && rect.height > 0
}

function hasVisibleAssociatedLabel(element: Element, win: Window): boolean {
  for (const label of findAssociatedLabels(element)) {
    if (isElementVisible(label, win)) return true
  }
  return false
}

function isNativeInteractive(element: Element): boolean {
  const tag = getTag(element)
  if (tag === 'input' && getInputType(element) === 'hidden') return false
  return NATIVE_INTERACTIVE_TAGS.has(tag)
}

function isExplicitInteractive(element: Element): boolean {
  if (isNativeInteractive(element)) return true
  if (safeHasAttribute(element, 'onclick')) return true
  if (isContentEditableRoot(element)) return true
  const explicitRole = (safeGetAttribute(element, 'role') ?? '').trim().toLowerCase()
  if (explicitRole !== '' && INTERACTIVE_ROLES.has(explicitRole)) return true
  return false
}

function normalizeComparableName(name: string): string {
  return name.replace(/\s+/g, ' ').trim().toLowerCase()
}

function getDirectChildElements(container: Element | ShadowRoot): Element[] {
  return safeElementChildren(container)
}

export function visitComposedChildren(element: Element, visitor: (child: Element) => void): void {
  const shadow = safeShadowRoot(element)
  if (shadow !== null) {
    for (const shadowChild of getDirectChildElements(shadow)) {
      visitor(shadowChild)
    }
  }
  for (const lightChild of getDirectChildElements(element)) {
    visitor(lightChild)
  }
}

const WAIT_BLOCK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'br',
  'dd',
  'details',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'summary',
  'table',
  'td',
  'th',
  'tr',
  'ul',
])

export type SelectorQueryStatus = 'matched' | 'not_matched' | 'invalid_selector'

/**
 * 穿透开放 `ShadowRoot` 查询是否存在匹配 `selector` 的可见元素（决策 `0060`）。
 * 区分未命中（`'not_matched'`）与选择器语法非法（`'invalid_selector'`），防止 `selectorGone` 误成功。
 */
export function querySelectorVisibleDeep(doc: Document, win: Window, selector: string): SelectorQueryStatus {
  const checkRoot = (root: Document | ShadowRoot): SelectorQueryStatus => {
    let matched: Iterable<Element> | null
    try {
      matched = safeQuerySelectorAll(root, selector)
    } catch {
      return 'invalid_selector'
    }
    if (matched === null) return 'not_matched'
    for (const el of matched) {
      if (isElementVisible(el, win)) return 'matched'
    }
    return 'not_matched'
  }

  const rootStatus = checkRoot(doc)
  if (rootStatus !== 'not_matched') return rootStatus
  const start = safeDocumentElement(doc) ?? safeDocumentBody(doc)
  if (start === null || start === undefined) return 'not_matched'

  const visited = new Set<Element>()
  const stack: Element[] = [start]
  while (stack.length > 0) {
    const el = stack.pop()!
    if (visited.has(el)) continue
    visited.add(el)
    const shadow = safeShadowRoot(el)
    if (shadow !== null) {
      const shadowStatus = checkRoot(shadow)
      if (shadowStatus !== 'not_matched') return shadowStatus
    }
    visitComposedChildren(el, (child) => {
      if (!visited.has(child)) stack.push(child)
    })
  }
  return 'not_matched'
}

/**
 * 穿透开放 `ShadowRoot` 收集当前帧内全部可见文本（决策 `0060`）：
 * - 行内节点直接拼接、块级边界插入空格并统一空白归一化（避免 `Hello <b>World</b>!` 被拆出多余空格）；
 * - 跳过 `script`/`style`/`noscript`/`template`/`textarea`、未选中 `<option>`、闭合 `<details>` 的非 `<summary>` 子树、
 *   `display:none`、`content-visibility:hidden`、`inert`、`aria-hidden="true"` 与 `visibility:hidden`。
 */
export function collectVisibleTextDeep(doc: Document, win: Window): string {
  const root = safeDocumentBody(doc) ?? safeDocumentElement(doc)
  if (root === null || root === undefined) return ''
  const chunks: string[] = []
  const MAX_DEPTH = 256

  const walk = (node: Node, parentVisible: boolean, depth: number): void => {
    if (depth > MAX_DEPTH) return
    if (safeNodeType(node) === 3) {
      if (parentVisible) {
        const text = safeTextContent(node)
        if (text !== '') chunks.push(text)
      }
      return
    }
    if (!isElementNode(node)) return
    const tag = getTag(node)
    if (SKIP_SUBTREE_TAGS.has(tag) || tag === 'textarea') return
    if (tag === 'option' && !(node as HTMLOptionElement).selected) return
    if (isElementInert(node)) return
    if (safeGetAttribute(node, 'aria-hidden') === 'true') return
    const style = getComputedStyleCached(win, node) as CSSStyleDeclaration & { contentVisibility?: string }
    if (style.display === 'none' || style.contentVisibility === 'hidden') return
    if (safeGetAttribute(node, 'hidden') === 'until-found') return
    const selfVisible = style.visibility !== 'hidden' && style.visibility !== 'collapse'
    const isBlock = WAIT_BLOCK_TAGS.has(tag)
    if (isBlock) chunks.push(' ')

    // 闭合的 <details> 仅展示首个直接子 <summary>
    if (tag === 'details' && !safeHasAttribute(node, 'open')) {
      for (const child of safeChildNodes(node)) {
        if (isElementNode(child) && getTag(child) === 'summary') {
          walk(child, selfVisible, depth + 1)
          break
        }
      }
      if (isBlock) chunks.push(' ')
      return
    }

    const shadow = safeShadowRoot(node)
    if (shadow !== null) {
      for (const child of safeChildNodes(shadow)) {
        walk(child, selfVisible, depth + 1)
      }
    }
    for (const child of safeChildNodes(node)) {
      walk(child, selfVisible, depth + 1)
    }
    if (isBlock) chunks.push(' ')
  }

  walk(root, true, 0)
  return normalizeText(chunks.join(''))
}

/** 在已剪枝的 `display:none` / `aria-hidden="true"` 子树内挽救非 `inert` 的 `<input type="file">` 隐藏真身。 */
function rescueHiddenFileInputs(
  root: Element,
  visited: Set<Element>,
  out: SnapshotCandidate[],
  maxRemainingDepth = MAX_DOM_WALK_DEPTH,
): void {
  const stack: Array<{ el: Element; depth: number }> = [{ el: root, depth: 0 }]
  while (stack.length > 0) {
    const { el: cur, depth } = stack.pop()!
    if (visited.has(cur)) continue
    visited.add(cur)
    const tag = getTag(cur)
    if (SKIP_SUBTREE_TAGS.has(tag)) continue
    if (isElementInert(cur)) continue
    if (isFileInput(cur)) {
      out.push({ element: cur })
      continue
    }
    if (depth >= maxRemainingDepth) continue
    const children: Element[] = []
    visitComposedChildren(cur, (child) => children.push(child))
    for (let i = children.length - 1; i >= 0; i -= 1) {
      stack.push({ el: children[i]!, depth: depth + 1 })
    }
  }
}

function inspectStrictAncestorsVisibility(
  element: Element,
  win: Window,
): 'visible' | 'inert' | 'hidden_or_aria_hidden' {
  const visited = new Set<Node>([element])
  let cur: Node | null = getComposedParent(element)
  while (cur !== null && !visited.has(cur)) {
    visited.add(cur)
    if (isElementNode(cur)) {
      if (isElementInert(cur)) return 'inert'
      if (safeGetAttribute(cur, 'aria-hidden') === 'true' || getComputedStyleCached(win, cur).display === 'none') {
        return 'hidden_or_aria_hidden'
      }
    }
    cur = getComposedParent(cur)
  }
  return 'visible'
}

function countTraversableComposedChildren(element: Element): number {
  let count = 0
  visitComposedChildren(element, (child) => {
    const childTag = getTag(child)
    if (SKIP_SUBTREE_TAGS.has(childTag) || SVG_LEAF_TAGS.has(childTag)) return
    if (isElementInert(child) || isHiddenInput(child)) return
    count += 1
  })
  return count
}

/**
 * 递归遍历文档（或 `options.rootElement` 指定子树）与开放 ShadowRoot，按「可交互元素优先、其次文本上下文」的文档序收集快照候选节点：
 * - `mode === 'interactive'`（默认）：交互元素 + 轻量定位上下文（`h1`–`h6` / `label` / `summary`），避免被段落与表格淹没；
 * - `mode === 'full'`：交互元素 + 全部可见文本块（`TEXT_TAGS`）与结构地标容器；
 * - `options.maxDepth`：限制相对根节点的最大遍历深度（正整数），并在触顶节点与 `meta.truncatedChildren` 上标注未展开子元素数量；
 * - 过滤不可见（`display:none` / `visibility:hidden` / `inert` / `aria-hidden="true"` / 零尺寸），
 *   保留 `<input type="file">` 隐藏真身与带可见 `<label>` 的原生 `checkbox`/`radio`；
 * - 补扫 `cursor: pointer` 且不包裹子级可交互元素的可见容器（跳过脚本/样式/SVG 叶子与已交互子树）；
 * - 去重仅包裹单一同名可交互子节点的重复包装层。
 */
export function collectSnapshotCandidates(
  doc: Document,
  win: Window,
  mode: SnapshotMode = 'interactive',
  meta?: SnapshotCandidateWalkMeta,
  options?: CollectSnapshotCandidatesOptions,
): SnapshotCandidate[] {
  const customRoot = options?.rootElement
  const root = customRoot ?? safeDocumentBody(doc) ?? safeDocumentElement(doc)
  if (root === null) return []

  const depthLimit =
    options?.maxDepth !== undefined && Number.isInteger(options.maxDepth) && options.maxDepth >= 1
      ? Math.min(MAX_DOM_WALK_DEPTH, options.maxDepth)
      : undefined

  const visited = new Set<Element>()
  if (customRoot !== undefined) {
    const ancestorState = inspectStrictAncestorsVisibility(customRoot, win)
    if (ancestorState === 'inert') return []
    if (ancestorState === 'hidden_or_aria_hidden') {
      const rescued: SnapshotCandidate[] = []
      rescueHiddenFileInputs(customRoot, visited, rescued, depthLimit ?? MAX_DOM_WALK_DEPTH)
      return rescued
    }
  }

  const isContextCandidate = (element: Element, tag: string): boolean => {
    if (mode !== 'full') return INTERACTIVE_CONTEXT_TAGS.has(tag)
    if (TEXT_TAGS.has(tag) || FULL_LANDMARK_TAGS.has(tag)) return true
    const explicitRole = (safeGetAttribute(element, 'role') ?? '').trim().toLowerCase()
    return explicitRole !== '' && LANDMARK_CONTAINER_ROLES.has(explicitRole)
  }

  const textCandidates: Element[] = []
  const truncatedByElement = new Map<Element, number>()
  const recordTruncated = (cut: number): void => {
    if (cut > 0 && meta !== undefined) {
      meta.truncatedChildren = (meta.truncatedChildren ?? 0) + cut
    }
  }

  const walk = (
    element: Element,
    insideInteractive: boolean,
    insidePointerCandidate: boolean,
    targetTexts: Element[],
    depth: number,
  ): SnapshotCandidate[] => {
    if (depth > MAX_DOM_WALK_DEPTH) return []
    if (visited.has(element)) return []
    if (meta !== undefined && !meta.sawOpenShadowRoot && safeShadowRoot(element) !== null) {
      meta.sawOpenShadowRoot = true
    }
    const tag = getTag(element)
    if (SKIP_SUBTREE_TAGS.has(tag) || SVG_LEAF_TAGS.has(tag)) {
      visited.add(element)
      return []
    }
    if (isElementInert(element)) {
      visited.add(element)
      return []
    }
    // 保留 <input type="file"> 隐藏真身（供受控上传触发 NEEDS_HUMAN）
    if (isFileInput(element)) {
      visited.add(element)
      return [{ element }]
    }
    // 敏感隐藏域不挤占交互快照（继续进 collectLiveSensitiveRects）
    if (isHiddenInput(element)) {
      visited.add(element)
      return []
    }
    const remainingDepth = depthLimit !== undefined ? Math.max(0, depthLimit - depth) : MAX_DOM_WALK_DEPTH
    // aria-hidden="true" 容器剪枝，但挽救内部非 inert 的 <input type="file">
    if (safeGetAttribute(element, 'aria-hidden') === 'true') {
      const rescued: SnapshotCandidate[] = []
      rescueHiddenFileInputs(element, visited, rescued, remainingDepth)
      return rescued
    }

    const style = getComputedStyleCached(win, element)

    // display:none 容器剪枝；例外：自身为带可见 <label> 的 checkbox/radio，或子树内有 <input type="file">
    if (style.display === 'none') {
      if (isCheckboxOrRadio(element) && hasVisibleAssociatedLabel(element, win)) {
        visited.add(element)
        return [{ element }]
      }
      const rescued: SnapshotCandidate[] = []
      rescueHiddenFileInputs(element, visited, rescued, remainingDepth)
      return rescued
    }

    visited.add(element)

    const rect = safeGetBoundingClientRect(element)
    const selfVisible =
      style.visibility !== 'hidden' && style.visibility !== 'collapse' && rect.width > 0 && rect.height > 0

    // 原生 checkbox/radio 被零尺寸或 visibility:hidden 样式化替身隐藏、但关联 <label> 可见时保留进快照
    if (!selfVisible && isCheckboxOrRadio(element) && hasVisibleAssociatedLabel(element, win)) {
      return [{ element }]
    }

    const atMaxDepth = depthLimit !== undefined && depth >= depthLimit

    // 1) 原生或显式 ARIA 可交互元素
    if (selfVisible && isExplicitInteractive(element)) {
      if (CONTROL_TAGS.has(tag)) {
        return [{ element }]
      }
      if (atMaxDepth) {
        const cut = countTraversableComposedChildren(element)
        recordTruncated(cut)
        return [{ element, ...(cut > 0 ? { truncatedChildren: cut } : {}) }]
      }
      const childInteractives: SnapshotCandidate[] = []
      visitComposedChildren(element, (child) => {
        childInteractives.push(...walk(child, true, true, targetTexts, depth + 1))
      })

      if (childInteractives.length === 1) {
        const onlyChild = childInteractives[0]!
        const outerName = normalizeComparableName(accessibleName(element, win))
        const innerName = normalizeComparableName(accessibleName(onlyChild.element, win))
        if (outerName !== '' && outerName === innerName) {
          const outerNative = isNativeInteractive(element)
          const innerNative = isNativeInteractive(onlyChild.element)
          // 若外层是原生控件而内层不是（如 `<button><span role="button">Save</span></button>`），保留外层原生控件
          if (outerNative && !innerNative) {
            return [
              {
                element,
                ...(onlyChild.truncatedChildren !== undefined
                  ? { truncatedChildren: onlyChild.truncatedChildren }
                  : {}),
              },
            ]
          }
          // 否则跳过外层重复包装，保留内层唯一可交互节点
          return childInteractives
        }
      }

      return [{ element }, ...childInteractives]
    }

    // 2) `cursor: pointer` 可点容器补扫（跳过非容器根标签、关联控件的 <label for>、已交互子树与外层 pointer 候选子树）
    const canPromotePointer =
      selfVisible &&
      !insideInteractive &&
      !insidePointerCandidate &&
      style.cursor === 'pointer' &&
      !NON_CLICKABLE_CONTAINER_TAGS.has(tag) &&
      !(tag === 'label' && safeHasAttribute(element, 'for'))

    if (canPromotePointer) {
      if (atMaxDepth) {
        const cut = countTraversableComposedChildren(element)
        recordTruncated(cut)
        const explicitRole = (safeGetAttribute(element, 'role') ?? '').trim()
        return [
          {
            element,
            ...(explicitRole === '' ? { forcedRole: 'button' } : {}),
            ...(cut > 0 ? { truncatedChildren: cut } : {}),
          },
        ]
      }
      const childInteractives: SnapshotCandidate[] = []
      const deferredTexts: Element[] = []
      visitComposedChildren(element, (child) => {
        childInteractives.push(...walk(child, false, true, deferredTexts, depth + 1))
      })
      if (childInteractives.length === 0) {
        const explicitRole = (safeGetAttribute(element, 'role') ?? '').trim()
        return [{ element, ...(explicitRole === '' ? { forcedRole: 'button' } : {}) }]
      }
      // 包裹了子级可交互元素：不把外层容器当可点按钮，同时保留其内部的标题/上下文节点不被吞掉
      targetTexts.push(...deferredTexts)
      return childInteractives
    }

    // 3) 非交互元素：若当前元素通过显式非 pointer 样式重置了继承光标（如可点遮罩内的 cursor:default 弹窗体），
    //    则解除 pointer 继承抑制，确保内部独立的 cursor:pointer 按钮与文本块不会被静默吞掉。
    const stillInPointer = insidePointerCandidate && style.cursor === 'pointer'
    if (selfVisible && isContextCandidate(element, tag)) {
      if (!stillInPointer) {
        textCandidates.push(element)
      } else if (targetTexts !== textCandidates) {
        targetTexts.push(element)
      }
    }

    if (atMaxDepth) {
      const cut = countTraversableComposedChildren(element)
      if (cut > 0) {
        truncatedByElement.set(element, cut)
        recordTruncated(cut)
      }
      return []
    }

    const childInteractives: SnapshotCandidate[] = []
    visitComposedChildren(element, (child) => {
      childInteractives.push(...walk(child, insideInteractive, stillInPointer, targetTexts, depth + 1))
    })
    return childInteractives
  }

  const interactiveCandidates = walk(root, false, false, textCandidates, 0)
  const interactiveSet = new Set<Element>(interactiveCandidates.map((item) => item.element))
  const combined: SnapshotCandidate[] = [...interactiveCandidates]
  for (const textEl of textCandidates) {
    if (!interactiveSet.has(textEl)) {
      const cut = truncatedByElement.get(textEl)
      combined.push(cut !== undefined && cut > 0 ? { element: textEl, truncatedChildren: cut } : { element: textEl })
    }
  }
  return combined
}

/** 实时扫描当前文档与开放 ShadowRoot 中所有敏感元素视口矩形（包含 `<input type="hidden">` 及任意展示容器）。 */
export function collectSensitiveRects(doc: Document, win?: Window): RectBox[] {
  const root = safeDocumentBody(doc) ?? safeDocumentElement(doc)
  if (root === null) return []
  const rects: RectBox[] = []
  const seen = new Set<Element>()

  const stack: Element[] = [root]
  while (stack.length > 0) {
    const element = stack.pop()!
    if (seen.has(element)) continue
    seen.add(element)
    const tag = getTag(element)
    if (SKIP_SUBTREE_TAGS.has(tag)) continue

    const hiddenInput = isHiddenInput(element)
    if (!hiddenInput && win !== undefined) {
      if (getComputedStyleCached(win, element).display === 'none') {
        // 隐藏容器内仍可能存在 `<input type="hidden">`，需继续检查子树但跳过自身遮罩
        const children: Element[] = []
        visitComposedChildren(element, (child) => children.push(child))
        for (let i = children.length - 1; i >= 0; i -= 1) {
          stack.push(children[i]!)
        }
        continue
      }
    }

    if (hiddenInput || sensitivityOf(element) !== 'none') {
      const rect = safeGetBoundingClientRect(element)
      if (hiddenInput || (rect.width > 0 && rect.height > 0)) {
        rects.push({ x: rect.x, y: rect.y, width: rect.width, height: rect.height })
      }
    }

    const children: Element[] = []
    visitComposedChildren(element, (child) => children.push(child))
    for (let i = children.length - 1; i >= 0; i -= 1) {
      stack.push(children[i]!)
    }
  }

  return rects
}

/** 穿透开放 `ShadowRoot` 的 `elementFromPoint`：循环下钻至最深命中节点。 */
export function deepElementFromPoint(doc: Document, x: number, y: number): Element | null {
  const firstHit = safeElementFromPoint(doc, x, y)
  if (firstHit === undefined || firstHit === null) return null
  let hit: Element = firstHit
  const visited = new Set<Element>()
  while (!visited.has(hit)) {
    visited.add(hit)
    const shadow = safeShadowRoot(hit)
    if (shadow === null) break
    const inner = safeElementFromPoint(shadow, x, y)
    if (inner === undefined || inner === null || inner === hit) break
    hit = inner
  }
  return hit
}

/** 命中测试判定：仅当命中目标自身或其组合后代时视为未遮挡（命中父容器/body 等祖先说明目标不可点，判遮挡）。 */
export function isHitOnTarget(target: Element, hit: Element | null): boolean {
  if (hit === null) return false
  if (hit === target) return true
  return composedContains(target, hit)
}

/** 按 `focusMode` 聚焦元素：`select-all` 用于 `fill` 覆盖，`focus` 用于 `type` 追加（光标置尾）。 */
export function applyFocusMode(element: Element, doc: Document, win: Window, mode: FocusMode): void {
  if (mode === 'none') return
  const htmlEl = element as HTMLElement
  if (typeof htmlEl.focus === 'function') htmlEl.focus()

  const tag = getTag(element)
  if (tag === 'input' || tag === 'textarea') {
    const input = element as HTMLInputElement | HTMLTextAreaElement
    if (mode === 'select-all') {
      if (typeof input.select === 'function') {
        try {
          input.select()
        } catch {
          // 部分输入类型不支持 select
        }
      }
    } else if (mode === 'focus') {
      const len = typeof input.value === 'string' ? input.value.length : 0
      try {
        if (typeof input.setSelectionRange === 'function') {
          input.setSelectionRange(len, len)
        } else {
          input.selectionStart = len
          input.selectionEnd = len
        }
      } catch {
        // email / number 等输入类型不支持 selectionRange
      }
    }
    return
  }

  if (isElementContentEditable(element) && typeof doc.createRange === 'function') {
    try {
      const range = doc.createRange()
      range.selectNodeContents(element)
      if (mode === 'focus') {
        range.collapse(false)
      }
      const sel = typeof win.getSelection === 'function' ? win.getSelection() : null
      sel?.removeAllRanges()
      sel?.addRange(range)
    } catch {
      // 忽略选区异常
    }
  }
}

/**
 * 求解目标元素可动作性：
 * 1. 滚入视口；
 * 2. 检查可见性与穿透开放 Shadow DOM 的 `elementFromPoint` 命中链；
 * 3. 仅在确认 `!zeroSize && !occluded` 后才执行聚焦/选区变更，避免不可操作目标窃取焦点或触发 `blur`；
 * 4. 原生 `checkbox`/`radio` 零尺寸或被样式化替身遮挡时，回退至可见且未遮挡的关联 `<label>`。
 */
export function resolveElementActionability(
  element: Element,
  doc: Document,
  win: Window,
  focusMode: FocusMode,
): ProbeResolveResult {
  if (typeof element.scrollIntoView === 'function') {
    element.scrollIntoView({ block: 'center', inline: 'center' })
  }

  const rect = safeGetBoundingClientRect(element)
  const visible = isElementVisible(element, win)
  const cx = rect.x + rect.width / 2
  const cy = rect.y + rect.height / 2
  const viewportW = typeof win.innerWidth === 'number' ? win.innerWidth : 0
  const viewportH = typeof win.innerHeight === 'number' ? win.innerHeight : 0
  const outsideViewport = (viewportW > 0 && (cx < 0 || cx > viewportW)) || (viewportH > 0 && (cy < 0 || cy > viewportH))
  const zeroSize = !visible || rect.width <= 0 || rect.height <= 0 || outsideViewport
  let occluded = false
  let hit: Element | null = null

  if (!zeroSize) {
    const rawHit = safeElementFromPoint(doc, cx, cy)
    if (rawHit !== undefined) {
      hit = deepElementFromPoint(doc, cx, cy)
      if (!isHitOnTarget(element, hit)) {
        occluded = true
      }
    }
  }

  // 原生 checkbox / radio `<label>` 兜底
  if (isCheckboxOrRadio(element) && (zeroSize || occluded)) {
    for (const label of findAssociatedLabels(element)) {
      if (!isElementVisible(label, win)) continue
      if (typeof label.scrollIntoView === 'function') {
        label.scrollIntoView({ block: 'center', inline: 'center' })
      }
      const labelRect = safeGetBoundingClientRect(label)
      if (labelRect.width <= 0 || labelRect.height <= 0) continue
      const lcx = labelRect.x + labelRect.width / 2
      const lcy = labelRect.y + labelRect.height / 2
      const labelOutsideViewport =
        (viewportW > 0 && (lcx < 0 || lcx > viewportW)) || (viewportH > 0 && (lcy < 0 || lcy > viewportH))
      if (labelOutsideViewport) continue
      const rawLabelHit = safeElementFromPoint(doc, lcx, lcy)
      const labelHit = rawLabelHit === undefined ? null : deepElementFromPoint(doc, lcx, lcy)
      if (rawLabelHit === undefined || isHitOnTarget(label, labelHit)) {
        return {
          found: true,
          rect: { x: labelRect.x, y: labelRect.y, width: labelRect.width, height: labelRect.height },
          tag: getTag(element),
          editable: isElementEditable(element),
          zeroSize: false,
          occluded: false,
          viaLabel: true,
        }
      }
    }
  }

  if (!zeroSize && !occluded) {
    applyFocusMode(element, doc, win, focusMode)
  }

  return {
    found: true,
    rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    tag: getTag(element),
    editable: isElementEditable(element),
    zeroSize,
    occluded,
    ...(occluded && hit !== null ? { occludedBy: extractOccludedBySummary(hit, win) } : {}),
  }
}
