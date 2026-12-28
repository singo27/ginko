/**
 * 探针多帧条件等待编排：存在类早退竞速、全称消失类跨帧复核与 `observeMs` 事件驱动唤醒。
 */
import type { WebContents } from 'electron'
import { GinkoError } from '@ginko/browser-core'
import {
  MAX_PROBE_FRAME_DEPTH,
  MAX_PROBE_FRAMES,
  parseFrameRef,
  type ProbeWaitCheckResult,
} from '@ginko/desktop-contracts'
import { buildFrameTreeOrder, findFrameInSubtree, isFrameAlive, type WebFrameLike } from './probe-frame-coord'
import { isWaitCheckResult, resolveMainFrame, type ProbeTransport } from './probe-transport'

function requestWaitCheckOnFrame(
  transport: ProbeTransport,
  webContents: WebContents,
  frame: WebFrameLike | null,
  input: {
    text?: string
    textGone?: string
    selector?: string
    selectorGone?: string
    refGone?: string
    observeMs?: number
  },
  timeoutMs?: number,
): Promise<ProbeWaitCheckResult> {
  return transport.sendRequest(
    webContents,
    frame,
    (requestId) => ({
      requestId,
      kind: 'wait-check',
      ...(input.text !== undefined ? { text: input.text } : {}),
      ...(input.textGone !== undefined ? { textGone: input.textGone } : {}),
      ...(input.selector !== undefined ? { selector: input.selector } : {}),
      ...(input.selectorGone !== undefined ? { selectorGone: input.selectorGone } : {}),
      ...(input.refGone !== undefined ? { refGone: input.refGone } : {}),
      ...(input.observeMs !== undefined && input.observeMs > 0 ? { observeMs: input.observeMs } : {}),
    }),
    isWaitCheckResult,
    {
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      timeoutMessage: timeoutMs !== undefined ? '子帧探针等待条件检测超时' : '页面探针等待条件检测超时',
      mismatchMessage:
        timeoutMs !== undefined ? '子帧探针响应类型不符（期望 wait-check）' : '探针响应类型不符（期望 wait-check）',
    },
  )
}

export async function runProbeWaitCheck(
  transport: ProbeTransport,
  webContents: WebContents,
  input: {
    text?: string
    textGone?: string
    selector?: string
    selectorGone?: string
    refGone?: string
  },
  options?: { timeoutMs?: number; observeMs?: number },
): Promise<ProbeWaitCheckResult> {
  if (webContents.isDestroyed()) {
    throw new GinkoError('STAGE_UNAVAILABLE', '标签已销毁，无法检查等待条件')
  }
  const mainTimeoutMs =
    options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs)
      ? Math.max(1, Math.min(transport.timeoutMs, Math.floor(options.timeoutMs)))
      : undefined
  const childTimeoutMs =
    mainTimeoutMs !== undefined ? Math.min(transport.subframeTimeoutMs, mainTimeoutMs) : transport.subframeTimeoutMs
  const hasText = input.text !== undefined && input.text !== ''
  const hasTextGone = input.textGone !== undefined && input.textGone !== ''
  const hasSelector = input.selector !== undefined && input.selector !== ''
  const hasSelectorGone = input.selectorGone !== undefined && input.selectorGone !== ''
  const hasRefGone = input.refGone !== undefined && input.refGone !== ''
  const hasDomConditions = hasText || hasTextGone || hasSelector || hasSelectorGone

  const observeMs =
    options?.observeMs !== undefined && Number.isFinite(options.observeMs) && options.observeMs > 0
      ? Math.min(240, Math.floor(options.observeMs))
      : undefined
  const childObserveTimeoutMs =
    observeMs !== undefined
      ? Math.min(mainTimeoutMs ?? transport.timeoutMs, childTimeoutMs + observeMs)
      : childTimeoutMs

  const mainFrame = resolveMainFrame(webContents)
  const parsedRef = hasRefGone ? parseFrameRef(input.refGone!) : null
  const refOnMain = parsedRef !== null && parsedRef.frameTreeNodeId === null
  const refOnSubframe = parsedRef !== null && parsedRef.frameTreeNodeId !== null

  const checkSubframeRefGone = async (frameObserveMs?: number): Promise<boolean> => {
    if (!refOnSubframe || parsedRef === null || parsedRef.frameTreeNodeId === null) return true
    if (mainFrame === null) return true
    const targetFrame = findFrameInSubtree(mainFrame, parsedRef.frameTreeNodeId)
    if (targetFrame === null) return true
    try {
      const res = await requestWaitCheckOnFrame(
        transport,
        webContents,
        targetFrame,
        frameObserveMs !== undefined
          ? { refGone: parsedRef.innerRef, observeMs: frameObserveMs }
          : { refGone: parsedRef.innerRef },
        frameObserveMs !== undefined ? childObserveTimeoutMs : childTimeoutMs,
      )
      return res.refGoneOk ?? res.matched
    } catch (error) {
      if (webContents.isDestroyed()) throw error
      return !isFrameAlive(targetFrame)
    }
  }

  if (!hasDomConditions) {
    if (!hasRefGone) return { matched: true }
    if (refOnSubframe) {
      const refGoneOk = await checkSubframeRefGone(observeMs)
      return { matched: refGoneOk, refGoneOk }
    }
    const res = await requestWaitCheckOnFrame(
      transport,
      webContents,
      mainFrame,
      observeMs !== undefined ? { refGone: parsedRef!.innerRef, observeMs } : { refGone: parsedRef!.innerRef },
      mainTimeoutMs,
    )
    const refGoneOk = res.refGoneOk ?? res.matched
    return { matched: refGoneOk, refGoneOk }
  }

  const domInput = {
    ...(hasText ? { text: input.text } : {}),
    ...(hasTextGone ? { textGone: input.textGone } : {}),
    ...(hasSelector ? { selector: input.selector } : {}),
    ...(hasSelectorGone ? { selectorGone: input.selectorGone } : {}),
  }
  const mainInput = {
    ...domInput,
    ...(refOnMain && parsedRef !== null ? { refGone: parsedRef.innerRef } : {}),
  }

  if (mainFrame === null || mainFrame.frames.length === 0) {
    const mainRes = await requestWaitCheckOnFrame(
      transport,
      webContents,
      mainFrame,
      observeMs !== undefined ? { ...mainInput, observeMs } : mainInput,
      mainTimeoutMs,
    )
    if (refOnSubframe) {
      return { ...mainRes, refGoneOk: true, matched: mainRes.matched }
    }
    return mainRes
  }

  const { included } = buildFrameTreeOrder(mainFrame, MAX_PROBE_FRAMES, MAX_PROBE_FRAME_DEPTH)
  const childEntries = included.slice(1)

  if (!hasTextGone && !hasSelectorGone && !refOnSubframe) {
    const existenceFlags = { hasText, hasSelector, hasRefGone: refOnMain }
    const fastCheck = await raceMultiFrameExistenceCheck(
      webContents,
      requestWaitCheckOnFrame(transport, webContents, mainFrame, mainInput, mainTimeoutMs),
      childEntries.map((entry) =>
        requestWaitCheckOnFrame(transport, webContents, entry.frame, domInput, childTimeoutMs),
      ),
      existenceFlags,
    )
    if (fastCheck.result.matched || observeMs === undefined) {
      return fastCheck.result
    }

    const responsiveChildren = childEntries.filter(
      (entry, idx) => fastCheck.childSettled[idx]?.status === 'fulfilled' && isFrameAlive(entry.frame),
    )
    const partialAlreadySatisfied =
      (hasText && fastCheck.result.textFound === true) ||
      (hasSelector && fastCheck.result.selectorFound === true) ||
      (refOnMain && fastCheck.result.refGoneOk === true)

    if (!partialAlreadySatisfied) {
      const observed = await raceMultiFrameExistenceCheck(
        webContents,
        requestWaitCheckOnFrame(transport, webContents, mainFrame, { ...mainInput, observeMs }, mainTimeoutMs),
        responsiveChildren.map((entry) =>
          requestWaitCheckOnFrame(
            transport,
            webContents,
            entry.frame,
            { ...domInput, observeMs },
            childObserveTimeoutMs,
          ),
        ),
        existenceFlags,
      )
      return observed.result
    }

    const needText = hasText && fastCheck.result.textFound !== true
    const needSelector = hasSelector && fastCheck.result.selectorFound !== true
    const needMainRefGone = refOnMain && fastCheck.result.refGoneOk !== true
    const missingDom = {
      ...(needText ? { text: input.text } : {}),
      ...(needSelector ? { selector: input.selector } : {}),
    }
    const missingMain = {
      ...missingDom,
      ...(needMainRefGone && parsedRef !== null ? { refGone: parsedRef.innerRef } : {}),
    }
    const hasMissingDom = needText || needSelector
    const observedMissing = await raceMultiFrameExistenceCheck(
      webContents,
      requestWaitCheckOnFrame(transport, webContents, mainFrame, { ...missingMain, observeMs }, mainTimeoutMs),
      hasMissingDom
        ? responsiveChildren.map((entry) =>
            requestWaitCheckOnFrame(
              transport,
              webContents,
              entry.frame,
              { ...missingDom, observeMs },
              childObserveTimeoutMs,
            ),
          )
        : [],
      { hasText: needText, hasSelector: needSelector, hasRefGone: needMainRefGone },
    )
    if (!observedMissing.result.matched) {
      return fastCheck.result
    }
    const verified = await raceMultiFrameExistenceCheck(
      webContents,
      requestWaitCheckOnFrame(transport, webContents, mainFrame, mainInput, mainTimeoutMs),
      childEntries
        .filter((entry) => isFrameAlive(entry.frame))
        .map((entry) => requestWaitCheckOnFrame(transport, webContents, entry.frame, domInput, childTimeoutMs)),
      existenceFlags,
    )
    return verified.result
  }

  const runUniversalFastCheck = async (): Promise<{
    agg: ProbeWaitCheckResult
    mainRes: ProbeWaitCheckResult
    childResults: PromiseSettledResult<ProbeWaitCheckResult>[]
    subframeRefGoneOk: boolean | undefined
  }> => {
    const [mainRes, childResults, subframeRefGoneOk] = await Promise.all([
      requestWaitCheckOnFrame(transport, webContents, mainFrame, mainInput, mainTimeoutMs),
      Promise.allSettled(
        childEntries.map((entry) =>
          isFrameAlive(entry.frame)
            ? requestWaitCheckOnFrame(transport, webContents, entry.frame, domInput, childTimeoutMs)
            : Promise.reject(new Error('frame detached')),
        ),
      ),
      refOnSubframe ? checkSubframeRefGone() : Promise.resolve(undefined),
    ])
    const refGoneOk = refOnMain ? (mainRes.refGoneOk ?? mainRes.matched) : refOnSubframe ? subframeRefGoneOk : undefined
    const agg = aggregateMultiFrameWaitCheck(
      mainRes,
      childResults,
      { hasText, hasTextGone, hasSelector, hasSelectorGone, hasRefGone },
      refGoneOk,
    )
    return { agg, mainRes, childResults, subframeRefGoneOk }
  }

  const first = await runUniversalFastCheck()
  if (first.agg.matched || observeMs === undefined) {
    return first.agg
  }

  const goneObservers: Array<Promise<boolean>> = []
  const mainNeedTextGone = hasTextGone && (first.mainRes.textGoneOk ?? first.mainRes.matched) !== true
  const mainNeedSelectorGone = hasSelectorGone && (first.mainRes.selectorGoneOk ?? first.mainRes.matched) !== true
  const mainNeedRefGone = refOnMain && (first.mainRes.refGoneOk ?? first.mainRes.matched) !== true
  if (mainNeedTextGone || mainNeedSelectorGone || mainNeedRefGone) {
    goneObservers.push(
      requestWaitCheckOnFrame(
        transport,
        webContents,
        mainFrame,
        {
          ...(mainNeedTextGone ? { textGone: input.textGone } : {}),
          ...(mainNeedSelectorGone ? { selectorGone: input.selectorGone } : {}),
          ...(mainNeedRefGone && parsedRef !== null ? { refGone: parsedRef.innerRef } : {}),
          observeMs,
        },
        mainTimeoutMs,
      ).then((res) => res.matched),
    )
  }

  for (let i = 0; i < childEntries.length; i += 1) {
    const entry = childEntries[i]!
    const settled = first.childResults[i]
    if (settled?.status !== 'fulfilled' || !isFrameAlive(entry.frame)) continue
    const subRes = settled.value
    const subNeedTextGone = hasTextGone && (subRes.textGoneOk ?? subRes.matched) !== true
    const subNeedSelectorGone = hasSelectorGone && (subRes.selectorGoneOk ?? subRes.matched) !== true
    if (!subNeedTextGone && !subNeedSelectorGone) continue
    goneObservers.push(
      requestWaitCheckOnFrame(
        transport,
        webContents,
        entry.frame,
        {
          ...(subNeedTextGone ? { textGone: input.textGone } : {}),
          ...(subNeedSelectorGone ? { selectorGone: input.selectorGone } : {}),
          observeMs,
        },
        childObserveTimeoutMs,
      ).then(
        (res) => res.matched,
        () => !isFrameAlive(entry.frame),
      ),
    )
  }

  if (refOnSubframe && first.subframeRefGoneOk !== true) {
    goneObservers.push(checkSubframeRefGone(observeMs))
  }

  if (goneObservers.length > 0) {
    const outcomes = await Promise.all(goneObservers)
    if (!outcomes.every(Boolean)) {
      return first.agg
    }
    const verified = await runUniversalFastCheck()
    return verified.agg
  }

  const needText = hasText && first.agg.textFound !== true
  const needSelector = hasSelector && first.agg.selectorFound !== true
  if (!needText && !needSelector) {
    return first.agg
  }
  const missingExistInput = {
    ...(needText ? { text: input.text } : {}),
    ...(needSelector ? { selector: input.selector } : {}),
    observeMs,
  }
  const responsiveChildren = childEntries.filter(
    (entry, idx) => first.childResults[idx]?.status === 'fulfilled' && isFrameAlive(entry.frame),
  )
  const existObserved = await raceMultiFrameExistenceCheck(
    webContents,
    requestWaitCheckOnFrame(transport, webContents, mainFrame, missingExistInput, mainTimeoutMs),
    responsiveChildren.map((entry) =>
      requestWaitCheckOnFrame(transport, webContents, entry.frame, missingExistInput, childObserveTimeoutMs),
    ),
    { hasText: needText, hasSelector: needSelector, hasRefGone: false },
  )
  if (!existObserved.result.matched) {
    return first.agg
  }
  const verified = await runUniversalFastCheck()
  return verified.agg
}

function raceMultiFrameExistenceCheck(
  webContents: WebContents,
  mainReq: Promise<ProbeWaitCheckResult>,
  childReqs: ReadonlyArray<Promise<ProbeWaitCheckResult>>,
  flags: { hasText: boolean; hasSelector: boolean; hasRefGone: boolean },
): Promise<{
  result: ProbeWaitCheckResult
  childSettled: Array<PromiseSettledResult<ProbeWaitCheckResult> | undefined>
}> {
  return new Promise((resolve, reject) => {
    let mainRes: ProbeWaitCheckResult | null = null
    let mainErr: unknown = null
    const childSettled: Array<PromiseSettledResult<ProbeWaitCheckResult> | undefined> = new Array(childReqs.length)
    let remaining = 1 + childReqs.length
    let anyTextFound = false
    let anySelectorFound = false
    let mainRefGoneOk = false
    let settled = false

    const canResolveEarly = (): boolean =>
      (!flags.hasText || anyTextFound) &&
      (!flags.hasSelector || anySelectorFound) &&
      (!flags.hasRefGone || mainRefGoneOk)

    const tryFinishEarly = (): boolean => {
      if (settled || webContents.isDestroyed() || !canResolveEarly()) return false
      settled = true
      resolve({
        result: {
          matched: true,
          ...(flags.hasText ? { textFound: true } : {}),
          ...(flags.hasSelector ? { selectorFound: true } : {}),
          ...(flags.hasRefGone ? { refGoneOk: true } : {}),
        },
        childSettled,
      })
      return true
    }

    const finishWhenAllSettled = (): void => {
      if (settled || remaining > 0) return
      settled = true
      if (mainErr !== null || mainRes === null) {
        reject(
          mainErr instanceof Error
            ? mainErr
            : new GinkoError('STAGE_UNAVAILABLE', String(mainErr ?? '页面探针等待条件检测失败')),
        )
        return
      }
      const finalizedChildren = childSettled.map(
        (item) => item ?? ({ status: 'rejected', reason: new Error('unsettled') } as const),
      )
      resolve({
        result: aggregateMultiFrameWaitCheck(
          mainRes,
          finalizedChildren,
          {
            hasText: flags.hasText,
            hasTextGone: false,
            hasSelector: flags.hasSelector,
            hasSelectorGone: false,
            hasRefGone: flags.hasRefGone,
          },
          flags.hasRefGone ? (mainRes.refGoneOk ?? mainRes.matched) : undefined,
        ),
        childSettled,
      })
    }

    mainReq.then(
      (res) => {
        mainRes = res
        remaining -= 1
        if (flags.hasText && (res.textFound ?? res.matched) === true) anyTextFound = true
        if (flags.hasSelector && (res.selectorFound ?? res.matched) === true) anySelectorFound = true
        if (flags.hasRefGone && (res.refGoneOk ?? res.matched) === true) mainRefGoneOk = true
        if (!tryFinishEarly()) finishWhenAllSettled()
      },
      (err: unknown) => {
        mainErr = err
        remaining -= 1
        if (!settled && webContents.isDestroyed()) {
          settled = true
          reject(err instanceof Error ? err : new Error(String(err)))
          return
        }
        finishWhenAllSettled()
      },
    )

    childReqs.forEach((req, index) => {
      req.then(
        (res) => {
          childSettled[index] = { status: 'fulfilled', value: res }
          remaining -= 1
          if (flags.hasText && (res.textFound ?? res.matched) === true) anyTextFound = true
          if (flags.hasSelector && (res.selectorFound ?? res.matched) === true) anySelectorFound = true
          if (!tryFinishEarly()) finishWhenAllSettled()
        },
        (reason: unknown) => {
          childSettled[index] = { status: 'rejected', reason }
          remaining -= 1
          finishWhenAllSettled()
        },
      )
    })
  })
}

function aggregateMultiFrameWaitCheck(
  mainRes: ProbeWaitCheckResult,
  childResults: ReadonlyArray<PromiseSettledResult<ProbeWaitCheckResult>>,
  flags: {
    hasText: boolean
    hasTextGone: boolean
    hasSelector: boolean
    hasSelectorGone: boolean
    hasRefGone: boolean
  },
  refGoneOk: boolean | undefined,
): ProbeWaitCheckResult {
  const responses: ProbeWaitCheckResult[] = [mainRes]
  for (const settled of childResults) {
    if (settled.status === 'fulfilled') responses.push(settled.value)
  }
  const textFound = flags.hasText ? responses.some((r) => (r.textFound ?? r.matched) === true) : undefined
  const selectorFound = flags.hasSelector ? responses.some((r) => (r.selectorFound ?? r.matched) === true) : undefined
  const textGoneOk = flags.hasTextGone ? responses.every((r) => (r.textGoneOk ?? r.matched) === true) : undefined
  const selectorGoneOk = flags.hasSelectorGone
    ? responses.every((r) => (r.selectorGoneOk ?? r.matched) === true)
    : undefined
  const finalRefGoneOk = flags.hasRefGone ? (refGoneOk ?? false) : undefined
  const matched =
    (textFound ?? true) &&
    (textGoneOk ?? true) &&
    (selectorFound ?? true) &&
    (selectorGoneOk ?? true) &&
    (finalRefGoneOk ?? true)
  return {
    matched,
    ...(textFound !== undefined ? { textFound } : {}),
    ...(textGoneOk !== undefined ? { textGoneOk } : {}),
    ...(selectorFound !== undefined ? { selectorFound } : {}),
    ...(selectorGoneOk !== undefined ? { selectorGoneOk } : {}),
    ...(finalRefGoneOk !== undefined ? { refGoneOk: finalRefGoneOk } : {}),
  }
}
