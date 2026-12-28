/**
 * 书签管理器原生右键触发、定位高亮滚动与主进程 `UiCommand` 协同（从 `useBookmarksWorkspace` 拆出保持单文件 < 450 行）。
 */
import { nextTick, onBeforeUnmount, ref, watch, type ComputedRef, type Ref } from 'vue'
import type { BookmarkNodeView, BookmarkScope } from '@ginko/desktop-contracts'
import type { useShellStore } from '../../store'
import type { BookmarkRootKind, CreateTarget } from './bookmarks-outline'

export function useBookmarksContextActions(options: {
  store: ReturnType<typeof useShellStore>
  activeScope: Ref<BookmarkScope>
  userPickedScope: Ref<boolean>
  createTarget: Ref<CreateTarget>
  query: Ref<string>
  searching: ComputedRef<boolean>
  bookmarkNodes: ComputedRef<BookmarkNodeView[]>
  globalBookmarkNodes: Readonly<Ref<readonly BookmarkNodeView[]>>
  sessionBookmarkNodes: Readonly<Ref<readonly BookmarkNodeView[]>>
  closeMenus: () => void
  expandPathTo: (target: CreateTarget) => void
  expandAllFolders: (scope?: BookmarkScope) => void
  collapseAllFolders: (scope?: BookmarkScope) => void
  openCreateFormAt: (kind: 'folder' | 'url', target: CreateTarget, toggle?: boolean) => void
  startEdit: (node: BookmarkNodeView) => void
  openBookmark: (url: string, opts?: { background?: boolean }) => void
  loadBookmarkTree: () => Promise<void>
  busy: Ref<boolean>
  setMessage: (msg: string) => void
}) {
  const {
    store,
    activeScope,
    userPickedScope,
    createTarget,
    query,
    searching,
    bookmarkNodes,
    globalBookmarkNodes,
    sessionBookmarkNodes,
    closeMenus,
    expandPathTo,
    expandAllFolders,
    collapseAllFolders,
    openCreateFormAt,
    startEdit,
    openBookmark,
    loadBookmarkTree,
    busy,
    setMessage,
  } = options

  async function runImportHtml(scopeOverride?: BookmarkScope): Promise<void> {
    closeMenus()
    const targetScope = scopeOverride ?? activeScope.value
    busy.value = true
    try {
      const result = await store.invoke('migrate_chromeBookmarks', { mode: 'html', scope: targetScope })
      setMessage(
        result === null
          ? '导入失败（详见提示）'
          : `导入 ${result.imported} 条，重复 ${result.duplicates} 条，跳过 ${result.skipped} 条`,
      )
      await loadBookmarkTree()
    } finally {
      busy.value = false
    }
  }

  async function runExportHtml(scopeOverride?: BookmarkScope): Promise<void> {
    closeMenus()
    const targetScope = scopeOverride ?? activeScope.value
    busy.value = true
    try {
      const result = await store.invoke('bookmark_exportHtml', { scope: targetScope })
      setMessage(result === null ? '导出失败（详见提示）' : result.ok ? `已导出：${result.path ?? ''}` : '已取消导出')
    } finally {
      busy.value = false
    }
  }

  const highlightedId = ref<string | null>(null)
  let highlightTimer: ReturnType<typeof setTimeout> | null = null

  function flashAndScrollToNode(bookmarkId: string): void {
    highlightedId.value = bookmarkId
    if (highlightTimer !== null) clearTimeout(highlightTimer)
    highlightTimer = setTimeout(() => {
      highlightedId.value = null
      highlightTimer = null
    }, 2400)
    void nextTick(() => {
      if (typeof document === 'undefined') return
      document
        .querySelector<HTMLElement>(
          `[data-testid="bookmarks-workspace"] [data-bookmark-id="${CSS.escape(bookmarkId)}"]`,
        )
        ?.scrollIntoView({ block: 'nearest' })
    })
  }

  function revealNodeInOutline(node: BookmarkNodeView): void {
    closeMenus()
    query.value = ''
    userPickedScope.value = true
    activeScope.value = node.scope
    const folderId = node.kind === 'folder' ? node.bookmarkId : node.parentId
    const target: CreateTarget = { scope: node.scope, root: node.root, folderId }
    createTarget.value = target
    expandPathTo(target)
    flashAndScrollToNode(node.bookmarkId)
  }

  function openRowContextMenu(node: BookmarkNodeView, inSearch = false): void {
    closeMenus()
    void store.shellUi('bookmark_showMenu', {
      surface: 'manager',
      target: 'node',
      bookmarkId: node.bookmarkId,
      ...(inSearch ? { inSearch: true } : {}),
    })
  }

  function openRootContextMenu(root: BookmarkRootKind): void {
    closeMenus()
    void store.shellUi('bookmark_showMenu', {
      surface: 'manager',
      target: 'root',
      scope: activeScope.value,
      root,
    })
  }

  function openBlankContextMenu(): void {
    if (searching.value) return
    closeMenus()
    const root = createTarget.value.scope === activeScope.value ? createTarget.value.root : 'toolbar'
    void store.shellUi('bookmark_showMenu', {
      surface: 'manager',
      target: 'blank',
      scope: activeScope.value,
      root,
    })
  }

  function openFolderInBackground(folder: BookmarkNodeView): void {
    closeMenus()
    const source = folder.scope === 'global' ? globalBookmarkNodes.value : sessionBookmarkNodes.value
    const urls = source
      .filter((item) => item.parentId === folder.bookmarkId && item.kind === 'url' && Boolean(item.url))
      .sort((a, b) => a.position - b.position)
      .map((item) => item.url!)
    for (const url of urls) openBookmark(url, { background: true })
  }

  async function copyBookmarkUrl(node: BookmarkNodeView): Promise<void> {
    closeMenus()
    if (!node.url) return
    try {
      await navigator.clipboard.writeText(node.url)
      store.pushNotice('info', '已复制链接地址')
    } catch {
      setMessage('复制失败，请右键使用原生复制链接')
    }
  }

  function consumePendingUiCommand(): void {
    const pending = store.ui.pendingBookmarkManagerCommand
    if (pending === null) return
    const cmd = pending.command
    if (cmd.type === 'bookmarks-manager-action') {
      const node = bookmarkNodes.value.find((item) => item.bookmarkId === cmd.bookmarkId)
      if (node === undefined) return
      store.ui.pendingBookmarkManagerCommand = null
      if (cmd.action === 'reveal') {
        revealNodeInOutline(node)
      } else {
        if (!searching.value && node.scope !== activeScope.value) {
          userPickedScope.value = true
          activeScope.value = node.scope
        }
        if (!searching.value) {
          expandPathTo({ scope: node.scope, root: node.root, folderId: node.parentId })
        }
        startEdit(node)
      }
      return
    }
    store.ui.pendingBookmarkManagerCommand = null
    if (cmd.type === 'bookmarks-manager-create') {
      query.value = ''
      expandPathTo({ scope: cmd.scope, root: cmd.root, folderId: cmd.folderId })
      openCreateFormAt(cmd.kind, { scope: cmd.scope, root: cmd.root, folderId: cmd.folderId })
      return
    }
    if (cmd.type === 'bookmarks-manager-tree') {
      const scope = cmd.scope ?? activeScope.value
      if (cmd.action === 'expand-all') expandAllFolders(scope)
      else if (cmd.action === 'collapse-all') collapseAllFolders(scope)
      else if (cmd.action === 'import-html') void runImportHtml(scope)
      else if (cmd.action === 'export-html') void runExportHtml(scope)
    }
  }

  watch(
    () => [store.ui.pendingBookmarkManagerCommand?.seq ?? 0, bookmarkNodes.value.length] as const,
    () => {
      consumePendingUiCommand()
    },
  )

  onBeforeUnmount(() => {
    if (highlightTimer !== null) clearTimeout(highlightTimer)
  })

  return {
    highlightedId,
    revealNodeInOutline,
    openRowContextMenu,
    openRootContextMenu,
    openBlankContextMenu,
    openFolderInBackground,
    copyBookmarkUrl,
    runImportHtml: () => runImportHtml(),
    runExportHtml: () => runExportHtml(),
    consumePendingUiCommand,
  }
}
