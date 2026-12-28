/**
 * 书签管理器纯大纲模型与路径辅助函数（零 DOM / Electron 依赖）。
 */
import type { BookmarkNodeView, BookmarkScope } from '@ginko/desktop-contracts'

export type BookmarkRootKind = 'toolbar' | 'other'

export type CreateTarget = {
  scope: BookmarkScope
  root: BookmarkRootKind
  folderId: string
}

export type OutlineRow =
  | { kind: 'node'; key: string; node: BookmarkNodeView; depth: number; siblingIndex: number }
  | { kind: 'empty'; key: string; depth: number; folderId: string }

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

function addStringMasks(s: string, out: Int32Array): void {
  const len = s.length
  if (len === 0) return
  let cLo = out[0]!
  let cHi = out[1]!
  let b0 = out[2]!
  let b1 = out[3]!
  let b2 = out[4]!
  let b3 = out[5]!
  let prev = s.charCodeAt(0)
  const bit0 = ((prev * 2654435761) >>> 26) & 63
  if (bit0 < 32) cLo |= 1 << bit0
  else cHi |= 1 << (bit0 - 32)

  for (let i = 1; i < len; i += 1) {
    const cur = s.charCodeAt(i)
    const cBit = ((cur * 2654435761) >>> 26) & 63
    if (cBit < 32) cLo |= 1 << cBit
    else cHi |= 1 << (cBit - 32)

    const bgHash = (((prev * 131 + cur) * 2654435761) >>> 25) & 127
    if (bgHash < 64) {
      if (bgHash < 32) b0 |= 1 << bgHash
      else b1 |= 1 << (bgHash - 32)
    } else if (bgHash < 96) {
      b2 |= 1 << (bgHash - 64)
    } else {
      b3 |= 1 << (bgHash - 96)
    }
    prev = cur
  }
  out[0] = cLo
  out[1] = cHi
  out[2] = b0
  out[3] = b1
  out[4] = b2
  out[5] = b3
}

const scratchMasks = new Int32Array(6)

function compareBookmarkSearchOrder(left: BookmarkNodeView, right: BookmarkNodeView): number {
  if (left.scope !== right.scope) return left.scope === 'global' ? -1 : 1
  if (left.root !== right.root) return left.root < right.root ? -1 : 1
  if (left.kind !== right.kind) return left.kind === 'folder' ? -1 : 1
  return left.title < right.title ? -1 : left.title > right.title ? 1 : 0
}

type PreparedBookmarkTree = {
  length: number
  first: BookmarkNodeView | undefined
  last: BookmarkNodeView | undefined
  byId: Map<string, BookmarkNodeView>
  childCounts: Map<string, number>
  toolbarByParent: Map<string, BookmarkNodeView[]>
  otherByParent: Map<string, BookmarkNodeView[]>
  searchSorted: BookmarkNodeView[]
  searchLowerTitles: string[]
  searchLowerUrls: string[]
  searchCharLo: Int32Array
  searchCharHi: Int32Array
  searchBg0: Int32Array
  searchBg1: Int32Array
  searchBg2: Int32Array
  searchBg3: Int32Array
}

const preparedTreeCache = new WeakMap<readonly BookmarkNodeView[], PreparedBookmarkTree>()

function getPreparedTree(nodes: readonly BookmarkNodeView[]): PreparedBookmarkTree {
  const len = nodes.length
  const first = nodes[0]
  const last = len > 0 ? nodes[len - 1] : undefined
  const cached = preparedTreeCache.get(nodes)
  if (cached !== undefined && cached.length === len && cached.first === first && cached.last === last) {
    return cached
  }

  const byId = new Map<string, BookmarkNodeView>()
  const childCounts = new Map<string, number>()
  const toolbarByParent = new Map<string, BookmarkNodeView[]>()
  const otherByParent = new Map<string, BookmarkNodeView[]>()

  for (let i = 0; i < len; i += 1) {
    const node = nodes[i]!
    byId.set(node.bookmarkId, node)
    if (node.parentId !== '') {
      childCounts.set(node.parentId, (childCounts.get(node.parentId) ?? 0) + 1)
    }
    const targetMap = node.root === 'toolbar' ? toolbarByParent : otherByParent
    let siblings = targetMap.get(node.parentId)
    if (siblings === undefined) {
      siblings = []
      targetMap.set(node.parentId, siblings)
    }
    siblings.push(node)
  }

  for (const list of toolbarByParent.values()) {
    if (list.length > 1) list.sort((left, right) => left.position - right.position)
  }
  for (const list of otherByParent.values()) {
    if (list.length > 1) list.sort((left, right) => left.position - right.position)
  }

  const searchSorted = [...nodes].sort(compareBookmarkSearchOrder)
  const searchLowerTitles = new Array<string>(len)
  const searchLowerUrls = new Array<string>(len)
  const searchCharLo = new Int32Array(len)
  const searchCharHi = new Int32Array(len)
  const searchBg0 = new Int32Array(len)
  const searchBg1 = new Int32Array(len)
  const searchBg2 = new Int32Array(len)
  const searchBg3 = new Int32Array(len)

  for (let i = 0; i < len; i += 1) {
    const node = searchSorted[i]!
    const lt = node.title.toLowerCase()
    const lu = node.url !== null ? node.url.toLowerCase() : ''
    scratchMasks.fill(0)
    addStringMasks(lt, scratchMasks)
    addStringMasks(lu, scratchMasks)
    searchLowerTitles[i] = lt
    searchLowerUrls[i] = lu
    searchCharLo[i] = scratchMasks[0]!
    searchCharHi[i] = scratchMasks[1]!
    searchBg0[i] = scratchMasks[2]!
    searchBg1[i] = scratchMasks[3]!
    searchBg2[i] = scratchMasks[4]!
    searchBg3[i] = scratchMasks[5]!
  }

  const built: PreparedBookmarkTree = {
    length: len,
    first,
    last,
    byId,
    childCounts,
    toolbarByParent,
    otherByParent,
    searchSorted,
    searchLowerTitles,
    searchLowerUrls,
    searchCharLo,
    searchCharHi,
    searchBg0,
    searchBg1,
    searchBg2,
    searchBg3,
  }
  if (len >= 16) {
    preparedTreeCache.set(nodes, built)
  }
  return built
}

export function expandAncestorsInSet(
  current: ReadonlySet<string>,
  target: CreateTarget,
  scopeNodes: readonly BookmarkNodeView[],
): Set<string> {
  const next = new Set(current)
  next.add(rootKey(target.scope, target.root))
  if (target.folderId !== '') {
    const byId = getPreparedTree(scopeNodes).byId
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
  if (keyword === '' || nodes.length === 0) return []
  const prepared = getPreparedTree(nodes)
  scratchMasks.fill(0)
  addStringMasks(keyword, scratchMasks)
  const qLo = scratchMasks[0]!
  const qHi = scratchMasks[1]!
  const qb0 = scratchMasks[2]!
  const qb1 = scratchMasks[3]!
  const qb2 = scratchMasks[4]!
  const qb3 = scratchMasks[5]!
  const useBigram = keyword.length >= 2
  const out: BookmarkNodeView[] = []
  const sorted = prepared.searchSorted
  const charLo = prepared.searchCharLo
  const charHi = prepared.searchCharHi
  const bg0 = prepared.searchBg0
  const bg1 = prepared.searchBg1
  const bg2 = prepared.searchBg2
  const bg3 = prepared.searchBg3
  const lowerTitles = prepared.searchLowerTitles
  const lowerUrls = prepared.searchLowerUrls

  for (let i = 0; i < sorted.length; i += 1) {
    if (useBigram) {
      if ((bg0[i]! & qb0) !== qb0 || (bg1[i]! & qb1) !== qb1 || (bg2[i]! & qb2) !== qb2 || (bg3[i]! & qb3) !== qb3) {
        continue
      }
    } else if ((charLo[i]! & qLo) !== qLo || (charHi[i]! & qHi) !== qHi) {
      continue
    }
    if (lowerTitles[i]!.includes(keyword) || lowerUrls[i]!.includes(keyword)) {
      out.push(sorted[i]!)
      if (out.length >= 200) break
    }
  }
  return out
}

export function computeChildCountMap(nodes: readonly BookmarkNodeView[]): Map<string, number> {
  if (nodes.length === 0) return new Map()
  return getPreparedTree(nodes).childCounts
}

export function buildOutlineRows(
  source: readonly BookmarkNodeView[],
  root: BookmarkRootKind,
  expandedKeys: ReadonlySet<string>,
): OutlineRow[] {
  if (source.length === 0) return []
  const prepared = getPreparedTree(source)
  const byParent = root === 'toolbar' ? prepared.toolbarByParent : prepared.otherByParent

  const rows: OutlineRow[] = []
  const visited = new Set<string>()
  const walk = (parentId: string, depth: number): void => {
    if (depth >= MAX_OUTLINE_DEPTH) return
    const list = byParent.get(parentId)
    if (list === undefined) return
    for (let index = 0; index < list.length; index++) {
      const node = list[index]
      if (node === undefined) continue
      if (node.kind === 'folder' && visited.has(node.bookmarkId)) continue
      rows.push({ kind: 'node', key: node.bookmarkId, node, depth, siblingIndex: index })
      if (node.kind === 'folder' && expandedKeys.has(folderKey(node.bookmarkId))) {
        visited.add(node.bookmarkId)
        const subChildren = byParent.get(node.bookmarkId)
        if (subChildren === undefined || subChildren.length === 0) {
          rows.push({ kind: 'empty', key: `empty-${node.bookmarkId}`, depth: depth + 1, folderId: node.bookmarkId })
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
  const folder = getPreparedTree(source).byId.get(target.folderId)
  return folder === undefined ? `${scopeLabel} / ${rootLabel}` : `${scopeLabel} / ${rootLabel} / ${folder.title}`
}
