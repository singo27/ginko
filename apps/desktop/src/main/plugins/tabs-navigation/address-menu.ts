/**
 * 地址栏输入框与标签栏空白区原生右键菜单（`nav_showAddressMenu`）：
 * - 地址栏：粘贴并前往 / 粘贴并搜索（经 `nav_go` 继承 I8 跨身份粘贴拦截）、剪切、复制完整网址、粘贴、全选、切换书签栏；
 * - 标签栏空白处：新建标签、恢复刚关闭的标签、收藏全部标签页、切换书签栏。
 */
import { clipboard, Menu, type BrowserWindow } from 'electron'
import type { Context } from '../../bedrock/api'
import { isAllowedNavigationUrl } from '@ginko/browser-core'

const DOMAIN_LIKE_RE =
  /^(?:https?:\/\/\S+|localhost(?::\d+)?(?:\/\S*)?|(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?(?:\/\S*)?|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}(?::\d+)?(?:\/\S*)?)$/i

export function looksLikeAddressUrl(raw: string): boolean {
  const trimmed = raw.trim()
  if (trimmed === '' || /\s/.test(trimmed)) return false
  return isAllowedNavigationUrl(trimmed) || DOMAIN_LIKE_RE.test(trimmed)
}

export function buildAddressMenuTemplate(options: {
  currentText: string
  selectedText: string
  activeUrl: string
  clipboardText: string
  bookmarkBarVisible: boolean
  actions: {
    pasteAndGo: (text: string) => void
    cutSelection: (text: string) => void
    copyText: (text: string) => void
    pasteText: (text: string) => void
    selectAll: () => void
    toggleBookmarkBar: () => void
  }
}): Electron.MenuItemConstructorOptions[] {
  const { currentText, selectedText, activeUrl, clipboardText, bookmarkBarVisible, actions } = options
  const singleLineClip = clipboardText
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 2048)
  const copyCandidate = selectedText !== '' ? selectedText : currentText !== '' ? currentText : activeUrl
  const items: Electron.MenuItemConstructorOptions[] = []

  if (singleLineClip !== '') {
    const isUrl = looksLikeAddressUrl(singleLineClip)
    const preview = singleLineClip.length > 24 ? `${singleLineClip.slice(0, 24)}…` : singleLineClip
    items.push(
      {
        label: isUrl ? '粘贴并前往' : `粘贴并搜索「${preview}」`,
        click: () => actions.pasteAndGo(singleLineClip),
      },
      { type: 'separator' },
    )
  }

  items.push(
    {
      label: '剪切',
      accelerator: 'CmdOrCtrl+X',
      enabled: selectedText !== '',
      click: () => actions.cutSelection(selectedText),
    },
    {
      label: selectedText !== '' ? '复制' : '复制完整网址',
      accelerator: 'CmdOrCtrl+C',
      enabled: copyCandidate !== '',
      click: () => actions.copyText(copyCandidate),
    },
    {
      label: '粘贴',
      accelerator: 'CmdOrCtrl+V',
      enabled: singleLineClip !== '',
      click: () => actions.pasteText(singleLineClip),
    },
    {
      label: '全选',
      accelerator: 'CmdOrCtrl+A',
      enabled: (currentText || activeUrl) !== '',
      click: () => actions.selectAll(),
    },
    { type: 'separator' },
    {
      label: bookmarkBarVisible ? '隐藏书签栏' : '显示书签栏',
      accelerator: 'CmdOrCtrl+Shift+B',
      click: () => actions.toggleBookmarkBar(),
    },
  )
  return items
}

export function buildTabstripBlankMenuTemplate(options: {
  bookmarkableTabsCount: number
  bookmarkBarVisible: boolean
  actions: {
    newTab: () => void
    restoreTab: () => void
    bookmarkAllTabs: () => void
    toggleBookmarkBar: () => void
  }
}): Electron.MenuItemConstructorOptions[] {
  const { bookmarkableTabsCount, bookmarkBarVisible, actions } = options
  return [
    { label: '新建标签页', accelerator: 'CmdOrCtrl+T', click: () => actions.newTab() },
    { label: '恢复刚关闭的标签页', accelerator: 'CmdOrCtrl+Shift+T', click: () => actions.restoreTab() },
    { type: 'separator' },
    {
      label: bookmarkableTabsCount > 0 ? `收藏全部标签页（${bookmarkableTabsCount}）` : '收藏全部标签页',
      enabled: bookmarkableTabsCount > 0,
      click: () => actions.bookmarkAllTabs(),
    },
    { type: 'separator' },
    {
      label: bookmarkBarVisible ? '隐藏书签栏' : '显示书签栏',
      accelerator: 'CmdOrCtrl+Shift+B',
      click: () => actions.toggleBookmarkBar(),
    },
  ]
}

export function bindAddressMenu(ctx: Context): void {
  ctx.capabilities.bind('nav_showAddressMenu', async (input, invocation) => {
    const windowId = invocation.windowId
    const state = ctx.windowManager.requireWindow(windowId)
    const prefs = ctx.projection.getPreferences()
    const bookmarkBarVisible = prefs.bookmarkBarVisible === true
    const run = (id: string, payload: unknown) => ctx.core.runHuman(id, payload, windowId)
    const ensureBrowse = () => {
      if (ctx.windowManager.windows.get(windowId)?.viewMode.kind !== 'browse') {
        run('ui_setViewMode', { mode: { kind: 'browse' } })
      }
    }

    if (input.target === 'tabstrip') {
      const sid = state.sessionId
      const startPage = ctx.get('startPage')
      const bookmarkableTabs =
        sid !== null
          ? (ctx.sessionHost.sessionRuntime.get(sid)?.summaries(sid) ?? []).filter(
              (t) =>
                isAllowedNavigationUrl(t.url) &&
                startPage?.isStartPageUrl(t.url) !== true &&
                startPage?.isInternalPageUrl(t.url) !== true,
            )
          : []

      const template = buildTabstripBlankMenuTemplate({
        bookmarkableTabsCount: bookmarkableTabs.length,
        bookmarkBarVisible,
        actions: {
          newTab: () => {
            ensureBrowse()
            run('tab_open', { activate: true })
          },
          restoreTab: () => {
            ensureBrowse()
            run('tab_restoreRecentlyClosed', {})
          },
          bookmarkAllTabs: () => {
            const scope = prefs.defaultBookmarkScope === 'session' && sid !== null ? 'session' : 'global'
            const sessionName = sid !== null ? (ctx.core.store.getSession(sid)?.name ?? '当前身份') : '标签组'
            const day = new Date(ctx.core.clock.now()).toISOString().slice(0, 10)
            const folderTitle = `${sessionName} · ${day}`
            void (async () => {
              let addedCount = 0
              for (const tab of bookmarkableTabs) {
                const res = await ctx.core.invokeHuman(
                  'bookmark_add',
                  {
                    scope,
                    ...(scope === 'session' && sid !== null ? { sessionId: sid } : {}),
                    root: 'toolbar',
                    folder: folderTitle,
                    title: tab.title.trim() === '' ? tab.url : tab.title.trim(),
                    url: tab.url,
                  },
                  windowId,
                )
                if (res.ok) addedCount += 1
              }
              if (addedCount > 0) {
                run('notice_raise', {
                  severity: 'info',
                  message: `已将 ${addedCount} 个标签收藏至书签栏「${folderTitle}」`,
                })
              } else {
                run('notice_raise', { severity: 'error', message: '收藏全部标签页失败' })
              }
            })().catch((error) => {
              ctx.core.onWarning('收藏全部标签页失败', {
                error: error instanceof Error ? error.message : String(error),
              })
            })
          },
          toggleBookmarkBar: () => {
            run('settings_update', { patch: { bookmarkBarVisible: !bookmarkBarVisible } })
          },
        },
      })
      Menu.buildFromTemplate(template).popup({ window: state.host.window as unknown as BrowserWindow })
      return { ok: true }
    }

    let clipboardText = ''
    try {
      clipboardText = await Promise.resolve(clipboard.readText())
    } catch {
      // 剪贴板不可用忽略
    }
    const registerCopy = (text: string) => {
      if (state.sessionId !== null && isAllowedNavigationUrl(text.trim())) {
        ctx.sessionHost.clipboard.registerCopiedUrl({ url: text.trim(), fromSessionId: state.sessionId })
      }
      clipboard.writeText(text)
    }
    const template = buildAddressMenuTemplate({
      currentText: input.currentText ?? '',
      selectedText: input.selectedText ?? '',
      activeUrl: input.activeUrl ?? '',
      clipboardText,
      bookmarkBarVisible,
      actions: {
        pasteAndGo: (text) => {
          ensureBrowse()
          run('nav_go', { input: text })
        },
        cutSelection: (text) => {
          registerCopy(text)
          ctx.windowManager.sendUiCommand(windowId, { type: 'address-bar-edit', action: 'cut' })
        },
        copyText: (text) => {
          registerCopy(text)
        },
        pasteText: (text) => {
          ctx.windowManager.sendUiCommand(windowId, { type: 'address-bar-edit', action: 'paste', text })
        },
        selectAll: () => {
          ctx.windowManager.sendUiCommand(windowId, { type: 'address-bar-edit', action: 'select-all' })
        },
        toggleBookmarkBar: () => {
          run('settings_update', { patch: { bookmarkBarVisible: !bookmarkBarVisible } })
        },
      },
    })
    Menu.buildFromTemplate(template).popup({ window: state.host.window as unknown as BrowserWindow })
    return { ok: true }
  })
}
