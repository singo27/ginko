/**
 * 书签拖拽载荷编解码与同级/跨级插入位置计算（纯函数 + 进程内瞬态兜底，零颜色字面量）。
 *
 * 支持三类拖放源落入书签栏或书签管理器：
 * 1. 既有书签 / 文件夹节点（排序、入夹、跨全局/身份迁移）；
 * 2. 顶部标签条拖出的浏览标签（直接收藏）；
 * 3. 地址栏协议锁图标或外部拖入的 `http(s)://` 网址链接。
 */
import type { BookmarkNodeView } from '@ginko/desktop-contracts'

export const MIME_GINKO_BOOKMARK = 'application/x-ginko-bookmark'
export const MIME_GINKO_TAB = 'application/x-ginko-tab'

export type BookmarkDropPlacement = 'before' | 'after' | 'inside'

export type DraggedBookmarkPayload =
  | {
      kind: 'bookmark-node'
      bookmarkId: string
      nodeKind: 'url' | 'folder'
      scope: 'global' | 'session'
    }
  | {
      kind: 'external-url'
      url: string
      title: string
    }

let activeShellDragPayload: DraggedBookmarkPayload | null = null

export function setActiveShellDragPayload(payload: DraggedBookmarkPayload | null): void {
  activeShellDragPayload = payload
}

export function getActiveShellDragPayload(): DraggedBookmarkPayload | null {
  return activeShellDragPayload
}

export function writeBookmarkNodeDragData(dataTransfer: DataTransfer | null | undefined, node: BookmarkNodeView): void {
  const payload: DraggedBookmarkPayload = {
    kind: 'bookmark-node',
    bookmarkId: node.bookmarkId,
    nodeKind: node.kind,
    scope: node.scope,
  }
  activeShellDragPayload = payload
  if (!dataTransfer) return
  try {
    dataTransfer.effectAllowed = 'copyMove'
    dataTransfer.setData(MIME_GINKO_BOOKMARK, JSON.stringify(payload))
    if (node.kind === 'url' && typeof node.url === 'string' && node.url !== '') {
      dataTransfer.setData('text/uri-list', node.url)
      dataTransfer.setData('text/plain', node.url)
    }
  } catch {
    // 合成拖拽事件可能无完整 DataTransfer
  }
}

export function writeExternalUrlDragData(
  dataTransfer: DataTransfer | null | undefined,
  item: { url: string; title: string; tabId?: string },
): void {
  if (!/^https?:\/\//i.test(item.url)) {
    activeShellDragPayload = null
    return
  }
  const title = item.title.trim() === '' ? item.url : item.title.trim()
  activeShellDragPayload = { kind: 'external-url', url: item.url, title }
  if (!dataTransfer) return
  try {
    dataTransfer.effectAllowed = 'copyMove'
    dataTransfer.setData(MIME_GINKO_TAB, JSON.stringify({ url: item.url, title, tabId: item.tabId }))
    dataTransfer.setData('text/uri-list', item.url)
    dataTransfer.setData('text/plain', item.url)
  } catch {
    // 忽略
  }
}

export function readBookmarkDragPayload(dataTransfer: DataTransfer | null | undefined): DraggedBookmarkPayload | null {
  if (activeShellDragPayload !== null) return activeShellDragPayload
  if (!dataTransfer) return null
  try {
    const rawNode = dataTransfer.getData(MIME_GINKO_BOOKMARK)
    if (rawNode) {
      const parsed = JSON.parse(rawNode) as Partial<DraggedBookmarkPayload>
      if (parsed.kind === 'bookmark-node' && typeof parsed.bookmarkId === 'string') {
        return {
          kind: 'bookmark-node',
          bookmarkId: parsed.bookmarkId,
          nodeKind: parsed.nodeKind === 'folder' ? 'folder' : 'url',
          scope: parsed.scope === 'session' ? 'session' : 'global',
        }
      }
    }
    const rawTab = dataTransfer.getData(MIME_GINKO_TAB)
    if (rawTab) {
      const parsed = JSON.parse(rawTab) as { url?: unknown; title?: unknown }
      if (typeof parsed.url === 'string' && /^https?:\/\//i.test(parsed.url)) {
        const title = typeof parsed.title === 'string' && parsed.title.trim() !== '' ? parsed.title.trim() : parsed.url
        return { kind: 'external-url', url: parsed.url, title }
      }
    }
    const uri = (dataTransfer.getData('text/uri-list') || dataTransfer.getData('text/plain') || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line !== '' && !line.startsWith('#'))
    if (uri !== undefined && /^https?:\/\//i.test(uri)) {
      return { kind: 'external-url', url: uri, title: uri }
    }
  } catch {
    // 忽略非法载荷
  }
  return null
}

/**
 * 水平胶囊（书签栏）命中判定：
 * - 普通网址书签：左半 `before`、右半 `after`；
 * - 文件夹：左 24% `before`、右 24% `after`、中间 52% `inside`（拖入文件夹）。
 */
export function resolveHorizontalDropPlacement(
  targetKind: 'url' | 'folder',
  offsetX: number,
  width: number,
  allowInside: boolean,
): BookmarkDropPlacement {
  const safeWidth = Math.max(1, width)
  const ratio = Math.max(0, Math.min(1, offsetX / safeWidth))
  if (targetKind === 'folder' && allowInside) {
    if (ratio < 0.24) return 'before'
    if (ratio > 0.76) return 'after'
    return 'inside'
  }
  return ratio < 0.5 ? 'before' : 'after'
}

/**
 * 垂直大纲行（书签管理器）命中判定：
 * - 普通网址书签：上半 `before`、下半 `after`；
 * - 文件夹：上 26% `before`、下 26% `after`、中间 48% `inside`（既能给文件夹拖拽排序，也能拖入文件夹！）。
 */
export function resolveVerticalDropPlacement(
  targetKind: 'url' | 'folder',
  offsetY: number,
  height: number,
  allowInside: boolean,
): BookmarkDropPlacement {
  const safeHeight = Math.max(1, height)
  const ratio = Math.max(0, Math.min(1, offsetY / safeHeight))
  if (targetKind === 'folder' && allowInside) {
    if (ratio < 0.26) return 'before'
    if (ratio > 0.74) return 'after'
    return 'inside'
  }
  return ratio < 0.5 ? 'before' : 'after'
}

/**
 * 计算与 `store.moveBookmarkNode(..., { position })`（先剔除自身再 `splice(position, 0, node)`）严格对齐的插入下标：
 * - 若拖拽项已在同一组同级列表且目标相对位置未发生实质改变，返回 `null`（免发无意义写操作）；
 * - 否则返回传给 `bookmark_move.position` 的 0 基目标下标。
 */
export function computeSiblingMovePosition(
  siblings: readonly Pick<BookmarkNodeView, 'bookmarkId'>[],
  draggedBookmarkId: string | null,
  targetBookmarkId: string,
  side: 'before' | 'after',
): number | null {
  const targetIndex = siblings.findIndex((item) => item.bookmarkId === targetBookmarkId)
  if (targetIndex < 0) return null
  const rawSlot = side === 'before' ? targetIndex : targetIndex + 1
  if (draggedBookmarkId === null) return rawSlot
  const fromIndex = siblings.findIndex((item) => item.bookmarkId === draggedBookmarkId)
  if (fromIndex < 0) return rawSlot
  if (fromIndex === rawSlot || fromIndex + 1 === rawSlot) return null
  return fromIndex < rawSlot ? rawSlot - 1 : rawSlot
}

/** 判断 `candidateFolderId` 是否是 `draggedFolderId` 自身或其后代（防止把父文件夹拖进自己的子文件夹）。 */
export function isFolderSelfOrDescendant(
  draggedFolderId: string,
  candidateFolderId: string,
  nodes: readonly Pick<BookmarkNodeView, 'bookmarkId' | 'parentId'>[],
): boolean {
  if (draggedFolderId === candidateFolderId) return true
  const byId = new Map(nodes.map((node) => [node.bookmarkId, node]))
  let cursor = candidateFolderId
  const seen = new Set<string>()
  while (cursor !== '' && !seen.has(cursor)) {
    if (cursor === draggedFolderId) return true
    seen.add(cursor)
    cursor = byId.get(cursor)?.parentId ?? ''
  }
  return false
}
