/**
 * 书签管理器纯大纲模型与路径辅助函数（零 DOM / Electron 依赖）。
 */
import type { BookmarkNodeView, BookmarkScope } from '@ginko/contracts'

export type BookmarkRootKind = 'toolbar' | 'other'

export type CreateTarget = {
  scope: BookmarkScope
  root: BookmarkRootKind
  folderId: string
}

export type OutlineRow =
  | { kind: 'node'; key: string; node: BookmarkNodeView; depth: number; siblingIndex: number }
  | { kind: 'empty'; key: string; depth: number }

export type OutlineSection = {
  root: BookmarkRootKind
  label: string
  directCount: number
  rows: OutlineRow[]
}

export const BOOKMARK_ROOTS: ReadonlyArray<{ value: BookmarkRootKind; label: string }> = [
  { value: 'toolbar', label: '书签栏' },
  { value: 'other', label: '其他书签' },
]

const MAX_OUTLINE_DEPTH = 64
const OUTLINE_INDENT_CLASSES = ['pl-3', 'pl-8', 'pl-13', 'pl-18', 'pl-23', 'pl-28'] as const

export function rootKey(scope: BookmarkScope, root: BookmarkRootKind): string {
  return `root:${scope}:${root}`
}

export function folderKey(bookmarkId: string): string {
  return `folder:${bookmarkId}`
}

export function outlineIndentClass(depth: number): string {
  return OUTLINE_INDENT_CLASSES[Math.min(Math.max(0, depth), OUTLINE_INDENT_CLASSES.length - 1)] ?? 'pl-28'
}

export function expandAncestorsInSet(
  current: ReadonlySet<string>,
  target: CreateTarget,
  scopeNodes: readonly BookmarkNodeView[],
): Set<string> {
  const next = new Set(current)
  next.add(rootKey(target.scope, target.root))
  if (target.folderId !== '') {
    const byId = new Map(scopeNodes.map((node) => [node.bookmarkId, node]))
    let cursor = target.folderId
    const seen = new Set<string>()
    while (cursor !== '' && !seen.has(cursor)) {
      seen.add(cursor)
      next.add(folderKey(cursor))
      const node = byId.get(cursor)
      if (node === undefined) break
      cursor = node.parentId
    }
  }
  return next
}

export function filterBookmarkSearchResults(nodes: readonly BookmarkNodeView[], rawQuery: string): BookmarkNodeView[] {
  const keyword = rawQuery.trim().toLowerCase()
  if (keyword === '') return []
  return [...nodes]
    .filter((node) => node.title.toLowerCase().includes(keyword) || (node.url ?? '').toLowerCase().includes(keyword))
    .sort((left, right) => {
      if (left.scope !== right.scope) return left.scope === 'global' ? -1 : 1
      if (left.root !== right.root) return left.root < right.root ? -1 : 1
      if (left.kind !== right.kind) return left.kind === 'folder' ? -1 : 1
      return left.title < right.title ? -1 : left.title > right.title ? 1 : 0
    })
    .slice(0, 200)
}

export function computeChildCountMap(nodes: readonly BookmarkNodeView[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const node of nodes) {
    if (node.parentId !== '') {
      counts.set(node.parentId, (counts.get(node.parentId) ?? 0) + 1)
    }
  }
  return counts
}

export function buildOutlineRows(
  source: readonly BookmarkNodeView[],
  root: BookmarkRootKind,
  expandedKeys: ReadonlySet<string>,
): OutlineRow[] {
  const byParent = new Map<string, BookmarkNodeView[]>()
  for (const node of source) {
    if (node.root !== root) continue
    const list = byParent.get(node.parentId) ?? []
    list.push(node)
    byParent.set(node.parentId, list)
  }
  for (const list of byParent.values()) {
    list.sort((left, right) => left.position - right.position)
  }

  const rows: OutlineRow[] = []
  const visited = new Set<string>()
  const walk = (parentId: string, depth: number): void => {
    if (depth >= MAX_OUTLINE_DEPTH) return
    const list = byParent.get(parentId) ?? []
    for (let index = 0; index < list.length; index++) {
      const node = list[index]
      if (node === undefined) continue
      if (node.kind === 'folder' && visited.has(node.bookmarkId)) continue
      rows.push({ kind: 'node', key: node.bookmarkId, node, depth, siblingIndex: index })
      if (node.kind === 'folder' && expandedKeys.has(folderKey(node.bookmarkId))) {
        visited.add(node.bookmarkId)
        const subChildren = byParent.get(node.bookmarkId) ?? []
        if (subChildren.length === 0) {
          rows.push({ kind: 'empty', key: `empty-${node.bookmarkId}`, depth: depth + 1 })
        } else {
          walk(node.bookmarkId, depth + 1)
        }
        visited.delete(node.bookmarkId)
      }
    }
  }
  walk('', 0)
  return rows
}

export function formatCreateTargetLabel(
  target: CreateTarget,
  activeSessionName: string | null,
  globalNodes: readonly BookmarkNodeView[],
  sessionNodes: readonly BookmarkNodeView[],
): string {
  const scopeLabel = target.scope === 'global' ? '全局书签' : (activeSessionName ?? '当前身份')
  const rootLabel = target.root === 'toolbar' ? '书签栏' : '其他书签'
  if (target.folderId === '') return `${scopeLabel} / ${rootLabel}`
  const source = target.scope === 'global' ? globalNodes : sessionNodes
  const folder = source.find((node) => node.bookmarkId === target.folderId)
  return folder === undefined ? `${scopeLabel} / ${rootLabel}` : `${scopeLabel} / ${rootLabel} / ${folder.title}`
}
