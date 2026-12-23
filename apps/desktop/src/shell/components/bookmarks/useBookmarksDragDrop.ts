/**
 * 书签大纲拖拽排序与跨文件夹/根分组移动编排。
 */
import { ref, type ComputedRef } from 'vue'
import type { BookmarkNodeView, BookmarkScope, SessionSummary } from '@ginko/contracts'
import type { useShellStore } from '../../store'
import { folderKey, type BookmarkRootKind } from './bookmarks-outline'

export function useBookmarksDragDrop(
  store: ReturnType<typeof useShellStore>,
  activeSession: ComputedRef<SessionSummary | null>,
) {
  const dragId = ref<string | null>(null)
  const dropTargetKey = ref<string | null>(null)

  function clearDropTarget(key: string): void {
    if (dropTargetKey.value === key) dropTargetKey.value = null
  }

  function onDragEnd(): void {
    dragId.value = null
    dropTargetKey.value = null
  }

  function onRowDragOver(target: BookmarkNodeView): void {
    if (target.kind === 'folder' && dragId.value !== target.bookmarkId) {
      dropTargetKey.value = folderKey(target.bookmarkId)
    }
  }

  async function onRowDrop(target: BookmarkNodeView, siblingIndex: number): Promise<void> {
    const id = dragId.value
    onDragEnd()
    if (id === null || id === target.bookmarkId) return
    await store.invoke('bookmark_move', {
      bookmarkId: id,
      parentId: target.kind === 'folder' ? target.bookmarkId : target.parentId,
      root: target.root,
      ...(target.kind === 'folder' ? {} : { position: siblingIndex }),
      targetScope: target.scope,
      ...(target.scope === 'session' && target.sessionId !== null ? { targetSessionId: target.sessionId } : {}),
    })
  }

  async function dropToRoot(scope: BookmarkScope, root: BookmarkRootKind): Promise<void> {
    const id = dragId.value
    onDragEnd()
    if (id === null) return
    await store.invoke('bookmark_move', {
      bookmarkId: id,
      parentId: '',
      root,
      targetScope: scope,
      ...(scope === 'session' && activeSession.value !== null ? { targetSessionId: activeSession.value.id } : {}),
    })
  }

  return {
    dragId,
    dropTargetKey,
    clearDropTarget,
    onDragEnd,
    onRowDragOver,
    onRowDrop,
    dropToRoot,
  }
}
