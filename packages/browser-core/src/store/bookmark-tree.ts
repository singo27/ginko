/**
 * 书签树 → 兼容扁平行（`bookmark_list` 与既有壳层代码的过渡层）。
 *
 * `folder` 由树遍历回填，**不按 `/` 反拆**：文件夹名里的 `/` 原样保留。
 * `other` 根为兼容旧口径加「其他书签」前缀；`toolbar` 根直属为空串。
 */
import type { BookmarkNode, BookmarkRecord, BookmarkTarget } from './types'

function buildFolderString(
  parentId: string,
  root: BookmarkNode['root'],
  lookupNode: (id: string) => BookmarkNode | undefined,
): string {
  if (parentId === '') {
    return root === 'other' ? '其他书签' : ''
  }
  const parts: string[] = []
  let current = lookupNode(parentId)
  let steps = 0
  let seen: Set<string> | null = null
  while (current !== undefined) {
    if (steps >= 8) {
      if (seen === null) seen = new Set<string>()
      if (seen.has(current.id)) break
      seen.add(current.id)
    }
    steps += 1
    if (current.kind === 'folder') {
      const raw = current.title
      const trimmed =
        raw.length > 0 && (raw.charCodeAt(0) <= 32 || raw.charCodeAt(raw.length - 1) <= 32) ? raw.trim() : raw
      if (trimmed !== '') parts.push(trimmed)
    }
    current = current.parentId === '' ? undefined : lookupNode(current.parentId)
  }
  if (parts.length === 0) {
    return root === 'other' ? '其他书签' : ''
  }
  if (parts.length === 1) {
    return root === 'other' ? `其他书签/${parts[0]!}` : parts[0]!
  }
  parts.reverse()
  const joined = parts.join('/')
  return root === 'other' ? `其他书签/${joined}` : joined
}

type ParentFolderSlot = {
  folder: string
  bucket: BookmarkRecord[]
}

function compareWithinFolder(left: BookmarkRecord, right: BookmarkRecord): number {
  if (left.position !== right.position) return left.position - right.position
  if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

/** 把树节点转换为按 folder → position 排序的扁平行（只保留 url 节点）。 */
export function flattenBookmarkNodes(
  nodes: readonly BookmarkNode[],
  target?: string | BookmarkTarget,
): BookmarkRecord[] {
  const len = nodes.length
  if (len === 0) return []

  let byId: Map<string, BookmarkNode> | null = null
  let fullByIdBuilt = false
  const lookupNode = (id: string): BookmarkNode | undefined => {
    if (byId === null) {
      byId = new Map<string, BookmarkNode>()
      for (let i = 0; i < len; i += 1) {
        const n = nodes[i]!
        if (n.kind === 'folder') byId.set(n.id, n)
      }
    }
    const hit = byId.get(id)
    if (hit !== undefined || fullByIdBuilt) return hit
    fullByIdBuilt = true
    for (let i = 0; i < len; i += 1) {
      const n = nodes[i]!
      if (!byId.has(n.id)) byId.set(n.id, n)
    }
    return byId.get(id)
  }

  const resolvedTarget: BookmarkTarget | undefined =
    target === undefined ? undefined : typeof target === 'string' ? { scope: 'session', sessionId: target } : target
  const wantGlobal = resolvedTarget?.scope === 'global'
  const wantSessionId = resolvedTarget?.scope === 'session' ? resolvedTarget.sessionId : null

  const toolbarSlots = new Map<string, ParentFolderSlot>()
  const otherSlots = new Map<string, ParentFolderSlot>()
  const bucketsByFolder = new Map<string, BookmarkRecord[]>()
  let lastParentId: string | null = null
  let lastRoot: BookmarkNode['root'] | null = null
  let lastSlot: ParentFolderSlot | null = null
  let totalRecords = 0

  for (let i = 0; i < len; i += 1) {
    const node = nodes[i]!
    if (node.kind !== 'url' || node.url === null) continue
    if (resolvedTarget !== undefined) {
      if (wantGlobal) {
        if (node.scope !== 'global') continue
      } else if (node.scope !== 'session' || node.sessionId !== wantSessionId) {
        continue
      }
    }

    let slot: ParentFolderSlot | undefined
    if (node.parentId === lastParentId && node.root === lastRoot && lastSlot !== null) {
      slot = lastSlot
    } else {
      const slotMap = node.root === 'other' ? otherSlots : toolbarSlots
      slot = slotMap.get(node.parentId)
      if (slot === undefined) {
        const folder = buildFolderString(node.parentId, node.root, lookupNode)
        let bucket = bucketsByFolder.get(folder)
        if (bucket === undefined) {
          bucket = []
          bucketsByFolder.set(folder, bucket)
        }
        slot = { folder, bucket }
        slotMap.set(node.parentId, slot)
      }
      lastParentId = node.parentId
      lastRoot = node.root
      lastSlot = slot
    }

    slot.bucket.push({
      id: node.id,
      scope: node.scope,
      sessionId: node.sessionId,
      folder: slot.folder,
      title: node.title,
      url: node.url,
      position: node.position,
      createdAt: node.createdAt,
    })
    totalRecords += 1
  }

  if (totalRecords === 0) return []

  const folderKeys = [...bucketsByFolder.keys()]
  if (folderKeys.length > 1) {
    folderKeys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  }

  const out = new Array<BookmarkRecord>(totalRecords)
  let offset = 0
  for (let f = 0; f < folderKeys.length; f += 1) {
    const bucket = bucketsByFolder.get(folderKeys[f]!)!
    const bLen = bucket.length
    if (bLen > 1) {
      let alreadySorted = true
      let prev = bucket[0]!
      for (let k = 1; k < bLen; k += 1) {
        const cur = bucket[k]!
        if (compareWithinFolder(prev, cur) > 0) {
          alreadySorted = false
          break
        }
        prev = cur
      }
      if (!alreadySorted) {
        bucket.sort(compareWithinFolder)
      }
    }
    for (let k = 0; k < bLen; k += 1) {
      out[offset] = bucket[k]!
      offset += 1
    }
  }
  return out
}

/**
 * 同父兄弟的下一个可用 position：取 `MAX(position)+1`，不能用 `siblings.length`。
 *
 * 删过中间 / 首条兄弟后 position 会留下空洞（0,2，count=2），`length` 会撞上仍存在的 2，
 * 触发 `(session_id, root, parent_id, position)` 唯一索引 —— 表现为该父级之后永远收藏失败。
 */
export function nextSiblingPosition(siblings: readonly { position: number }[]): number {
  let max = -1
  for (const sibling of siblings) {
    if (Number.isFinite(sibling.position) && sibling.position > max) max = sibling.position
  }
  return max + 1
}
