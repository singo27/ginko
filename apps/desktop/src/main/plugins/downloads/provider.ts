/**
 * 下载接管：同名避让、危险扩展名决定拦截、进度落库。
 */
import { app, type DownloadItem, type WebContents } from 'electron'
import { join } from 'node:path'
import type { Context } from '@ginko/cordis'
import { classifyDownloadRisk, newId, sanitizeDownloadFileName } from '@ginko/browser-core'
import type { DecisionResolution } from '@ginko/contracts'
import { resolveDownloadSavePath } from '../../../adapters/electron/download-path'
import { evaluateControlledDownload, type ControlledDownloadPolicyOptions } from './controlled-policy'

export type LiveDownloads = Map<string, DownloadItem>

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
}
