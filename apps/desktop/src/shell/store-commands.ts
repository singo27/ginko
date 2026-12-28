/**
 * 主进程下发 `UiCommand` 的统一分发器（双渲染器共用；overlay 消费 `history-reload`）。
 */
import type {
  CommandInput,
  CommandName,
  CommandOutput,
  FindStateView,
  ShellSnapshot,
  TabSummary,
  UiCommand,
} from '@ginko/desktop-contracts'
import type { PersonalDataSection, SettingsSection, UiState } from './store-types'

let uiCommandDispatchSeq = 0

export type UiCommandHost = {
  ui: UiState
  snapshot: ShellSnapshot | null
  activeTab: TabSummary | null
  find: FindStateView
  invoke: <C extends CommandName>(channel: C, payload: CommandInput<C>) => Promise<CommandOutput<C> | null>
  openIdentitySwitcher: () => Promise<void>
  selectSessionView: () => Promise<void>
  selectSettingsView: (section?: SettingsSection) => Promise<void>
  openPanel: (panel: 'downloads' | 'bookmarks' | 'history') => Promise<void>
  openPersonalDataSection: (section: PersonalDataSection) => Promise<void>
  toggleSidebarCollapsed: () => Promise<void>
}

export async function dispatchUiCommand(host: UiCommandHost, command: UiCommand): Promise<void> {
  switch (command.type) {
    case 'open-identity-switcher':
      await host.openIdentitySwitcher()
      break
    case 'open-find':
      await host.selectSessionView()
      await host.invoke('find_start', {})
      break
    case 'find-next':
      // 查找条未打开时 Cmd/Ctrl+G 不应制造一条「查找未开启」错误提示。
      if (host.find.open) await host.invoke('find_next', { forward: true })
      break
    case 'find-prev':
      if (host.find.open) await host.invoke('find_next', { forward: false })
      break
    case 'open-downloads':
      await host.openPanel('downloads')
      break
    case 'open-bookmarks':
      await host.openPanel('bookmarks')
      break
    case 'open-history':
      await host.openPanel('history')
      break
    case 'open-downloads-page':
      await host.openPersonalDataSection('downloads')
      break
    case 'open-history-page':
      await host.openPersonalDataSection('history')
      break
    case 'open-bookmarks-page':
      await host.openPersonalDataSection('bookmarks')
      break
    case 'open-settings':
      await host.selectSettingsView(command.section ?? 'pairing')
      break
    case 'open-package-install':
      host.ui.pendingPackageInstall = {
        packageId: command.packageId,
        ...(command.version === undefined ? {} : { version: command.version }),
      }
      await host.selectSettingsView('packages')
      break
    case 'open-migration':
      await host.selectSettingsView('migration')
      break
    case 'focus-address-bar':
      if (host.ui.rightView !== 'session') await host.selectSessionView()
      host.ui.addressBarFocusedAt = Date.now()
      break
    case 'new-tab':
      await host.selectSessionView()
      await host.invoke('tab_open', {})
      break
    case 'close-tab': {
      const tabId = host.activeTab?.tabId
      if (tabId !== undefined) await host.invoke('tab_close', { tabId })
      break
    }
    case 'restore-tab':
      await host.selectSessionView()
      await host.invoke('tab_restoreRecentlyClosed', {})
      break
    case 'reload':
      await host.invoke('nav_reload', {})
      break
    case 'zoom':
      await host.invoke('nav_zoom', { action: command.action })
      break
    case 'toggle-mute': {
      const tabId = host.activeTab?.tabId
      if (tabId !== undefined) await host.invoke('tab_toggleMute', { tabId })
      break
    }
    case 'toggle-sidebar':
      await host.toggleSidebarCollapsed()
      break
    case 'toggle-bookmark-bar': {
      const current = host.snapshot?.app.preferences.bookmarkBarVisible ?? false
      await host.invoke('settings_update', { patch: { bookmarkBarVisible: !current } })
      break
    }
    case 'bookmarks-manager-action':
    case 'bookmarks-manager-create':
    case 'bookmarks-manager-tree':
      host.ui.pendingBookmarkManagerCommand = { seq: (uiCommandDispatchSeq += 1), command }
      break
    case 'address-bar-edit':
      if (host.ui.rightView !== 'session') await host.selectSessionView()
      host.ui.pendingAddressBarCommand = { seq: (uiCommandDispatchSeq += 1), command }
      break
    case 'passwords-manager-action':
      host.ui.pendingPasswordManagerCommand = { seq: (uiCommandDispatchSeq += 1), command }
      break
    case 'history-reload':
      host.ui.historyReloadToken += 1
      break
    case 'omnibox-closed':
      host.ui.omniboxClosedSeq += 1
      break
  }
}
