/**
 * 多帧 / iframe 探针定位纯逻辑（零 Electron / Node 依赖，决策 0059 / 规格 0017 §2.2）。
 *
 * 纪律（security.md S1/S5、invariants I20/I22）：
 * - 零 `postMessage`、零页面 DOM 属性污染、零 `exposeInMainWorld`；
 * - 子帧仅访问 HTML 规范允许跨源读取的 `window.parent` / `length` / 下标属性求 `childIndex`；
 * - 遮挡摘要继续复用 `extractOccludedBySummary`（敏感后代与 `aria-labelledby` 强制脱敏）。
 */
import type { ProbeFrameLocateResult } from '@ginko/desktop-contracts'
import {
  deepElementFromPoint,
  extractOccludedBySummary,
  getComposedParent,
  getComputedStyleCached,
  getTag,
  isElementNode,
  isElementVisible,
  isHitOnTarget,
  visitComposedChildren,
} from './probe-dom'
import {
  safeDocumentBody,
  safeDocumentElement,
  safeGetAttribute,
  safeGetBoundingClientRect,
  safeIsConnected,
} from './probe-safe-dom'

export type FrameLocateQuery = {
  childIndex: number | null
  frameName?: string
  frameUrl?: string
  scrollIntoView?: boolean
  testPoint?: { x: number; y: number }
}

function parsePx(value: string | undefined): number {
  if (value === undefined || value === '') return 0
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

function normalizeUrlForMatch(raw: string, baseHref: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  try {
    return baseHref !== '' ? new URL(trimmed, baseHref).href : new URL(trimmed).href
  } catch {
    return trimmed
  }
}

/**
 * 在子帧隔离世界内求自身在 `window.parent` 帧数组中的索引（同源与跨源 OOPIF 均有效）。
 * 顶层帧、COOP/sandbox 限制或卸载期异常一律安全降级返回 `null`。
 */
export function getSelfChildIndex(win: Window): number | null {
  try {
    const parent = win.parent
    if (parent === undefined || parent === null || parent === win) return null
    const length = parent.length
    if (typeof length !== 'number' || length <= 0) return null
    for (let i = 0; i < length; i += 1) {
      if (parent[i] === win) return i
    }
    return null
  } catch {
    return null
  }
}

const MAX_FRAME_WALK_DEPTH = 256

/** 递归文档与开放 `ShadowRoot`，收集全部已连接 `<iframe>` / `<frame>` 元素。 */
export function collectFrameElements(doc: Document): Element[] {
  const root = safeDocumentElement(doc) ?? safeDocumentBody(doc)
  if (root === null || root === undefined) return []
  const result: Element[] = []
  const visited = new Set<Element>()
  const walk = (node: Element, depth: number): void => {
    if (depth > MAX_FRAME_WALK_DEPTH || visited.has(node)) return
    visited.add(node)
    const tag = getTag(node)
    if ((tag === 'iframe' || tag === 'frame') && safeIsConnected(node)) {
      result.push(node)
    }
    visitComposedChildren(node, (child) => walk(child, depth + 1))
  }
  walk(root, 0)
  return result
}

const TRANSFORM_EPSILON = 1e-6

/** 检测 CSS `transform` 字符串是否包含旋转、斜切、负缩放（镜像翻转）或非轴对齐 3D 变换（BR-PRB4）。 */
export function isNonAxisAlignedTransform(raw: string | undefined): boolean {
  if (raw === undefined) return false
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed === 'none') return false
  const m2 = /^matrix\(\s*([^)]+)\s*\)$/i.exec(trimmed)
  if (m2 !== null) {
    const nums = m2[1]!.split(',').map((s) => Number.parseFloat(s.trim()))
    if (nums.length !== 6 || nums.some((n) => !Number.isFinite(n))) return true
    const [a, b, c, d] = nums as [number, number, number, number, number, number]
    return Math.abs(b) > TRANSFORM_EPSILON || Math.abs(c) > TRANSFORM_EPSILON || a <= 0 || d <= 0
  }
  const m3 = /^matrix3d\(\s*([^)]+)\s*\)$/i.exec(trimmed)
  if (m3 !== null) {
    const nums = m3[1]!.split(',').map((s) => Number.parseFloat(s.trim()))
    if (nums.length !== 16 || nums.some((n) => !Number.isFinite(n))) return true
    const [m11, m12, m13, m14, m21, m22, m23, m24, m31, m32, , m34, , , , m44] = nums as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ]
    const offDiag = [m12, m13, m14, m21, m23, m24, m31, m32, m34]
    if (offDiag.some((v) => Math.abs(v) > TRANSFORM_EPSILON)) return true
    if (Math.abs(m44 - 1) > TRANSFORM_EPSILON) return true
    return m11 <= 0 || m22 <= 0
  }
  // 任意未解析成标准 matrix 的非 none 变换（如单测直接写 rotate(45deg) / scaleX(-1) / skew(10deg)）
  if (/^(?:translate(?:3d|x|y|z)?|scale(?:x|y)?)\(/i.test(trimmed)) {
    if (/scale(?:x|y)?\([^)]*-/i.test(trimmed)) return true
    if (/(?:rotate|skew|perspective|matrix)/i.test(trimmed)) return true
    return false
  }
  return true
}

/** 检测 CSS 独立属性 `rotate` / `scale`（CSS Transforms Level 2）是否引入旋转或负/非法缩放（I20 / BR-PRB4）。 */
export function isNonAxisAlignedStandaloneTransform(
  rotateRaw: string | undefined,
  scaleRaw: string | undefined,
): boolean {
  if (rotateRaw !== undefined) {
    const rot = rotateRaw.trim().toLowerCase()
    if (rot !== '' && rot !== 'none') {
      const zeroAngle = /^(?:0+(?:\.0+)?(?:deg|rad|grad|turn)?|[xyz]\s+0+(?:\.0+)?(?:deg|rad|grad|turn)?)$/i
      if (!zeroAngle.test(rot)) return true
    }
  }
  if (scaleRaw !== undefined) {
    const sc = scaleRaw.trim().toLowerCase()
    if (sc !== '' && sc !== 'none') {
      const parts = sc.split(/\s+/).filter((p) => p !== '')
      if (parts.length === 0 || parts.length > 3) return true
      for (const part of parts) {
        const isPercent = part.endsWith('%')
        const num = Number.parseFloat(isPercent ? part.slice(0, -1) : part)
        if (!Number.isFinite(num) || num <= 0) return true
      }
    }
  }
  return false
}

function hasNonAxisAlignedAncestorTransform(element: Element, win: Window): boolean {
  const visited = new Set<Node>()
  let cur: Node | null = element
  let depth = 0
  while (cur !== null && !visited.has(cur) && depth < MAX_FRAME_WALK_DEPTH) {
    visited.add(cur)
    if (isElementNode(cur)) {
      const style = getComputedStyleCached(win, cur) as CSSStyleDeclaration & { rotate?: string; scale?: string }
      if (isNonAxisAlignedTransform(style.transform)) return true
      if (isNonAxisAlignedStandaloneTransform(style.rotate, style.scale)) return true
    }
    cur = getComposedParent(cur)
    depth += 1
  }
  return false
}

function matchChildFrameElement(frames: Element[], win: Window, query: FrameLocateQuery): HTMLIFrameElement | null {
  // 1) 精确跨源匹配：iframe.contentWindow === window.frames[childIndex]
  if (query.childIndex !== null && Number.isInteger(query.childIndex) && query.childIndex >= 0) {
    try {
      const targetWin = (win.frames as unknown as Record<number, Window | undefined> | undefined)?.[query.childIndex]
      if (targetWin !== undefined && targetWin !== null) {
        for (const el of frames) {
          const iframe = el as HTMLIFrameElement
          if (iframe.contentWindow === targetWin) return iframe
        }
      }
    } catch {
      // 某些受限环境无法索引 frames 时继续走兜底匹配
    }
  }

  // 2) sandbox / opaque 极端兜底：优先按唯一非空 `name` 匹配
  const name = query.frameName?.trim() ?? ''
  if (name !== '') {
    const byName = frames.filter((el) => (safeGetAttribute(el, 'name') ?? '').trim() === name)
    if (byName.length === 1) return byName[0] as HTMLIFrameElement
  }

  // 3) 其次按规范化 `src` 与目标 URL 唯一匹配
  const baseHref = win.location?.href ?? ''
  const targetUrl = query.frameUrl !== undefined ? normalizeUrlForMatch(query.frameUrl, baseHref) : ''
  if (targetUrl !== '') {
    const byUrl = frames.filter((el) => {
      const src = safeGetAttribute(el, 'src') ?? ''
      return src !== '' && normalizeUrlForMatch(src, baseHref) === targetUrl
    })
    if (byUrl.length === 1) return byUrl[0] as HTMLIFrameElement
  }

  return null
}

/**
 * 在父帧隔离世界中定位子 `<iframe>` 元素：
 * - 返回扣掉 border/padding 后的内容盒 `contentRect` 与 CSS 缩放 `scaleX`/`scaleY`；
 * - 遇到旋转 / 斜切 / 负缩放等非轴对齐 CSS 变换时（BR-PRB4），输出完整视觉包围盒并标记 `scaleX: 0, scaleY: 0`：
 *   `sensitiveRects` 据此保守扩展整框遮罩（守 I20 永不漏遮），`testPoint` 判 `occluded: true` 阻断盲点错位点击；
 * - 传入 `testPoint`（子帧局部 CSS 坐标）时校验裁剪区与父级 `deepElementFromPoint` 遮挡，并输出脱敏 `occludedBy`。
 */
export function locateChildFrame(doc: Document, win: Window, query: FrameLocateQuery): ProbeFrameLocateResult {
  const frames = collectFrameElements(doc)
  const iframe = matchChildFrameElement(frames, win, query)
  if (iframe === null) return { found: false }

  if (query.scrollIntoView === true && typeof iframe.scrollIntoView === 'function') {
    iframe.scrollIntoView({ block: 'center', inline: 'center' })
  }

  const visible = isElementVisible(iframe, win)
  const rect = safeGetBoundingClientRect(iframe)
  const style = getComputedStyleCached(win, iframe)
  if (hasNonAxisAlignedAncestorTransform(iframe, win)) {
    const envelopeRect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
    const zeroSize = !visible || rect.width <= 0 || rect.height <= 0
    if (zeroSize) {
      return { found: true, contentRect: envelopeRect, scaleX: 0, scaleY: 0, zeroSize: true, occluded: false }
    }
    if (query.testPoint !== undefined) {
      return {
        found: true,
        contentRect: envelopeRect,
        scaleX: 0,
        scaleY: 0,
        zeroSize: false,
        occluded: true,
        occludedBy: { tag: 'iframe', role: 'iframe', name: 'transformed' },
      }
    }
    return { found: true, contentRect: envelopeRect, scaleX: 0, scaleY: 0, zeroSize: false, occluded: false }
  }
  const borderLeft = parsePx(style.borderLeftWidth)
  const borderTop = parsePx(style.borderTopWidth)
  const borderRight = parsePx(style.borderRightWidth)
  const borderBottom = parsePx(style.borderBottomWidth)
  const paddingLeft = parsePx(style.paddingLeft)
  const paddingTop = parsePx(style.paddingTop)
  const paddingRight = parsePx(style.paddingRight)
  const paddingBottom = parsePx(style.paddingBottom)

  const rawClientW = (iframe as unknown as { clientWidth?: number }).clientWidth
  const rawClientH = (iframe as unknown as { clientHeight?: number }).clientHeight
  const rawOffsetW = (iframe as unknown as { offsetWidth?: number }).offsetWidth
  const rawOffsetH = (iframe as unknown as { offsetHeight?: number }).offsetHeight

  // `getBoundingClientRect()` 返回 CSS transform 缩放后的视觉尺寸，而 `border`/`padding`/`clientWidth` 是未缩放布局像素：
  // 必须先由未缩放 border-box 宽度求 `scaleX`/`scaleY`，再把缩放后的 border/padding 从视觉矩形中扣除。
  const layoutBorderBoxW =
    typeof rawOffsetW === 'number' && rawOffsetW > 0
      ? rawOffsetW
      : typeof rawClientW === 'number' && rawClientW > 0
        ? rawClientW + borderLeft + borderRight
        : 0
  const layoutBorderBoxH =
    typeof rawOffsetH === 'number' && rawOffsetH > 0
      ? rawOffsetH
      : typeof rawClientH === 'number' && rawClientH > 0
        ? rawClientH + borderTop + borderBottom
        : 0

  const scaleX = layoutBorderBoxW > 0 && rect.width > 0 ? rect.width / layoutBorderBoxW : 1
  const scaleY = layoutBorderBoxH > 0 && rect.height > 0 ? rect.height / layoutBorderBoxH : 1

  const innerClientW =
    typeof rawClientW === 'number' && rawClientW > 0 ? Math.max(0, rawClientW - paddingLeft - paddingRight) : 0
  const innerClientH =
    typeof rawClientH === 'number' && rawClientH > 0 ? Math.max(0, rawClientH - paddingTop - paddingBottom) : 0

  const contentX = rect.x + (borderLeft + paddingLeft) * scaleX
  const contentY = rect.y + (borderTop + paddingTop) * scaleY
  const contentWidth =
    innerClientW > 0
      ? innerClientW * scaleX
      : Math.max(0, rect.width - (borderLeft + borderRight + paddingLeft + paddingRight) * scaleX)
  const contentHeight =
    innerClientH > 0
      ? innerClientH * scaleY
      : Math.max(0, rect.height - (borderTop + borderBottom + paddingTop + paddingBottom) * scaleY)
  const contentRect = { x: contentX, y: contentY, width: contentWidth, height: contentHeight }

  const zeroSize = !visible || contentWidth <= 0 || contentHeight <= 0
  if (zeroSize) {
    return { found: true, contentRect, scaleX, scaleY, zeroSize: true, occluded: false }
  }

  if (query.testPoint !== undefined) {
    const px = contentX + query.testPoint.x * scaleX
    const py = contentY + query.testPoint.y * scaleY
    const clippedByFrame =
      px < contentX || px > contentX + contentWidth || py < contentY || py > contentY + contentHeight
    const viewportW = typeof win.innerWidth === 'number' ? win.innerWidth : 0
    const viewportH = typeof win.innerHeight === 'number' ? win.innerHeight : 0
    const clippedByViewport =
      (viewportW > 0 && (px < 0 || px > viewportW)) || (viewportH > 0 && (py < 0 || py > viewportH))
    if (clippedByFrame || clippedByViewport) {
      return { found: true, contentRect, scaleX, scaleY, zeroSize: true, occluded: false }
    }
    const hit = deepElementFromPoint(doc, px, py)
    if (hit !== null && !isHitOnTarget(iframe, hit)) {
      return {
        found: true,
        contentRect,
        scaleX,
        scaleY,
        zeroSize: false,
        occluded: true,
        occludedBy: extractOccludedBySummary(hit, win),
      }
    }
  }

  return { found: true, contentRect, scaleX, scaleY, zeroSize: false, occluded: false }
}
