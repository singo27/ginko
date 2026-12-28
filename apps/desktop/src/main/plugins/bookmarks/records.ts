/**
 * 扁平书签列表 / 收藏 / 删除。
 */
import type { Context } from '../../bedrock/api'
import { GinkoError, isAllowedNavigationUrl, MAX_PAGE_URL_CHARS, newId, nextSiblingPosition } from '@ginko/browser-core'
import type { BookmarkNotify } from './helpers'
import { faviconsForUrls, resolveBookmarkTarget, toView } from './helpers'

export function bindBookmarkRecords(ctx: Context, notify: BookmarkNotify): void {
  ctx.capabilities.bind('bookmark_list', async (input, inv) => {
    const target = resolveBookmarkTarget(ctx, input)
    const records = ctx.core.store.listBookmarks(target)
    const activeSessionId =
      target.scope === 'session' ? target.sessionId : (ctx.windowManager.windows.get(inv.windowId)?.sessionId ?? null)
    const favicons =
      inv.clientId === 'human'
        ? faviconsForUrls(
            ctx.core.store,
            activeSessionId,
            records.map((bookmark) => bookmark.url),
          )
        : undefined
    const tree =
      input.format === 'tree'
        ? {
            nodes: ctx.core.store.listBookmarkTree(target).map(toView),
            ...(favicons !== undefined ? { favicons } : {}),
          }
        : undefined
    return {
      bookmarks: records.map((bookmark) => ({
        bookmarkId: bookmark.id,
        scope: bookmark.scope ?? target.scope,
        sessionId: bookmark.sessionId,
        title: bookmark.title,
        url: bookmark.url,
        folder: bookmark.folder,
      })),
      ...(favicons !== undefined ? { favicons } : {}),
      ...(tree !== undefined ? { tree } : {}),
    }
  })
  ctx.capabilities.bind('bookmark_add', async (input) => {
    const target = resolveBookmarkTarget(ctx, input)
    const sessionId = target.scope === 'global' ? null : target.sessionId
    if (!isAllowedNavigationUrl(input.url)) {
      throw new GinkoError('INVALID_INPUT', '只能收藏 http(s) 页面')
    }
    if (input.url.length > MAX_PAGE_URL_CHARS) {
      throw new GinkoError('INVALID_INPUT', `书签 URL 不能超过 ${MAX_PAGE_URL_CHARS} 字符`)
    }
    const now = ctx.core.clock.now()
    const root = input.root ?? 'toolbar'
    const folderTitle = (input.folder ?? '').trim()
    const nodes = ctx.core.store.listBookmarkTree(target)
    let parentId = ''
    if (typeof input.parentId === 'string' && input.parentId !== '') {
      const parent = nodes.find((node) => node.id === input.parentId && node.kind === 'folder' && node.root === root)
      if (parent === undefined) {
        throw new GinkoError('NOT_FOUND', `目标书签文件夹不存在：${input.parentId}`)
      }
      parentId = parent.id
    } else if (folderTitle !== '') {
      const existingFolder = nodes.find(
        (node) => node.kind === 'folder' && node.root === root && node.parentId === '' && node.title === folderTitle,
      )
      parentId =
        existingFolder?.id ??
        ctx.core.store.createBookmarkFolder({
          scope: target.scope,
          sessionId,
          parentId: '',
          root,
          kind: 'folder',
          title: folderTitle,
        }).id
    }
    const siblings = ctx.core.store
      .listBookmarkTree(target)
      .filter((node) => node.root === root && node.parentId === parentId)
    const position = nextSiblingPosition(siblings)
    const id = newId('bm', now)
    ctx.core.store.insertImportedTree([
      {
        id,
        scope: target.scope,
        sessionId,
        parentId,
        root,
        kind: 'url',
        title: input.title.trim() === '' ? input.url : input.title.trim(),
        url: input.url,
        position,
        createdAt: now,
        updatedAt: now,
      },
    ])
    notify(sessionId)
    return {
      bookmark: {
        bookmarkId: id,
        scope: target.scope,
        sessionId,
        title: input.title.trim() === '' ? input.url : input.title.trim(),
        url: input.url,
        folder: folderTitle,
      },
    }
  })
  ctx.capabilities.bind('bookmark_remove', async (input) => {
    const node = ctx.core.store.getBookmarkNode(input.bookmarkId)
    if (node !== null) {
      ctx.core.store.removeBookmarkNode(input.bookmarkId)
      notify(node.sessionId)
      return { ok: true }
    }
    const existing = ctx.core.store.getBookmark(input.bookmarkId)
    if (existing === null) throw new GinkoError('NOT_FOUND', `书签不存在：${input.bookmarkId}`)
    ctx.core.store.deleteBookmark(input.bookmarkId)
    notify(existing.sessionId)
    return { ok: true }
  })
}
