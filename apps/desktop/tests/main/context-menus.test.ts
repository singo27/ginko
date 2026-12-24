/**
 * 壳层全局原生右键菜单模板单测：
 * 覆盖书签（书签栏/书签管理器/气泡 + 多级移入文件夹防环）、地址栏（粘贴并前往/搜索）、标签栏空白处、浏览历史、下载记录与密码管理。
 */
import { describe, expect, it, vi } from 'vitest'
import type { BookmarkNode } from '@ginko/browser-core'
import {
  buildBookmarkContextMenuTemplate,
  buildMoveToFolderSubmenu,
  type BookmarkContextMenuActions,
} from '../../src/main/plugins/bookmarks/context-menu'
import { buildDownloadMenuTemplate } from '../../src/main/plugins/downloads/commands'
import { buildHistoryMenuTemplate } from '../../src/main/plugins/history'
import {
  buildAddressMenuTemplate,
  buildTabstripBlankMenuTemplate,
  looksLikeAddressUrl,
} from '../../src/main/plugins/tabs-navigation/address-menu'
import { buildPasswordMenuTemplate } from '../../src/main/plugins/window-ui/password-menu'

function makeBookmarkNode(
  partial: Partial<BookmarkNode> & Pick<BookmarkNode, 'id' | 'parentId' | 'kind' | 'title'>,
): BookmarkNode {
  return {
    scope: 'global',
    sessionId: null,
    root: 'toolbar',
    url: null,
    position: 0,
    createdAt: 1000,
    updatedAt: 1000,
    ...partial,
  }
}

function makeBookmarkActions(): BookmarkContextMenuActions {
  return {
    openCurrentTab: vi.fn(),
    openNewTab: vi.fn(),
    openManyNewTabs: vi.fn(),
    openInOtherSession: vi.fn(),
    copyUrl: vi.fn(),
    editNode: vi.fn(),
    revealNode: vi.fn(),
    createAt: vi.fn(),
    bookmarkActiveTabAt: vi.fn(),
    pasteUrlBookmarkAt: vi.fn(),
    moveToFolder: vi.fn(),
    moveToOtherScope: vi.fn(),
    deleteNode: vi.fn(),
    openBookmarksManager: vi.fn(),
    hideBookmarkBar: vi.fn(),
    managerTreeAction: vi.fn(),
  }
}

describe('书签原生右键菜单与多级移入文件夹模板', () => {
  it('buildMoveToFolderSubmenu 区分叶子文件夹直点与含子文件夹父级「移入」，且排除自身与子孙防环', () => {
    const folderA = makeBookmarkNode({ id: 'fld_a', parentId: '', kind: 'folder', title: '工作台', position: 0 })
    const folderChild = makeBookmarkNode({
      id: 'fld_a_child',
      parentId: 'fld_a',
      kind: 'folder',
      title: '二级目录',
      position: 0,
    })
    const folderB = makeBookmarkNode({ id: 'fld_b', parentId: '', kind: 'folder', title: '参考资料', position: 1 })
    const folderOther = makeBookmarkNode({
      id: 'fld_other',
      parentId: '',
      root: 'other',
      kind: 'folder',
      title: '归档',
      position: 0,
    })
    const urlNode = makeBookmarkNode({
      id: 'bm_1',
      parentId: 'fld_a',
      kind: 'url',
      title: 'Ginko',
      url: 'https://ginko.tapi.fun',
    })
    const tree = [folderA, folderChild, folderB, folderOther, urlNode]
    const moves: Array<{ root: 'toolbar' | 'other'; parentId: string }> = []

    const urlMoveMenu = buildMoveToFolderSubmenu({
      node: urlNode,
      scopeNodes: tree,
      onMove: (root, parentId) => moves.push({ root, parentId }),
    })

    // 含子目录的 fld_a 生成 submenu，首项为「✓ 当前位于「工作台」」且禁用，子项为「二级目录」可点击
    const fldAEntry = urlMoveMenu.find((item) => item.label === '工作台')
    expect(fldAEntry?.submenu).toBeDefined()
    const fldASub = fldAEntry!.submenu as Electron.MenuItemConstructorOptions[]
    expect(fldASub[0]?.label).toContain('当前位于「工作台」')
    expect(fldASub[0]?.enabled).toBe(false)
    const childEntry = fldASub.find((item) => item.label === '二级目录')
    expect(childEntry?.enabled).toBe(true)
    childEntry?.click?.({} as never, undefined, {} as never)
    expect(moves).toEqual([{ root: 'toolbar', parentId: 'fld_a_child' }])

    // 移动文件夹 fld_a 时，自身与后代 fld_a_child 均不出现在候选目录树中
    const folderMoveMenu = buildMoveToFolderSubmenu({
      node: folderA,
      scopeNodes: tree,
      onMove: () => {},
    })
    const labels = folderMoveMenu.map((item) => item.label)
    expect(labels).not.toContain('工作台')
    expect(labels).toContain('参考资料')
    expect(labels).toContain('归档')
  })

  it('网址书签在搜索结果与气泡下暴露定位菜单，复制链接传递正确身份来源，支持跨身份打开', () => {
    const actions = makeBookmarkActions()
    const node = makeBookmarkNode({
      id: 'bm_shop',
      scope: 'session',
      sessionId: 'ses_1',
      parentId: 'fld_1',
      kind: 'url',
      title: '后台首页',
      url: 'https://example.com/dashboard',
    })
    const menu = buildBookmarkContextMenuTemplate({
      input: { surface: 'manager', target: 'node', bookmarkId: 'bm_shop', inSearch: true },
      node,
      scopeNodes: [node],
      activeSession: { id: 'ses_1', name: '主账号' },
      otherSessions: [{ id: 'ses_2', name: '副账号' }],
      canBookmarkActiveTab: true,
      clipboardUrl: null,
      actions,
    })

    expect(menu.some((item) => item.label === '在其他身份中打开')).toBe(true)
    const revealItem = menu.find((item) => item.label === '在所在文件夹中显示')
    expect(revealItem).toBeDefined()
    revealItem?.click?.({} as never, undefined, {} as never)
    expect(actions.revealNode).toHaveBeenCalledWith(node)

    const copyItem = menu.find((item) => item.label === '复制链接地址')
    copyItem?.click?.({} as never, undefined, {} as never)
    expect(actions.copyUrl).toHaveBeenCalledWith('https://example.com/dashboard', 'ses_1')
  })

  it('非空文件夹右键展示后代计数与批量打开，书签栏空白处展示粘贴网址、书签管理器与隐藏书签栏', () => {
    const actions = makeBookmarkActions()
    const folder = makeBookmarkNode({ id: 'fld_main', parentId: '', kind: 'folder', title: '常用' })
    const child1 = makeBookmarkNode({
      id: 'bm_a',
      parentId: 'fld_main',
      kind: 'url',
      title: 'A',
      url: 'https://a.example.com',
      position: 0,
    })
    const child2 = makeBookmarkNode({
      id: 'bm_b',
      parentId: 'fld_main',
      kind: 'url',
      title: 'B',
      url: 'https://b.example.com',
      position: 1,
    })
    const folderMenu = buildBookmarkContextMenuTemplate({
      input: { surface: 'bar', target: 'node', bookmarkId: 'fld_main' },
      node: folder,
      scopeNodes: [folder, child1, child2],
      activeSession: { id: 'ses_1', name: '店长号' },
      otherSessions: [],
      canBookmarkActiveTab: true,
      clipboardUrl: 'https://clip.example.com',
      actions,
    })
    expect(folderMenu.some((item) => item.label === '全部在新标签页打开（2）')).toBe(true)
    expect(folderMenu.some((item) => item.label === '在此收藏当前页')).toBe(true)
    expect(folderMenu.some((item) => item.label === '粘贴网址到此文件夹')).toBe(true)
    const delItem = folderMenu.find((item) => item.label === '删除文件夹（含 2 项）…')
    expect(delItem).toBeDefined()
    delItem?.click?.({} as never, undefined, {} as never)
    expect(actions.deleteNode).toHaveBeenCalledWith(folder, 2)

    const blankMenu = buildBookmarkContextMenuTemplate({
      input: { surface: 'bar', target: 'blank', scope: 'global', root: 'toolbar' },
      node: null,
      scopeNodes: [],
      activeSession: { id: 'ses_1', name: '店长号' },
      otherSessions: [],
      canBookmarkActiveTab: true,
      clipboardUrl: 'https://clip.example.com/page',
      actions,
    })
    expect(blankMenu.map((item) => item.label)).toEqual(
      expect.arrayContaining([
        '收藏当前页到书签栏',
        '添加书签…',
        '新建文件夹…',
        '粘贴网址为书签',
        '书签管理器…',
        '隐藏书签栏',
      ]),
    )

    const popoverBlankMenu = buildBookmarkContextMenuTemplate({
      input: { surface: 'popover', target: 'blank', scope: 'global', root: 'toolbar' },
      node: null,
      scopeNodes: [],
      activeSession: { id: 'ses_1', name: '店长号' },
      otherSessions: [],
      canBookmarkActiveTab: false,
      clipboardUrl: null,
      actions,
    })
    expect(popoverBlankMenu.map((item) => item.label)).toEqual(['在此添加书签…', '在此新建文件夹…'])
    expect(popoverBlankMenu.at(-1)?.type).not.toBe('separator')
  })
})

describe('地址栏、标签栏空白处与历史/下载/密码右键菜单模板', () => {
  it('地址栏智能区分「粘贴并前往」与「粘贴并搜索」，未聚焦态支持一键复制完整网址', () => {
    expect(looksLikeAddressUrl('https://ginko.tapi.fun/docs')).toBe(true)
    expect(looksLikeAddressUrl('github.com/google')).toBe(true)
    expect(looksLikeAddressUrl('localhost:3000/api')).toBe(true)
    expect(looksLikeAddressUrl('如何优化浏览器右键体验')).toBe(false)

    const pasteAndGo = vi.fn()
    const copyText = vi.fn()
    const urlClipMenu = buildAddressMenuTemplate({
      currentText: '',
      selectedText: '',
      activeUrl: 'https://ginko.tapi.fun/store',
      clipboardText: 'https://example.org/hello',
      bookmarkBarVisible: false,
      actions: {
        pasteAndGo,
        cutSelection: vi.fn(),
        copyText,
        pasteText: vi.fn(),
        selectAll: vi.fn(),
        toggleBookmarkBar: vi.fn(),
      },
    })
    expect(urlClipMenu[0]?.label).toBe('粘贴并前往')
    urlClipMenu[0]?.click?.({} as never, undefined, {} as never)
    expect(pasteAndGo).toHaveBeenCalledWith('https://example.org/hello')

    const copyFullItem = urlClipMenu.find((item) => item.label === '复制完整网址')
    expect(copyFullItem?.enabled).toBe(true)
    copyFullItem?.click?.({} as never, undefined, {} as never)
    expect(copyText).toHaveBeenCalledWith('https://ginko.tapi.fun/store')

    const searchClipMenu = buildAddressMenuTemplate({
      currentText: 'https://ginko.tapi.fun',
      selectedText: 'ginko',
      activeUrl: 'https://ginko.tapi.fun',
      clipboardText: 'vue 3 composition api',
      bookmarkBarVisible: true,
      actions: {
        pasteAndGo: vi.fn(),
        cutSelection: vi.fn(),
        copyText: vi.fn(),
        pasteText: vi.fn(),
        selectAll: vi.fn(),
        toggleBookmarkBar: vi.fn(),
      },
    })
    expect(searchClipMenu[0]?.label).toBe('粘贴并搜索「vue 3 composition api」')
    expect(searchClipMenu.some((item) => item.label === '复制')).toBe(true)
    expect(searchClipMenu.some((item) => item.label === '隐藏书签栏')).toBe(true)
  })

  it('标签栏空白处右键支持新建、恢复与收藏全部标签页', () => {
    const bookmarkAllTabs = vi.fn()
    const menu = buildTabstripBlankMenuTemplate({
      bookmarkableTabsCount: 4,
      bookmarkBarVisible: true,
      actions: {
        newTab: vi.fn(),
        restoreTab: vi.fn(),
        bookmarkAllTabs,
        toggleBookmarkBar: vi.fn(),
      },
    })
    const item = menu.find((entry) => entry.label === '收藏全部标签页（4）')
    expect(item?.enabled).toBe(true)
    item?.click?.({} as never, undefined, {} as never)
    expect(bookmarkAllTabs).toHaveBeenCalledTimes(1)
  })

  it('历史、下载与密码右键菜单按条目状态精确启停动作', () => {
    const historyMenu = buildHistoryMenuTemplate({
      url: 'https://docs.example.com',
      otherSessions: [{ id: 'ses_b', name: '测试身份' }],
      actions: {
        openCurrent: vi.fn(),
        openNewTab: vi.fn(),
        openInOtherSession: vi.fn(),
        copyUrl: vi.fn(),
        bookmarkUrl: vi.fn(),
        removeEntry: vi.fn(),
      },
    })
    expect(historyMenu.map((i) => i.label)).toEqual(
      expect.arrayContaining([
        '在当前标签打开',
        '在新标签页打开',
        '在后台新标签页打开',
        '在其他身份中打开',
        '复制链接地址',
        '收藏到书签栏',
        '删除此条记录',
      ]),
    )

    const interruptedDownloadMenu = buildDownloadMenuTemplate({
      record: { id: 'dl_1', state: 'interrupted', savePath: '/tmp/a.zip', url: 'https://cdn.example.com/a.zip' },
      actions: {
        openFile: vi.fn(),
        showInFolder: vi.fn(),
        cancelDownload: vi.fn(),
        retryDownload: vi.fn(),
        copyPath: vi.fn(),
        copyUrl: vi.fn(),
        openSourceUrl: vi.fn(),
      },
    })
    expect(interruptedDownloadMenu.find((i) => i.label === '打开文件')?.enabled).toBe(false)
    expect(interruptedDownloadMenu.some((i) => i.label === '重新下载')).toBe(true)

    const pwdMenu = buildPasswordMenuTemplate({
      item: {
        credentialId: 'cred_1',
        scope: 'global',
        sessionId: null,
        origin: 'https://login.example.com',
        username: 'alice@example.com',
        createdAt: 1,
        updatedAt: 1,
      },
      available: true,
      revealed: false,
      activeSession: { id: 'ses_1', name: '工作号' },
      actions: {
        copyUsername: vi.fn(),
        copyPassword: vi.fn(),
        toggleReveal: vi.fn(),
        openOrigin: vi.fn(),
        copyOrigin: vi.fn(),
        editItem: vi.fn(),
        moveScope: vi.fn(),
        deleteItem: vi.fn(),
      },
    })
    expect(pwdMenu.map((i) => i.label)).toEqual(
      expect.arrayContaining([
        '复制账号',
        '复制密码',
        '查看明文密码',
        '打开网站',
        '编辑密码…',
        '移到身份「工作号」',
        '删除密码…',
      ]),
    )
  })
})
