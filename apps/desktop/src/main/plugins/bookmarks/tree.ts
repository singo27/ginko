/**
 * 书签树读写、HTML 导出与文件夹原生菜单。
 */
import { app, dialog, Menu, type BrowserWindow } from 'electron'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '../../bedrock/api'
import {
  BOOKMARK_MAX_NESTING,
  GinkoError,
  isAllowedNavigationUrl,
  MAX_PAGE_URL_CHARS,
  tryNormalizeOrigin,
  type BookmarkNode,
} from '@ginko/browser-core'
import type { CommandInput, ShellUiInput } from '@ginko/desktop-contracts'
import type { BookmarkNotify } from './helpers'
import { faviconsForUrls, resolveBookmarkTarget, toView } from './helpers'
import { activeBookmarkableTabOf } from './context-menu'
import { createBookmarkMenuIconResolver, type BookmarkMenuIconResolver } from './menu-icons'

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function renderNode(
  node: BookmarkNode,
  childrenOf: Map<string, BookmarkNode[]>,
  favicons: Readonly<Record<string, string>>,
  visited: Set<string>,
  depth: number,
): string {
  if (depth >= BOOKMARK_MAX_NESTING || visited.has(node.id)) return ''
  if (node.kind === 'url') {
    const seconds = Math.max(0, Math.floor(node.createdAt / 1000))
    const origin = node.url === null ? null : tryNormalizeOrigin(node.url)
    const icon = origin === null ? undefined : favicons[origin]
    const iconAttr = icon === undefined ? '' : ` ICON="${escapeHtml(icon)}"`
    return `    <DT><A HREF="${escapeHtml(node.url ?? '')}" ADD_DATE="${seconds}"${iconAttr}>${escapeHtml(node.title)}</A>\n`
  }
  visited.add(node.id)
  const children = (childrenOf.get(node.id) ?? [])
    .map((child) => renderNode(child, childrenOf, favicons, visited, depth + 1))
    .join('')
  visited.delete(node.id)
  return `    <DT><H3>${escapeHtml(node.title)}</H3>\n    <DL><p>\n${children}    </DL><p>\n`
}

function downloadsDirectory(ctx: Context): string {
  return typeof app?.getPath === 'function' ? app.getPath('downloads') : join(ctx.core.paths.userDataDir, 'downloads')
}

export function buildFolderMenuTemplate(options: {
  folderId: string
  childrenOf: ReadonlyMap<string, readonly BookmarkNode[]>
  openUrl: (url: string) => void
  icons: BookmarkMenuIconResolver
}): Electron.MenuItemConstructorOptions[] {
  const { childrenOf, openUrl, icons } = options
  const build = (parentId: string, visited: Set<string>, depth: number): Electron.MenuItemConstructorOptions[] => {
    if (depth >= BOOKMARK_MAX_NESTING) return [{ label: '（层级过深）', enabled: false }]
    const items: Electron.MenuItemConstructorOptions[] = []
    for (const node of childrenOf.get(parentId) ?? []) {
      if (node.kind === 'folder') {
        if (visited.has(node.id)) continue
        const nextVisited = new Set(visited)
        nextVisited.add(node.id)
        const icon = icons.folderIcon()
        items.push({
          label: node.title,
          ...(icon !== undefined ? { icon } : {}),
          submenu: build(node.id, nextVisited, depth + 1),
        })
        continue
      }
      const icon = icons.urlIcon(node.url)
      items.push({
        label: node.title,
        ...(icon !== undefined ? { icon } : {}),
        click: () => openUrl(node.url ?? ''),
      })
    }
    return items.length > 0 ? items : [{ label: '（空文件夹）', enabled: false }]
  }
  return build(options.folderId, new Set([options.folderId]), 0)
}

export function showFolderMenu(
  ctx: Context,
  windowId: string,
  input: ShellUiInput<'bookmark_openFolderMenu'>,
): { ok: true } {
  const state = ctx.windowManager.windows.get(windowId)
  if (state === undefined) throw new GinkoError('INVALID_INPUT', '窗口不存在')
  const folder = ctx.core.store.getBookmarkNode(input.bookmarkId)
  if (folder === null || folder.kind !== 'folder') throw new GinkoError('INVALID_INPUT', '目标不是书签文件夹')
  if (folder.scope === 'global') {
    if (state.sessionId === null) {
      throw new GinkoError('INVALID_INPUT', '缺少活动身份')
    }
  } else if (state.sessionId === null || folder.sessionId !== state.sessionId) {
    throw new GinkoError('GRANT_DENIED', '无权打开其他身份的书签文件夹')
  }
  const activeSessionId = state.sessionId
  const target = folder.scope === 'global' ? ({ scope: 'global' } as const) : (folder.sessionId ?? '')
  const nodes = ctx.core.store.listBookmarkTree(target).filter((node) => node.root === folder.root)
  const childrenOf = new Map<string, BookmarkNode[]>()
  for (const node of nodes) {
    const list = childrenOf.get(node.parentId) ?? []
    list.push(node)
    childrenOf.set(node.parentId, list)
  }
  for (const list of childrenOf.values()) list.sort((left, right) => left.position - right.position)
  const descendantUrls: Array<string | null> = []
  const visitedIds = new Set<string>([folder.id])
  const queue = [folder.id]
  while (queue.length > 0) {
    const currentId = queue.shift()!
    for (const child of childrenOf.get(currentId) ?? []) {
      if (child.kind === 'folder') {
        if (!visitedIds.has(child.id)) {
          visitedIds.add(child.id)
          queue.push(child.id)
        }
      } else {
        descendantUrls.push(child.url)
      }
    }
  }
  const favicons = faviconsForUrls(ctx.core.store, activeSessionId, descendantUrls)
  const icons = createBookmarkMenuIconResolver(favicons)
  // 与书签栏胶囊一致：点击书签在当前窗口活跃身份标签打开；再次校验窗口当前身份，防止切换窗口期间跨身份导航。
  const openInCurrentTab = (url: string): void => {
    if (url === '') return
    const latest = ctx.windowManager.windows.get(windowId)
    if (latest === undefined || latest.sessionId === null) return
    if (folder.scope === 'session' && latest.sessionId !== folder.sessionId) return
    ctx.core.runHuman('nav_go', { input: url }, windowId)
  }
  const template = buildFolderMenuTemplate({
    folderId: folder.id,
    childrenOf,
    openUrl: openInCurrentTab,
    icons,
  })
  const directUrls = (childrenOf.get(folder.id) ?? [])
    .filter((child) => child.kind === 'url' && typeof child.url === 'string' && child.url !== '')
    .map((child) => child.url!)
  const activeTab = activeBookmarkableTabOf(ctx, activeSessionId)
  const footer: Electron.MenuItemConstructorOptions[] = []
  if (directUrls.length >= 2) {
    footer.push({
      label: `全部在新标签页打开（${directUrls.length}）`,
      click: () => {
        void (async () => {
          if (ctx.windowManager.windows.get(windowId)?.viewMode.kind !== 'browse') {
            await ctx.core.invokeHuman('ui_setViewMode', { mode: { kind: 'browse' } }, windowId)
          }
          for (let idx = 0; idx < directUrls.length; idx += 1) {
            await ctx.core.invokeHuman('tab_open', { url: directUrls[idx]!, activate: idx === 0 }, windowId)
          }
        })().catch((error) => {
          ctx.core.onWarning('批量打开文件夹书签失败', {
            folderId: folder.id,
            error: error instanceof Error ? error.message : String(error),
          })
        })
      },
    })
  }
  if (activeTab !== null) {
    footer.push({
      label: '在此收藏当前页',
      click: () =>
        ctx.core.runHuman(
          'bookmark_add',
          {
            scope: folder.scope,
            ...(folder.scope === 'session' && folder.sessionId !== null ? { sessionId: folder.sessionId } : {}),
            root: folder.root,
            parentId: folder.id,
            title: activeTab.title,
            url: activeTab.url,
          },
          windowId,
        ),
    })
  }
  footer.push({
    label: '在书签管理器中查看…',
    click: () => {
      ctx.core.runHuman('ui_setViewMode', { mode: { kind: 'settings', section: 'bookmarks' } }, windowId)
      ctx.windowManager.sendUiCommand(windowId, {
        type: 'bookmarks-manager-action',
        action: 'reveal',
        bookmarkId: folder.id,
      })
    },
  })
  template.push({ type: 'separator' }, ...footer)
  const scale = state.uiScale
  Menu.buildFromTemplate(template).popup({
    window: state.host.window as unknown as BrowserWindow,
    x: Math.round(input.x * scale),
    y: Math.round(input.y * scale),
  })
  return { ok: true }
}

async function exportHtml(
  ctx: Context,
  windowId: string,
  input: CommandInput<'bookmark_exportHtml'>,
): Promise<{ ok: boolean; path?: string }> {
  const state = ctx.windowManager.windows.get(windowId)
  const activeSessionId = state?.sessionId ?? null
  const scope = input.scope ?? 'session'
  const sessionId = scope === 'global' ? null : (input.sessionId ?? activeSessionId)
  if (scope === 'session' && (sessionId === null || sessionId === '')) {
    throw new GinkoError('INVALID_INPUT', '缺少活动身份')
  }
  const nodes = ctx.core.store.listBookmarkTree(
    scope === 'global' ? { scope: 'global' } : { scope: 'session', sessionId: sessionId! },
  )
  const faviconSessionId = scope === 'session' ? sessionId : activeSessionId
  const favicons = faviconSessionId !== null ? ctx.core.store.listSiteFavicons(faviconSessionId) : {}
  const childrenOf = new Map<string, BookmarkNode[]>()
  for (const node of nodes) {
    const list = childrenOf.get(node.parentId) ?? []
    list.push(node)
    childrenOf.set(node.parentId, list)
  }
  for (const list of childrenOf.values()) list.sort((left, right) => left.position - right.position)
  const roots: Array<{ root: 'toolbar' | 'other'; title: string; tag: string }> = [
    { root: 'toolbar', title: '书签栏', tag: 'PERSONAL_TOOLBAR_FOLDER="true"' },
    { root: 'other', title: '其他书签', tag: '' },
  ]
  const sections = roots
    .map(({ root, title, tag }) => {
      const children = (childrenOf.get('') ?? []).filter((node) => node.root === root)
      const visited = new Set<string>()
      const inner = children.map((node) => renderNode(node, childrenOf, favicons, visited, 0)).join('')
      return `    <DT><H3 ${tag}>${title}</H3>\n    <DL><p>\n${inner}    </DL><p>\n`
    })
    .join('')
  const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">\n<TITLE>Bookmarks</TITLE>\n<H1>Bookmarks</H1>\n<DL><p>\n${sections}</DL><p>\n`
  const target = await dialog.showSaveDialog(state?.host.window as unknown as BrowserWindow, {
    title: '导出书签 HTML',
    defaultPath: join(downloadsDirectory(ctx), `ginko-bookmarks-${Date.now()}.html`),
    filters: [{ name: 'HTML', extensions: ['html'] }],
  })
  if (target.canceled || target.filePath === undefined || target.filePath === '') return { ok: false }
  writeFileSync(target.filePath, html, 'utf8')
  return { ok: true, path: target.filePath }
}

export function createBookmarkFolder(
  ctx: Context,
  notify: BookmarkNotify,
  input: CommandInput<'bookmark_createFolder'>,
) {
  const target = resolveBookmarkTarget(ctx, input)
  const sessionId = target.scope === 'global' ? null : target.sessionId
  const node = ctx.core.store.createBookmarkFolder({
    scope: target.scope,
    sessionId,
    parentId: input.parentId ?? '',
    root: input.root,
    kind: 'folder',
    title: input.title,
  })
  notify(sessionId)
  return { node: toView(node) }
}

export function updateBookmarkNode(ctx: Context, notify: BookmarkNotify, input: CommandInput<'bookmark_update'>) {
  if (input.url !== undefined) {
    if (!isAllowedNavigationUrl(input.url)) throw new GinkoError('INVALID_INPUT', '书签 URL 只允许 http(s)')
    if (input.url.length > MAX_PAGE_URL_CHARS) {
      throw new GinkoError('INVALID_INPUT', `书签 URL 不能超过 ${MAX_PAGE_URL_CHARS} 字符`)
    }
  }
  const patch = {
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.url !== undefined ? { url: input.url } : {}),
  }
  const node = ctx.core.store.updateBookmarkNode(input.bookmarkId, patch, ctx.core.clock.now())
  notify(node.sessionId)
  return { node: toView(node) }
}

export function moveBookmarkNode(ctx: Context, notify: BookmarkNotify, input: CommandInput<'bookmark_move'>) {
  const before = ctx.core.store.getBookmarkNode(input.bookmarkId)
  const node = ctx.core.store.moveBookmarkNode(
    input.bookmarkId,
    {
      parentId: input.parentId,
      root: input.root,
      ...(input.position !== undefined ? { position: input.position } : {}),
      ...(input.targetScope !== undefined ? { scope: input.targetScope } : {}),
      ...(input.targetScope === 'global'
        ? { sessionId: null }
        : input.targetSessionId !== undefined
          ? { sessionId: input.targetSessionId }
          : {}),
    },
    ctx.core.clock.now(),
  )
  if (before !== null && (before.scope !== node.scope || before.sessionId !== node.sessionId)) {
    notify(before.sessionId)
  }
  notify(node.sessionId)
  return { node: toView(node) }
}

export function bindBookmarkTree(ctx: Context, notify: BookmarkNotify): void {
  ctx.capabilities.bind('bookmark_tree', (input, inv) => {
    const target = resolveBookmarkTarget(ctx, input)
    const nodes = ctx.core.store.listBookmarkTree(target)
    const activeSessionId =
      target.scope === 'session' ? target.sessionId : (ctx.windowManager.windows.get(inv.windowId)?.sessionId ?? null)
    return {
      nodes: nodes.map(toView),
      ...(inv.clientId === 'human'
        ? {
            favicons: faviconsForUrls(
              ctx.core.store,
              activeSessionId,
              nodes.map((node) => node.url),
            ),
          }
        : {}),
    }
  })
  ctx.capabilities.bind('bookmark_createFolder', (input) => createBookmarkFolder(ctx, notify, input))
  ctx.capabilities.bind('bookmark_update', (input) => updateBookmarkNode(ctx, notify, input))
  ctx.capabilities.bind('bookmark_move', (input) => moveBookmarkNode(ctx, notify, input))
  ctx.capabilities.bind('bookmark_exportHtml', (input, inv) => exportHtml(ctx, inv.windowId, input))
  ctx.shellUi.handle('bookmark_openFolderMenu', (input, inv) => showFolderMenu(ctx, inv.windowId, input))
}
