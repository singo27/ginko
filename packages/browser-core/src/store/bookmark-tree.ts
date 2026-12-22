/**
 * 书签树 → 兼容扁平行（`bookmark_list` 与既有壳层代码的过渡层）。
 *
 * `folder` 由树遍历回填，**不按 `/` 反拆**：文件夹名里的 `/` 原样保留。
 * `other` 根为兼容旧口径加「其他书签」前缀；`toolbar` 根直属为空串。
 */
import type { BookmarkNode, BookmarkRecord, BookmarkTarget } from './types'

function pathOf(node: BookmarkNode, byId: ReadonlyMap<string, BookmarkNode>): string[] {
  const parts: string[] = []
  let current: BookmarkNode | undefined = node
  const seen = new Set<string>()
  while (current !== undefined && !seen.has(current.id)) {
    seen.add(current.id)
    if (current.kind === 'folder') parts.unshift(current.title)
    current = current.parentId === '' ? undefined : byId.get(current.parentId)
  }
  if (node.root === 'other') parts.unshift('其他书签')
  return parts
}

/** 把树节点转换为按 folder → position 排序的扁平行（只保留 url 节点）。 */
export function flattenBookmarkNodes(
  nodes: readonly BookmarkNode[],
  target?: string | BookmarkTarget,
): BookmarkRecord[] {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const resolvedTarget: BookmarkTarget | undefined =
    target === undefined ? undefined : typeof target === 'string' ? { scope: 'session', sessionId: target } : target
  const records: BookmarkRecord[] = []
  for (const node of nodes) {
    if (node.kind !== 'url' || node.url === null) continue
    if (resolvedTarget !== undefined) {
      if (resolvedTarget.scope === 'global') {
        if (node.scope !== 'global') continue
      } else if (node.scope !== 'session' || node.sessionId !== resolvedTarget.sessionId) {
        continue
      }
    }
    const folder = pathOf(node, byId)
      .map((part) => part.trim())
      .filter((part) => part !== '')
      .join('/')
    records.push({
      id: node.id,
      scope: node.scope,
      sessionId: node.sessionId,
      folder,
      title: node.title,
      url: node.url,
      position: node.position,
      createdAt: node.createdAt,
    })
  }
  records.sort((left, right) => {
    if (left.folder !== right.folder) return left.folder < right.folder ? -1 : 1
    if (left.position !== right.position) return left.position - right.position
    if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
  })
  return records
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
