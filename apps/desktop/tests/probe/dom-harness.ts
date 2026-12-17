/**
 * 轻量级、零外部依赖的 DOM / Shadow DOM / ComputedStyle / 布局命中测试夹具。
 *
 * 模拟真实浏览器的关键语义：
 * - 组合树（`parentNode` + 开放 `ShadowRoot.host`）与 `isConnected` 联动；
 * - CSS 继承属性（`cursor`、`visibility`）与非继承属性（`display`）；
 * - `display: none` 祖先自动令后代 `getBoundingClientRect()` 归零；
 * - `document.elementFromPoint` 与 `shadowRoot.elementFromPoint` 穿透下钻；
 * - 表单控件聚焦、`select()`、`setSelectionRange()`、`dispatchEvent()` 与 `createTreeWalker()`。
 */

export type FakeStyleInit = {
  display?: string
  visibility?: string
  cursor?: string
  borderLeftWidth?: string
  borderTopWidth?: string
  borderRightWidth?: string
  borderBottomWidth?: string
  paddingLeft?: string
  paddingTop?: string
  paddingRight?: string
  paddingBottom?: string
}

export type FakeRectInit = {
  x: number
  y: number
  width: number
  height: number
}

export type HitResolver = (x: number, y: number) => FakeElement | null

export class FakeTextNode {
  readonly nodeType = 3
  parentNode: FakeElement | FakeShadowRoot | null = null
  textContent: string

  constructor(text: string) {
    this.textContent = text
  }

  get parentElement(): FakeElement | null {
    return this.parentNode instanceof FakeElement ? this.parentNode : null
  }
}

export class FakeShadowRoot {
  readonly nodeType = 11
  readonly parentNode = null
  readonly host: FakeElement
  readonly childNodes: Array<FakeElement | FakeTextNode> = []
  private hitResolver: HitResolver | null = null

  constructor(host: FakeElement) {
    this.host = host
  }

  get children(): FakeElement[] {
    return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement)
  }

  get textContent(): string {
    return this.childNodes.map((n) => n.textContent).join('')
  }

  appendChild<T extends FakeElement | FakeTextNode>(child: T): T {
    if (child.parentNode !== null) {
      const idx = child.parentNode.childNodes.indexOf(child)
      if (idx >= 0) child.parentNode.childNodes.splice(idx, 1)
    }
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }

  getElementById(id: string): FakeElement | null {
    return findByIdInTree(this.children, id)
  }

  querySelector(selector: string): FakeElement | null {
    return queryInTree(this.children, selector)[0] ?? null
  }

  querySelectorAll(selector: string): FakeElement[] {
    return queryInTree(this.children, selector)
  }

  setHitResolver(resolver: HitResolver | null): void {
    this.hitResolver = resolver
  }

  elementFromPoint(x: number, y: number): FakeElement | null {
    if (this.hitResolver !== null) return this.hitResolver(x, y)
    return defaultHitTest(this.children, x, y)
  }
}

export class FakeElement {
  readonly nodeType = 1
  readonly tagName: string
  readonly ownerDocument: FakeDocument
  parentNode: FakeElement | FakeShadowRoot | null = null
  readonly childNodes: Array<FakeElement | FakeTextNode> = []
  shadowRoot: FakeShadowRoot | null = null
  readonly attributes = new Map<string, string>()
  style: FakeStyleInit = {}
  rect: FakeRectInit
  value = ''
  checked = false
  disabled = false
  href = ''
  inert = false
  isContentEditable = false
  selectionStart: number | null = null
  selectionEnd: number | null = null
  focused = false
  selected = false
  scrolledIntoView = false
  contentWindow: unknown = null
  clientWidth = 0
  clientHeight = 0
  readonly dispatchedEvents: string[] = []
  readonly options: Array<{ value: string; textContent: string }> = []

  constructor(
    doc: FakeDocument,
    tag: string,
    opts?: {
      attrs?: Record<string, string>
      style?: FakeStyleInit
      rect?: FakeRectInit
      text?: string
      value?: string
      checked?: boolean
      disabled?: boolean
      href?: string
      inert?: boolean
      contentEditable?: boolean
    },
  ) {
    this.ownerDocument = doc
    this.tagName = tag.toUpperCase()
    this.rect = opts?.rect ?? { x: 10, y: 10, width: 100, height: 32 }
    if (opts?.style !== undefined) this.style = { ...opts.style }
    if (opts?.attrs !== undefined) {
      for (const [k, v] of Object.entries(opts.attrs)) {
        this.attributes.set(k.toLowerCase(), v)
      }
    }
    if (opts?.value !== undefined) this.value = opts.value
    if (opts?.checked !== undefined) this.checked = opts.checked
    if (opts?.disabled !== undefined) {
      this.disabled = opts.disabled
      if (opts.disabled) this.attributes.set('disabled', '')
    }
    if (opts?.href !== undefined) {
      this.href = opts.href
      this.attributes.set('href', opts.href)
    }
    if (opts?.inert === true) {
      this.inert = true
      this.attributes.set('inert', '')
    }
    if (opts?.contentEditable === true) {
      this.isContentEditable = true
      this.attributes.set('contenteditable', 'true')
    }
    if (opts?.text !== undefined) {
      this.appendChild(new FakeTextNode(opts.text))
    }
  }

  get id(): string {
    return this.attributes.get('id') ?? ''
  }

  get type(): string {
    return (this.attributes.get('type') ?? 'text').toLowerCase()
  }

  get children(): FakeElement[] {
    return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement)
  }

  get parentElement(): FakeElement | null {
    return this.parentNode instanceof FakeElement ? this.parentNode : null
  }

  get textContent(): string {
    return this.childNodes.map((n) => n.textContent).join('')
  }

  set textContent(value: string) {
    this.childNodes.length = 0
    if (value !== '') this.appendChild(new FakeTextNode(value))
  }

  get innerText(): string {
    return this.textContent
  }

  get isConnected(): boolean {
    return isConnectedElement(this)
  }

  getRootNode(): FakeDocument | FakeShadowRoot {
    return getRootOfElement(this)
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name.toLowerCase()) ?? null
  }

  setAttribute(name: string, value: string): void {
    const key = name.toLowerCase()
    this.attributes.set(key, value)
    if (key === 'inert') this.inert = true
    if (key === 'disabled') this.disabled = true
    if (key === 'contenteditable' && (value === 'true' || value === '')) this.isContentEditable = true
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name.toLowerCase())
  }

  removeAttribute(name: string): void {
    const key = name.toLowerCase()
    this.attributes.delete(key)
    if (key === 'inert') this.inert = false
    if (key === 'disabled') this.disabled = false
  }

  appendChild<T extends FakeElement | FakeTextNode>(child: T): T {
    if (child.parentNode !== null) {
      const idx = child.parentNode.childNodes.indexOf(child)
      if (idx >= 0) child.parentNode.childNodes.splice(idx, 1)
    }
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }

  prependChild<T extends FakeElement | FakeTextNode>(child: T): T {
    if (child.parentNode !== null) {
      const idx = child.parentNode.childNodes.indexOf(child)
      if (idx >= 0) child.parentNode.childNodes.splice(idx, 1)
    }
    child.parentNode = this
    this.childNodes.unshift(child)
    return child
  }

  remove(): void {
    if (this.parentNode === null) return
    const idx = this.parentNode.childNodes.indexOf(this)
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1)
    this.parentNode = null
  }

  attachShadow(init: { mode: 'open' | 'closed' }): FakeShadowRoot {
    const sr = new FakeShadowRoot(this)
    if (init.mode === 'open') {
      this.shadowRoot = sr
    }
    return sr
  }

  contains(other: FakeElement | FakeShadowRoot | FakeTextNode | null): boolean {
    const visited = new Set<object>()
    let cur: FakeElement | FakeShadowRoot | FakeTextNode | null = other
    while (cur !== null && !visited.has(cur)) {
      if (cur === this) return true
      visited.add(cur)
      cur = cur.parentNode
    }
    return false
  }

  querySelector(selector: string): FakeElement | null {
    return queryInTree(this.children, selector)[0] ?? null
  }

  querySelectorAll(selector: string): FakeElement[] {
    return queryInTree(this.children, selector)
  }

  getBoundingClientRect(): FakeRectInit {
    // 真实浏览器中任意组合祖先 `display: none` 都会令后代矩形归零
    if (hasDisplayNoneInChain(this)) {
      return { x: 0, y: 0, width: 0, height: 0 }
    }
    return { ...this.rect }
  }

  scrollIntoView(): void {
    this.scrolledIntoView = true
  }

  focus(): void {
    this.focused = true
  }

  select(): void {
    this.selected = true
    this.selectionStart = 0
    this.selectionEnd = this.value.length
  }

  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start
    this.selectionEnd = end
  }

  dispatchEvent(event: Event): boolean {
    this.dispatchedEvents.push(event.type)
    return true
  }
}

function isConnectedElement(el: FakeElement): boolean {
  const visited = new Set<object>()
  let cur: FakeElement | FakeShadowRoot | null = el
  while (cur !== null && !visited.has(cur)) {
    visited.add(cur)
    if (cur === el.ownerDocument.documentElement || cur === el.ownerDocument.body) return true
    cur = cur instanceof FakeShadowRoot ? cur.host : cur.parentNode
  }
  return false
}

function getRootOfElement(el: FakeElement): FakeDocument | FakeShadowRoot {
  const visited = new Set<object>()
  let cur: FakeElement | FakeShadowRoot = el
  while (!visited.has(cur)) {
    visited.add(cur)
    if (cur instanceof FakeShadowRoot) return cur
    if (cur.parentNode === null) return el.ownerDocument
    cur = cur.parentNode
  }
  return el.ownerDocument
}

function hasDisplayNoneInChain(el: FakeElement): boolean {
  const visited = new Set<object>()
  let cur: FakeElement | FakeShadowRoot | null = el
  while (cur !== null && !visited.has(cur)) {
    visited.add(cur)
    if (cur instanceof FakeElement && cur.style.display === 'none') return true
    cur = cur instanceof FakeShadowRoot ? cur.host : cur.parentNode
  }
  return false
}

function matchesSimpleSelector(el: FakeElement, selector: string): boolean {
  const trimmed = selector.trim()
  if (trimmed === '') return false
  if (trimmed.startsWith('#')) {
    return el.id === trimmed.slice(1).replace(/\\/g, '')
  }
  if (trimmed.startsWith('.')) {
    const cls = trimmed.slice(1).replace(/\\/g, '')
    const classes = (el.getAttribute('class') ?? '').split(/\s+/).filter(Boolean)
    return classes.includes(cls)
  }
  const labelForMatch = /^label\[for="([^"]+)"\]$/i.exec(trimmed)
  if (labelForMatch !== null) {
    const targetFor = labelForMatch[1]!.replace(/\\/g, '')
    return el.tagName === 'LABEL' && el.getAttribute('for') === targetFor
  }
  const attrMatch = /^([a-z0-9-]+)?\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i.exec(trimmed)
  if (attrMatch !== null) {
    const [, tag, attr, val] = attrMatch
    if (tag !== undefined && el.tagName.toLowerCase() !== tag.toLowerCase()) return false
    if (!el.hasAttribute(attr!)) return false
    if (val !== undefined && el.getAttribute(attr!) !== val) return false
    return true
  }
  if (/^[a-z0-9-]+$/i.test(trimmed)) {
    return el.tagName.toLowerCase() === trimmed.toLowerCase()
  }
  return false
}

function queryInTree(roots: FakeElement[], selector: string): FakeElement[] {
  const selectors = selector.split(',').map((s) => s.trim())
  const results: FakeElement[] = []
  const visit = (el: FakeElement): void => {
    if (selectors.some((s) => matchesSimpleSelector(el, s))) {
      results.push(el)
    }
    for (const child of el.children) visit(child)
  }
  for (const root of roots) visit(root)
  return results
}

function findByIdInTree(roots: FakeElement[], id: string): FakeElement | null {
  for (const root of roots) {
    if (root.id === id) return root
    const nested = findByIdInTree(root.children, id)
    if (nested !== null) return nested
  }
  return null
}

function defaultHitTest(roots: FakeElement[], x: number, y: number): FakeElement | null {
  let hit: FakeElement | null = null
  const visit = (el: FakeElement): void => {
    if (el.style.display === 'none' || el.style.visibility === 'hidden') return
    const r = el.getBoundingClientRect()
    if (x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height) {
      hit = el
    }
    for (const child of el.children) visit(child)
  }
  for (const root of roots) visit(root)
  return hit
}

export class FakeDocument {
  title: string
  readonly documentElement: FakeElement
  readonly body: FakeElement
  readonly listeners = new Map<string, Set<EventListener>>()
  private hitResolver: HitResolver | null = null

  constructor(title = 'Test Page') {
    this.title = title
    this.documentElement = new FakeElement(this, 'html', { rect: { x: 0, y: 0, width: 1280, height: 800 } })
    this.body = new FakeElement(this, 'body', { rect: { x: 0, y: 0, width: 1280, height: 800 } })
    this.documentElement.appendChild(this.body)
  }

  el(tag: string, opts?: ConstructorParameters<typeof FakeElement>[2]): FakeElement {
    return new FakeElement(this, tag, opts)
  }

  getElementById(id: string): FakeElement | null {
    return findByIdInTree([this.documentElement], id)
  }

  querySelector(selector: string): FakeElement | null {
    return queryInTree([this.documentElement], selector)[0] ?? null
  }

  querySelectorAll(selector: string): FakeElement[] {
    return queryInTree([this.documentElement], selector)
  }

  setHitResolver(resolver: HitResolver | null): void {
    this.hitResolver = resolver
  }

  elementFromPoint(x: number, y: number): FakeElement | null {
    if (this.hitResolver !== null) return this.hitResolver(x, y)
    return defaultHitTest(this.body.children, x, y)
  }

  addEventListener(type: string, listener: EventListener): void {
    let set = this.listeners.get(type)
    if (set === undefined) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.listeners.get(type)?.delete(listener)
  }

  createRange(): {
    collapsedToEnd: boolean
    selectedNode: FakeElement | null
    selectNodeContents: (el: FakeElement) => void
    collapse: (toStart: boolean) => void
  } {
    const range = {
      collapsedToEnd: false,
      selectedNode: null as FakeElement | null,
      selectNodeContents(el: FakeElement) {
        range.selectedNode = el
      },
      collapse(toStart: boolean) {
        range.collapsedToEnd = !toStart
      },
    }
    return range
  }

  createTreeWalker(
    root: FakeElement,
    _whatToShow: number,
    filter: { acceptNode: (node: FakeTextNode) => number },
  ): { nextNode: () => FakeTextNode | null } {
    const nodes: FakeTextNode[] = []
    const collect = (node: FakeElement | FakeTextNode): void => {
      if (node instanceof FakeTextNode) {
        if (filter.acceptNode(node) === 1) nodes.push(node)
        return
      }
      for (const child of node.childNodes) collect(child)
    }
    collect(root)
    let index = 0
    return {
      nextNode: () => (index < nodes.length ? nodes[index++]! : null),
    }
  }
}

export type FakeWindow = {
  location: { href: string; origin: string }
  parent?: unknown
  frames?: Record<number, unknown> & { length?: number }
  innerWidth?: number
  innerHeight?: number
  computedStyleCalls: FakeElement[]
  lastSelectionRange: { collapsedToEnd: boolean; selectedNode: FakeElement | null } | null
  getComputedStyle: (el: FakeElement) => {
    display: string
    visibility: string
    cursor: string
    borderLeftWidth?: string
    borderTopWidth?: string
    borderRightWidth?: string
    borderBottomWidth?: string
    paddingLeft?: string
    paddingTop?: string
    paddingRight?: string
    paddingBottom?: string
  }
  getSelection: () => {
    removeAllRanges: () => void
    addRange: (range: { collapsedToEnd: boolean; selectedNode: FakeElement | null }) => void
  }
}

export function createFakeDom(opts?: { title?: string; href?: string; origin?: string }): {
  document: FakeDocument
  window: FakeWindow
} {
  const document = new FakeDocument(opts?.title ?? 'Test Page')
  const computedStyleCalls: FakeElement[] = []
  const win: FakeWindow = {
    location: {
      href: opts?.href ?? 'https://example.test/page',
      origin: opts?.origin ?? 'https://example.test',
    },
    computedStyleCalls,
    lastSelectionRange: null,
    getComputedStyle(el: FakeElement) {
      computedStyleCalls.push(el)
      const display = el.style.display ?? 'block'
      // 模拟 CSS 继承属性：visibility 与 cursor 沿组合树向上继承
      let visibility: string | undefined = el.style.visibility
      let cursor: string | undefined = el.style.cursor
      const visited = new Set<object>([el])
      let cur: FakeElement | FakeShadowRoot | null = el.parentNode
      while (cur !== null && !visited.has(cur) && (visibility === undefined || cursor === undefined)) {
        visited.add(cur)
        if (cur instanceof FakeShadowRoot) {
          cur = cur.host
          continue
        }
        if (visibility === undefined && cur.style.visibility !== undefined) visibility = cur.style.visibility
        if (cursor === undefined && cur.style.cursor !== undefined) cursor = cur.style.cursor
        cur = cur.parentNode
      }
      return {
        display,
        visibility: visibility ?? 'visible',
        cursor: cursor ?? 'auto',
        borderLeftWidth: el.style.borderLeftWidth ?? '0px',
        borderTopWidth: el.style.borderTopWidth ?? '0px',
        borderRightWidth: el.style.borderRightWidth ?? '0px',
        borderBottomWidth: el.style.borderBottomWidth ?? '0px',
        paddingLeft: el.style.paddingLeft ?? '0px',
        paddingTop: el.style.paddingTop ?? '0px',
        paddingRight: el.style.paddingRight ?? '0px',
        paddingBottom: el.style.paddingBottom ?? '0px',
      }
    },
    getSelection() {
      return {
        removeAllRanges() {
          win.lastSelectionRange = null
        },
        addRange(range) {
          win.lastSelectionRange = range
        },
      }
    },
  }
  return { document, window: win }
}
