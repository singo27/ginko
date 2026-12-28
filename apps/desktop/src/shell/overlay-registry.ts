/**
 * 浮层内容注册表：由 `SurfaceContentMap` 键静态派生，编译期穷尽。
 * 未知键不得渲染空白遮罩（R3）——回退到显式占位。
 */
import type { Component } from 'vue'
import type { SurfaceContentKey } from '@ginko/desktop-contracts'
import AgentTabsDialog from './components/dialogs/AgentTabsDialog.vue'
import BookmarkEditorDialog from './components/dialogs/BookmarkEditorDialog.vue'
import BookmarkStarDialog from './components/dialogs/BookmarkStarDialog.vue'
import BookmarksDialog from './components/dialogs/BookmarksDialog.vue'
import DecisionDialog from './components/dialogs/DecisionDialog.vue'
import DownloadsDialog from './components/dialogs/DownloadsDialog.vue'
import FindFloating from './components/dialogs/FindFloating.vue'
import HistoryDialog from './components/dialogs/HistoryDialog.vue'
import HttpAuthDialog from './components/dialogs/HttpAuthDialog.vue'
import IdentityEditor from './components/dialogs/IdentityEditor.vue'
import IdentityExposureDialog from './components/dialogs/IdentityExposureDialog.vue'
import IdentitySwitcher from './components/dialogs/IdentitySwitcher.vue'
import InboxDialog from './components/dialogs/InboxDialog.vue'
import OmniboxDropdownDialog from './components/dialogs/OmniboxDropdownDialog.vue'
import PackageInstallDialog from './components/dialogs/PackageInstallDialog.vue'
import PasswordAutofillDialog from './components/dialogs/PasswordAutofillDialog.vue'
import PasswordSaveDialog from './components/dialogs/PasswordSaveDialog.vue'
import PermissionsDialog from './components/dialogs/PermissionsDialog.vue'
import SettingsDialog from './components/dialogs/SettingsDialog.vue'
import ToolbarItemMenuDialog from './components/dialogs/ToolbarItemMenuDialog.vue'
import UnknownSurface from './components/overlay/UnknownSurface.vue'

export const SURFACE_COMPONENTS = {
  decision: DecisionDialog,
  'http-auth': HttpAuthDialog,
  'password-save': PasswordSaveDialog,
  'password-autofill': PasswordAutofillDialog,
  omnibox: OmniboxDropdownDialog,
  inbox: InboxDialog,
  find: FindFloating,
  settings: SettingsDialog,
  'identity-switcher': IdentitySwitcher,
  'identity-editor': IdentityEditor,
  'identity-exposure': IdentityExposureDialog,
  'package-install': PackageInstallDialog,
  'popover:agent-tabs': AgentTabsDialog,
  'popover:bookmarks': BookmarksDialog,
  'popover:bookmark-star': BookmarkStarDialog,
  'popover:history': HistoryDialog,
  'popover:downloads': DownloadsDialog,
  'popover:permissions': PermissionsDialog,
  'popover:toolbar-item-menu': ToolbarItemMenuDialog,
  'popover:bookmark-editor': BookmarkEditorDialog,
} as const satisfies Record<SurfaceContentKey, Component>

export function componentForSurface(key: string): Component {
  if (Object.hasOwn(SURFACE_COMPONENTS, key)) {
    return SURFACE_COMPONENTS[key as SurfaceContentKey]
  }
  return UnknownSurface
}
