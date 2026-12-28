/**
 * 探针快照与正文读取聚合层：多帧结构化快照聚合、按帧增量 `unchanged` 缓存、按标签有界环形 diff 缓存与多帧正文拼接。
 */
import type { WebContents } from 'electron'
import { GinkoError } from '@ginko/browser-core'
import {
  MAX_PROBE_FRAME_DEPTH,
  MAX_PROBE_FRAMES,
  PAGE_READ_MAX_CHARS,
  PAGE_SNAPSHOT_MAX_CHARS,
  PAGE_SNAPSHOT_MAX_NODES,
  SNAPSHOT_RING_CACHE_SIZE,
  computeIncrementalSnapshotDiff,
  estimateSnapshotNodeChars,
  formatFrameRef,
  parseFrameRef,
  parseSnapshotIdDocGen,
  type ProbeFrameInfo,
  type ProbeReadResult,
  type ProbeSnapshot,
  type ProbeSnapshotDiffFallbackReason,
  type ProbeSnapshotNode,
  type ProbeSnapshotOptions,
} from '@ginko/desktop-contracts'
import { buildFrameTreeOrder, findFrameInSubtree, isFrameAlive, type WebFrameLike } from './probe-frame-coord'
import { isReadResult, isSnapshotResult, resolveMainFrame, type ProbeTransport } from './probe-transport'

const MAX_SNAPSHOT_FRAME_CACHE_ENTRIES = 128
const MAX_TAB_SNAPSHOT_STATES = 64
const MAX_NAVIGATED_SNAPSHOT_IDS_PER_TAB = 16

type TabSnapshotRingEntry = {
  snapshotId: string
  docGen: string
  navEpoch: number
  nodesByRef: Map<string, ProbeSnapshotNode>
}

type TabSnapshotState = {
  mainDocGen: string | null
  navEpoch: number
  seq: number
  ring: TabSnapshotRingEntry[]
  navigatedIds: Set<string>
}

function recordNavigatedSnapshotId(state: TabSnapshotState, snapshotId: string): void {
  state.navigatedIds.add(snapshotId)
  while (state.navigatedIds.size > MAX_NAVIGATED_SNAPSHOT_IDS_PER_TAB) {
    const oldest = state.navigatedIds.values().next().value
    if (oldest === undefined) break
    state.navigatedIds.delete(oldest)
  }
}

export class ProbeSnapshotCache {
  private readonly transport: ProbeTransport
  private readonly snapshotFrameCache = new Map<string, ProbeSnapshot>()
  private readonly tabSnapshots = new Map<number, TabSnapshotState>()
  private readonly watchedLifecycleCleanups = new Map<number, () => void>()

  constructor(transport: ProbeTransport) {
    this.transport = transport
  }

  private clearFrameCacheForWebContents(webContentsId: number): void {
    const prefix = `${webContentsId}:`
    for (const key of this.snapshotFrameCache.keys()) {
      if (key.startsWith(prefix)) this.snapshotFrameCache.delete(key)
    }
  }

  private handleCrossDocumentNavigation(webContentsId: number): void {
    this.clearFrameCacheForWebContents(webContentsId)
    const state = this.tabSnapshots.get(webContentsId)
    if (state === undefined) return
    for (const entry of state.ring) {
      recordNavigatedSnapshotId(state, entry.snapshotId)
    }
    state.ring.length = 0
    state.navEpoch += 1
    state.mainDocGen = null
  }

  private clearCachesForWebContents(webContentsId: number): void {
    this.clearFrameCacheForWebContents(webContentsId)
    this.tabSnapshots.delete(webContentsId)
    const detach = this.watchedLifecycleCleanups.get(webContentsId)
    this.watchedLifecycleCleanups.delete(webContentsId)
    detach?.()
  }

  private watchWebContentsLifecycle(webContents: WebContents): void {
    const id = webContents.id
    if (this.watchedLifecycleCleanups.has(id)) return
    const wcEvents = webContents as unknown as {
      once?: (ev: string, fn: () => void) => void
      on?: (ev: string, fn: () => void) => void
      removeListener?: (ev: string, fn: () => void) => void
    }
    if (typeof wcEvents.once !== 'function' && typeof wcEvents.on !== 'function') return
    const onNavigate = (): void => {
      this.handleCrossDocumentNavigation(id)
    }
    const onDestroyed = (): void => {
      this.clearCachesForWebContents(id)
    }
    if (typeof wcEvents.on === 'function') {
      wcEvents.on('did-navigate', onNavigate)
    }
    if (typeof wcEvents.once === 'function') {
      wcEvents.once('destroyed', onDestroyed)
    }
    this.watchedLifecycleCleanups.set(id, () => {
      try {
        wcEvents.removeListener?.('did-navigate', onNavigate)
        wcEvents.removeListener?.('destroyed', onDestroyed)
      } catch {
        // webContents 已释放时忽略
      }
    })
  }

  private getOrCreateTabSnapshotState(webContentsId: number): TabSnapshotState {
    let state = this.tabSnapshots.get(webContentsId)
    if (state !== undefined) return state
    if (this.tabSnapshots.size >= MAX_TAB_SNAPSHOT_STATES) {
      const oldestTabId = this.tabSnapshots.keys().next().value
      if (oldestTabId !== undefined) this.tabSnapshots.delete(oldestTabId)
    }
    state = {
      mainDocGen: null,
      navEpoch: 0,
      seq: 0,
      ring: [],
      navigatedIds: new Set(),
    }
    this.tabSnapshots.set(webContentsId, state)
    return state
  }

  private finalizeTabSnapshot(
    webContentsId: number,
    fullSnapshot: ProbeSnapshot,
    isMainDoc: boolean,
    sinceSnapshotId: string | undefined,
  ): ProbeSnapshot {
    const state = this.getOrCreateTabSnapshotState(webContentsId)
    if (isMainDoc) {
      if (state.mainDocGen !== null && state.mainDocGen !== fullSnapshot.docGen) {
        for (const old of state.ring) {
          recordNavigatedSnapshotId(state, old.snapshotId)
        }
        state.ring.length = 0
        state.navEpoch += 1
      }
      state.mainDocGen = fullSnapshot.docGen
    }

    const trimmedSince = sinceSnapshotId?.trim()
    let matchedBase: TabSnapshotRingEntry | undefined
    if (trimmedSince !== undefined && trimmedSince !== '') {
      for (let i = state.ring.length - 1; i >= 0; i -= 1) {
        const candidate = state.ring[i]!
        if (
          candidate.snapshotId === trimmedSince &&
          candidate.docGen === fullSnapshot.docGen &&
          candidate.navEpoch === state.navEpoch
        ) {
          matchedBase = candidate
          break
        }
      }
    }

    state.seq += 1
    const snapshotId = `${fullSnapshot.docGen}:s${state.seq}`
    const nodesByRef = new Map<string, ProbeSnapshotNode>()
    for (const node of fullSnapshot.nodes) {
      nodesByRef.set(node.ref, node)
    }
    state.ring.push({
      snapshotId,
      docGen: fullSnapshot.docGen,
      navEpoch: state.navEpoch,
      nodesByRef,
    })
    while (state.ring.length > SNAPSHOT_RING_CACHE_SIZE) {
      state.ring.shift()
    }

    const { diff: _rawDiff, diffFallbackReason: _rawReason, ...cleanSnapshot } = fullSnapshot
    if (sinceSnapshotId === undefined) {
      return { ...cleanSnapshot, snapshotId }
    }
    if (matchedBase !== undefined) {
      return {
        ...cleanSnapshot,
        snapshotId,
        nodes: [],
        diff: computeIncrementalSnapshotDiff(matchedBase.snapshotId, matchedBase.nodesByRef, cleanSnapshot.nodes),
      }
    }
    const baseDocGen = trimmedSince !== undefined ? parseSnapshotIdDocGen(trimmedSince) : null
    const diffFallbackReason: ProbeSnapshotDiffFallbackReason =
      (trimmedSince !== undefined && state.navigatedIds.has(trimmedSince)) ||
      (baseDocGen !== null && baseDocGen !== cleanSnapshot.docGen)
        ? 'navigated'
        : 'base_not_found'
    return {
      ...cleanSnapshot,
      snapshotId,
      diffFallbackReason,
    }
  }

  private async requestSnapshotOnFrame(
    webContents: WebContents,
    frame: WebFrameLike | null,
    options?: Omit<ProbeSnapshotOptions, 'sinceSnapshotId'>,
    timeoutMs?: number,
  ): Promise<ProbeSnapshot> {
    this.watchWebContentsLifecycle(webContents)
    const bypassFrameCache = options?.rootRef !== undefined
    const cacheKey = `${webContents.id}:${frame?.frameTreeNodeId ?? 'main'}:${options?.mode ?? 'interactive'}:${options?.maxNodes ?? PAGE_SNAPSHOT_MAX_NODES}:${options?.maxChars ?? PAGE_SNAPSHOT_MAX_CHARS}:${options?.maxDepth ?? ''}`
    const cached = bypassFrameCache ? undefined : this.snapshotFrameCache.get(cacheKey)
    const requestOptions =
      cached !== undefined && typeof cached.snapshotEpoch === 'number'
        ? {
            ...(options ?? {}),
            sinceDocGen: cached.docGen,
            sinceEpoch: cached.snapshotEpoch,
          }
        : options

    const result = await this.transport.sendRequest(
      webContents,
      frame,
      (requestId) => ({
        requestId,
        kind: 'snapshot',
        ...(requestOptions !== undefined ? { options: requestOptions } : {}),
      }),
      isSnapshotResult,
      {
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        timeoutMessage: '页面探针超时（页面可能卡死）',
        mismatchMessage: '探针响应类型不符（期望 snapshot）',
      },
    )

    if (result.unchanged === true) {
      if (cached !== undefined && result.docGen === cached.docGen && result.snapshotEpoch === cached.snapshotEpoch) {
        return cached
      }
      this.snapshotFrameCache.delete(cacheKey)
      const fallback = await this.transport.sendRequest(
        webContents,
        frame,
        (requestId) => ({
          requestId,
          kind: 'snapshot',
          ...(options !== undefined ? { options } : {}),
        }),
        isSnapshotResult,
        {
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          timeoutMessage: '页面探针超时（页面可能卡死）',
          mismatchMessage: '探针响应类型不符（期望 snapshot）',
        },
      )
      if (fallback.unchanged === true) {
        throw new GinkoError('STAGE_UNAVAILABLE', '页面探针增量快照代次失配，无法还原完整快照')
      }
      if (!bypassFrameCache && typeof fallback.snapshotEpoch === 'number') {
        if (this.snapshotFrameCache.size >= MAX_SNAPSHOT_FRAME_CACHE_ENTRIES) {
          this.snapshotFrameCache.clear()
        }
        const { unchanged: _unchanged, diff: _diff, diffFallbackReason: _reason, ...fullFallback } = fallback
        this.snapshotFrameCache.set(cacheKey, fullFallback)
        return fullFallback
      }
      return fallback
    }

    if (!bypassFrameCache && typeof result.snapshotEpoch === 'number') {
      if (this.snapshotFrameCache.size >= MAX_SNAPSHOT_FRAME_CACHE_ENTRIES) {
        this.snapshotFrameCache.clear()
      }
      const { unchanged: _unchanged, diff: _diff, diffFallbackReason: _reason, ...fullSnapshot } = result
      this.snapshotFrameCache.set(cacheKey, fullSnapshot)
      return fullSnapshot
    }
    return result
  }

  private requestReadOnFrame(
    webContents: WebContents,
    frame: WebFrameLike | null,
    options?: { mode?: 'text' | 'outline'; maxChars?: number },
    timeoutMs?: number,
  ): Promise<ProbeReadResult> {
    return this.transport.sendRequest(
      webContents,
      frame,
      (requestId) => ({
        requestId,
        kind: 'read',
        ...(options !== undefined ? { options } : {}),
      }),
      isReadResult,
      {
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        timeoutMessage: '页面探针读取正文超时（页面可能卡死）',
        mismatchMessage: '探针响应类型不符（期望 read）',
      },
    )
  }

  async snapshot(
    webContents: WebContents,
    options?: {
      maxNodes?: number
      maxChars?: number
      mode?: 'interactive' | 'full'
      rootRef?: string
      maxDepth?: number
      sinceSnapshotId?: string
    },
  ): Promise<ProbeSnapshot> {
    if (webContents.isDestroyed()) {
      throw new GinkoError('STAGE_UNAVAILABLE', '标签已销毁，无法读取页面快照')
    }
    if (options?.maxDepth !== undefined) {
      if (!Number.isInteger(options.maxDepth) || options.maxDepth < 1) {
        throw new GinkoError('INVALID_INPUT', 'maxDepth 必须为大于等于 1 的正整数')
      }
    }
    if (options?.rootRef !== undefined && options.rootRef.trim() === '') {
      throw new GinkoError('NOT_FOUND', '子树根引用不存在：rootRef 为空')
    }

    const mainFrame = resolveMainFrame(webContents)
    const maxNodes = Math.max(1, options?.maxNodes ?? PAGE_SNAPSHOT_MAX_NODES)
    const maxChars = Math.max(256, options?.maxChars ?? PAGE_SNAPSHOT_MAX_CHARS)

    if (options?.rootRef !== undefined) {
      const { frameTreeNodeId, innerRef } = parseFrameRef(options.rootRef.trim())
      if (frameTreeNodeId !== null) {
        if (mainFrame === null) {
          throw new GinkoError('NOT_FOUND', `目标子帧不存在：f${frameTreeNodeId}`)
        }
        const targetFrame = findFrameInSubtree(mainFrame, frameTreeNodeId)
        if (targetFrame === null) {
          const seenDetached = (mainFrame.framesInSubtree ?? []).some((f) => f.frameTreeNodeId === frameTreeNodeId)
          throw new GinkoError(
            seenDetached ? 'STALE_REF' : 'NOT_FOUND',
            seenDetached ? `目标子帧已脱离或销毁：f${frameTreeNodeId}` : `目标子帧不存在：f${frameTreeNodeId}`,
          )
        }
        const subSnap = await this.requestSnapshotOnFrame(
          webContents,
          targetFrame,
          {
            ...(options.mode !== undefined ? { mode: options.mode } : {}),
            ...(options.maxNodes !== undefined ? { maxNodes: options.maxNodes } : {}),
            ...(options.maxChars !== undefined ? { maxChars: options.maxChars } : {}),
            ...(options.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {}),
            rootRef: innerRef,
          },
          this.transport.subframeTimeoutMs,
        )
        const frameId = `f${targetFrame.frameTreeNodeId}`
        const parentFrame = targetFrame.parent
        const parentFrameId =
          parentFrame === null || parentFrame === mainFrame || parentFrame.frameTreeNodeId === mainFrame.frameTreeNodeId
            ? 'main'
            : `f${parentFrame.frameTreeNodeId}`
        const qualifiedNodes: ProbeSnapshotNode[] = []
        let chars = 0
        let anyTruncated = subSnap.truncated
        let budgetExhausted = false
        let omittedNodes = subSnap.omitted.nodes
        let omittedChars = subSnap.omitted.chars
        for (const rawNode of subSnap.nodes) {
          const qualifiedNode: ProbeSnapshotNode = {
            ...rawNode,
            ref: formatFrameRef(targetFrame.frameTreeNodeId, rawNode.ref),
            frameId,
          }
          const estimated = estimateSnapshotNodeChars(qualifiedNode)
          if (budgetExhausted || qualifiedNodes.length >= maxNodes || chars + estimated > maxChars) {
            budgetExhausted = true
            anyTruncated = true
            omittedNodes += 1
            omittedChars += estimated
            continue
          }
          chars += estimated
          qualifiedNodes.push(qualifiedNode)
        }
        const scopedSubSnapshot: ProbeSnapshot = {
          ...subSnap,
          nodes: qualifiedNodes,
          frames: [
            {
              frameId,
              parentFrameId,
              origin: subSnap.origin || targetFrame.origin || '',
              url: subSnap.url || targetFrame.url || '',
              title: subSnap.title,
            },
          ],
          truncated: anyTruncated,
          omitted: { nodes: omittedNodes, chars: omittedChars },
        }
        return this.finalizeTabSnapshot(webContents.id, scopedSubSnapshot, false, options.sinceSnapshotId)
      }

      const mainScopedSnap = await this.requestSnapshotOnFrame(webContents, mainFrame, {
        ...(options.mode !== undefined ? { mode: options.mode } : {}),
        ...(options.maxNodes !== undefined ? { maxNodes: options.maxNodes } : {}),
        ...(options.maxChars !== undefined ? { maxChars: options.maxChars } : {}),
        ...(options.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {}),
        rootRef: innerRef,
      })
      return this.finalizeTabSnapshot(webContents.id, mainScopedSnap, true, options.sinceSnapshotId)
    }

    const frameOptions: Omit<ProbeSnapshotOptions, 'sinceSnapshotId'> | undefined =
      options === undefined
        ? undefined
        : (() => {
            const { sinceSnapshotId: _since, ...rest } = options
            return Object.keys(rest).length > 0 ? rest : undefined
          })()

    if (mainFrame === null || mainFrame.frames.length === 0) {
      const singleSnap = await this.requestSnapshotOnFrame(webContents, mainFrame, frameOptions)
      return this.finalizeTabSnapshot(webContents.id, singleSnap, true, options?.sinceSnapshotId)
    }

    const { included, skipped } = buildFrameTreeOrder(mainFrame, MAX_PROBE_FRAMES, MAX_PROBE_FRAME_DEPTH)
    const childEntries = included.slice(1)
    const [mainSnap, childResults] = await Promise.all([
      this.requestSnapshotOnFrame(webContents, mainFrame, frameOptions),
      Promise.allSettled(
        childEntries.map((entry) =>
          this.requestSnapshotOnFrame(
            webContents,
            entry.frame,
            {
              ...(options?.mode !== undefined ? { mode: options.mode } : {}),
              ...(options?.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {}),
              maxNodes,
              maxChars,
            },
            this.transport.subframeTimeoutMs,
          ),
        ),
      ),
    ])

    const nodes: ProbeSnapshotNode[] = [...mainSnap.nodes]
    let chars = nodes.reduce((sum, node) => sum + estimateSnapshotNodeChars(node), 0)
    let anyTruncated = mainSnap.truncated
    let budgetExhausted = nodes.length >= maxNodes || chars >= maxChars
    let omittedNodes = mainSnap.omitted.nodes
    let omittedChars = mainSnap.omitted.chars
    let totalTruncatedChildren = mainSnap.truncatedChildren ?? 0

    const frames: ProbeFrameInfo[] = [
      { frameId: 'main', origin: mainSnap.origin, url: mainSnap.url, title: mainSnap.title },
    ]

    for (let i = 0; i < childEntries.length; i += 1) {
      const entry = childEntries[i]!
      const settled = childResults[i]!
      if (settled.status !== 'fulfilled') {
        frames.push({
          frameId: entry.frameId,
          ...(entry.parentFrameId !== undefined ? { parentFrameId: entry.parentFrameId } : {}),
          origin: entry.frame.origin ?? '',
          url: entry.frame.url ?? '',
          title: '',
          skippedReason: isFrameAlive(entry.frame) ? 'timeout' : 'detached',
        })
        continue
      }
      const subSnap = settled.value
      frames.push({
        frameId: entry.frameId,
        ...(entry.parentFrameId !== undefined ? { parentFrameId: entry.parentFrameId } : {}),
        origin: subSnap.origin || entry.frame.origin || '',
        url: subSnap.url || entry.frame.url || '',
        title: subSnap.title,
      })
      if (subSnap.truncated) anyTruncated = true
      omittedNodes += subSnap.omitted.nodes
      omittedChars += subSnap.omitted.chars
      totalTruncatedChildren += subSnap.truncatedChildren ?? 0

      for (const rawNode of subSnap.nodes) {
        const qualifiedNode: ProbeSnapshotNode = {
          ...rawNode,
          ref: formatFrameRef(entry.frame.frameTreeNodeId, rawNode.ref),
          frameId: entry.frameId,
        }
        const estimated = estimateSnapshotNodeChars(qualifiedNode)
        if (budgetExhausted || nodes.length >= maxNodes || chars + estimated > maxChars) {
          budgetExhausted = true
          anyTruncated = true
          omittedNodes += 1
          omittedChars += estimated
          continue
        }
        chars += estimated
        nodes.push(qualifiedNode)
      }
    }

    frames.push(...skipped)

    const { truncatedChildren: _mainTruncChildren, ...mainSnapRest } = mainSnap
    const aggregatedSnapshot: ProbeSnapshot = {
      ...mainSnapRest,
      nodes,
      frames,
      truncated: anyTruncated,
      omitted: { nodes: omittedNodes, chars: omittedChars },
      ...(totalTruncatedChildren > 0 ? { truncatedChildren: totalTruncatedChildren } : {}),
    }
    return this.finalizeTabSnapshot(webContents.id, aggregatedSnapshot, true, options?.sinceSnapshotId)
  }

  async read(
    webContents: WebContents,
    options?: { mode?: 'text' | 'outline'; maxChars?: number },
  ): Promise<ProbeReadResult> {
    if (webContents.isDestroyed()) {
      throw new GinkoError('STAGE_UNAVAILABLE', '标签已销毁，无法读取页面正文')
    }
    const mainFrame = resolveMainFrame(webContents)
    if (mainFrame === null || mainFrame.frames.length === 0) {
      return this.requestReadOnFrame(webContents, mainFrame, options)
    }

    const { included, skipped } = buildFrameTreeOrder(mainFrame, MAX_PROBE_FRAMES, MAX_PROBE_FRAME_DEPTH)
    const maxChars = Math.min(PAGE_READ_MAX_CHARS, Math.max(256, options?.maxChars ?? PAGE_READ_MAX_CHARS))
    const childEntries = included.slice(1)
    const [mainRead, childResults] = await Promise.all([
      this.requestReadOnFrame(webContents, mainFrame, {
        ...(options?.mode !== undefined ? { mode: options.mode } : {}),
        maxChars,
      }),
      Promise.allSettled(
        childEntries.map((entry) =>
          this.requestReadOnFrame(
            webContents,
            entry.frame,
            { ...(options?.mode !== undefined ? { mode: options.mode } : {}), maxChars },
            this.transport.subframeTimeoutMs,
          ),
        ),
      ),
    ])

    let content = mainRead.content
    let truncated = mainRead.truncated
    let omittedChars = mainRead.omittedChars
    const headings: Array<{ level: number; text: string }> = [...(mainRead.headings ?? [])]
    const frames: ProbeFrameInfo[] = [
      { frameId: 'main', origin: mainRead.origin, url: mainRead.url, title: mainRead.title },
    ]

    for (let i = 0; i < childEntries.length; i += 1) {
      const entry = childEntries[i]!
      const settled = childResults[i]!
      if (settled.status !== 'fulfilled') {
        frames.push({
          frameId: entry.frameId,
          ...(entry.parentFrameId !== undefined ? { parentFrameId: entry.parentFrameId } : {}),
          origin: entry.frame.origin ?? '',
          url: entry.frame.url ?? '',
          title: '',
          skippedReason: isFrameAlive(entry.frame) ? 'timeout' : 'detached',
        })
        continue
      }
      const subRead = settled.value
      frames.push({
        frameId: entry.frameId,
        ...(entry.parentFrameId !== undefined ? { parentFrameId: entry.parentFrameId } : {}),
        origin: subRead.origin || entry.frame.origin || '',
        url: subRead.url || entry.frame.url || '',
        title: subRead.title,
      })
      if (subRead.truncated) truncated = true
      omittedChars += subRead.omittedChars
      if (subRead.headings !== undefined) {
        for (const h of subRead.headings) {
          if (headings.length < 200) headings.push(h)
        }
      }

      const subText = subRead.content.trim()
      if (subText === '') continue
      const headerLabel = subRead.title !== '' ? ` ${subRead.title}` : subRead.origin !== '' ? ` ${subRead.origin}` : ''
      const block = `${content !== '' ? '\n\n---\n' : ''}[frame ${entry.frameId}${headerLabel}]\n${subText}`
      const remaining = maxChars - content.length
      if (remaining <= 0) {
        truncated = true
        omittedChars += block.length
      } else if (block.length > remaining) {
        content += block.slice(0, remaining)
        truncated = true
        omittedChars += block.length - remaining
      } else {
        content += block
      }
    }

    frames.push(...skipped)

    return {
      ...mainRead,
      content,
      ...(headings.length > 0 || mainRead.headings !== undefined ? { headings } : {}),
      frames,
      truncated,
      omittedChars,
    }
  }

  dispose(): void {
    this.snapshotFrameCache.clear()
    this.tabSnapshots.clear()
    for (const cleanup of this.watchedLifecycleCleanups.values()) {
      cleanup()
    }
    this.watchedLifecycleCleanups.clear()
  }
}
