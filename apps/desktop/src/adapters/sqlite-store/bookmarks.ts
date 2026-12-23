/**
 * 书签（旧扁平 `bookmarks` + schema v7 双作用域 `bookmark_nodes` 树）与站点图标（`site_favicons`）域模块。
 */
import {
  BOOKMARK_MAX_NESTING,
  FAVICON_MAX_ORIGINS_PER_SESSION,
  GinkoError,
  MAX_BOOKMARK_TITLE_CHARS,
  flattenBookmarkNodes,
  newId,
} from '@ginko/browser-core'
import type {
  BookmarkMoveTarget,
  BookmarkNode,
  BookmarkRecord,
  BookmarkRoot,
  BookmarkScope,
  BookmarkTarget,
  NewBookmarkNode,
  SiteFaviconRecord,
} from '@ginko/browser-core'
import type { SqliteStoreCore } from './core'
import { readColumn, readNumber, readString, storageUnavailable, type SqlRow } from './row-readers'

const SQL_SESSION_EXISTS = 'SELECT 1 AS found FROM sessions WHERE id = ?'

const BOOKMARK_COLUMNS = 'id, session_id, folder, title, url, position, created_at'
const SQL_INSERT_BOOKMARK = `INSERT INTO bookmarks (${BOOKMARK_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)`
const SQL_SELECT_BOOKMARK = `SELECT ${BOOKMARK_COLUMNS} FROM bookmarks WHERE id = ?`
const SQL_DELETE_BOOKMARK = 'DELETE FROM bookmarks WHERE id = ?'
const SQL_SELECT_BOOKMARKS = `SELECT ${BOOKMARK_COLUMNS} FROM bookmarks WHERE session_id = ? ORDER BY folder ASC, position ASC, created_at ASC, id ASC`
const SQL_IS_URL_BOOKMARKED = `SELECT 1 AS found FROM bookmarks WHERE session_id = ? AND url = ? UNION ALL SELECT 1 AS found FROM bookmark_nodes WHERE ((scope = 'session' AND session_id = ?) OR scope = 'global') AND kind = 'url' AND url = ? LIMIT 1`
const SQL_SELECT_BOOKMARK_URLS =
  'SELECT url FROM bookmarks WHERE session_id = ? ORDER BY folder ASC, position ASC, created_at ASC, id ASC'
const SQL_CLEAR_BOOKMARKS = 'DELETE FROM bookmarks WHERE session_id = ?'

const BOOKMARK_NODE_COLUMNS =
  'id, scope, session_id, parent_id, root, kind, title, url, position, created_at, updated_at'
const SQL_INSERT_BOOKMARK_NODE = `INSERT INTO bookmark_nodes (${BOOKMARK_NODE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
const SQL_SELECT_BOOKMARK_NODE = `SELECT ${BOOKMARK_NODE_COLUMNS} FROM bookmark_nodes WHERE id = ?`
const SQL_SELECT_BOOKMARK_NODES_SESSION = `SELECT ${BOOKMARK_NODE_COLUMNS} FROM bookmark_nodes WHERE scope = 'session' AND session_id = ? ORDER BY root ASC, parent_id ASC, position ASC, created_at ASC, id ASC`
const SQL_SELECT_BOOKMARK_NODES_GLOBAL = `SELECT ${BOOKMARK_NODE_COLUMNS} FROM bookmark_nodes WHERE scope = 'global' ORDER BY root ASC, parent_id ASC, position ASC, created_at ASC, id ASC`
const SQL_SELECT_BOOKMARK_SIBLINGS_SESSION = `SELECT ${BOOKMARK_NODE_COLUMNS} FROM bookmark_nodes WHERE scope = 'session' AND session_id = ? AND root = ? AND parent_id = ? ORDER BY position ASC, created_at ASC, id ASC`
const SQL_SELECT_BOOKMARK_SIBLINGS_GLOBAL = `SELECT ${BOOKMARK_NODE_COLUMNS} FROM bookmark_nodes WHERE scope = 'global' AND root = ? AND parent_id = ? ORDER BY position ASC, created_at ASC, id ASC`
const SQL_SELECT_BOOKMARK_CHILDREN = `SELECT ${BOOKMARK_NODE_COLUMNS} FROM bookmark_nodes WHERE parent_id = ?`
const SQL_MAX_BOOKMARK_POSITION_SESSION = `SELECT COALESCE(MAX(position), -1) AS max_position FROM bookmark_nodes WHERE scope = 'session' AND session_id = ? AND root = ? AND parent_id = ?`
const SQL_MAX_BOOKMARK_POSITION_GLOBAL = `SELECT COALESCE(MAX(position), -1) AS max_position FROM bookmark_nodes WHERE scope = 'global' AND root = ? AND parent_id = ?`
const SQL_UPDATE_BOOKMARK_NODE = 'UPDATE bookmark_nodes SET title = ?, url = ?, updated_at = ? WHERE id = ?'
const SQL_UPDATE_BOOKMARK_NODE_MOVE =
  'UPDATE bookmark_nodes SET scope = ?, session_id = ?, parent_id = ?, root = ?, position = ?, updated_at = ? WHERE id = ?'
const SQL_UPDATE_BOOKMARK_NODE_POSITION = 'UPDATE bookmark_nodes SET position = ? WHERE id = ?'
const SQL_UPDATE_BOOKMARK_SUBTREE_SCOPE = `
WITH RECURSIVE subtree(id) AS (
  SELECT id FROM bookmark_nodes WHERE parent_id = ?
  UNION ALL
  SELECT child.id FROM bookmark_nodes child JOIN subtree ON child.parent_id = subtree.id
)
UPDATE bookmark_nodes SET scope = ?, session_id = ?, root = ?, updated_at = ? WHERE id IN (SELECT id FROM subtree)`
const SQL_DELETE_BOOKMARK_NODE = 'DELETE FROM bookmark_nodes WHERE id = ?'
const SQL_DELETE_BOOKMARK_NODES_BY_SESSION = "DELETE FROM bookmark_nodes WHERE scope = 'session' AND session_id = ?"
const SQL_DELETE_BOOKMARK_NODES_GLOBAL = "DELETE FROM bookmark_nodes WHERE scope = 'global'"
const SQL_SHIFT_BOOKMARK_POSITIONS_SESSION =
  "UPDATE bookmark_nodes SET position = position + 1000000 WHERE scope = 'session' AND session_id = ? AND root = ? AND parent_id = ?"
const SQL_SHIFT_BOOKMARK_POSITIONS_GLOBAL =
  "UPDATE bookmark_nodes SET position = position + 1000000 WHERE scope = 'global' AND root = ? AND parent_id = ?"

const SITE_FAVICON_COLUMNS = 'session_id, origin, data_url, updated_at'
const SQL_SELECT_SITE_FAVICON = `SELECT ${SITE_FAVICON_COLUMNS} FROM site_favicons WHERE session_id = ? AND origin = ?`
const SQL_SELECT_SITE_FAVICONS_BY_SESSION = `SELECT ${SITE_FAVICON_COLUMNS} FROM site_favicons WHERE session_id = ?`
const SQL_UPSERT_SITE_FAVICON = `INSERT INTO site_favicons (${SITE_FAVICON_COLUMNS}) VALUES (?, ?, ?, ?) ON CONFLICT(session_id, origin) DO UPDATE SET data_url = excluded.data_url, updated_at = excluded.updated_at`
const SQL_COUNT_SITE_FAVICONS = 'SELECT COUNT(*) AS n FROM site_favicons WHERE session_id = ?'
const SQL_EVICT_SITE_FAVICONS =
  'DELETE FROM site_favicons WHERE session_id = ? AND origin IN (SELECT origin FROM site_favicons WHERE session_id = ? ORDER BY updated_at ASC, origin ASC LIMIT ?)'

function requireBookmarkTitle(title: string): string {
  const trimmed = title.trim()
  if (trimmed === '') throw new GinkoError('INVALID_INPUT', '书签标题不能为空')
  if (trimmed.length > MAX_BOOKMARK_TITLE_CHARS) {
    throw new GinkoError('INVALID_INPUT', `书签标题不能超过 ${MAX_BOOKMARK_TITLE_CHARS} 字符`)
  }
  return trimmed
}

function bookmarkFromRow(row: SqlRow): BookmarkRecord {
  return {
    id: readString(row, 'id'),
    sessionId: readString(row, 'session_id'),
    folder: readString(row, 'folder'),
    title: readString(row, 'title'),
    url: readString(row, 'url'),
    position: readNumber(row, 'position'),
    createdAt: readNumber(row, 'created_at'),
  }
}

function normalizeBookmarkTarget(target: string | BookmarkTarget): BookmarkTarget {
  return typeof target === 'string' ? { scope: 'session', sessionId: target } : target
}

function resolveBookmarkScopeAndSession(
  scope: BookmarkScope | undefined,
  sessionId: string | null,
): { scope: BookmarkScope; sessionId: string | null } {
  const resolvedScope: BookmarkScope = scope ?? (sessionId === null ? 'global' : 'session')
  if (resolvedScope === 'global') {
    if (sessionId !== null) throw new GinkoError('INVALID_INPUT', '全局书签不能指定 sessionId')
    return { scope: 'global', sessionId: null }
  }
  if (sessionId === null || sessionId.trim() === '') {
    throw new GinkoError('INVALID_INPUT', '身份书签必须指定 sessionId')
  }
  return { scope: 'session', sessionId }
}

function assertSessionExistsIfNeeded(core: SqliteStoreCore, sessionId: string | null): void {
  if (sessionId !== null && core.getRow(SQL_SESSION_EXISTS, [sessionId]) === undefined) {
    throw new GinkoError('NOT_FOUND', `会话不存在：${sessionId}`)
  }
}

function bookmarkNodeFromRow(row: SqlRow): BookmarkNode {
  const rawUrl = readColumn(row, 'url')
  const rawSessionId = readColumn(row, 'session_id')
  return {
    id: readString(row, 'id'),
    scope: readString(row, 'scope') === 'global' ? 'global' : 'session',
    sessionId: rawSessionId === null || rawSessionId === undefined ? null : String(rawSessionId),
    parentId: readString(row, 'parent_id'),
    root: readString(row, 'root') === 'other' ? 'other' : 'toolbar',
    kind: readString(row, 'kind') === 'folder' ? 'folder' : 'url',
    title: readString(row, 'title'),
    url: rawUrl === null || rawUrl === undefined ? null : String(rawUrl),
    position: readNumber(row, 'position'),
    createdAt: readNumber(row, 'created_at'),
    updatedAt: readNumber(row, 'updated_at'),
  }
}

function siteFaviconFromRow(row: SqlRow): SiteFaviconRecord {
  return {
    sessionId: readString(row, 'session_id'),
    origin: readString(row, 'origin'),
    dataUrl: readString(row, 'data_url'),
    updatedAt: readNumber(row, 'updated_at'),
  }
}

export function insertBookmark(core: SqliteStoreCore, bookmark: BookmarkRecord): void {
  core.write(
    SQL_INSERT_BOOKMARK,
    [
      bookmark.id,
      bookmark.sessionId,
      bookmark.folder,
      bookmark.title,
      bookmark.url,
      bookmark.position,
      bookmark.createdAt,
    ],
    `插入书签失败（id=${bookmark.id}）`,
  )
  core.bumpDomain('bookmarks')
}

export function getBookmark(core: SqliteStoreCore, bookmarkId: string): BookmarkRecord | null {
  const row = core.getRow(SQL_SELECT_BOOKMARK, [bookmarkId])
  return row === undefined ? null : bookmarkFromRow(row)
}

export function deleteBookmark(core: SqliteStoreCore, bookmarkId: string): boolean {
  const deleted = core.writeChanges(SQL_DELETE_BOOKMARK, [bookmarkId], `删除书签失败（id=${bookmarkId}）`) > 0
  if (deleted) core.bumpDomain('bookmarks')
  return deleted
}

export function listBookmarks(core: SqliteStoreCore, target: string | BookmarkTarget): BookmarkRecord[] {
  const resolved = normalizeBookmarkTarget(target)
  const tree = flattenBookmarkNodes(listBookmarkTree(core, resolved), resolved)
  if (tree.length > 0 || resolved.scope === 'global') return tree
  return core.allRows(SQL_SELECT_BOOKMARKS, [resolved.sessionId]).map(bookmarkFromRow)
}

export function listBookmarkUrls(core: SqliteStoreCore, target: string | BookmarkTarget): string[] {
  const resolved = normalizeBookmarkTarget(target)
  const urls =
    resolved.scope === 'session'
      ? core.allRows(SQL_SELECT_BOOKMARK_URLS, [resolved.sessionId]).map((row) => readString(row, 'url'))
      : []
  for (const node of listBookmarkTree(core, resolved)) {
    if (node.kind === 'url' && node.url !== null) urls.push(node.url)
  }
  return urls
}

export function isUrlBookmarked(core: SqliteStoreCore, sessionId: string, url: string): boolean {
  return core.getRow(SQL_IS_URL_BOOKMARKED, [sessionId, url, sessionId, url]) !== undefined
}

export function clearBookmarks(core: SqliteStoreCore, target: string | BookmarkTarget): number {
  const resolved = normalizeBookmarkTarget(target)
  return core.transaction(() => {
    if (resolved.scope === 'global') {
      const deleted = core.writeChanges(SQL_DELETE_BOOKMARK_NODES_GLOBAL, [], '清空全局书签树失败')
      core.bumpDomain('bookmarks')
      return deleted
    }
    const deletedLegacy = core.writeChanges(
      SQL_CLEAR_BOOKMARKS,
      [resolved.sessionId],
      `清空旧书签失败（sessionId=${resolved.sessionId}）`,
    )
    const deletedNodes = core.writeChanges(
      SQL_DELETE_BOOKMARK_NODES_BY_SESSION,
      [resolved.sessionId],
      `清空书签树失败（sessionId=${resolved.sessionId}）`,
    )
    core.bumpDomain('bookmarks')
    return deletedLegacy + deletedNodes
  })
}

export function listBookmarkTree(
  core: SqliteStoreCore,
  target: string | BookmarkTarget,
  root?: BookmarkRoot,
): BookmarkNode[] {
  const resolved = normalizeBookmarkTarget(target)
  const rows =
    resolved.scope === 'global'
      ? core.allRows(SQL_SELECT_BOOKMARK_NODES_GLOBAL, [])
      : core.allRows(SQL_SELECT_BOOKMARK_NODES_SESSION, [resolved.sessionId])
  return rows.map(bookmarkNodeFromRow).filter((node) => root === undefined || node.root === root)
}

export function getBookmarkNode(core: SqliteStoreCore, nodeId: string): BookmarkNode | null {
  const row = core.getRow(SQL_SELECT_BOOKMARK_NODE, [nodeId])
  return row === undefined ? null : bookmarkNodeFromRow(row)
}

export function createBookmarkFolder(core: SqliteStoreCore, input: NewBookmarkNode & { kind: 'folder' }): BookmarkNode {
  const now = input.createdAt ?? core.now
  const id = input.id ?? newId('bm', now)
  const { scope, sessionId } = resolveBookmarkScopeAndSession(input.scope, input.sessionId)
  return core.transaction(() => {
    assertSessionExistsIfNeeded(core, sessionId)
    requireBookmarkParent(core, scope, sessionId, input.root, input.parentId)
    const depth = bookmarkAncestorDepth(core, input.parentId)
    if (depth > BOOKMARK_MAX_NESTING) {
      throw new GinkoError('INVALID_INPUT', `书签文件夹嵌套不能超过 ${BOOKMARK_MAX_NESTING} 层`)
    }
    const position = nextBookmarkPosition(core, scope, sessionId, input.root, input.parentId)
    core.write(
      SQL_INSERT_BOOKMARK_NODE,
      [
        id,
        scope,
        sessionId,
        input.parentId,
        input.root,
        'folder',
        requireBookmarkTitle(input.title),
        null,
        position,
        now,
        input.updatedAt ?? now,
      ],
      `创建书签文件夹失败（id=${id}）`,
    )
    const created = getBookmarkNode(core, id)
    if (created === null) throw storageUnavailable(`创建书签文件夹后读回失败（id=${id}）`)
    core.bumpDomain('bookmarks')
    return created
  })
}

export function updateBookmarkNode(
  core: SqliteStoreCore,
  nodeId: string,
  patch: { title?: string; url?: string },
  now: number,
): BookmarkNode {
  return core.transaction(() => {
    const node = getBookmarkNode(core, nodeId)
    if (node === null) throw new GinkoError('NOT_FOUND', `书签节点不存在：${nodeId}`)
    const title = patch.title === undefined ? node.title : requireBookmarkTitle(patch.title)
    const url = patch.url === undefined ? node.url : patch.url.trim()
    if (node.kind === 'url' && (url === null || url === '')) {
      throw new GinkoError('INVALID_INPUT', '书签 URL 不能为空')
    }
    if (node.kind === 'folder' && patch.url !== undefined) {
      throw new GinkoError('INVALID_INPUT', '文件夹不能修改 URL')
    }
    core.write(
      SQL_UPDATE_BOOKMARK_NODE,
      [title, node.kind === 'folder' ? null : url, now, nodeId],
      `更新书签失败（id=${nodeId}）`,
    )
    const updated = getBookmarkNode(core, nodeId)
    if (updated === null) throw storageUnavailable(`更新书签后读回失败（id=${nodeId}）`)
    core.bumpDomain('bookmarks')
    return updated
  })
}

export function moveBookmarkNode(
  core: SqliteStoreCore,
  nodeId: string,
  target: BookmarkMoveTarget,
  now: number,
): BookmarkNode {
  return core.transaction(() => {
    const node = getBookmarkNode(core, nodeId)
    if (node === null) throw new GinkoError('NOT_FOUND', `书签节点不存在：${nodeId}`)
    if (target.parentId === nodeId) throw new GinkoError('INVALID_INPUT', '不能把节点移动到自身之下')
    const requestedScope = target.scope ?? node.scope
    const requestedSessionId =
      requestedScope === 'global'
        ? (target.sessionId ?? null)
        : target.sessionId !== undefined
          ? target.sessionId
          : node.sessionId
    const { scope: targetScope, sessionId: targetSessionId } = resolveBookmarkScopeAndSession(
      requestedScope,
      requestedSessionId,
    )
    assertSessionExistsIfNeeded(core, targetSessionId)
    requireBookmarkParent(core, targetScope, targetSessionId, target.root, target.parentId)
    const targetDepth = bookmarkAncestorDepth(core, target.parentId, nodeId)
    const subtreeHeight = bookmarkSubtreeHeight(core, nodeId)
    if (targetDepth + subtreeHeight > BOOKMARK_MAX_NESTING) {
      throw new GinkoError('INVALID_INPUT', `书签文件夹嵌套不能超过 ${BOOKMARK_MAX_NESTING} 层`)
    }
    const previousScope = node.scope
    const previousSessionId = node.sessionId
    const previousParent = node.parentId
    const previousRoot = node.root
    const temporary = nextBookmarkPosition(core, targetScope, targetSessionId, target.root, target.parentId) + 1_000_000
    core.write(
      SQL_UPDATE_BOOKMARK_NODE_MOVE,
      [targetScope, targetSessionId, target.parentId, target.root, temporary, now, nodeId],
      `移动书签失败（id=${nodeId}）`,
    )
    if (previousRoot !== target.root || previousScope !== targetScope || previousSessionId !== targetSessionId) {
      core.write(
        SQL_UPDATE_BOOKMARK_SUBTREE_SCOPE,
        [nodeId, targetScope, targetSessionId, target.root, now],
        `跨根或跨作用域移动书签子树失败（id=${nodeId}）`,
      )
    }
    renumberBookmarkSiblings(core, previousScope, previousSessionId, previousRoot, previousParent)
    renumberBookmarkSiblings(core, targetScope, targetSessionId, target.root, target.parentId)
    if (target.position !== undefined) {
      placeBookmarkAt(core, targetScope, targetSessionId, target.root, target.parentId, nodeId, target.position)
    }
    const moved = getBookmarkNode(core, nodeId)
    if (moved === null) throw storageUnavailable(`移动书签后读回失败（id=${nodeId}）`)
    core.bumpDomain('bookmarks')
    return moved
  })
}

export function removeBookmarkNode(core: SqliteStoreCore, nodeId: string): boolean {
  return core.transaction(() => {
    if (getBookmarkNode(core, nodeId) === null) return false
    const doomed = new Set<string>([nodeId])
    let changed = true
    while (changed) {
      changed = false
      for (const id of [...doomed]) {
        for (const row of core.allRows(SQL_SELECT_BOOKMARK_CHILDREN, [id])) {
          const childId = readString(row, 'id')
          if (!doomed.has(childId)) {
            doomed.add(childId)
            changed = true
          }
        }
      }
    }
    for (const id of doomed) core.write(SQL_DELETE_BOOKMARK_NODE, [id], `删除书签失败（id=${id}）`)
    core.bumpDomain('bookmarks')
    return true
  })
}

export function insertImportedTree(core: SqliteStoreCore, nodes: readonly NewBookmarkNode[]): number {
  return core.transaction(() => {
    let inserted = 0
    for (const input of nodes) {
      const createdAt = input.createdAt ?? core.now
      const id = input.id ?? newId('bm', createdAt)
      if (getBookmarkNode(core, id) !== null) continue
      const { scope, sessionId } = resolveBookmarkScopeAndSession(input.scope, input.sessionId)
      assertSessionExistsIfNeeded(core, sessionId)
      requireBookmarkParent(core, scope, sessionId, input.root, input.parentId)
      const depth = bookmarkAncestorDepth(core, input.parentId)
      if (depth > BOOKMARK_MAX_NESTING) {
        throw new GinkoError('INVALID_INPUT', `书签文件夹嵌套不能超过 ${BOOKMARK_MAX_NESTING} 层`)
      }
      if (input.kind === 'url' && (input.url === undefined || input.url === null || input.url === '')) {
        throw new GinkoError('INVALID_INPUT', '导入书签缺少 URL')
      }
      core.write(
        SQL_INSERT_BOOKMARK_NODE,
        [
          id,
          scope,
          sessionId,
          input.parentId,
          input.root,
          input.kind,
          input.kind === 'folder'
            ? requireBookmarkTitle(input.title)
            : input.title.trim().slice(0, MAX_BOOKMARK_TITLE_CHARS),
          input.kind === 'url' ? (input.url ?? null) : null,
          input.position ?? 0,
          createdAt,
          input.updatedAt ?? createdAt,
        ],
        `导入书签失败（id=${id}）`,
      )
      inserted += 1
    }
    if (inserted > 0) core.bumpDomain('bookmarks')
    return inserted
  })
}

function requireBookmarkParent(
  core: SqliteStoreCore,
  scope: BookmarkScope,
  sessionId: string | null,
  root: BookmarkRoot,
  parentId: string,
): BookmarkNode | null {
  if (parentId === '') return null
  const parent = getBookmarkNode(core, parentId)
  if (parent === null) throw new GinkoError('NOT_FOUND', `父书签节点不存在：${parentId}`)
  if (parent.scope !== scope || parent.sessionId !== sessionId) {
    throw new GinkoError('INVALID_INPUT', '父节点不属于同一作用域或身份')
  }
  if (parent.root !== root) throw new GinkoError('INVALID_INPUT', '父节点不属于同一根')
  if (parent.kind !== 'folder') throw new GinkoError('INVALID_INPUT', '父节点必须是文件夹')
  return parent
}

function bookmarkAncestorDepth(core: SqliteStoreCore, parentId: string, forbiddenNodeId?: string): number {
  let cursor = parentId
  const seen = new Set<string>()
  let depth = 1
  while (cursor !== '') {
    depth += 1
    if (depth > BOOKMARK_MAX_NESTING) {
      throw new GinkoError('INVALID_INPUT', `书签文件夹嵌套不能超过 ${BOOKMARK_MAX_NESTING} 层`)
    }
    if (forbiddenNodeId !== undefined && cursor === forbiddenNodeId) {
      throw new GinkoError('INVALID_INPUT', '不能把节点移动到自己的子树下')
    }
    if (seen.has(cursor)) throw new GinkoError('INVALID_INPUT', '书签树存在环')
    seen.add(cursor)
    const parent = getBookmarkNode(core, cursor)
    if (parent === null) break
    cursor = parent.parentId
  }
  return depth
}

function bookmarkSubtreeHeight(core: SqliteStoreCore, nodeId: string): number {
  let maxHeight = 0
  const visited = new Set<string>([nodeId])
  const stack: Array<{ id: string; height: number }> = [{ id: nodeId, height: 0 }]
  while (stack.length > 0) {
    const current = stack.pop()!
    if (current.height > maxHeight) maxHeight = current.height
    for (const row of core.allRows(SQL_SELECT_BOOKMARK_CHILDREN, [current.id])) {
      const childId = readString(row, 'id')
      if (visited.has(childId)) continue
      visited.add(childId)
      stack.push({ id: childId, height: current.height + 1 })
    }
  }
  return maxHeight
}

function nextBookmarkPosition(
  core: SqliteStoreCore,
  scope: BookmarkScope,
  sessionId: string | null,
  root: BookmarkRoot,
  parentId: string,
): number {
  const row =
    scope === 'global'
      ? core.getRow(SQL_MAX_BOOKMARK_POSITION_GLOBAL, [root, parentId])
      : core.getRow(SQL_MAX_BOOKMARK_POSITION_SESSION, [sessionId, root, parentId])
  return row === undefined ? 0 : readNumber(row, 'max_position') + 1
}

function selectBookmarkSiblings(
  core: SqliteStoreCore,
  scope: BookmarkScope,
  sessionId: string | null,
  root: BookmarkRoot,
  parentId: string,
): SqlRow[] {
  return scope === 'global'
    ? core.allRows(SQL_SELECT_BOOKMARK_SIBLINGS_GLOBAL, [root, parentId])
    : core.allRows(SQL_SELECT_BOOKMARK_SIBLINGS_SESSION, [sessionId, root, parentId])
}

function shiftBookmarkPositions(
  core: SqliteStoreCore,
  scope: BookmarkScope,
  sessionId: string | null,
  root: BookmarkRoot,
  parentId: string,
): void {
  if (scope === 'global') {
    core.write(SQL_SHIFT_BOOKMARK_POSITIONS_GLOBAL, [root, parentId], '重排书签位置失败')
  } else {
    core.write(SQL_SHIFT_BOOKMARK_POSITIONS_SESSION, [sessionId, root, parentId], '重排书签位置失败')
  }
}

function renumberBookmarkSiblings(
  core: SqliteStoreCore,
  scope: BookmarkScope,
  sessionId: string | null,
  root: BookmarkRoot,
  parentId: string,
): void {
  shiftBookmarkPositions(core, scope, sessionId, root, parentId)
  const rows = selectBookmarkSiblings(core, scope, sessionId, root, parentId)
  rows.forEach((row, index) => {
    core.write(SQL_UPDATE_BOOKMARK_NODE_POSITION, [index, readString(row, 'id')], '重排书签位置失败')
  })
}

function placeBookmarkAt(
  core: SqliteStoreCore,
  scope: BookmarkScope,
  sessionId: string | null,
  root: BookmarkRoot,
  parentId: string,
  nodeId: string,
  position: number,
): void {
  const rows = selectBookmarkSiblings(core, scope, sessionId, root, parentId).map(bookmarkNodeFromRow)
  const ordered = rows.filter((node) => node.id !== nodeId)
  const targetIndex = Math.max(0, Math.min(ordered.length, Math.trunc(position)))
  ordered.splice(targetIndex, 0, rows.find((node) => node.id === nodeId) as BookmarkNode)
  shiftBookmarkPositions(core, scope, sessionId, root, parentId)
  ordered.forEach((node, index) => {
    core.write(SQL_UPDATE_BOOKMARK_NODE_POSITION, [index, node.id], '重排书签位置失败')
  })
}

// ── 站点图标（schema v5）────────────────────────────────────────────────

function loadSessionFaviconMap(core: SqliteStoreCore, sessionId: string): Map<string, SiteFaviconRecord> {
  core.assertOpen()
  const cached = core.faviconsBySession.get(sessionId)
  if (cached !== undefined) return cached
  const loaded = new Map<string, SiteFaviconRecord>()
  for (const row of core.allRows(SQL_SELECT_SITE_FAVICONS_BY_SESSION, [sessionId])) {
    const item = siteFaviconFromRow(row)
    loaded.set(item.origin, item)
  }
  core.faviconsBySession.set(sessionId, loaded)
  return loaded
}

export function upsertSiteFavicon(core: SqliteStoreCore, record: SiteFaviconRecord): boolean {
  if (record.origin.trim() === '' || record.dataUrl.trim() === '') {
    throw new GinkoError('INVALID_INPUT', '站点图标的 origin 与 dataUrl 不能为空')
  }
  return core.transaction(() => {
    if (core.getRow(SQL_SESSION_EXISTS, [record.sessionId]) === undefined) {
      throw new GinkoError('NOT_FOUND', `身份不存在：${record.sessionId}`)
    }
    const existing = core.getRow(SQL_SELECT_SITE_FAVICON, [record.sessionId, record.origin])
    const changed = existing === undefined || readString(existing, 'data_url') !== record.dataUrl
    core.write(
      SQL_UPSERT_SITE_FAVICON,
      [record.sessionId, record.origin, record.dataUrl, record.updatedAt],
      `写入站点图标失败（origin=${record.origin}）`,
    )
    const countRow = core.getRow(SQL_COUNT_SITE_FAVICONS, [record.sessionId])
    const total = countRow === undefined ? 0 : readNumber(countRow, 'n')
    if (total > FAVICON_MAX_ORIGINS_PER_SESSION) {
      core.writeChanges(
        SQL_EVICT_SITE_FAVICONS,
        [record.sessionId, record.sessionId, total - FAVICON_MAX_ORIGINS_PER_SESSION],
        '淘汰过期站点图标失败',
      )
      core.faviconsBySession.delete(record.sessionId)
    } else {
      const cachedSession = core.faviconsBySession.get(record.sessionId)
      if (cachedSession !== undefined) {
        cachedSession.set(record.origin, { ...record })
      }
    }
    return changed
  })
}

export function getSiteFavicon(core: SqliteStoreCore, sessionId: string, origin: string): SiteFaviconRecord | null {
  const cached = loadSessionFaviconMap(core, sessionId).get(origin)
  return cached === undefined ? null : { ...cached }
}

export function listSiteFavicons(
  core: SqliteStoreCore,
  sessionId: string,
  origins?: readonly string[],
): Record<string, string> {
  core.assertOpen()
  if (origins !== undefined && origins.length === 0) return {}
  const sessionMap = loadSessionFaviconMap(core, sessionId)
  const out: Record<string, string> = {}
  if (origins === undefined) {
    for (const [origin, item] of sessionMap) out[origin] = item.dataUrl
    return out
  }
  for (const origin of origins) {
    const item = sessionMap.get(origin)
    if (item !== undefined) out[origin] = item.dataUrl
  }
  return out
}
