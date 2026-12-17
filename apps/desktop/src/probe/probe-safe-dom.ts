/**
 * 抗 DOM Clobbering 的原型安全 DOM 访问工具（零 Electron / Node 依赖）。
 *
 * 原理：
 * 即使在 Electron 隔离世界（`contextIsolation: true`），Blink 仍会对 `HTMLDocument` 与
 * `HTMLFormElement` 暴露 WebIDL `[LegacyOverrideBuiltIns]` 命名属性（如 `<img name="body">`、
 * `<img name="title">`、`<form><input name="parentNode">`），覆盖实例上的原型 getter/方法。
 * 在真实渲染进程中通过初始化阶段缓存的 `Node.prototype` / `Element.prototype` / `Document.prototype`
 * 描述符 `.call(target)` 读取，彻底免疫页面 DOM Clobbering；在单测 fake DOM 桩中自动回退安全属性读取。
 */

function getProtoGetter<T>(proto: object | undefined, key: string): ((this: unknown) => T) | null {
  if (proto === undefined) return null
  try {
    const desc = Object.getOwnPropertyDescriptor(proto, key)
    return typeof desc?.get === 'function' ? (desc.get as (this: unknown) => T) : null
  } catch {
    return null
  }
}

function getProtoMethod<T extends (...args: never[]) => unknown>(proto: object | undefined, key: string): T | null {
  if (proto === undefined) return null
  try {
    const value = (proto as Record<string, unknown>)[key]
    return typeof value === 'function' ? (value as T) : null
  } catch {
    return null
  }
}

const NODE_PROTO = typeof Node !== 'undefined' ? Node.prototype : undefined
const ELEMENT_PROTO = typeof Element !== 'undefined' ? Element.prototype : undefined
const DOCUMENT_PROTO = typeof Document !== 'undefined' ? Document.prototype : undefined
const SHADOW_ROOT_PROTO = typeof ShadowRoot !== 'undefined' ? ShadowRoot.prototype : undefined
const EVENT_TARGET_PROTO = typeof EventTarget !== 'undefined' ? EventTarget.prototype : undefined

const etAddEventListenerMethod = getProtoMethod<
  (
    this: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => void
>(EVENT_TARGET_PROTO, 'addEventListener')
const etRemoveEventListenerMethod = getProtoMethod<
  (
    this: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ) => void
>(EVENT_TARGET_PROTO, 'removeEventListener')

const nodeParentNodeGetter = getProtoGetter<Node | null>(NODE_PROTO, 'parentNode')
const nodeChildNodesGetter = getProtoGetter<NodeListOf<ChildNode>>(NODE_PROTO, 'childNodes')
const nodeTextContentGetter = getProtoGetter<string | null>(NODE_PROTO, 'textContent')
const nodeTypeGetter = getProtoGetter<number>(NODE_PROTO, 'nodeType')
const nodeIsConnectedGetter = getProtoGetter<boolean>(NODE_PROTO, 'isConnected')
const nodeOwnerDocumentGetter = getProtoGetter<Document | null>(NODE_PROTO, 'ownerDocument')
const nodeGetRootNodeMethod = getProtoMethod<(this: Node, options?: GetRootNodeOptions) => Node>(
  NODE_PROTO,
  'getRootNode',
)

const elemTagNameGetter = getProtoGetter<string>(ELEMENT_PROTO, 'tagName')
const elemChildrenGetter = getProtoGetter<HTMLCollection>(ELEMENT_PROTO, 'children')
const elemShadowRootGetter = getProtoGetter<ShadowRoot | null>(ELEMENT_PROTO, 'shadowRoot')
const elemGetAttributeMethod = getProtoMethod<(this: Element, qualifiedName: string) => string | null>(
  ELEMENT_PROTO,
  'getAttribute',
)
const elemHasAttributeMethod = getProtoMethod<(this: Element, qualifiedName: string) => boolean>(
  ELEMENT_PROTO,
  'hasAttribute',
)
const elemGetBoundingClientRectMethod = getProtoMethod<(this: Element) => DOMRect>(
  ELEMENT_PROTO,
  'getBoundingClientRect',
)
const elemAssignedSlotGetter = getProtoGetter<HTMLSlotElement | null>(ELEMENT_PROTO, 'assignedSlot')

const docBodyGetter = getProtoGetter<HTMLElement | null>(DOCUMENT_PROTO, 'body')
const docElementGetter = getProtoGetter<HTMLElement | null>(DOCUMENT_PROTO, 'documentElement')
const docTitleGetter = getProtoGetter<string>(DOCUMENT_PROTO, 'title')
const docStyleSheetsGetter = getProtoGetter<StyleSheetList>(DOCUMENT_PROTO, 'styleSheets')
const docElementFromPointMethod = getProtoMethod<(this: Document, x: number, y: number) => Element | null>(
  DOCUMENT_PROTO,
  'elementFromPoint',
)
const docGetElementByIdMethod = getProtoMethod<(this: Document, id: string) => HTMLElement | null>(
  DOCUMENT_PROTO,
  'getElementById',
)
const docQuerySelectorMethod = getProtoMethod<(this: Document, selectors: string) => Element | null>(
  DOCUMENT_PROTO,
  'querySelector',
)
const docQuerySelectorAllMethod = getProtoMethod<(this: Document, selectors: string) => NodeListOf<Element>>(
  DOCUMENT_PROTO,
  'querySelectorAll',
)
const docCreateTreeWalkerMethod = getProtoMethod<
  (this: Document, root: Node, whatToShow?: number, filter?: NodeFilter | null) => TreeWalker
>(DOCUMENT_PROTO, 'createTreeWalker')

const shadowHostGetter = getProtoGetter<Element>(SHADOW_ROOT_PROTO, 'host')
const shadowElementFromPointMethod = getProtoMethod<(this: ShadowRoot, x: number, y: number) => Element | null>(
  SHADOW_ROOT_PROTO,
  'elementFromPoint',
)
const shadowQuerySelectorMethod = getProtoMethod<(this: ShadowRoot, selectors: string) => Element | null>(
  SHADOW_ROOT_PROTO,
  'querySelector',
)
const shadowQuerySelectorAllMethod = getProtoMethod<(this: ShadowRoot, selectors: string) => NodeListOf<Element>>(
  SHADOW_ROOT_PROTO,
  'querySelectorAll',
)

function isNativeNode(value: unknown): value is Node {
  return typeof Node !== 'undefined' && value instanceof Node
}

function isNativeElement(value: unknown): value is Element {
  return typeof Element !== 'undefined' && value instanceof Element
}

function isNativeDocument(value: unknown): value is Document {
  return typeof Document !== 'undefined' && value instanceof Document
}

function isNativeShadowRoot(value: unknown): value is ShadowRoot {
  return typeof ShadowRoot !== 'undefined' && value instanceof ShadowRoot
}

function isNativeEventTarget(value: unknown): value is EventTarget {
  return typeof EventTarget !== 'undefined' && value instanceof EventTarget
}

function readPrototypeMethod(target: object, key: string): ((...args: never[]) => unknown) | null {
  let proto = Object.getPrototypeOf(target) as Record<string, unknown> | null
  while (proto !== null && proto !== Object.prototype) {
    const desc = Object.getOwnPropertyDescriptor(proto, key)
    if (desc !== undefined && typeof desc.value === 'function') {
      return desc.value as (...args: never[]) => unknown
    }
    proto = Object.getPrototypeOf(proto) as Record<string, unknown> | null
  }
  return null
}

function readPrototypeGetterValue(target: object, key: string): { found: boolean; value: unknown } {
  let proto = Object.getPrototypeOf(target) as Record<string, unknown> | null
  while (proto !== null && proto !== Object.prototype) {
    const desc = Object.getOwnPropertyDescriptor(proto, key)
    if (desc !== undefined && typeof desc.get === 'function') {
      return { found: true, value: desc.get.call(target) }
    }
    proto = Object.getPrototypeOf(proto) as Record<string, unknown> | null
  }
  return { found: false, value: undefined }
}

export function safeNodeType(node: Node): number {
  if (nodeTypeGetter !== null && isNativeNode(node)) {
    return nodeTypeGetter.call(node)
  }
  const raw = (node as { nodeType?: unknown }).nodeType
  return typeof raw === 'number' ? raw : 0
}

export function safeParentNode(node: Node): Node | null {
  if (nodeParentNodeGetter !== null && isNativeNode(node)) {
    return nodeParentNodeGetter.call(node)
  }
  const raw = (node as { parentNode?: unknown }).parentNode
  if (raw === null || raw === undefined || typeof raw !== 'object') return null
  return raw as Node
}

export function safeChildNodes(node: Node): Node[] {
  if (nodeChildNodesGetter !== null && isNativeNode(node)) {
    return Array.from(nodeChildNodesGetter.call(node))
  }
  const raw = (node as { childNodes?: unknown }).childNodes
  if (raw === null || raw === undefined || typeof raw !== 'object') return []
  if (Symbol.iterator in raw || typeof (raw as { length?: unknown }).length === 'number') {
    return Array.from(raw as ArrayLike<Node>)
  }
  return []
}

export function safeTextContent(node: Node): string {
  if (nodeTextContentGetter !== null && isNativeNode(node)) {
    return nodeTextContentGetter.call(node) ?? ''
  }
  const raw = (node as { textContent?: unknown }).textContent
  return typeof raw === 'string' ? raw : ''
}

export function safeIsConnected(node: Node): boolean {
  if (nodeIsConnectedGetter !== null && isNativeNode(node)) {
    return nodeIsConnectedGetter.call(node)
  }
  const protoVal = readPrototypeGetterValue(node as object, 'isConnected')
  if (protoVal.found && typeof protoVal.value === 'boolean') return protoVal.value
  const raw = (node as { isConnected?: unknown }).isConnected
  return typeof raw === 'boolean' ? raw : false
}

export function safeOwnerDocument(node: Node): Document | null {
  if (nodeOwnerDocumentGetter !== null && isNativeNode(node)) {
    return nodeOwnerDocumentGetter.call(node)
  }
  const raw = (node as { ownerDocument?: unknown }).ownerDocument
  return raw !== null && raw !== undefined && typeof raw === 'object' ? (raw as Document) : null
}

export function safeGetRootNode(node: Node): Node | null {
  if (nodeGetRootNodeMethod !== null && isNativeNode(node)) {
    return nodeGetRootNodeMethod.call(node)
  }
  const protoFn = readPrototypeMethod(node as object, 'getRootNode')
  if (protoFn !== null) {
    return (protoFn as (this: Node) => Node).call(node)
  }
  const fn = (node as { getRootNode?: unknown }).getRootNode
  if (typeof fn === 'function') {
    return (fn as () => Node).call(node)
  }
  return null
}

export function safeTagName(element: Element): string {
  if (elemTagNameGetter !== null && isNativeElement(element)) {
    return elemTagNameGetter.call(element)
  }
  const raw = (element as { tagName?: unknown }).tagName
  return typeof raw === 'string' ? raw : ''
}

export function safeGetAttribute(element: Element, name: string): string | null {
  if (elemGetAttributeMethod !== null && isNativeElement(element)) {
    return elemGetAttributeMethod.call(element, name)
  }
  const protoFn = readPrototypeMethod(element as object, 'getAttribute')
  if (protoFn !== null) {
    const val = (protoFn as (this: Element, k: string) => unknown).call(element, name)
    return typeof val === 'string' ? val : null
  }
  const fn = (element as { getAttribute?: unknown }).getAttribute
  if (typeof fn !== 'function') return null
  const val = (fn as (k: string) => unknown).call(element, name)
  return typeof val === 'string' ? val : null
}

export function safeHasAttribute(element: Element, name: string): boolean {
  if (elemHasAttributeMethod !== null && isNativeElement(element)) {
    return elemHasAttributeMethod.call(element, name)
  }
  const protoFn = readPrototypeMethod(element as object, 'hasAttribute')
  if (protoFn !== null) {
    return Boolean((protoFn as (this: Element, k: string) => unknown).call(element, name))
  }
  const fn = (element as { hasAttribute?: unknown }).hasAttribute
  if (typeof fn !== 'function') return false
  return Boolean((fn as (k: string) => unknown).call(element, name))
}

export function safeGetBoundingClientRect(element: Element): { x: number; y: number; width: number; height: number } {
  if (elemGetBoundingClientRectMethod !== null && isNativeElement(element)) {
    return elemGetBoundingClientRectMethod.call(element)
  }
  const fn = (element as { getBoundingClientRect?: unknown }).getBoundingClientRect
  if (typeof fn === 'function') {
    const r = (fn as () => { x?: number; y?: number; width?: number; height?: number }).call(element)
    return {
      x: typeof r?.x === 'number' ? r.x : 0,
      y: typeof r?.y === 'number' ? r.y : 0,
      width: typeof r?.width === 'number' ? r.width : 0,
      height: typeof r?.height === 'number' ? r.height : 0,
    }
  }
  return { x: 0, y: 0, width: 0, height: 0 }
}

export function safeShadowRoot(element: Element): ShadowRoot | null {
  if (elemShadowRootGetter !== null && isNativeElement(element)) {
    return elemShadowRootGetter.call(element)
  }
  const raw = (element as { shadowRoot?: unknown }).shadowRoot
  return raw !== null && raw !== undefined && typeof raw === 'object' ? (raw as ShadowRoot) : null
}

export function safeShadowHost(node: Node): Element | null {
  if (shadowHostGetter !== null && isNativeShadowRoot(node)) {
    return shadowHostGetter.call(node)
  }
  const raw = (node as { host?: unknown }).host
  return raw !== null && raw !== undefined && typeof raw === 'object' ? (raw as Element) : null
}

export function safeAssignedSlot(node: Node): HTMLSlotElement | null {
  if (elemAssignedSlotGetter !== null && isNativeElement(node)) {
    return elemAssignedSlotGetter.call(node)
  }
  const raw = (node as { assignedSlot?: unknown }).assignedSlot
  return raw !== null && raw !== undefined && typeof raw === 'object' ? (raw as HTMLSlotElement) : null
}

export function safeElementChildren(container: Element | ShadowRoot): Element[] {
  if (elemChildrenGetter !== null && isNativeElement(container)) {
    return Array.from(elemChildrenGetter.call(container))
  }
  const raw = (container as { children?: unknown }).children
  // 防 `<form><input name="children">`: 被覆盖后 `children` 不是类数组集合，必须回退到 `safeChildNodes`
  if (
    raw !== null &&
    raw !== undefined &&
    typeof raw === 'object' &&
    typeof (raw as { length?: unknown }).length === 'number' &&
    !('nodeType' in raw)
  ) {
    return Array.from(raw as ArrayLike<Element>)
  }
  const out: Element[] = []
  for (const child of safeChildNodes(container)) {
    if (safeNodeType(child) === 1 || safeTagName(child as Element) !== '') {
      out.push(child as Element)
    }
  }
  return out
}

export function safeDocumentBody(doc: Document): HTMLElement | null {
  if (docBodyGetter !== null && isNativeDocument(doc)) {
    return docBodyGetter.call(doc)
  }
  const raw = (doc as { body?: unknown }).body
  if (raw === null || raw === undefined || typeof raw !== 'object') return null
  // Fake DOM 兜底：若 `body` 被 `<img name="body">` 覆盖且不是 <body>，回退 documentElement
  const tag = safeTagName(raw as Element).toLowerCase()
  if (tag !== '' && tag !== 'body' && tag !== 'frameset') {
    const docEl = safeDocumentElement(doc)
    if (docEl !== null) return docEl
  }
  return raw as HTMLElement
}

export function safeDocumentElement(doc: Document): HTMLElement | null {
  if (docElementGetter !== null && isNativeDocument(doc)) {
    return docElementGetter.call(doc)
  }
  const protoVal = readPrototypeGetterValue(doc as object, 'documentElement')
  if (protoVal.found && protoVal.value !== null && typeof protoVal.value === 'object') {
    return protoVal.value as HTMLElement
  }
  const raw = (doc as { documentElement?: unknown }).documentElement
  if (raw === null || raw === undefined || typeof raw !== 'object') return null
  // Fake DOM 兜底：若 `documentElement` 被 `<form name="documentElement">` 覆盖且不是 <html>，拒绝伪造节点
  const tag = safeTagName(raw as Element).toLowerCase()
  if (tag !== '' && tag !== 'html') return null
  return raw as HTMLElement
}

export function safeStyleSheets(doc: Document): CSSStyleSheet[] {
  try {
    if (docStyleSheetsGetter !== null && isNativeDocument(doc)) {
      return Array.from(docStyleSheetsGetter.call(doc))
    }
    const raw = (doc as { styleSheets?: unknown }).styleSheets
    if (
      raw !== null &&
      raw !== undefined &&
      typeof raw === 'object' &&
      typeof (raw as { length?: unknown }).length === 'number' &&
      !('nodeType' in raw)
    ) {
      return Array.from(raw as ArrayLike<CSSStyleSheet>)
    }
  } catch {
    // 忽略异常
  }
  return []
}

export function safeAddEventListener(
  target: EventTarget,
  type: string,
  listener: EventListenerOrEventListenerObject,
  options?: boolean | AddEventListenerOptions,
): void {
  if (etAddEventListenerMethod !== null && isNativeEventTarget(target)) {
    etAddEventListenerMethod.call(target, type, listener, options)
    return
  }
  const protoFn = readPrototypeMethod(target as object, 'addEventListener')
  if (protoFn !== null) {
    ;(protoFn as EventTarget['addEventListener']).call(target, type, listener, options)
    return
  }
  const fn = (target as { addEventListener?: unknown }).addEventListener
  if (typeof fn === 'function') {
    ;(fn as EventTarget['addEventListener']).call(target, type, listener, options)
  }
}

export function safeRemoveEventListener(
  target: EventTarget,
  type: string,
  listener: EventListenerOrEventListenerObject,
  options?: boolean | EventListenerOptions,
): void {
  if (etRemoveEventListenerMethod !== null && isNativeEventTarget(target)) {
    etRemoveEventListenerMethod.call(target, type, listener, options)
    return
  }
  const protoFn = readPrototypeMethod(target as object, 'removeEventListener')
  if (protoFn !== null) {
    ;(protoFn as EventTarget['removeEventListener']).call(target, type, listener, options)
    return
  }
  const fn = (target as { removeEventListener?: unknown }).removeEventListener
  if (typeof fn === 'function') {
    ;(fn as EventTarget['removeEventListener']).call(target, type, listener, options)
  }
}

export function safeDocumentTitle(doc: Document): string {
  if (docTitleGetter !== null && isNativeDocument(doc)) {
    const title = docTitleGetter.call(doc)
    return typeof title === 'string' ? title : ''
  }
  const raw = (doc as { title?: unknown }).title
  return typeof raw === 'string' ? raw : ''
}

export function safeElementFromPoint(root: Document | ShadowRoot, x: number, y: number): Element | null | undefined {
  if (docElementFromPointMethod !== null && isNativeDocument(root)) {
    return docElementFromPointMethod.call(root, x, y)
  }
  if (shadowElementFromPointMethod !== null && isNativeShadowRoot(root)) {
    return shadowElementFromPointMethod.call(root, x, y)
  }
  const fn = (root as { elementFromPoint?: unknown }).elementFromPoint
  if (typeof fn !== 'function') return undefined
  return (fn as (px: number, py: number) => Element | null).call(root, x, y)
}

export function safeGetElementById(doc: Document, id: string): Element | null {
  if (docGetElementByIdMethod !== null && isNativeDocument(doc)) {
    return docGetElementByIdMethod.call(doc, id)
  }
  const fn = (doc as { getElementById?: unknown }).getElementById
  if (typeof fn !== 'function') return null
  return (fn as (key: string) => Element | null).call(doc, id)
}

export function safeQuerySelector(root: Document | ShadowRoot, selector: string): Element | null {
  if (docQuerySelectorMethod !== null && isNativeDocument(root)) {
    return docQuerySelectorMethod.call(root, selector)
  }
  if (shadowQuerySelectorMethod !== null && isNativeShadowRoot(root)) {
    return shadowQuerySelectorMethod.call(root, selector)
  }
  const fn = (root as { querySelector?: unknown }).querySelector
  if (typeof fn !== 'function') return null
  return (fn as (s: string) => Element | null).call(root, selector)
}

export function safeQuerySelectorAll(root: Document | ShadowRoot, selector: string): Iterable<Element> | null {
  if (docQuerySelectorAllMethod !== null && isNativeDocument(root)) {
    return docQuerySelectorAllMethod.call(root, selector)
  }
  if (shadowQuerySelectorAllMethod !== null && isNativeShadowRoot(root)) {
    return shadowQuerySelectorAllMethod.call(root, selector)
  }
  const fn = (root as { querySelectorAll?: unknown }).querySelectorAll
  if (typeof fn !== 'function') return null
  return (fn as (s: string) => Iterable<Element>).call(root, selector)
}

export function safeCreateTreeWalker(
  doc: Document,
  root: Node,
  whatToShow: number,
  filter: NodeFilter | null,
): TreeWalker | null {
  if (docCreateTreeWalkerMethod !== null && isNativeDocument(doc)) {
    return docCreateTreeWalkerMethod.call(doc, root, whatToShow, filter)
  }
  const fn = (doc as { createTreeWalker?: unknown }).createTreeWalker
  if (typeof fn !== 'function') return null
  return (fn as (r: Node, w: number, f: NodeFilter | null) => TreeWalker).call(doc, root, whatToShow, filter)
}
