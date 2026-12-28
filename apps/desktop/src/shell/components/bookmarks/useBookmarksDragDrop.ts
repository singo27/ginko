/**
 * 书签大纲拖拽排序（含文件夹前后排序与中间入夹三区指示线）、跨文件夹/根分组/作用域移动与外部标签网址拖入编排。
 */
import { onBeforeUnmount, onMounted, ref, type ComputedRef, type Ref } from 'vue'
import type { BookmarkNodeView, BookmarkScope, SessionSummary } from '@ginko/desktop-contracts'
import type { useShellStore } from '../../store'
import {
  computeSiblingMovePosition,
  isFolderSelfOrDescendant,
  readBookmarkDragPayload,
  resolveVerticalDropPlacement,
  setActiveShellDragPayload,
  writeBookmarkNodeDragData,
  type BookmarkDropPlacement,
} from './bookmark-drag'
import { folderKey, type BookmarkRootKind } from './bookmarks-outline'

export type OutlineRowDropState = {
  bookmarkId: string
  placement: BookmarkDropPlacement
}

export function useBookmarksDragDrop(
  store: ReturnType<typeof useShellStore>,
  activeSession: ComputedRef<SessionSummary | null>,
  globalNodes: Readonly<Ref<readonly BookmarkNodeView[]>>,
  sessionNodes: Readonly<Ref<readonly BookmarkNodeView[]>>,
) {
  const dragId = ref<string | null>(null)
  const dropTargetKey = ref<string | null>(null)
  const rowDropState = ref<OutlineRowDropState | null>(null)

  function nodesForScope(scope: BookmarkScope): readonly BookmarkNodeView[] {
    return scope === 'global' ? globalNodes.value : sessionNodes.value
  }

  function siblingsOf(scope: BookmarkScope, root: BookmarkRootKind, parentId: string): BookmarkNodeView[] {
    return nodesForScope(scope)
      .filter((item) => item.root === root && item.parentId === parentId)
      .sort((a, b) => a.position - b.position)
  }

  function clearDropTarget(key: string): void {
    if (dropTargetKey.value === key) dropTargetKey.value = null
    if (rowDropState.value !== null && folderKey(rowDropState.value.bookmarkId) === key) {
      rowDropState.value = null
    }
  }

  function onDragEnd(): void {
    dragId.value = null
    dropTargetKey.value = null
    rowDropState.value = null
    setActiveShellDragPayload(null)
  }

  function onRowDragStart(node: BookmarkNodeView, event: DragEvent): void {
    dragId.value = node.bookmarkId
    writeBookmarkNodeDragData(event.dataTransfer, node)
  }

  function computeRowPlacement(target: BookmarkNodeView, event: DragEvent): BookmarkDropPlacement {
    const el = event.currentTarget as HTMLElement | null
    const rect = el?.getBoundingClientRect()
    const offsetY = rect !== undefined ? event.clientY - rect.top : 0
    const height = rect?.height ?? 36
    const scopeNodes = nodesForScope(target.scope)
    const draggedNode =
      dragId.value !== null
        ? (globalNodes.value.find((n) => n.bookmarkId === dragId.value) ??
          sessionNodes.value.find((n) => n.bookmarkId === dragId.value) ??
          null)
        : null
    const allowInside =
      target.kind === 'folder' &&
      dragId.value !== target.bookmarkId &&
      !(
        draggedNode !== null &&
        draggedNode.kind === 'folder' &&
        draggedNode.scope === target.scope &&
        isFolderSelfOrDescendant(draggedNode.bookmarkId, target.bookmarkId, scopeNodes)
      )
    return resolveVerticalDropPlacement(target.kind, offsetY, height, allowInside)
  }

  function onRowDragOver(target: BookmarkNodeView, event: DragEvent): void {
    if (dragId.value === target.bookmarkId) {
      rowDropState.value = null
      return
    }
    const placement = computeRowPlacement(target, event)
    rowDropState.value = { bookmarkId: target.bookmarkId, placement }
    dropTargetKey.value = placement === 'inside' && target.kind === 'folder' ? folderKey(target.bookmarkId) : null
  }

  async function applyDrop(
    event: DragEvent,
    options: {
      scope: BookmarkScope
      root: BookmarkRootKind
      parentId: string
      targetNode?: BookmarkNodeView
      side?: 'before' | 'after'
    },
  ): Promise<void> {
    const payload =
      readBookmarkDragPayload(event.dataTransfer) ??
      (dragId.value !== null
        ? { kind: 'bookmark-node' as const, bookmarkId: dragId.value, nodeKind: 'url' as const, scope: options.scope }
        : null)
    onDragEnd()
    if (payload === null) return
    const sessionId = activeSession.value?.id ?? null
    if (options.scope === 'session' && sessionId === null) return
    const siblings = siblingsOf(options.scope, options.root, options.parentId)

    if (payload.kind === 'bookmark-node') {
      if (options.targetNode !== undefined && payload.bookmarkId === options.targetNode.bookmarkId) return
      if (options.parentId === payload.bookmarkId) return
      const scopeNodes = nodesForScope(options.scope)
      if (options.parentId !== '' && isFolderSelfOrDescendant(payload.bookmarkId, options.parentId, scopeNodes)) return
      const position =
        options.targetNode !== undefined && options.side !== undefined
          ? computeSiblingMovePosition(siblings, payload.bookmarkId, options.targetNode.bookmarkId, options.side)
          : undefined
      if (options.targetNode !== undefined && options.side !== undefined && position === null) return
      await store.invoke('bookmark_move', {
        bookmarkId: payload.bookmarkId,
        parentId: options.parentId,
        root: options.root,
        ...(position !== undefined && position !== null ? { position } : {}),
        targetScope: options.scope,
        ...(options.scope === 'session' && sessionId !== null ? { targetSessionId: sessionId } : {}),
      })
      return
    }

    const added = await store.invoke('bookmark_add', {
      scope: options.scope,
      ...(options.scope === 'session' && sessionId !== null ? { sessionId } : {}),
      root: options.root,
      parentId: options.parentId,
      title: payload.title,
      url: payload.url,
    })
    if (added === null) return
    if (options.targetNode !== undefined && options.side !== undefined) {
      const position = computeSiblingMovePosition(siblings, null, options.targetNode.bookmarkId, options.side)
      if (position !== null && position < siblings.length) {
        await store.invoke('bookmark_move', {
          bookmarkId: added.bookmark.bookmarkId,
          parentId: options.parentId,
          root: options.root,
          position,
        })
      }
    }
  }

  async function onRowDrop(target: BookmarkNodeView, event: DragEvent): Promise<void> {
    const placement =
      rowDropState.value?.bookmarkId === target.bookmarkId
        ? rowDropState.value.placement
        : computeRowPlacement(target, event)
    if (placement === 'inside' && target.kind === 'folder') {
      await applyDrop(event, { scope: target.scope, root: target.root, parentId: target.bookmarkId })
      return
    }
    await applyDrop(event, {
      scope: target.scope,
      root: target.root,
      parentId: target.parentId,
      targetNode: target,
      side: placement === 'before' ? 'before' : 'after',
    })
  }

  async function dropToFolder(
    scope: BookmarkScope,
    root: BookmarkRootKind,
    folderId: string,
    event: DragEvent,
  ): Promise<void> {
    await applyDrop(event, { scope, root, parentId: folderId })
  }

  async function dropToRoot(scope: BookmarkScope, root: BookmarkRootKind, event?: DragEvent): Promise<void> {
    const synthetic = event ?? ({ dataTransfer: null } as unknown as DragEvent)
    await applyDrop(synthetic, { scope, root, parentId: '' })
  }

  onMounted(() => {
    if (typeof window !== 'undefined') window.addEventListener('dragend', onDragEnd)
  })

  onBeforeUnmount(() => {
    if (typeof window !== 'undefined') window.removeEventListener('dragend', onDragEnd)
  })

  return {
    dragId,
    dropTargetKey,
    rowDropState,
    clearDropTarget,
    onDragEnd,
    onRowDragStart,
    onRowDragOver,
    onRowDrop,
    dropToFolder,
    dropToRoot,
  }
}
