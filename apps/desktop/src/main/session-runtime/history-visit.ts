/**
 * 浏览历史落库的 lastVisit 去重与迟到标题回写（供 `plugin-history` 复用）。
 *
 * 语义与原 `tab-page-events.ts` 内联逻辑一致：同标签连续同 URL 只保留一行，
 * 标题解析晚于导航提交时按最近访问回写。
 */
import { normalizeUrlForCompare } from '@ginko/browser-core'

export type HistoryVisitStore = {
  insertHistoryEntryIfAbsent(entry: { sessionId: string; url: string; title: string; visitedAt: number }): number
  updateHistoryEntry(entryId: number, patch: { title?: string; visitedAt?: number }): boolean
}

export type LastVisit = { key: string; id: number }

/** 顶层 / 页内导航写入历史；返回更新后的 lastVisit（insertedId=0 时清空以免标题串台）。 */
export function applyHistoryNavigation(
  store: HistoryVisitStore,
  lastVisit: LastVisit | null,
  input: { sessionId: string; url: string; title: string; now: number },
): LastVisit | null {
  const key = normalizeUrlForCompare(input.url)
  const updated =
    lastVisit !== null && lastVisit.key === key
      ? store.updateHistoryEntry(lastVisit.id, { visitedAt: input.now })
      : false
  if (updated) return lastVisit
  const insertedId = store.insertHistoryEntryIfAbsent({
    sessionId: input.sessionId,
    url: input.url,
    title: input.title === '' ? input.url : input.title,
    visitedAt: input.now,
  })
  return insertedId > 0 ? { key, id: insertedId } : null
}

/** 页面标题迟到时回写最近一次同 URL 历史行。 */
export function applyHistoryTitle(
  store: HistoryVisitStore,
  lastVisit: LastVisit | null,
  url: string,
  title: string,
): void {
  if (lastVisit === null) return
  if (normalizeUrlForCompare(url) !== lastVisit.key) return
  store.updateHistoryEntry(lastVisit.id, { title })
}
