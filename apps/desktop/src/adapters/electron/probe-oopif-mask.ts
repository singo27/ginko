/**
 * 多帧 / 跨源 OOPIF 敏感遮罩投影、元素定位解析、表单回读校验、文本查找与闲置丢弃安全检查。
 */
import type { WebContents } from 'electron'
import { GinkoError } from '@ginko/browser-core'
import {
  MAX_PROBE_FRAME_DEPTH,
  MAX_PROBE_FRAMES,
  parseFrameRef,
  type ProbeDiscardCheckResult,
  type ProbeFindTextResult,
  type ProbeFrameLocateResult,
  type ProbeFrameMetaResult,
  type ProbeResolveResult,
  type ProbeSensitiveRects,
  type ProbeWaitCheckResult,
} from '@ginko/desktop-contracts'
import {
  buildAncestorChain,
  buildFrameTreeOrder,
  findFrameInSubtree,
  isFrameAlive,
  transformRectThroughFrame,
  type FrameRect,
  type WebFrameLike,
} from './probe-frame-coord'
import {
  isDiscardCheckResult,
  isFindTextResult,
  isResolveResult,
  isSensitiveRectsResult,
  isWaitCheckResult,
  resolveMainFrame,
  type ProbeTransport,
} from './probe-transport'

export type ProbeResolveOptions = {
  focusMode?: 'none' | 'focus' | 'select-all'
  allowHeal?: boolean
}

const DISCARD_CHECK_TIMEOUT_MS = 400

async function computeSubframeTransformChain(
  transport: ProbeTransport,
  webContents: WebContents,
  mainFrame: WebFrameLike,
  targetFrame: WebFrameLike,
  edgeCache?: Map<
    number,
    Promise<{
      located: ProbeFrameLocateResult | null
      responsive: boolean
    }>
  >,
): Promise<
  | {
      kind: 'visible'
      steps: Array<{ contentRect: FrameRect; scaleX?: number; scaleY?: number }>
      topRect: FrameRect
      targetResponsive: boolean
    }
  | { kind: 'hidden' }
  | { kind: 'unlocatable' }
> {
  const chain = buildAncestorChain(mainFrame, targetFrame)
  if (chain === null || chain.length < 2) return { kind: 'hidden' }

  const resolveEdge = (
    parent: WebFrameLike,
    child: WebFrameLike,
  ): Promise<{ located: ProbeFrameLocateResult | null; responsive: boolean }> => {
    const existing = edgeCache?.get(child.frameTreeNodeId)
    if (existing !== undefined) return existing
    const promise = (async () => {
      let childIndex: number | null = null
      let childUrl = child.url ?? ''
      let responsive = true
      try {
        const meta = await transport.requestFrameMeta(webContents, child)
        childIndex = meta.childIndex
        if (meta.url !== '') childUrl = meta.url
      } catch {
        responsive = false
      }
      try {
        const located = await transport.requestFrameLocate(webContents, parent, {
          childIndex,
          frameName: child.name,
          frameUrl: childUrl,
          scrollIntoView: false,
        })
        return { located, responsive }
      } catch {
        return { located: null, responsive }
      }
    })()
    edgeCache?.set(child.frameTreeNodeId, promise)
    return promise
  }

  const edgeResults = await Promise.all(
    Array.from({ length: chain.length - 1 }, (_unused, idx) => {
      const i = chain.length - 2 - idx
      return resolveEdge(chain[i]!, chain[i + 1]!)
    }),
  )

  const steps: Array<{ contentRect: FrameRect; scaleX?: number; scaleY?: number }> = []
  let targetResponsive = true
  for (let idx = 0; idx < edgeResults.length; idx += 1) {
    const { located, responsive } = edgeResults[idx]!
    if (idx === 0 && !responsive) targetResponsive = false
    if (located === null || !located.found || located.contentRect === undefined) return { kind: 'unlocatable' }
    if (located.zeroSize === true) return { kind: 'hidden' }
    steps.push({
      contentRect: located.contentRect,
      ...(located.scaleX !== undefined ? { scaleX: located.scaleX } : {}),
      ...(located.scaleY !== undefined ? { scaleY: located.scaleY } : {}),
    })
  }

  let topRect: FrameRect | null = { ...steps[0]!.contentRect }
  for (let i = 1; i < steps.length; i += 1) {
    if (topRect === null) break
    topRect = transformRectThroughFrame(topRect, steps[i]!)
  }
  if (topRect === null) return { kind: 'hidden' }
  return { kind: 'visible', steps, topRect, targetResponsive }
}

/** 上报敏感元素矩形（主帧 + 子帧聚合；无响应可见子帧 fail-closed 整框遮罩，S1/I20）。 */
export async function collectSensitiveRects(
  transport: ProbeTransport,
  webContents: WebContents,
): Promise<ProbeSensitiveRects> {
  if (webContents.isDestroyed()) {
    throw new GinkoError('STAGE_UNAVAILABLE', '标签已销毁，无法读取敏感元素矩形')
  }
  const mainFrame = resolveMainFrame(webContents)
  const mainReq = transport.sendRequest(
    webContents,
    mainFrame,
    (requestId) => ({ requestId, kind: 'sensitive-rects' }),
    isSensitiveRectsResult,
    {
      timeoutCode: 'SCREENSHOT_UNAVAILABLE',
      timeoutMessage: '页面探针未返回敏感元素矩形',
      mismatchMessage: '探针响应类型不符（期望 sensitive-rects）',
    },
  )
  if (mainFrame === null || mainFrame.frames.length === 0) {
    return mainReq
  }

  const { included, skipped } = buildFrameTreeOrder(mainFrame, MAX_PROBE_FRAMES, MAX_PROBE_FRAME_DEPTH)
  const edgeCache = new Map<
    number,
    Promise<{
      located: ProbeFrameLocateResult | null
      responsive: boolean
    }>
  >()

  const childEntries = included.slice(1)
  const [mainRes, childRectLists, skippedRectLists] = await Promise.all([
    mainReq,
    Promise.all(
      childEntries.map(async (entry): Promise<FrameRect[]> => {
        if (!isFrameAlive(entry.frame)) return []
        const geom = await computeSubframeTransformChain(transport, webContents, mainFrame, entry.frame, edgeCache)
        if (geom.kind === 'hidden') return []
        if (geom.kind === 'unlocatable') {
          throw new GinkoError('SCREENSHOT_UNAVAILABLE', '无法定位可见子帧敏感遮罩区域，拒绝返回未遮罩图像', {
            reason: 'subframe_mask_unlocatable',
            frameId: entry.frameId,
          })
        }
        if (!geom.targetResponsive) {
          return [geom.topRect]
        }
        try {
          const subRes = await transport.sendRequest(
            webContents,
            entry.frame,
            (requestId) => ({ requestId, kind: 'sensitive-rects' }),
            isSensitiveRectsResult,
            {
              timeoutMs: transport.subframeTimeoutMs,
              timeoutCode: 'SCREENSHOT_UNAVAILABLE',
              timeoutMessage: '子帧探针未返回敏感元素矩形',
              mismatchMessage: '子帧探针响应类型不符（期望 sensitive-rects）',
            },
          )
          const mappedRects: FrameRect[] = []
          for (const r of subRes.rects) {
            let mapped: FrameRect | null = r
            for (const step of geom.steps) {
              if (mapped === null) break
              mapped = transformRectThroughFrame(mapped, step)
            }
            if (mapped !== null) mappedRects.push(mapped)
          }
          return mappedRects
        } catch {
          return [geom.topRect]
        }
      }),
    ),
    Promise.all(
      skipped.map(async (sk): Promise<FrameRect[]> => {
        const id = Number(sk.frameId.slice(1))
        const frame = Number.isSafeInteger(id) ? findFrameInSubtree(mainFrame, id) : null
        if (frame === null) return []
        const geom = await computeSubframeTransformChain(transport, webContents, mainFrame, frame, edgeCache)
        if (geom.kind === 'hidden') return []
        if (geom.kind === 'visible') return [geom.topRect]
        throw new GinkoError('SCREENSHOT_UNAVAILABLE', '超出多帧上限且无法确定子帧遮罩区域，拒绝返回未遮罩图像', {
          reason: 'subframe_limit_mask_failed',
          frameId: sk.frameId,
        })
      }),
    ),
  ])

  const rects: FrameRect[] = [...mainRes.rects]
  for (const list of childRectLists) rects.push(...list)
  for (const list of skippedRectLists) rects.push(...list)

  return { rects }
}

/** 解析快照元素引用：主帧走单跳快路径；子帧走多帧坐标/遮挡换算与延迟聚焦。 */
export async function resolveProbeRef(
  transport: ProbeTransport,
  webContents: WebContents,
  ref: string,
  options?: boolean | ProbeResolveOptions,
): Promise<ProbeResolveResult> {
  if (webContents.isDestroyed()) {
    throw new GinkoError('STAGE_UNAVAILABLE', '标签已销毁，无法解析元素引用')
  }
  const focusMode: 'none' | 'focus' | 'select-all' =
    typeof options === 'boolean' ? (options ? 'select-all' : 'none') : (options?.focusMode ?? 'none')
  const allowHeal = typeof options === 'object' && options !== null ? options.allowHeal : undefined

  const { frameTreeNodeId, innerRef } = parseFrameRef(ref)
  const mainFrame = resolveMainFrame(webContents)

  if (frameTreeNodeId === null) {
    return transport.sendRequest(
      webContents,
      mainFrame,
      (requestId) => ({
        requestId,
        kind: 'resolve',
        ref: innerRef,
        focusMode,
        ...(allowHeal !== undefined ? { allowHeal } : {}),
      }),
      isResolveResult,
      {
        timeoutMessage: '页面探针解析元素超时',
        mismatchMessage: '探针响应类型不符（期望 resolve）',
      },
    )
  }

  if (mainFrame === null) return { found: false }
  const targetFrame = findFrameInSubtree(mainFrame, frameTreeNodeId)
  if (targetFrame === null) return { found: false }
  const chain = buildAncestorChain(mainFrame, targetFrame)
  if (chain === null || chain.length < 2) return { found: false }

  const childMetas: ProbeFrameMetaResult[] = []
  for (let i = 1; i < chain.length; i += 1) {
    try {
      childMetas.push(await transport.requestFrameMeta(webContents, chain[i]!))
    } catch {
      return { found: false }
    }
  }

  for (let i = 0; i < chain.length - 1; i += 1) {
    const parent = chain[i]!
    const child = chain[i + 1]!
    const meta = childMetas[i]!
    let located: ProbeFrameLocateResult
    try {
      located = await transport.requestFrameLocate(webContents, parent, {
        childIndex: meta.childIndex,
        frameName: child.name,
        frameUrl: meta.url || child.url,
        scrollIntoView: true,
      })
    } catch {
      return { found: false }
    }
    if (!located.found) return { found: false }
    if (located.zeroSize === true) {
      return {
        found: true,
        rect: located.contentRect ?? { x: 0, y: 0, width: 0, height: 0 },
        zeroSize: true,
        occluded: false,
      }
    }
  }

  let childRes: ProbeResolveResult
  try {
    childRes = await transport.sendRequest(
      webContents,
      targetFrame,
      (requestId) => ({
        requestId,
        kind: 'resolve',
        ref: innerRef,
        focusMode: 'none',
        ...(allowHeal !== undefined ? { allowHeal } : {}),
      }),
      isResolveResult,
      {
        timeoutMs: transport.subframeTimeoutMs,
        timeoutMessage: '子帧探针解析元素超时',
        mismatchMessage: '子帧探针响应类型不符（期望 resolve）',
      },
    )
  } catch {
    return { found: false }
  }
  if (!childRes.found || childRes.rect === undefined || childRes.zeroSize === true || childRes.occluded === true) {
    return childRes
  }

  let oopifIndex = -1
  for (let k = chain.length - 1; k >= 1; k -= 1) {
    const childOrigin = childMetas[k - 1]!.origin || chain[k]!.origin || ''
    const parentOrigin = k === 1 ? chain[0]!.origin || '' : childMetas[k - 2]!.origin || chain[k - 1]!.origin || ''
    if (childOrigin !== '' && parentOrigin !== '' && childOrigin !== parentOrigin) {
      oopifIndex = k
      break
    }
  }
  let oopifLocalRect: FrameRect | null = null
  let oopifFrameRect: FrameRect | null = null

  let currentRect: FrameRect = childRes.rect
  for (let i = chain.length - 2; i >= 0; i -= 1) {
    const parent = chain[i]!
    const child = chain[i + 1]!
    const meta = childMetas[i]!
    if (i + 1 === oopifIndex) {
      oopifLocalRect = { ...currentRect }
    }
    const center = {
      x: currentRect.x + currentRect.width / 2,
      y: currentRect.y + currentRect.height / 2,
    }
    let located: ProbeFrameLocateResult
    try {
      located = await transport.requestFrameLocate(webContents, parent, {
        childIndex: meta.childIndex,
        frameName: child.name,
        frameUrl: meta.url || child.url,
        scrollIntoView: false,
        testPoint: center,
      })
    } catch {
      return { found: false }
    }
    if (!located.found || located.contentRect === undefined) return { found: false }
    if (located.zeroSize === true) return { ...childRes, zeroSize: true, occluded: false }
    if (located.occluded === true) {
      return {
        ...childRes,
        zeroSize: false,
        occluded: true,
        ...(located.occludedBy !== undefined ? { occludedBy: located.occludedBy } : {}),
      }
    }
    const step = {
      contentRect: located.contentRect,
      ...(located.scaleX !== undefined ? { scaleX: located.scaleX } : {}),
      ...(located.scaleY !== undefined ? { scaleY: located.scaleY } : {}),
    }
    if (i + 1 === oopifIndex) {
      oopifFrameRect = { ...located.contentRect }
    } else if (oopifFrameRect !== null) {
      oopifFrameRect = transformRectThroughFrame(oopifFrameRect, step)
    }
    const mapped = transformRectThroughFrame(currentRect, step)
    if (mapped === null) return { ...childRes, zeroSize: true, occluded: false }
    currentRect = mapped
  }

  if (focusMode !== 'none') {
    try {
      const focused = await transport.requestFocusRef(webContents, targetFrame, innerRef, focusMode)
      if (!focused.focused) return { found: false }
    } catch {
      return { found: false }
    }
  }

  const oopifMeta = oopifIndex >= 1 ? childMetas[oopifIndex - 1] : undefined
  const oopifFrame = oopifIndex >= 1 ? chain[oopifIndex] : undefined
  const frameTarget =
    oopifLocalRect !== null && oopifFrameRect !== null && oopifMeta !== undefined && oopifFrame !== undefined
      ? {
          url: oopifMeta.url || oopifFrame.url || '',
          origin: oopifMeta.origin || oopifFrame.origin || '',
          localRect: oopifLocalRect,
          frameRect: oopifFrameRect,
        }
      : undefined

  return {
    ...childRes,
    rect: currentRect,
    zeroSize: false,
    occluded: false,
    ...(frameTarget !== undefined ? { frameTarget } : {}),
  }
}

export async function findProbeText(
  transport: ProbeTransport,
  webContents: WebContents,
  query: string,
): Promise<ProbeFindTextResult> {
  if (webContents.isDestroyed()) {
    throw new GinkoError('STAGE_UNAVAILABLE', '标签已销毁，无法查找页面文本')
  }
  const mainFrame = resolveMainFrame(webContents)
  if (mainFrame === null || mainFrame.frames.length === 0) {
    return transport.sendRequest(
      webContents,
      mainFrame,
      (requestId) => ({ requestId, kind: 'find-text', query }),
      isFindTextResult,
      {
        timeoutMessage: '页面探针查找超时（页面可能卡死）',
        mismatchMessage: '探针响应类型不符（期望 find-text）',
      },
    )
  }

  const { included } = buildFrameTreeOrder(mainFrame, MAX_PROBE_FRAMES, MAX_PROBE_FRAME_DEPTH)
  const [mainRes, childResults] = await Promise.all([
    transport.sendRequest(
      webContents,
      mainFrame,
      (requestId) => ({ requestId, kind: 'find-text', query }),
      isFindTextResult,
      {
        timeoutMessage: '页面探针查找超时（页面可能卡死）',
        mismatchMessage: '探针响应类型不符（期望 find-text）',
      },
    ),
    Promise.allSettled(
      included.slice(1).map((entry) =>
        transport.sendRequest(
          webContents,
          entry.frame,
          (requestId) => ({ requestId, kind: 'find-text', query }),
          isFindTextResult,
          {
            timeoutMs: transport.subframeTimeoutMs,
            timeoutMessage: '子帧探针查找超时',
            mismatchMessage: '子帧探针响应类型不符（期望 find-text）',
          },
        ),
      ),
    ),
  ])
  let matches = mainRes.matches
  for (const settled of childResults) {
    if (settled.status === 'fulfilled') matches += settled.value.matches
  }
  return { matches }
}

export async function verifyProbeValue(
  transport: ProbeTransport,
  webContents: WebContents,
  ref: string,
  expected: string,
): Promise<ProbeWaitCheckResult> {
  if (webContents.isDestroyed()) throw new GinkoError('STAGE_UNAVAILABLE', '标签已销毁，无法校验输入结果')
  const { frameTreeNodeId, innerRef } = parseFrameRef(ref)
  const mainFrame = resolveMainFrame(webContents)
  let targetFrame: WebFrameLike | null = mainFrame
  if (frameTreeNodeId !== null) {
    if (mainFrame === null) return { found: false, matched: false }
    targetFrame = findFrameInSubtree(mainFrame, frameTreeNodeId)
    if (targetFrame === null) return { found: false, matched: false }
  }
  return transport.sendRequest(
    webContents,
    targetFrame,
    (requestId) => ({ requestId, kind: 'verify-value', ref: innerRef, expected }),
    isWaitCheckResult,
    {
      timeoutMessage: '页面探针回读校验超时',
      mismatchMessage: '探针响应类型不符（期望 verify-value）',
    },
  )
}

export async function selectProbeOption(
  transport: ProbeTransport,
  webContents: WebContents,
  ref: string,
  value: string,
): Promise<ProbeWaitCheckResult> {
  if (webContents.isDestroyed()) throw new GinkoError('STAGE_UNAVAILABLE', '标签已销毁，无法选择下拉选项')
  const { frameTreeNodeId, innerRef } = parseFrameRef(ref)
  const mainFrame = resolveMainFrame(webContents)
  let targetFrame: WebFrameLike | null = mainFrame
  if (frameTreeNodeId !== null) {
    if (mainFrame === null) return { found: false, matched: false }
    targetFrame = findFrameInSubtree(mainFrame, frameTreeNodeId)
    if (targetFrame === null) return { found: false, matched: false }
  }
  return transport.sendRequest(
    webContents,
    targetFrame,
    (requestId) => ({ requestId, kind: 'select-option', ref: innerRef, value }),
    isWaitCheckResult,
    {
      timeoutMessage: '页面探针下拉选择超时',
      mismatchMessage: '探针响应类型不符（期望 select-option）',
    },
  )
}

export async function checkProbeDiscardSafe(transport: ProbeTransport, webContents: WebContents): Promise<boolean> {
  if (webContents.isDestroyed()) return false
  let mainFrame: WebFrameLike | null
  try {
    mainFrame = resolveMainFrame(webContents)
  } catch {
    return false
  }
  const mainCheckTimeoutMs = Math.max(1, Math.min(DISCARD_CHECK_TIMEOUT_MS, transport.timeoutMs))
  const childCheckTimeoutMs = Math.max(1, Math.min(DISCARD_CHECK_TIMEOUT_MS, transport.subframeTimeoutMs))
  const requestOnFrame = (frame: WebFrameLike | null, timeoutMs: number): Promise<ProbeDiscardCheckResult> =>
    transport.sendRequest(
      webContents,
      frame,
      (requestId) => ({ requestId, kind: 'discard-check' }),
      isDiscardCheckResult,
      {
        timeoutMs,
        timeoutMessage: '页面探针丢弃安全检查超时',
        mismatchMessage: '探针响应类型不符（期望 discard-check）',
      },
    )

  try {
    if (mainFrame === null || mainFrame.frames.length === 0) {
      const res = await requestOnFrame(mainFrame, mainCheckTimeoutMs)
      return !webContents.isDestroyed() && !res.dirtyUserInput && !res.activeEditable
    }
    const { included, skipped } = buildFrameTreeOrder(mainFrame, MAX_PROBE_FRAMES, MAX_PROBE_FRAME_DEPTH)
    if (skipped.length > 0) return false
    const results = await Promise.all(
      included.map((entry, idx) => requestOnFrame(entry.frame, idx === 0 ? mainCheckTimeoutMs : childCheckTimeoutMs)),
    )
    if (webContents.isDestroyed()) return false
    return results.every((res) => !res.dirtyUserInput && !res.activeEditable)
  } catch {
    return false
  }
}
