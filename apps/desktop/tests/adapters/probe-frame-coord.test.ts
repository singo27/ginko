/**
 * 多帧树遍历与跨 iframe 坐标换算纯函数单测（决策 0059 / 规格 0017 §2.3）。
 */
import { describe, expect, it } from 'vitest'
import {
  buildAncestorChain,
  buildFrameTreeOrder,
  findFrameInSubtree,
  transformRectThroughFrame,
  type WebFrameLike,
} from '../../src/adapters/electron/probe-frame-coord'

function makeFrame(
  id: number,
  opts?: { url?: string; origin?: string; name?: string; detached?: boolean; destroyed?: boolean },
): WebFrameLike & { childrenMut: WebFrameLike[]; parentMut: WebFrameLike | null } {
  const childrenMut: WebFrameLike[] = []
  const node = {
    frameTreeNodeId: id,
    url: opts?.url ?? `https://frame-${id}.example/`,
    origin: opts?.origin ?? `https://frame-${id}.example`,
    name: opts?.name ?? '',
    detached: opts?.detached ?? false,
    parentMut: null as WebFrameLike | null,
    childrenMut,
    get parent(): WebFrameLike | null {
      return node.parentMut
    },
    get frames(): readonly WebFrameLike[] {
      return childrenMut
    },
    get framesInSubtree(): readonly WebFrameLike[] {
      const all: WebFrameLike[] = [node]
      const walk = (f: WebFrameLike): void => {
        for (const c of f.frames) {
          all.push(c)
          walk(c)
        }
      }
      walk(node)
      return all
    },
    isDestroyed: () => opts?.destroyed ?? false,
    send: () => {},
  }
  return node
}

function attach(
  parent: ReturnType<typeof makeFrame>,
  child: ReturnType<typeof makeFrame>,
): ReturnType<typeof makeFrame> {
  child.parentMut = parent
  parent.childrenMut.push(child)
  return child
}

describe('probe-frame-coord 多帧树遍历与坐标换算（0059 / 0017 §2.3）', () => {
  it('buildFrameTreeOrder 遵循 maxFrames 与 maxDepth 限制，过滤 detached 帧并记录 limit', () => {
    const main = makeFrame(1)
    const c2 = attach(main, makeFrame(2))
    const c3 = attach(c2, makeFrame(3))
    attach(c3, makeFrame(4)) // depth = 3 -> 超 maxDepth=2
    attach(main, makeFrame(5, { detached: true })) // detached -> 直接跳过
    attach(main, makeFrame(6)) // included 达 maxFrames=3 后受帧数限制

    const { included, skipped } = buildFrameTreeOrder(main, 3, 2)
    expect(included.map((e) => `${e.frameId}@${e.depth}`)).toEqual(['main@0', 'f2@1', 'f3@2'])
    expect(skipped).toEqual([
      expect.objectContaining({ frameId: 'f4', parentFrameId: 'f3', skippedReason: 'limit' }),
      expect.objectContaining({ frameId: 'f6', parentFrameId: 'main', skippedReason: 'limit' }),
    ])
  })

  it('findFrameInSubtree 与 buildAncestorChain 正确定位嵌套帧并在断链/脱离时返回 null', () => {
    const main = makeFrame(1)
    const mid = attach(main, makeFrame(10))
    const leaf = attach(mid, makeFrame(20))

    expect(findFrameInSubtree(main, 20)).toBe(leaf)
    expect(findFrameInSubtree(main, 999)).toBeNull()
    expect(buildAncestorChain(main, leaf)?.map((f) => f.frameTreeNodeId)).toEqual([1, 10, 20])

    // 中间帧脱离 -> 返回 null
    const detachedMid = attach(main, makeFrame(30, { detached: true }))
    const orphanLeaf = attach(detachedMid, makeFrame(31))
    expect(buildAncestorChain(main, orphanLeaf)).toBeNull()
  })

  it('transformRectThroughFrame 正确处理平移、CSS 缩放与内容盒求交裁剪', () => {
    // 1x 无裁剪
    expect(
      transformRectThroughFrame(
        { x: 10, y: 20, width: 80, height: 30 },
        { contentRect: { x: 100, y: 50, width: 300, height: 200 }, scaleX: 1, scaleY: 1 },
      ),
    ).toEqual({ x: 110, y: 70, width: 80, height: 30 })

    // 2x 缩放 + 部分裁剪至右边界 (100 + 200 = 300)
    expect(
      transformRectThroughFrame(
        { x: 80, y: 10, width: 40, height: 20 },
        { contentRect: { x: 100, y: 50, width: 200, height: 100 }, scaleX: 2, scaleY: 2 },
      ),
    ).toEqual({ x: 260, y: 70, width: 40, height: 40 })

    // 完全落在内容盒之外 -> null
    expect(
      transformRectThroughFrame(
        { x: 400, y: 10, width: 40, height: 20 },
        { contentRect: { x: 100, y: 50, width: 200, height: 100 }, scaleX: 1, scaleY: 1 },
      ),
    ).toBeNull()
  })
})
