/**
 * 书签栏 / 书签管理器 / 书签气泡统一原生右键菜单能力绑定（`bookmark_showMenu`）。
 */
import { clipboard, Menu, type BrowserWindow } from 'electron'
import type { Context } from '../../bedrock/api'
import { GinkoError, isAllowedNavigationUrl, type BookmarkNode } from '@ginko/browser-core'
import type {
  BookmarkEditorProps,
  BookmarkScope,
  DecisionResolution,
  OverlayAnchorRect,
} from '@ginko/desktop-contracts'
import { buildBookmarkContextMenuTemplate, buildMoveToFolderSubmenu } from './context-menu-template'

export { buildBookmarkContextMenuTemplate, buildMoveToFolderSubmenu }

const DEFAULT_ANCHOR: OverlayAnchorRect = { x: 240, y: 84, width: 80, height: 26 }

export function activeBookmarkableTabOf(ctx: Context, sessionId: string | null): { url: string; title: string } | null {
  if (sessionId === null) return null
  const active = ctx.sessionHost.sessionRuntime
    .get(sessionId)
    ?.summaries(sessionId)
    .find((t) => t.active)
  if (active === undefined || !isAllowedNavigationUrl(active.url)) return null
  const startPage = ctx.get('startPage')
  if (startPage?.isStartPageUrl(active.url) === true || startPage?.isInternalPageUrl(active.url) === true) return null
  return { url: active.url, title: active.title.trim() === '' ? active.url : active.title.trim() }
}

export function bindBookmarkContextMenu(ctx: Context): void {
  ctx.capabilities.bind('bookmark_showMenu', async (input, inv) => {
    const windowId = inv.windowId
    const state = ctx.windowManager.requireWindow(windowId)
    const activeSessionId = state.sessionId
    const activeSessionRecord = activeSessionId !== null ? ctx.core.store.getSession(activeSessionId) : null
    const activeSession =
      activeSessionRecord !== null ? { id: activeSessionRecord.id, name: activeSessionRecord.name } : null
    const otherSessions = ctx.core.store
      .listSessions()
      .filter((s) => s.id !== activeSessionId)
      .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
      .slice(0, 12)
      .map((s) => ({ id: s.id, name: s.name }))

    let node: BookmarkNode | null = null
    if (input.target === 'node') {
      if (typeof input.bookmarkId !== 'string' || input.bookmarkId === '') {
        throw new GinkoError('INVALID_INPUT', 'target=node 时必须传 bookmarkId')
      }
      node = ctx.core.store.getBookmarkNode(input.bookmarkId)
      if (node === null) throw new GinkoError('NOT_FOUND', `书签不存在：${input.bookmarkId}`)
      if (node.scope === 'session' && node.sessionId !== activeSessionId) {
        throw new GinkoError('GRANT_DENIED', '无权操作其他身份的书签')
      }
    }

    const effectiveScope: BookmarkScope = node !== null ? node.scope : (input.scope ?? 'global')
    const scopeNodes =
      effectiveScope === 'global'
        ? ctx.core.store.listBookmarkTree({ scope: 'global' })
        : activeSessionId !== null
          ? ctx.core.store.listBookmarkTree({ scope: 'session', sessionId: activeSessionId })
          : []
    const activeTab = activeBookmarkableTabOf(ctx, activeSessionId)
    let clipboardUrl: string | null = null
    try {
      const raw = (await Promise.resolve(clipboard.readText())).trim()
      if (isAllowedNavigationUrl(raw)) clipboardUrl = raw
    } catch {
      // 剪贴板读取失败静默降级
    }

    const run = (id: string, payload: unknown) => ctx.core.runHuman(id, payload, windowId)
    const openEditorPopover = (props: BookmarkEditorProps) => {
      run('ui_openSurface', {
        surface: {
          band: 'float',
          geometry: { kind: 'anchored', anchor: input.anchor ?? DEFAULT_ANCHOR },
          content: { key: 'popover:bookmark-editor', props },
          dismissal: { outside: 'close', esc: true },
        },
      })
    }
    const ensureBrowseView = () => {
      if (input.surface === 'popover') run('ui_closeSurface', {})
      if (ctx.windowManager.windows.get(windowId)?.viewMode.kind !== 'browse') {
        run('ui_setViewMode', { mode: { kind: 'browse' } })
      }
    }

    const template = buildBookmarkContextMenuTemplate({
      input,
      node,
      scopeNodes,
      activeSession,
      otherSessions,
      canBookmarkActiveTab: activeTab !== null && (effectiveScope === 'global' || activeSessionId !== null),
      clipboardUrl,
      actions: {
        openCurrentTab: (url) => {
          ensureBrowseView()
          run('nav_go', { input: url })
        },
        openNewTab: (url, background) => {
          if (!background) ensureBrowseView()
          run('tab_open', { url, activate: !background })
        },
        openManyNewTabs: (urls, background) => {
          void (async () => {
            if (!background) {
              if (input.surface === 'popover') await ctx.core.invokeHuman('ui_closeSurface', {}, windowId)
              if (ctx.windowManager.windows.get(windowId)?.viewMode.kind !== 'browse') {
                await ctx.core.invokeHuman('ui_setViewMode', { mode: { kind: 'browse' } }, windowId)
              }
            }
            for (let idx = 0; idx < urls.length; idx += 1) {
              await ctx.core.invokeHuman('tab_open', { url: urls[idx]!, activate: !background && idx === 0 }, windowId)
            }
          })().catch((error) => {
            ctx.core.onWarning('批量打开书签失败', {
              error: error instanceof Error ? error.message : String(error),
            })
          })
        },
        openInOtherSession: (sessionId, urls) => {
          void (async () => {
            const existingWin = ctx.windowManager.windowIdShowingSession(sessionId)
            const targetWin = existingWin ?? (await ctx.windowManager.createWindow(sessionId))
            const targetState = ctx.windowManager.windows.get(targetWin)
            if (existingWin !== null) {
              targetState?.host.focus()
            }
            if (targetState !== undefined && targetState.viewMode.kind !== 'browse') {
              await ctx.core.invokeHuman('ui_setViewMode', { mode: { kind: 'browse' } }, targetWin)
            }
            for (let idx = 0; idx < urls.length; idx += 1) {
              await ctx.core.invokeHuman('tab_open', { sessionId, url: urls[idx]!, activate: idx === 0 }, targetWin)
            }
          })().catch((error) => {
            ctx.core.onWarning('跨身份打开书签失败', {
              sessionId,
              error: error instanceof Error ? error.message : String(error),
            })
          })
        },
        copyUrl: (url, fromSessionId) => {
          if (fromSessionId !== null) ctx.sessionHost.clipboard.registerCopiedUrl({ url, fromSessionId })
          clipboard.writeText(url)
        },
        editNode: (target) => {
          if (input.surface === 'manager') {
            ctx.windowManager.sendUiCommand(windowId, {
              type: 'bookmarks-manager-action',
              action: 'edit',
              bookmarkId: target.id,
            })
            return
          }
          openEditorPopover({ mode: 'edit', bookmarkId: target.id })
        },
        revealNode: (target) => {
          if (input.surface === 'popover') run('ui_closeSurface', {})
          run('ui_setViewMode', { mode: { kind: 'settings', section: 'bookmarks' } })
          ctx.windowManager.sendUiCommand(windowId, {
            type: 'bookmarks-manager-action',
            action: 'reveal',
            bookmarkId: target.id,
          })
        },
        createAt: (kind, scope, root, parentId) => {
          if (input.surface === 'manager') {
            ctx.windowManager.sendUiCommand(windowId, {
              type: 'bookmarks-manager-create',
              kind,
              scope,
              root,
              folderId: parentId,
            })
            return
          }
          openEditorPopover({
            mode: kind === 'folder' ? 'create-folder' : 'create-url',
            scope,
            root,
            parentId,
          })
        },
        bookmarkActiveTabAt: (scope, root, parentId) => {
          const latestTab = activeBookmarkableTabOf(ctx, ctx.windowManager.windows.get(windowId)?.sessionId ?? null)
          if (latestTab === null) return
          run('bookmark_add', {
            scope,
            ...(scope === 'session' && activeSessionId !== null ? { sessionId: activeSessionId } : {}),
            root,
            parentId,
            title: latestTab.title,
            url: latestTab.url,
          })
        },
        pasteUrlBookmarkAt: (url, scope, root, parentId) => {
          let title = url
          try {
            title = new URL(url).hostname || url
          } catch {
            // 保留原串
          }
          run('bookmark_add', {
            scope,
            ...(scope === 'session' && activeSessionId !== null ? { sessionId: activeSessionId } : {}),
            root,
            parentId,
            title,
            url,
          })
        },
        moveToFolder: (bookmarkId, root, parentId) => {
          run('bookmark_move', { bookmarkId, root, parentId })
        },
        moveToOtherScope: (target) => {
          if (activeSessionId === null) return
          const targetScope: BookmarkScope = target.scope === 'global' ? 'session' : 'global'
          run('bookmark_move', {
            bookmarkId: target.id,
            parentId: '',
            root: target.root,
            targetScope,
            ...(targetScope === 'session' ? { targetSessionId: activeSessionId } : {}),
          })
        },
        deleteNode: (target, descendantCount) => {
          if (target.kind === 'url' || descendantCount <= 0) {
            run('bookmark_remove', { bookmarkId: target.id })
            return
          }
          ctx.windowManager.openDecision(
            windowId,
            {
              band: 'modal',
              content: { key: 'decision' },
              decision: {
                kind: 'ui',
                title: '删除书签文件夹',
                message: `确定删除文件夹「${target.title}」及其中的 ${descendantCount} 项内容吗？`,
                detail: '删除后无法恢复。',
                actions: [
                  { id: 'delete', label: `删除（含 ${descendantCount} 项）`, tone: 'danger', isDefault: true },
                  { id: 'cancel', label: '取消', tone: 'default' },
                ],
              },
            },
            (resolved: DecisionResolution) => {
              if (resolved.actionId === 'delete') run('bookmark_remove', { bookmarkId: target.id })
            },
          )
        },
        openBookmarksManager: () => {
          run('ui_setViewMode', { mode: { kind: 'settings', section: 'bookmarks' } })
        },
        hideBookmarkBar: () => {
          run('settings_update', { patch: { bookmarkBarVisible: false } })
        },
        managerTreeAction: (action, scope) => {
          ctx.windowManager.sendUiCommand(windowId, { type: 'bookmarks-manager-tree', action, scope })
        },
      },
    })

    if (template.length > 0) {
      Menu.buildFromTemplate(template).popup({ window: state.host.window as unknown as BrowserWindow })
    }
    return { ok: true }
  })
}
