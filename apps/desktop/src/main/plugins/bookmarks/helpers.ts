/**
 * 书签插件共用：sessionId 解析、节点视图、会话广播。
 */
import type { Context } from '../../bedrock/api'
import {
  GinkoError,
  tryNormalizeOrigin,
  type BookmarkNode,
  type BookmarkTarget,
  type BrowserStore,
} from '@ginko/browser-core'
import type { BookmarkNodeView, BookmarkScope } from '@ginko/desktop-contracts'

export type BookmarkNotify = (sessionId: string | null) => void

export function requireSessionId(input: { sessionId?: string }): string {
  if (typeof input.sessionId !== 'string' || input.sessionId === '') {
    throw new GinkoError('INVALID_INPUT', '缺少 sessionId')
  }
  return input.sessionId
}

export function resolveSessionId(ctx: Context, requested?: string): string {
  // I2：作用于既有身份的能力必须显式传目标；禁止回退「人当前焦点身份」（host-composition §4.4）。
  if (typeof requested !== 'string' || requested === '') {
    throw new GinkoError('INVALID_INPUT', '缺少 sessionId（必须显式指定身份目标）')
  }
  ctx.sessionHost.sessions.get(requested)
  return requested
}

export function resolveBookmarkTarget(
  ctx: Context,
  input: { scope?: BookmarkScope; sessionId?: string },
): BookmarkTarget {
  const scope = input.scope ?? 'session'
  if (scope === 'global') {
    if (typeof input.sessionId === 'string' && input.sessionId !== '') {
      throw new GinkoError('INVALID_INPUT', '全局书签不能指定 sessionId')
    }
    return { scope: 'global' }
  }
  return { scope: 'session', sessionId: resolveSessionId(ctx, input.sessionId) }
}

export function toView(node: BookmarkNode): BookmarkNodeView {
  return {
    bookmarkId: node.id,
    scope: node.scope,
    sessionId: node.sessionId,
    parentId: node.parentId,
    root: node.root,
    kind: node.kind,
    title: node.title,
    url: node.url,
    position: node.position,
  }
}

export function broadcastSession(ctx: Context, sessionId: string | null): void {
  if (sessionId === null) {
    for (const windowId of ctx.windowManager.windows.keys()) {
      ctx.windowManager.broadcast(windowId)
    }
    return
  }
  const windowId = ctx.windowManager.windowIdShowingSession(sessionId)
  if (windowId !== null) ctx.windowManager.broadcast(windowId)
}

/** 按 origin 去重提取当前书签集合命中的已缓存站点图标（全局书签仅查当前活跃身份缓存，防跨身份泄漏）。 */
export function faviconsForUrls(
  store: Pick<BrowserStore, 'listSiteFavicons'>,
  sessionId: string | null,
  urls: readonly (string | null | undefined)[],
): Record<string, string> {
  if (sessionId === null) return {}
  const origins = new Set<string>()
  for (const raw of urls) {
    if (typeof raw !== 'string') continue
    const origin = tryNormalizeOrigin(raw)
    if (origin !== null) origins.add(origin)
  }
  return origins.size === 0 ? {} : store.listSiteFavicons(sessionId, [...origins])
}
