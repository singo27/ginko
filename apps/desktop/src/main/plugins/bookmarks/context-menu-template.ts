/**
 * 书签原生右键菜单纯模板构建器（零 Electron 运行时与窗口依赖，便于独立单测）。
 */
import type { MenuItemConstructorOptions } from 'electron'
import { BOOKMARK_MAX_NESTING, type BookmarkNode } from '@ginko/browser-core'
import type { BookmarkScope, CommandInput } from '@ginko/desktop-contracts'

export type BookmarkMenuCandidateSession = { id: string; name: string }

export type BookmarkContextMenuActions = {
  openCurrentTab: (url: string) => void
  openNewTab: (url: string, background: boolean) => void
  openManyNewTabs: (urls: readonly string[], background: boolean) => void
  openInOtherSession: (sessionId: string, urls: readonly string[]) => void
  copyUrl: (url: string, fromSessionId: string | null) => void
  editNode: (node: BookmarkNode) => void
  revealNode: (node: BookmarkNode) => void
  createAt: (kind: 'url' | 'folder', scope: BookmarkScope, root: 'toolbar' | 'other', parentId: string) => void
  bookmarkActiveTabAt: (scope: BookmarkScope, root: 'toolbar' | 'other', parentId: string) => void
  pasteUrlBookmarkAt: (url: string, scope: BookmarkScope, root: 'toolbar' | 'other', parentId: string) => void
  moveToFolder: (bookmarkId: string, root: 'toolbar' | 'other', parentId: string) => void
  moveToOtherScope: (node: BookmarkNode) => void
  deleteNode: (node: BookmarkNode, descendantCount: number) => void
  openBookmarksManager: () => void
  hideBookmarkBar: () => void
  managerTreeAction: (
    action: 'expand-all' | 'collapse-all' | 'import-html' | 'export-html',
    scope: BookmarkScope,
  ) => void
}

export function collectBookmarkDescendantIds(
  folderId: string,
  childrenOf: ReadonlyMap<string, readonly BookmarkNode[]>,
): Set<string> {
  const seen = new Set<string>([folderId])
  const queue = [folderId]
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const child of childrenOf.get(current) ?? []) {
      if (!seen.has(child.id)) {
        seen.add(child.id)
        if (child.kind === 'folder') queue.push(child.id)
      }
    }
  }
  return seen
}

export function buildMoveToFolderSubmenu(options: {
  node: BookmarkNode
  scopeNodes: readonly BookmarkNode[]
  onMove: (root: 'toolbar' | 'other', parentId: string) => void
}): MenuItemConstructorOptions[] {
  const { node, scopeNodes, onMove } = options
  const byRootAndParent = new Map<string, BookmarkNode[]>()
  const childrenByParent = new Map<string, BookmarkNode[]>()
  for (const item of scopeNodes) {
    const allKids = childrenByParent.get(item.parentId) ?? []
    allKids.push(item)
    childrenByParent.set(item.parentId, allKids)
    if (item.kind !== 'folder') continue
    const key = `${item.root}:${item.parentId}`
    const list = byRootAndParent.get(key) ?? []
    list.push(item)
    byRootAndParent.set(key, list)
  }
  for (const list of byRootAndParent.values()) list.sort((a, b) => a.position - b.position)
  const excluded = node.kind === 'folder' ? collectBookmarkDescendantIds(node.id, childrenByParent) : new Set<string>()

  const buildBranch = (root: 'toolbar' | 'other', parentId: string, depth: number): MenuItemConstructorOptions[] => {
    if (depth >= BOOKMARK_MAX_NESTING) return []
    const folders = (byRootAndParent.get(`${root}:${parentId}`) ?? []).filter((folder) => !excluded.has(folder.id))
    return folders.map((folder) => {
      const subItems = buildBranch(root, folder.id, depth + 1)
      const isCurrentParent = node.root === root && node.parentId === folder.id
      if (subItems.length === 0) {
        return {
          label: isCurrentParent ? `✓ ${folder.title}` : folder.title,
          enabled: !isCurrentParent,
          click: () => onMove(root, folder.id),
        }
      }
      return {
        label: folder.title,
        submenu: [
          {
            label: isCurrentParent ? `✓ 当前位于「${folder.title}」` : `移入「${folder.title}」`,
            enabled: !isCurrentParent,
            click: () => onMove(root, folder.id),
          },
          { type: 'separator' },
          ...subItems,
        ],
      }
    })
  }

  const roots: Array<{ root: 'toolbar' | 'other'; label: string }> = [
    { root: 'toolbar', label: '书签栏（根目录）' },
    { root: 'other', label: '其他书签（根目录）' },
  ]
  const items: MenuItemConstructorOptions[] = []
  roots.forEach(({ root, label }, idx) => {
    if (idx > 0) items.push({ type: 'separator' })
    const atRoot = node.root === root && node.parentId === ''
    items.push({
      label: atRoot ? `✓ ${label}` : label,
      enabled: !atRoot,
      click: () => onMove(root, ''),
    })
    items.push(...buildBranch(root, '', 0))
  })
  return items
}

export function buildBookmarkContextMenuTemplate(options: {
  input: CommandInput<'bookmark_showMenu'>
  node: BookmarkNode | null
  scopeNodes: readonly BookmarkNode[]
  activeSession: BookmarkMenuCandidateSession | null
  otherSessions: readonly BookmarkMenuCandidateSession[]
  canBookmarkActiveTab: boolean
  clipboardUrl: string | null
  actions: BookmarkContextMenuActions
}): MenuItemConstructorOptions[] {
  const { input, node, scopeNodes, activeSession, otherSessions, canBookmarkActiveTab, clipboardUrl, actions } = options

  if (input.target === 'root' || input.target === 'blank') {
    const scope: BookmarkScope = input.scope ?? (activeSession !== null ? 'session' : 'global')
    const root = input.root ?? 'toolbar'
    const rootLabel = root === 'toolbar' ? '书签栏' : '其他书签'
    const items: MenuItemConstructorOptions[] = []
    if (canBookmarkActiveTab) {
      items.push({
        label: `收藏当前页到${rootLabel}`,
        click: () => actions.bookmarkActiveTabAt(scope, root, ''),
      })
    }
    items.push(
      {
        label: input.surface === 'bar' ? '添加书签…' : '在此添加书签…',
        click: () => actions.createAt('url', scope, root, ''),
      },
      {
        label: input.surface === 'bar' ? '新建文件夹…' : '在此新建文件夹…',
        click: () => actions.createAt('folder', scope, root, ''),
      },
    )
    if (clipboardUrl !== null) {
      items.push({
        label: '粘贴网址为书签',
        click: () => actions.pasteUrlBookmarkAt(clipboardUrl, scope, root, ''),
      })
    }
    if (input.surface === 'bar') {
      items.push(
        { type: 'separator' },
        { label: '书签管理器…', click: () => actions.openBookmarksManager() },
        { label: '隐藏书签栏', accelerator: 'CmdOrCtrl+Shift+B', click: () => actions.hideBookmarkBar() },
      )
    } else if (input.surface === 'manager') {
      items.push(
        { type: 'separator' },
        { label: '展开全部文件夹', click: () => actions.managerTreeAction('expand-all', scope) },
        { label: '收起全部文件夹', click: () => actions.managerTreeAction('collapse-all', scope) },
        { type: 'separator' },
        { label: '导入书签 HTML…', click: () => actions.managerTreeAction('import-html', scope) },
        { label: '导出书签 HTML…', click: () => actions.managerTreeAction('export-html', scope) },
      )
    }
    return items
  }

  if (node === null) return []
  const moveSubmenu = buildMoveToFolderSubmenu({
    node,
    scopeNodes,
    onMove: (root, parentId) => actions.moveToFolder(node.id, root, parentId),
  })
  const scopeMoveLabel =
    activeSession !== null ? (node.scope === 'global' ? `移到身份「${activeSession.name}」` : '移到「全局书签」') : null

  if (node.kind === 'url') {
    const url = node.url ?? ''
    const fromSessionId = node.scope === 'session' ? node.sessionId : (activeSession?.id ?? null)
    const items: MenuItemConstructorOptions[] = [
      { label: '在当前标签打开', enabled: url !== '', click: () => actions.openCurrentTab(url) },
      { label: '在新标签页打开', enabled: url !== '', click: () => actions.openNewTab(url, false) },
      { label: '在后台新标签页打开', enabled: url !== '', click: () => actions.openNewTab(url, true) },
    ]
    if (otherSessions.length > 0 && url !== '') {
      items.push({
        label: '在其他身份中打开',
        submenu: otherSessions.map((s) => ({
          label: s.name,
          click: () => actions.openInOtherSession(s.id, [url]),
        })),
      })
    }
    items.push(
      { type: 'separator' },
      { label: '复制链接地址', enabled: url !== '', click: () => actions.copyUrl(url, fromSessionId) },
      { type: 'separator' },
      { label: '编辑书签…', click: () => actions.editNode(node) },
    )
    if (input.inSearch === true || input.surface === 'popover') {
      items.push({
        label: input.surface === 'popover' ? '在书签管理器中定位' : '在所在文件夹中显示',
        click: () => actions.revealNode(node),
      })
    }
    items.push({ label: '移到文件夹', submenu: moveSubmenu })
    if (scopeMoveLabel !== null) {
      items.push({ label: scopeMoveLabel, click: () => actions.moveToOtherScope(node) })
    }
    items.push({ type: 'separator' }, { label: '删除', click: () => actions.deleteNode(node, 0) })
    return items
  }

  const childrenByParent = new Map<string, BookmarkNode[]>()
  for (const item of scopeNodes) {
    const list = childrenByParent.get(item.parentId) ?? []
    list.push(item)
    childrenByParent.set(item.parentId, list)
  }
  const directUrls = (childrenByParent.get(node.id) ?? [])
    .sort((a, b) => a.position - b.position)
    .filter((child) => child.kind === 'url' && typeof child.url === 'string' && child.url !== '')
    .map((child) => child.url!)
  const descendantCount = collectBookmarkDescendantIds(node.id, childrenByParent).size - 1

  const items: MenuItemConstructorOptions[] = [
    {
      label: directUrls.length > 0 ? `全部在新标签页打开（${directUrls.length}）` : '全部在新标签页打开',
      enabled: directUrls.length > 0,
      click: () => actions.openManyNewTabs(directUrls, false),
    },
    {
      label: directUrls.length > 0 ? `在后台打开全部（${directUrls.length}）` : '在后台打开全部',
      enabled: directUrls.length > 0,
      click: () => actions.openManyNewTabs(directUrls, true),
    },
  ]
  if (otherSessions.length > 0 && directUrls.length > 0) {
    items.push({
      label: '在其他身份中全部打开',
      submenu: otherSessions.map((s) => ({
        label: s.name,
        click: () => actions.openInOtherSession(s.id, directUrls),
      })),
    })
  }
  items.push({ type: 'separator' })
  if (canBookmarkActiveTab) {
    items.push({
      label: '在此收藏当前页',
      click: () => actions.bookmarkActiveTabAt(node.scope, node.root, node.id),
    })
  }
  items.push(
    { label: '在此添加书签…', click: () => actions.createAt('url', node.scope, node.root, node.id) },
    { label: '在此新建子文件夹…', click: () => actions.createAt('folder', node.scope, node.root, node.id) },
  )
  if (clipboardUrl !== null) {
    items.push({
      label: '粘贴网址到此文件夹',
      click: () => actions.pasteUrlBookmarkAt(clipboardUrl, node.scope, node.root, node.id),
    })
  }
  items.push({ type: 'separator' }, { label: '重命名…', click: () => actions.editNode(node) })
  if (input.inSearch === true) {
    items.push({ label: '定位到此文件夹', click: () => actions.revealNode(node) })
  }
  items.push({ label: '移到文件夹', submenu: moveSubmenu })
  if (scopeMoveLabel !== null) {
    items.push({ label: scopeMoveLabel, click: () => actions.moveToOtherScope(node) })
  }
  items.push(
    { type: 'separator' },
    {
      label: descendantCount > 0 ? `删除文件夹（含 ${descendantCount} 项）…` : '删除文件夹',
      click: () => actions.deleteNode(node, descendantCount),
    },
  )
  return items
}
