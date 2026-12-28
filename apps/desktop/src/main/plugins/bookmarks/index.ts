/**
 * Tier B `bookmarks`：书签树 / 收藏 / 导出 / 原生右键菜单与 `bookmarksRevision` 投影（10 条能力）。
 */
import type { Context, Plugin } from '../../bedrock/api'
import type { CommandName } from '@ginko/desktop-contracts'
import { broadcastSession } from './helpers'
import { bindBookmarkContextMenu } from './context-menu'
import { bindBookmarkRecords } from './records'
import { bindBookmarkTree } from './tree'

export const BOOKMARKS_CAPABILITIES: readonly CommandName[] = [
  'bookmark_list',
  'bookmark_tree',
  'bookmark_createFolder',
  'bookmark_update',
  'bookmark_move',
  'bookmark_exportHtml',
  'bookmark_openFolderMenu',
  'bookmark_showMenu',
  'bookmark_add',
  'bookmark_remove',
]

const UPGRADE_NOTICE = '书签已升级为分组树；如需精确还原 Chrome 分组，请重新导入书签'

function maybeRaiseUpgradeNotice(ctx: Context): void {
  if (ctx.core.bootFlags.bookmarksTreeUpgraded !== true) return
  const raise = (windowId: string): void => {
    ctx.core.bootFlags.bookmarksTreeUpgraded = false
    ctx.core.runHuman('notice_raise', { severity: 'info', message: UPGRADE_NOTICE }, windowId)
  }
  const existing = ctx.windowManager.focusedWindowId()
  if (existing !== null) {
    raise(existing)
    return
  }
  ctx.once('ginko:window/created', (windowId) => {
    raise(windowId)
  })
}

export const bookmarksPlugin: Plugin = {
  name: 'bookmarks',
  inject: ['core', 'capabilities', 'sessionHost', 'windowManager', 'entityResolvers', 'projection'],
  apply(ctx: Context) {
    let globalRevision = 0
    const revisions = new Map<string, number>()
    const notify = (sessionId: string | null): void => {
      if (sessionId === null) {
        globalRevision += 1
        broadcastSession(ctx, null)
        return
      }
      revisions.set(sessionId, (revisions.get(sessionId) ?? 0) + 1)
      broadcastSession(ctx, sessionId)
    }

    ctx.on('ginko:bookmarks/changed', (sessionId) => {
      notify(sessionId)
    })

    ctx.entityResolvers.useBookmarkResolver((bookmarkId) => {
      const node = ctx.core.store.getBookmarkNode(bookmarkId)
      if (node !== null) {
        return node.scope === 'global'
          ? { scope: 'global', sessionId: null }
          : { scope: 'session', sessionId: node.sessionId! }
      }
      const record = ctx.core.store.getBookmark(bookmarkId)
      return record === null || record.sessionId === null ? null : { scope: 'session', sessionId: record.sessionId }
    })
    ctx.projection.contributeWindow((_windowId, sessionId) => ({
      bookmarksRevision: globalRevision + (sessionId === null ? 0 : (revisions.get(sessionId) ?? 0)),
    }))

    maybeRaiseUpgradeNotice(ctx)
    bindBookmarkTree(ctx, notify)
    bindBookmarkRecords(ctx, notify)
    bindBookmarkContextMenu(ctx)
  },
}
