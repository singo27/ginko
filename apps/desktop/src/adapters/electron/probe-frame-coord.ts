/**
 * 多帧树遍历与跨 iframe 坐标换算纯函数（零 Electron 运行时依赖，决策 0059 / 规格 0017 §2.3）。
 */
import { MAX_PROBE_FRAME_DEPTH, MAX_PROBE_FRAMES, type ProbeFrameInfo } from '@ginko/desktop-contracts'

export type FrameRect = { x: number; y: number; width: number; height: number }

/** 与 Electron `WebFrameMain` 对齐的窄结构接口，便于纯函数单测。 */
export type WebFrameLike = {
  readonly frameTreeNodeId: number
  readonly url: string
  readonly origin: string
  readonly name: string
  readonly detached: boolean
  readonly parent: WebFrameLike | null
  readonly frames: readonly WebFrameLike[]
  readonly framesInSubtree: readonly WebFrameLike[]
  isDestroyed(): boolean
  send(channel: string, ...args: unknown[]): void
}

export type FrameVisitEntry = {
  frame: WebFrameLike
  frameId: string
  parentFrameId: string | undefined
  depth: number
}

export type FrameTreeTraversal = {
  included: FrameVisitEntry[]
  skipped: ProbeFrameInfo[]
}

export function isFrameAlive(frame: WebFrameLike | null | undefined): frame is WebFrameLike {
  if (frame === null || frame === undefined) return false
  try {
    return !frame.detached && !frame.isDestroyed()
  } catch {
    return false
  }
}

export function frameIdOf(frame: WebFrameLike, mainFrame: WebFrameLike): string {
  return frame === mainFrame || frame.frameTreeNodeId === mainFrame.frameTreeNodeId
    ? 'main'
    : `f${frame.frameTreeNodeId}`
}

/**
 * 按树序遍历 `mainFrame` 子树（受 `maxFrames` 与 `maxDepth` 双重限制）：
 * - `included[0]` 恒为 `mainFrame`（`frameId: 'main'`）；
 * - 超出帧数或深度的活子帧记入 `skipped`（`skippedReason: 'limit'`）。
 */
export function buildFrameTreeOrder(
  mainFrame: WebFrameLike,
  maxFrames: number = MAX_PROBE_FRAMES,
  maxDepth: number = MAX_PROBE_FRAME_DEPTH,
): FrameTreeTraversal {
  const included: FrameVisitEntry[] = []
  const skipped: ProbeFrameInfo[] = []
  if (!isFrameAlive(mainFrame)) return { included, skipped }

  included.push({ frame: mainFrame, frameId: 'main', parentFrameId: undefined, depth: 0 })
  const visited = new Set<number>([mainFrame.frameTreeNodeId])

  const visitChildren = (parent: WebFrameLike, parentId: string, parentDepth: number): void => {
    const children = parent.frames ?? []
    for (const child of children) {
      if (!isFrameAlive(child)) continue
      if (visited.has(child.frameTreeNodeId)) continue
      visited.add(child.frameTreeNodeId)
      const childId = `f${child.frameTreeNodeId}`
      const nextDepth = parentDepth + 1
      if (nextDepth > maxDepth || included.length >= maxFrames) {
        skipped.push({
          frameId: childId,
          parentFrameId: parentId,
          origin: child.origin ?? '',
          url: child.url ?? '',
          title: '',
          skippedReason: 'limit',
        })
        continue
      }
      included.push({ frame: child, frameId: childId, parentFrameId: parentId, depth: nextDepth })
      visitChildren(child, childId, nextDepth)
    }
  }

  visitChildren(mainFrame, 'main', 0)
  return { included, skipped }
}

/** 在 `mainFrame.framesInSubtree` 中按 `frameTreeNodeId` 查找活帧。 */
export function findFrameInSubtree(mainFrame: WebFrameLike, frameTreeNodeId: number): WebFrameLike | null {
  if (!isFrameAlive(mainFrame)) return null
  for (const frame of mainFrame.framesInSubtree ?? []) {
    if (frame.frameTreeNodeId === frameTreeNodeId && isFrameAlive(frame)) {
      return frame
    }
  }
  return null
}

/**
 * 构造从 `mainFrame` 到 `targetFrame` 的完整祖先链 `[mainFrame, ..., parentFrame, targetFrame]`。
 * 若链上任一节点已脱离/销毁或无法回溯到 `mainFrame`，返回 `null`。
 */
export function buildAncestorChain(mainFrame: WebFrameLike, targetFrame: WebFrameLike): WebFrameLike[] | null {
  if (!isFrameAlive(mainFrame) || !isFrameAlive(targetFrame)) return null
  const chain: WebFrameLike[] = []
  const visited = new Set<number>()
  let current: WebFrameLike | null = targetFrame
  while (current !== null) {
    if (!isFrameAlive(current)) return null
    if (visited.has(current.frameTreeNodeId)) return null
    visited.add(current.frameTreeNodeId)
    chain.push(current)
    if (current === mainFrame || current.frameTreeNodeId === mainFrame.frameTreeNodeId) {
      chain.reverse()
      return chain
    }
    current = current.parent
  }
  return null
}

/**
 * 将子帧局部矩形 `childRect` 通过父 `<iframe>` 内容盒（平移 + 缩放）换算到父帧视口，并按 `contentRect` 求交裁剪。
 * 当 `scaleX <= 0` / `scaleY <= 0` 或 `nonAxisAligned === true`（旋转 / 斜切 / 负缩放变换，BR-PRB4）时，
 * fail-closed 保守扩展为整个 `contentRect` 包围盒，确保 `I20` 截图中的敏感输入框绝不被漏遮。
 * 若完全落在裁剪区外（交集宽或高 ≤ 0），返回 `null`。
 */
export function transformRectThroughFrame(
  childRect: FrameRect,
  locate: { contentRect: FrameRect; scaleX?: number; scaleY?: number; nonAxisAligned?: boolean },
): FrameRect | null {
  const { contentRect } = locate
  if (
    !Number.isFinite(childRect.x) ||
    !Number.isFinite(childRect.y) ||
    !Number.isFinite(childRect.width) ||
    !Number.isFinite(childRect.height) ||
    !Number.isFinite(contentRect.x) ||
    !Number.isFinite(contentRect.y) ||
    !Number.isFinite(contentRect.width) ||
    !Number.isFinite(contentRect.height)
  ) {
    return null
  }
  if (contentRect.width <= 0 || contentRect.height <= 0) return null
  if (childRect.width <= 0 || childRect.height <= 0) return null
  const nonAxisAligned =
    locate.nonAxisAligned === true ||
    (locate.scaleX !== undefined && (!Number.isFinite(locate.scaleX) || locate.scaleX <= 0)) ||
    (locate.scaleY !== undefined && (!Number.isFinite(locate.scaleY) || locate.scaleY <= 0))
  if (nonAxisAligned) {
    return { x: contentRect.x, y: contentRect.y, width: contentRect.width, height: contentRect.height }
  }
  const scaleX = locate.scaleX ?? 1
  const scaleY = locate.scaleY ?? 1

  const tx0 = contentRect.x + childRect.x * scaleX
  const ty0 = contentRect.y + childRect.y * scaleY
  const tx1 = tx0 + childRect.width * scaleX
  const ty1 = ty0 + childRect.height * scaleY

  const cx0 = Math.max(tx0, contentRect.x)
  const cy0 = Math.max(ty0, contentRect.y)
  const cx1 = Math.min(tx1, contentRect.x + contentRect.width)
  const cy1 = Math.min(ty1, contentRect.y + contentRect.height)

  if (!(cx1 > cx0) || !(cy1 > cy0)) return null
  return { x: cx0, y: cy0, width: cx1 - cx0, height: cy1 - cy0 }
}
