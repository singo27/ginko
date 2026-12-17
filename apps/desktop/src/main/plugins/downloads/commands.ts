/**
 * 下载记录列表 / 打开 / 显示 / 清空 / 重试 / 取消。
 */
import { shell, type DownloadItem } from 'electron'
import type { Context } from '@ginko/cordis'
import { GinkoError, isAllowedNavigationUrl } from '@ginko/browser-core'

function requireSessionId(input: { sessionId?: string }): string {
  if (typeof input.sessionId !== 'string' || input.sessionId === '') {
    throw new GinkoError('INVALID_INPUT', '缺少 sessionId')
  }
  return input.sessionId
}

function requireElectronSession(ctx: Context, sessionId: string): Electron.Session {
  const electronSession = ctx.sessionHost.electronSessions.get(sessionId)
  if (electronSession === undefined) throw new GinkoError('STAGE_UNAVAILABLE', `分区未挂载：${sessionId}`)
  return electronSession
}

function broadcastDownload(ctx: Context, sessionId: string): void {
  const windowId = ctx.windowManager.windowIdShowingSession(sessionId) ?? ctx.windowManager.focusedWindowId()
  if (windowId !== null) ctx.windowManager.scheduleBroadcast(windowId)
}

export function bindDownloadCommands(ctx: Context, liveDownloads: Map<string, DownloadItem>): void {
  ctx.capabilities.bind('download.list', async (input) => {
    const sessionId = requireSessionId(input)
    ctx.sessionHost.sessions.get(sessionId)
    return {
      downloads: ctx.core.store.listDownloads(sessionId).map((record) => ({
        id: record.id,
        sessionId: record.sessionId,
        fileName: record.savePath.split(/[\\/]/).pop() ?? record.savePath,
        url: record.url,
        state: record.state,
        receivedBytes: record.receivedBytes,
        totalBytes: record.totalBytes,
        savePath: record.savePath,
        startedAt: record.startedAt,
      })),
    }
  })
  ctx.capabilities.bind('download.open', async (input) => {
    const record = ctx.core.store.getDownload(input.downloadId)
    if (!record) throw new GinkoError('NOT_FOUND', `下载记录不存在：${input.downloadId}`)
    const error = await shell.openPath(record.savePath)
    if (error !== '') throw new GinkoError('STAGE_UNAVAILABLE', `打开文件失败：${error}`)
    return { ok: true }
  })
  ctx.capabilities.bind('download.showInFolder', async (input) => {
    const record = ctx.core.store.getDownload(input.downloadId)
    if (!record) throw new GinkoError('NOT_FOUND', `下载记录不存在：${input.downloadId}`)
    shell.showItemInFolder(record.savePath)
    return { ok: true }
  })
  ctx.capabilities.bind('download.clear', async (input) => {
    const sessionId = requireSessionId(input)
    ctx.sessionHost.sessions.get(sessionId)
    const deletedCount = ctx.core.store.clearDownloads(sessionId)
    ctx.core.onAudit({ type: 'downloads_cleared', sessionId, deletedCount })
    broadcastDownload(ctx, sessionId)
    return { deletedCount }
  })
  ctx.capabilities.bind('download.retry', async (input) => {
    const record = ctx.core.store.getDownload(input.downloadId)
    if (!record) throw new GinkoError('NOT_FOUND', `下载记录不存在：${input.downloadId}`)
    if (record.state === 'progressing' || record.state === 'completed') {
      throw new GinkoError('INVALID_INPUT', '只有中断或已取消的下载可以重试')
    }
    if (
      ctx.core.store
        .listDownloads(record.sessionId)
        .some((item) => item.state === 'progressing' && item.url === record.url)
    ) {
      throw new GinkoError('INVALID_INPUT', '该文件已有进行中的下载，先取消或等它完成')
    }
    if (!isAllowedNavigationUrl(record.url)) {
      throw new GinkoError('INVALID_INPUT', '该下载地址不是 http(s)，无法重试')
    }
    const electronSession = requireElectronSession(ctx, record.sessionId)
    if (typeof electronSession.downloadURL !== 'function') {
      throw new GinkoError('STAGE_UNAVAILABLE', '当前运行环境不支持重新下载')
    }
    try {
      electronSession.downloadURL(record.url)
    } catch (error) {
      throw new GinkoError(
        'STAGE_UNAVAILABLE',
        `重新下载失败：${error instanceof Error ? error.message : String(error)}`,
      )
    }
    ctx.core.onAudit({ type: 'download_retried', sessionId: record.sessionId, downloadId: input.downloadId })
    return { ok: true }
  })
  ctx.capabilities.bind('download.cancel', async (input) => {
    const record = ctx.core.store.getDownload(input.downloadId)
    if (!record) throw new GinkoError('NOT_FOUND', `下载记录不存在：${input.downloadId}`)
    const item = liveDownloads.get(input.downloadId)
    if (item === undefined) {
      throw new GinkoError('STAGE_UNAVAILABLE', '该下载已结束或应用重启后不再可控')
    }
    item.cancel()
    ctx.core.onAudit({ type: 'download_cancelled', sessionId: record.sessionId, downloadId: input.downloadId })
    return { ok: true }
  })
}
