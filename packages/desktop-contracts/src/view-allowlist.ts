/**
 * 每个 `viewKind` 的业务能力白名单（preload 第一层 + ControlGate 第二层同源）。
 *
 * `chrome` 放行全部人侧能力；`overlay` 精确覆盖浮层与合并通知栈内的合法交互。
 * 高频纯 UI / 几何 / 拖拽 / omnibox / 右键菜单走 `shell-ui.ts` 白名单。
 */
import type { CommandName } from './protocol'
import type { ViewKind } from './events'

/**
 * overlay 浮层与通知栈内真实合法的用户交互能力。
 * 覆盖 ToastStack / Inbox / Bookmarks / History / Downloads / Identity（含只读 `proxy_profile_list`）/
 * Pairing / Decision 全部调用点。建改删配置池仍只在 chrome 设置页。
 */
const OVERLAY_CAPABILITIES = [
  'ui_openSurface',
  'ui_closeSurface',
  'shell_reportError',
  'ui_resolveDecision',
  'ui_submitHttpAuth',
  'password_resolvePrompt',
  'password_applyAutofill',
  'decision_listPending',
  'ui_setViewMode',
  'ui_setContent',
  'notice_raise',
  'notice_dismiss',
  'notice_setExpanded',
  'confirmation_list',
  'confirmation_approve',
  'confirmation_reject',
  'lend_listRequests',
  'tab_approveLend',
  'tab_rejectLend',
  'tab_reclaim',
  'tab_open',
  'tab_activate',
  'tab_close',
  'tab_takeOver',
  'tab_startMirror',
  'tab_stopMirror',
  'find_start',
  'find_update',
  'find_next',
  'find_stop',
  'needsHuman_list',
  'needsHuman_handle',
  'bookmark_list',
  'bookmark_tree',
  'bookmark_createFolder',
  'bookmark_update',
  'bookmark_move',
  'bookmark_add',
  'bookmark_remove',
  'settings_update',
  'history_search',
  'history_clear',
  'history_remove',
  'download_list',
  'download_open',
  'download_showInFolder',
  'download_cancel',
  'download_retry',
  'download_clear',
  'permission_list',
  'permission_revoke',
  'session_list',
  'session_create',
  'session_update',
  'session_delete',
  'session_switch',
  'session_inspectExposure',
  'proxy_profile_list',
  'app_newWindow',
  'pairing_list',
  'pairing_create',
  'pairing_revoke',
  'pairing_delete',
  'pkg_store_preview',
  'pkg_install',
  'pkg_upgrade',
  'nav_go',
  'devtools_toggle',
] as const satisfies readonly CommandName[]

export const VIEW_KIND_ALLOWLIST: Record<ViewKind, ReadonlySet<string> | 'all'> = {
  chrome: 'all',
  overlay: new Set<string>(OVERLAY_CAPABILITIES),
}

export function isCapabilityAllowedForViewKind(viewKind: ViewKind, capabilityId: string): boolean {
  if (!Object.hasOwn(VIEW_KIND_ALLOWLIST, viewKind)) return false
  const allow = VIEW_KIND_ALLOWLIST[viewKind]
  if (allow === 'all') return true
  return allow.has(capabilityId)
}
