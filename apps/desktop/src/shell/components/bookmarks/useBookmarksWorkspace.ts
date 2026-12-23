/**
 * 书签管理器工作区交互状态与能力调用编排（从 `BookmarksWorkspace.vue` 拆出以保持各组件 < 350 行）。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { BookmarkNodeView, BookmarkScope } from '@ginko/contracts'
import { useNavigation } from '../../composables/useNavigation'
import { useRecords } from '../../composables/useRecords'
import { useShellStore } from '../../store'
import {
  BOOKMARK_ROOTS,
  buildOutlineRows,
  computeChildCountMap,
  expandAncestorsInSet,
  filterBookmarkSearchResults,
  folderKey,
  formatCreateTargetLabel,
  rootKey,
  type BookmarkRootKind,
  type CreateTarget,
  type OutlineSection,
} from './bookmarks-outline'
import { useBookmarksDragDrop } from './useBookmarksDragDrop'

export function useBookmarksWorkspace() {
  const store = useShellStore()
  const activeSession = computed(() => store.activeSession)
  const { openBookmark } = useNavigation()
  const { globalBookmarkNodes, sessionBookmarkNodes, bookmarkNodes, faviconForUrl, loadBookmarkTree } = useRecords()

  const activeScope = ref<BookmarkScope>('global')
  const userPickedScope = ref(false)
  const createTarget = ref<CreateTarget>({ scope: 'global', root: 'toolbar', folderId: '' })
  const query = ref('')
  const { dragId, dropTargetKey, clearDropTarget, onDragEnd, onRowDragOver, onRowDrop, dropToRoot } =
    useBookmarksDragDrop(store, activeSession)
  const message = ref('')
  const busy = ref(false)
  const expandedKeys = ref<Set<string>>(new Set(['root:global:toolbar', 'root:session:toolbar']))

  const moreMenuOpen = ref(false)
  const rowMenuId = ref<string | null>(null)
  const creatingKind = ref<'folder' | 'url' | null>(null)
  const createFocusToken = ref(0)
  const editingId = ref<string | null>(null)
  const confirmRemoveId = ref<string | null>(null)
  let confirmRemoveTimer: ReturnType<typeof setTimeout> | null = null

  const currentScopeNodes = computed(() =>
    activeScope.value === 'global' ? globalBookmarkNodes.value : sessionBookmarkNodes.value,
  )
  const searching = computed(() => query.value.trim() !== '')
  const searchResults = computed(() => filterBookmarkSearchResults(bookmarkNodes.value, query.value))
  const childCountMap = computed(() => computeChildCountMap(bookmarkNodes.value))

  const outlineRootSections = computed<OutlineSection[]>(() => {
    const source = currentScopeNodes.value
    return BOOKMARK_ROOTS.map((root) => ({
      root: root.value,
      label: root.label,
      directCount: source.filter((node) => node.root === root.value && node.parentId === '').length,
      rows: buildOutlineRows(source, root.value, expandedKeys.value),
    }))
  })

  const targetLabel = computed(() =>
    formatCreateTargetLabel(
      createTarget.value,
      activeSession.value?.name ?? null,
      globalBookmarkNodes.value,
      sessionBookmarkNodes.value,
    ),
  )

  function toggleExpand(key: string): void {
    const next = new Set(expandedKeys.value)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    expandedKeys.value = next
  }

  function toggleRoot(root: BookmarkRootKind): void {
    toggleExpand(rootKey(activeScope.value, root))
    createTarget.value = { scope: activeScope.value, root, folderId: '' }
  }

  function toggleFolderRow(folder: BookmarkNodeView): void {
    toggleExpand(folderKey(folder.bookmarkId))
    createTarget.value = { scope: folder.scope, root: folder.root, folderId: folder.bookmarkId }
  }

  function expandPathTo(target: CreateTarget): void {
    const source = target.scope === 'global' ? globalBookmarkNodes.value : sessionBookmarkNodes.value
    expandedKeys.value = expandAncestorsInSet(expandedKeys.value, target, source)
  }

  function expandAllFolders(): void {
    closeMenus()
    const next = new Set(expandedKeys.value)
    for (const root of BOOKMARK_ROOTS) next.add(rootKey(activeScope.value, root.value))
    for (const node of currentScopeNodes.value) {
      if (node.kind === 'folder') next.add(folderKey(node.bookmarkId))
    }
    expandedKeys.value = next
  }

  function collapseAllFolders(): void {
    closeMenus()
    const next = new Set(expandedKeys.value)
    for (const node of currentScopeNodes.value) {
      if (node.kind === 'folder') next.delete(folderKey(node.bookmarkId))
    }
    expandedKeys.value = next
  }

  function switchScope(scope: BookmarkScope): void {
    userPickedScope.value = true
    activeScope.value = scope
    createTarget.value = { scope, root: 'toolbar', folderId: '' }
    editingId.value = null
    closeMenus()
  }

  function syncInitialScopeIfGlobalEmpty(): void {
    if (userPickedScope.value) return
    if (
      activeScope.value === 'global' &&
      globalBookmarkNodes.value.length === 0 &&
      sessionBookmarkNodes.value.length > 0 &&
      activeSession.value !== null
    ) {
      activeScope.value = 'session'
      createTarget.value = { scope: 'session', root: 'toolbar', folderId: '' }
    }
  }

  function folderItemCount(folder: BookmarkNodeView): number {
    return childCountMap.value.get(folder.bookmarkId) ?? 0
  }

  function revealFolderFromSearch(folder: BookmarkNodeView): void {
    query.value = ''
    activeScope.value = folder.scope
    const target: CreateTarget = { scope: folder.scope, root: folder.root, folderId: folder.bookmarkId }
    createTarget.value = target
    expandPathTo(target)
  }

  function closeMenus(): void {
    moreMenuOpen.value = false
    rowMenuId.value = null
  }

  function toggleMoreMenu(): void {
    rowMenuId.value = null
    moreMenuOpen.value = !moreMenuOpen.value
  }

  function toggleRowMenu(bookmarkId: string): void {
    moreMenuOpen.value = false
    if (rowMenuId.value === bookmarkId) {
      rowMenuId.value = null
    } else {
      rowMenuId.value = bookmarkId
      confirmRemoveId.value = null
    }
  }

  function openCreateForm(kind: 'folder' | 'url'): void {
    if (createTarget.value.scope !== activeScope.value) {
      createTarget.value = { scope: activeScope.value, root: 'toolbar', folderId: '' }
    }
    openCreateFormAt(kind, createTarget.value, true)
  }

  function openCreateFormAt(kind: 'folder' | 'url', target: CreateTarget, toggle = false): void {
    closeMenus()
    editingId.value = null
    if (toggle && creatingKind.value === kind) {
      creatingKind.value = null
      return
    }
    createTarget.value = target
    creatingKind.value = kind
    createFocusToken.value += 1
  }

  async function createFolder(rawTitle: string): Promise<void> {
    const title = rawTitle.trim()
    if (title === '') return
    const target = createTarget.value
    busy.value = true
    try {
      await store.invoke('bookmark_createFolder', {
        scope: target.scope,
        root: target.root,
        parentId: target.folderId,
        title,
      })
      creatingKind.value = null
      expandPathTo(target)
    } finally {
      busy.value = false
    }
  }

  async function createBookmark(payload: { url: string; title: string }): Promise<void> {
    const rawUrl = payload.url.trim()
    if (rawUrl === '') return
    const normalizedUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`
    const title = payload.title.trim() || normalizedUrl
    const target = createTarget.value
    busy.value = true
    try {
      const result = await store.invoke('bookmark_add', {
        scope: target.scope,
        root: target.root,
        parentId: target.folderId,
        title,
        url: normalizedUrl,
      })
      if (result === null) {
        message.value = '添加失败：仅支持 http(s) 网址'
        return
      }
      creatingKind.value = null
      expandPathTo(target)
    } finally {
      busy.value = false
    }
  }

  function startEdit(node: BookmarkNodeView): void {
    closeMenus()
    creatingKind.value = null
    editingId.value = node.bookmarkId
  }

  async function saveEdit(node: BookmarkNodeView, draft: { title: string; url: string }): Promise<void> {
    const title = draft.title.trim()
    if (title === '') return
    const payload: { bookmarkId: string; title: string; url?: string } = { bookmarkId: node.bookmarkId, title }
    if (node.kind === 'url') {
      const rawUrl = draft.url.trim()
      if (rawUrl === '') return
      payload.url = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`
    }
    const result = await store.invoke('bookmark_update', payload)
    if (result === null) {
      message.value = '保存失败：请检查网址是否为有效的 http(s) 地址'
      return
    }
    editingId.value = null
  }

  function openInBackground(node: BookmarkNodeView): void {
    closeMenus()
    if (node.url) openBookmark(node.url, { background: true })
  }

  async function moveToOtherScope(node: BookmarkNodeView): Promise<void> {
    closeMenus()
    if (activeSession.value === null) return
    const targetScope: BookmarkScope = node.scope === 'global' ? 'session' : 'global'
    await store.invoke('bookmark_move', {
      bookmarkId: node.bookmarkId,
      parentId: '',
      root: node.root,
      targetScope,
      ...(targetScope === 'session' ? { targetSessionId: activeSession.value.id } : {}),
    })
  }

  async function remove(node: BookmarkNodeView): Promise<void> {
    if (confirmRemoveId.value !== node.bookmarkId) {
      confirmRemoveId.value = node.bookmarkId
      if (confirmRemoveTimer !== null) clearTimeout(confirmRemoveTimer)
      confirmRemoveTimer = setTimeout(() => {
        confirmRemoveId.value = null
        confirmRemoveTimer = null
      }, 3000)
      return
    }
    if (confirmRemoveTimer !== null) clearTimeout(confirmRemoveTimer)
    confirmRemoveTimer = null
    confirmRemoveId.value = null
    rowMenuId.value = null
    await store.invoke('bookmark_remove', { bookmarkId: node.bookmarkId })
  }

  async function runImportHtml(): Promise<void> {
    closeMenus()
    busy.value = true
    try {
      const result = await store.invoke('migrate_chromeBookmarks', { mode: 'html', scope: activeScope.value })
      message.value =
        result === null
          ? '导入失败（详见提示）'
          : `导入 ${result.imported} 条，重复 ${result.duplicates} 条，跳过 ${result.skipped} 条`
      await loadBookmarkTree()
    } finally {
      busy.value = false
    }
  }

  async function runExportHtml(): Promise<void> {
    closeMenus()
    busy.value = true
    try {
      const result = await store.invoke('bookmark_exportHtml', { scope: activeScope.value })
      message.value =
        result === null ? '导出失败（详见提示）' : result.ok ? `已导出：${result.path ?? ''}` : '已取消导出'
    } finally {
      busy.value = false
    }
  }

  function onWorkspaceEscape(event: KeyboardEvent): void {
    if (event.isComposing) return
    if (moreMenuOpen.value || rowMenuId.value !== null) {
      closeMenus()
      event.stopPropagation()
    }
  }

  onMounted(() => {
    syncInitialScopeIfGlobalEmpty()
    void loadBookmarkTree().then(() => {
      syncInitialScopeIfGlobalEmpty()
    })
  })

  watch(
    () => store.activeSession?.id ?? null,
    () => {
      if (activeScope.value === 'session') {
        createTarget.value = { scope: 'session', root: 'toolbar', folderId: '' }
      }
      editingId.value = null
      closeMenus()
      void loadBookmarkTree().then(() => {
        syncInitialScopeIfGlobalEmpty()
      })
    },
  )

  watch(
    () => store.snapshot?.window.bookmarksRevision ?? 0,
    () => {
      void loadBookmarkTree().then(() => {
        syncInitialScopeIfGlobalEmpty()
      })
    },
  )

  onBeforeUnmount(() => {
    if (confirmRemoveTimer !== null) clearTimeout(confirmRemoveTimer)
  })

  return {
    activeScope,
    activeSession,
    globalBookmarkNodes,
    sessionBookmarkNodes,
    query,
    dragId,
    dropTargetKey,
    message,
    busy,
    expandedKeys,
    moreMenuOpen,
    rowMenuId,
    creatingKind,
    createFocusToken,
    editingId,
    confirmRemoveId,
    searching,
    searchResults,
    childCountMap,
    outlineRootSections,
    targetLabel,
    faviconForUrl,
    openBookmark,
    toggleRoot,
    toggleFolderRow,
    expandAllFolders,
    collapseAllFolders,
    switchScope,
    folderItemCount,
    revealFolderFromSearch,
    closeMenus,
    toggleMoreMenu,
    toggleRowMenu,
    openCreateForm,
    openCreateFormAt,
    createFolder,
    createBookmark,
    startEdit,
    saveEdit,
    openInBackground,
    moveToOtherScope,
    remove,
    runImportHtml,
    runExportHtml,
    clearDropTarget,
    onDragEnd,
    onRowDragOver,
    onRowDrop,
    dropToRoot,
    onWorkspaceEscape,
  }
}
