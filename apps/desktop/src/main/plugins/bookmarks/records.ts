/**
 * 扁平书签列表 / 收藏 / 删除 / 统一书签管理（`bookmark_manage`）。
 */
import type { Context } from '../../bedrock/api'
import { GinkoError, isAllowedNavigationUrl, MAX_PAGE_URL_CHARS, newId, nextSiblingPosition } from '@ginko/browser-core'
import type { CommandInput } from '@ginko/desktop-contracts'
import type { BookmarkNotify } from './helpers'
import { faviconsForUrls, resolveBookmarkTarget, toView } from './helpers'
import { createBookmarkFolder, moveBookmarkNode, updateBookmarkNode } from './tree'

function addBookmarkRecord(ctx: Context, notify: BookmarkNotify, input: CommandInput<'bookmark_add'>) {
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
  const cleanTitle = input.title.trim() === '' ? input.url : input.title.trim()
  ctx.core.store.insertImportedTree([
    {
      id,
      scope: target.scope,
      sessionId,
      parentId,
      root,
      kind: 'url',
      title: cleanTitle,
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
      title: cleanTitle,
      url: input.url,
      folder: folderTitle,
    },
  }
}

function removeBookmarkRecord(ctx: Context, notify: BookmarkNotify, bookmarkId: string): { ok: true } {
  const node = ctx.core.store.getBookmarkNode(bookmarkId)
  if (node !== null) {
    ctx.core.store.removeBookmarkNode(bookmarkId)
    notify(node.sessionId)
    return { ok: true }
  }
  const existing = ctx.core.store.getBookmark(bookmarkId)
  if (existing === null) throw new GinkoError('NOT_FOUND', `书签不存在：${bookmarkId}`)
  ctx.core.store.deleteBookmark(bookmarkId)
  notify(existing.sessionId)
  return { ok: true }
}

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
  ctx.capabilities.bind('bookmark_manage', async (input) => {
    const rejectMoveTargets = (action: string) => {
      if (input.targetScope !== undefined || input.targetSessionId !== undefined) {
        throw new GinkoError('INVALID_INPUT', `bookmark_manage(action=${action}) 禁止传入 targetScope/targetSessionId`)
      }
    }
    switch (input.action) {
      case 'add': {
        if (input.bookmarkId !== undefined) {
          throw new GinkoError('INVALID_INPUT', 'bookmark_manage(action=add) 禁止传入 bookmarkId')
        }
        rejectMoveTargets('add')
        if (typeof input.title !== 'string' || typeof input.url !== 'string') {
          throw new GinkoError('INVALID_INPUT', 'bookmark_manage(action=add) 必须提供 title 与 url')
        }
        const { bookmark } = addBookmarkRecord(ctx, notify, {
          ...(input.scope !== undefined ? { scope: input.scope } : {}),
          ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
          title: input.title,
          url: input.url,
          ...(input.folder !== undefined ? { folder: input.folder } : {}),
          ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
          ...(input.root !== undefined ? { root: input.root } : {}),
        })
        return { action: 'add' as const, bookmark }
      }
      case 'createFolder': {
        if (input.bookmarkId !== undefined) {
          throw new GinkoError('INVALID_INPUT', 'bookmark_manage(action=createFolder) 禁止传入 bookmarkId')
        }
        rejectMoveTargets('createFolder')
        if (typeof input.title !== 'string' || input.title.trim() === '') {
          throw new GinkoError('INVALID_INPUT', 'bookmark_manage(action=createFolder) 必须提供非空 title')
        }
        if (input.root !== 'toolbar' && input.root !== 'other') {
          throw new GinkoError('INVALID_INPUT', 'bookmark_manage(action=createFolder) 必须提供 root（toolbar/other）')
        }
        const { node } = createBookmarkFolder(ctx, notify, {
          ...(input.scope !== undefined ? { scope: input.scope } : {}),
          ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
          ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
          root: input.root,
          title: input.title,
        })
        return { action: 'createFolder' as const, node }
      }
      case 'update': {
        rejectMoveTargets('update')
        if (typeof input.bookmarkId !== 'string' || input.bookmarkId === '') {
          throw new GinkoError('INVALID_INPUT', 'bookmark_manage(action=update) 必须提供 bookmarkId')
        }
        if (input.title === undefined && input.url === undefined) {
          throw new GinkoError('INVALID_INPUT', 'bookmark_manage(action=update) 至少提供 title 或 url')
        }
        const { node } = updateBookmarkNode(ctx, notify, {
          bookmarkId: input.bookmarkId,
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.url !== undefined ? { url: input.url } : {}),
        })
        return { action: 'update' as const, node }
      }
      case 'move': {
        if (typeof input.bookmarkId !== 'string' || input.bookmarkId === '') {
          throw new GinkoError('INVALID_INPUT', 'bookmark_manage(action=move) 必须提供 bookmarkId')
        }
        if (typeof input.parentId !== 'string' || (input.root !== 'toolbar' && input.root !== 'other')) {
          throw new GinkoError('INVALID_INPUT', 'bookmark_manage(action=move) 必须提供 parentId 与 root')
        }
        const { node } = moveBookmarkNode(ctx, notify, {
          bookmarkId: input.bookmarkId,
          parentId: input.parentId,
          root: input.root,
          ...(input.position !== undefined ? { position: input.position } : {}),
          ...(input.targetScope !== undefined ? { targetScope: input.targetScope } : {}),
          ...(input.targetSessionId !== undefined ? { targetSessionId: input.targetSessionId } : {}),
        })
        return { action: 'move' as const, node }
      }
      case 'remove': {
        rejectMoveTargets('remove')
        if (typeof input.bookmarkId !== 'string' || input.bookmarkId === '') {
          throw new GinkoError('INVALID_INPUT', 'bookmark_manage(action=remove) 必须提供 bookmarkId')
        }
        removeBookmarkRecord(ctx, notify, input.bookmarkId)
        return { action: 'remove' as const, ok: true as const }
      }
      default:
        throw new GinkoError('INVALID_INPUT', `不支持的书签管理动作：${String(input.action)}`)
    }
  })
  ctx.capabilities.bind('bookmark_add', async (input) => addBookmarkRecord(ctx, notify, input))
  ctx.capabilities.bind('bookmark_remove', async (input) => removeBookmarkRecord(ctx, notify, input.bookmarkId))
}
