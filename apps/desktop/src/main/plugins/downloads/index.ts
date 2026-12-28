/**
 * Tier B `downloads`：分区下载接管、归属反查与 7 条下载能力（含原生右键菜单）。
 */
import type { DownloadItem, Session as ElectronSession, WebContents } from 'electron'
import type { Context, Plugin } from '../../bedrock/api'
import type { CommandName } from '@ginko/desktop-contracts'
import { bindDownloadCommands } from './commands'
import { handleWillDownload } from './provider'

export const DOWNLOADS_CAPABILITIES: readonly CommandName[] = [
  'download_list',
  'download_open',
  'download_showInFolder',
  'download_clear',
  'download_retry',
  'download_cancel',
  'download_showMenu',
]

export const downloadsPlugin: Plugin = {
  name: 'downloads',
  inject: ['core', 'capabilities', 'sessionHost', 'windowManager', 'entityResolvers', 'downloadBroker'],
  apply(ctx: Context) {
    const liveDownloads = new Map<string, DownloadItem>()
    const reservedPaths = new Set<string>()
    const downloadCleanups = new Map<string, () => void>()
    const pendingTabCloseTimers = new Set<NodeJS.Timeout>()
    const downloadWebContents = new WeakMap<DownloadItem, WebContents>()
    const trackedSessions = new WeakSet<object>()
    const sessionTrackCleanups: Array<() => void> = []

    const trackElectronSession = (electronSession: ElectronSession | undefined): void => {
      if (
        electronSession === undefined ||
        typeof electronSession !== 'object' ||
        trackedSessions.has(electronSession)
      ) {
        return
      }
      const emitter = electronSession as unknown as {
        prependListener?: (event: string, listener: (...args: unknown[]) => void) => void
        removeListener?: (event: string, listener: (...args: unknown[]) => void) => void
      }
      if (typeof emitter.prependListener !== 'function') return
      trackedSessions.add(electronSession)
      const listener = (_event: unknown, item: unknown, webContents: unknown): void => {
        if (item !== null && typeof item === 'object' && webContents !== null && typeof webContents === 'object') {
          downloadWebContents.set(item as DownloadItem, webContents as WebContents)
        }
      }
      emitter.prependListener('will-download', listener)
      sessionTrackCleanups.push(() => {
        emitter.removeListener?.('will-download', listener)
      })
    }

    for (const electronSession of ctx.sessionHost.electronSessions.values()) {
      trackElectronSession(electronSession)
    }
    ctx.on('ginko:session/mounted', (_sessionId, electronSession) => {
      trackElectronSession(electronSession)
    })

    ctx.effect(
      () => () => {
        for (const cleanup of sessionTrackCleanups) cleanup()
        sessionTrackCleanups.length = 0
        for (const timer of pendingTabCloseTimers) clearTimeout(timer)
        pendingTabCloseTimers.clear()
        for (const cleanup of downloadCleanups.values()) cleanup()
        downloadCleanups.clear()
        reservedPaths.clear()
        liveDownloads.clear()
      },
      'downloads.reservedPaths',
    )

    ctx.entityResolvers.useDownloadResolver((downloadId) => {
      const record = ctx.core.store.getDownload(downloadId)
      return record === null ? null : { sessionId: record.sessionId }
    })
    ctx.downloadBroker.useProvider((sessionId, item) => {
      const webContents = downloadWebContents.get(item) ?? null
      downloadWebContents.delete(item)
      handleWillDownload(
        ctx,
        sessionId,
        item,
        liveDownloads,
        reservedPaths,
        downloadCleanups,
        webContents,
        undefined,
        pendingTabCloseTimers,
      )
    })
    bindDownloadCommands(ctx, liveDownloads)
  },
}
