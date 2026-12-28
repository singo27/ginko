/**
 * 下载接管：同名避让、危险扩展名决定拦截、进度落库。
 */
import { app, type DownloadItem, type WebContents } from 'electron'
import { join } from 'node:path'
import type { Context } from '../../bedrock/api'
import { classifyDownloadRisk, newId, sanitizeDownloadFileName } from '@ginko/browser-core'
import type { DecisionResolution } from '@ginko/desktop-contracts'
import { resolveDownloadSavePath } from '../../../adapters/electron/download-path'
import type { TabViewEntry } from '../../session-runtime/types'
import { evaluateControlledDownload, type ControlledDownloadPolicyOptions } from './controlled-policy'

export type LiveDownloads = Map<string, DownloadItem>

function isTabEligibleForDownloadAutoClose(ctx: Context, entry: TabViewEntry, webContentsId: number): boolean {
  if (entry.closeOnInitialDownload !== true) return false
  if (entry.owner !== 'human' || entry.render !== 'visible') return false
  if (entry.pinned) return false
  const wc = entry.view?.webContents
  if (wc === undefined || wc.id !== webContentsId) return false
  if (
    ctx.sessionHost?.leases?.current?.(entry.tabId) !== null &&
    ctx.sessionHost?.leases?.current?.(entry.tabId) !== undefined
  ) {
    return false
  }
  try {
    const record = ctx.sessionHost?.tabs?.get?.(entry.tabId)
    if (record?.lend !== undefined && record.lend.status !== 'returned' && record.lend.status !== 'expired') {
      return false
    }
  } catch {
    return false
  }
  return true
}

/**
 * 若本次下载来自「打开新标签页直接下载文件」且尚未提交任何网页内容的临时空白人类标签，
 * 在 `will-download` 同步返回之后（确保 Electron 已完成保存路径接管）自动关闭该标签并把焦点归还原标签，
 * 且不污染「最近关闭标签」栈（对齐 Chrome 行为）。
 */
function scheduleCloseTransientDownloadTab(
  ctx: Context,
  sessionId: string,
  webContents: Pick<WebContents, 'id'> | null | undefined,
  pendingTimers?: Set<NodeJS.Timeout>,
): void {
  if (webContents === null || webContents === undefined || typeof webContents.id !== 'number') return
  const runtime = ctx.sessionHost?.sessionRuntime?.get?.(sessionId)
  if (runtime === null || runtime === undefined || runtime.disposed) return
  const webContentsId = webContents.id
  let matchedTabId: string | null = null
  for (const entry of runtime.entries.values()) {
    if (isTabEligibleForDownloadAutoClose(ctx, entry, webContentsId)) {
      matchedTabId = entry.tabId
      break
    }
  }
  if (matchedTabId === null) return

  const tabId = matchedTabId
  const timer = setTimeout(() => {
    pendingTimers?.delete(timer)
    const currentRuntime = ctx.sessionHost?.sessionRuntime?.get?.(sessionId)
    if (currentRuntime === null || currentRuntime === undefined || currentRuntime.disposed) return
    const currentEntry = currentRuntime.peekEntry(tabId)
    if (currentEntry === undefined || !isTabEligibleForDownloadAutoClose(ctx, currentEntry, webContentsId)) return
    currentEntry.closeOnInitialDownload = false
    const preferredNextTabId = currentEntry.openerTabId ?? null
    ctx.writeGateSource?.supersedeForTab?.(tabId)
    ctx.windowManager?.decisions?.supersedeByScope?.({ tabId }, 'tab_closed')
    currentRuntime.closeTab(tabId, {
      recordRecentlyClosed: false,
      preferredNextTabId,
    })
    ctx.sessionHost?.tabGuard?.disposeTab?.(tabId)
    ctx.core?.onAudit?.({ type: 'download_tab_auto_closed', sessionId, tabId })
  }, 0)
  timer.unref?.()
  pendingTimers?.add(timer)
}

function downloadsDirectory(ctx: Context): string {
  return typeof app?.getPath === 'function' ? app.getPath('downloads') : join(ctx.core.paths.userDataDir, 'downloads')
}

function broadcastDownload(ctx: Context, sessionId: string): void {
  const windowId = ctx.windowManager.windowIdShowingSession(sessionId) ?? ctx.windowManager.focusedWindowId()
  if (windowId !== null) ctx.windowManager.scheduleBroadcast(windowId)
}

const DOWNLOAD_PROGRESS_PERSIST_MS = 200

export function beginDownload(
  ctx: Context,
  sessionId: string,
  item: DownloadItem,
  savePath: string,
  liveDownloads: LiveDownloads,
  reservedPaths: Set<string>,
  downloadCleanups?: Map<string, () => void>,
): void {
  const now = ctx.core.clock.now()
  const downloadId = newId('dl', now)
  liveDownloads.set(downloadId, item)
  let currentRecord = {
    id: downloadId,
    sessionId,
    url: item.getURL(),
    savePath,
    mimeType: null as string | null,
    totalBytes: item.getTotalBytes(),
    receivedBytes: item.getReceivedBytes(),
    state: 'progressing' as 'progressing' | 'completed' | 'cancelled' | 'interrupted',
    startedAt: now,
    finishedAt: null as number | null,
  }
  ctx.core.store.upsertDownload(currentRecord)
  ctx.core.onAudit({ type: 'download_started', sessionId, downloadId })

  let progressTimer: NodeJS.Timeout | null = null
  let pendingDirty = false

  const flushProgress = (): void => {
    if (progressTimer !== null) {
      clearTimeout(progressTimer)
      progressTimer = null
    }
    if (!pendingDirty) return
    pendingDirty = false
    ctx.core.store.upsertDownload(currentRecord)
    broadcastDownload(ctx, sessionId)
  }

  const onUpdated = (_e: unknown, state: string): void => {
    const nextReceived = item.getReceivedBytes()
    const nextTotal = item.getTotalBytes()
    const nextState = state === 'interrupted' ? 'interrupted' : currentRecord.state
    if (
      nextReceived === currentRecord.receivedBytes &&
      nextTotal === currentRecord.totalBytes &&
      nextState === currentRecord.state
    ) {
      return
    }
    const stateChanged = nextState !== currentRecord.state
    currentRecord = {
      ...currentRecord,
      receivedBytes: nextReceived,
      totalBytes: nextTotal,
      state: nextState,
    }
    pendingDirty = true
    if (stateChanged) {
      flushProgress()
      return
    }
    if (progressTimer === null) {
      progressTimer = setTimeout(flushProgress, DOWNLOAD_PROGRESS_PERSIST_MS)
      progressTimer.unref?.()
    }
  }
  const onDone = (_e: unknown, state: string): void => {
    if (progressTimer !== null) {
      clearTimeout(progressTimer)
      progressTimer = null
    }
    pendingDirty = false
    downloadCleanups?.delete(downloadId)
    item.removeListener('updated', onUpdated)
    liveDownloads.delete(downloadId)
    reservedPaths.delete(savePath)
    currentRecord = {
      ...currentRecord,
      receivedBytes: item.getReceivedBytes(),
      totalBytes: item.getTotalBytes(),
      state: state === 'completed' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'interrupted',
      finishedAt: ctx.core.clock.now(),
    }
    ctx.core.store.upsertDownload(currentRecord)
    broadcastDownload(ctx, sessionId)
  }
  item.on('updated', onUpdated)
  item.once('done', onDone)
  downloadCleanups?.set(downloadId, () => {
    if (progressTimer !== null) {
      clearTimeout(progressTimer)
      progressTimer = null
    }
    item.removeListener('updated', onUpdated)
    item.removeListener('done', onDone)
  })
}

export function handleWillDownload(
  ctx: Context,
  sessionId: string,
  item: DownloadItem,
  liveDownloads: LiveDownloads,
  reservedPaths: Set<string>,
  downloadCleanups?: Map<string, () => void>,
  webContents?: Pick<WebContents, 'id'> | null,
  options?: ControlledDownloadPolicyOptions,
  pendingTabCloseTimers?: Set<NodeJS.Timeout>,
): void {
  const controlledDecision = evaluateControlledDownload(ctx, sessionId, item, webContents, options)
  if (!controlledDecision.allowed) {
    item.cancel()
    if (controlledDecision.reason === 'protocol') {
      ctx.core.onAudit({
        type: 'download_blocked_protocol',
        sessionId,
        url: controlledDecision.url,
      })
    } else {
      ctx.core.onAudit({
        type: 'download_blocked_unlisted_host',
        sessionId,
        ...(controlledDecision.host !== undefined ? { host: controlledDecision.host } : {}),
        ...(controlledDecision.origin !== undefined ? { origin: controlledDecision.origin } : {}),
        ...(controlledDecision.packageIds !== undefined ? { packageIds: controlledDecision.packageIds } : {}),
        url: controlledDecision.url,
      })
    }
    return
  }
  const fileName = sanitizeDownloadFileName(item.getFilename())
  const savePath = resolveDownloadSavePath(downloadsDirectory(ctx), fileName, reservedPaths)
  reservedPaths.add(savePath)
  item.setSavePath(savePath)
  if (!classifyDownloadRisk(fileName).needsConfirmation) {
    beginDownload(ctx, sessionId, item, savePath, liveDownloads, reservedPaths, downloadCleanups)
    scheduleCloseTransientDownloadTab(ctx, sessionId, webContents, pendingTabCloseTimers)
    return
  }
  const targetWindowId = ctx.windowManager.windowIdShowingSession(sessionId) ?? ctx.windowManager.focusedWindowId()
  item.pause()
  const decision = {
    kind: 'security' as const,
    title: '危险文件下载',
    message: `「${fileName}」是可执行 / 脚本类文件。`,
    detail: '这可能修改你的电脑。仅在你信任来源时继续。本应用不做杀毒与信誉查询。',
    actions: [
      { id: 'download', label: '仍然下载', tone: 'primary' as const },
      { id: 'cancel', label: '取消', tone: 'danger' as const, isDefault: true },
    ],
  }
  const onResolved = (resolution: DecisionResolution) => {
    if (resolution.actionId === 'download') {
      beginDownload(ctx, sessionId, item, savePath, liveDownloads, reservedPaths, downloadCleanups)
      item.resume()
    } else {
      reservedPaths.delete(savePath)
      item.cancel()
      ctx.core.onAudit({ type: 'download_blocked', sessionId, reason: resolution.actionId ?? 'cancelled' })
    }
  }
  const audit = { capability: 'download' as const, tier: 'act' as const, paramsRedacted: { sessionId } }
  if (targetWindowId === null) {
    ctx.windowManager.decisions.create({ ...decision, scope: { sessionId } }, onResolved, audit)
    ctx.windowManager.broadcastAll()
    scheduleCloseTransientDownloadTab(ctx, sessionId, webContents, pendingTabCloseTimers)
    return
  }
  ctx.windowManager.openDecision(
    targetWindowId,
    {
      band: 'modal',
      content: { key: 'decision' },
      trust: 'untrusted',
      decision,
    },
    onResolved,
    audit,
  )
  scheduleCloseTransientDownloadTab(ctx, sessionId, webContents, pendingTabCloseTimers)
}
