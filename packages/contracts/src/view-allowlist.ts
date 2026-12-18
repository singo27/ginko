/**
 * 每个 `viewKind` 的能力白名单（preload 第一层 + ControlGate 第二层同源）。
 *
 * 权威出处：`docs/design/01-browser/window-and-surface.md` §9。
 *
 * `chrome` 放行全部人侧能力；`notice` 只允许关闭 / 展开提示与上报渲染异常；`overlay` 精确覆盖浮层内真实交互。
 */
import type { CommandName } from './protocol'
import type { ViewKind } from './events'

const NOTICE_CAPABILITIES = [
  'notice.dismiss',
  'notice.setExpanded',
  'shell.reportError',
] as const satisfies readonly CommandName[]

/**
 * overlay 浮层内真实合法的用户交互能力。
 * 覆盖 Inbox / Bookmarks / History / Downloads / Identity（含只读 `proxy.profile.list`）/
 * Pairing / Decision 全部调用点。建改删配置池仍只在 chrome 设置页。
 */
const OVERLAY_CAPABILITIES = [
  'ui.openSurface',
  'ui.closeSurface',
  'shell.reportError',
  'ui.reportSurfaceMetrics',
  'ui.moveSurface',
  'ui.resolveDecision',
  'ui.submitHttpAuth',
  'password.resolvePrompt',
  'password.applyAutofill',
  'decision.listPending',
  'ui.pointerDown',
  'ui.setViewMode',
  'ui.setContent',
  'notice.raise',
  'confirmation.list',
  'confirmation.approve',
  'confirmation.reject',
  'lend.listRequests',
  'tab.approveLend',
  'tab.rejectLend',
  'tab.reclaim',
  'tab.open',
  'tab.activate',
  'tab.close',
  'tab.takeOver',
  'tab.startMirror',
  'tab.stopMirror',
  'find.start',
  'find.update',
  'find.next',
  'find.stop',
  'needsHuman.list',
  'needsHuman.handle',
  'bookmark.list',
  'bookmark.tree',
  'bookmark.createFolder',
  'bookmark.add',
  'bookmark.remove',
  'settings.update',
  'history.search',
  'history.clear',
  'history.remove',
  'download.list',
  'download.open',
  'download.showInFolder',
  'download.cancel',
  'download.retry',
  'download.clear',
  'permission.list',
  'permission.revoke',
  'session.list',
  'session.create',
  'session.update',
  'session.delete',
  'session.switch',
  'session.inspectExposure',
  'proxy.profile.list',
  'app.newWindow',
  'pairing.list',
  'pairing.create',
  'pairing.revoke',
  'pairing.delete',
  'nav.go',
  'devtools.toggle',
] as const satisfies readonly CommandName[]

export const VIEW_KIND_ALLOWLIST: Record<ViewKind, ReadonlySet<string> | 'all'> = {
  chrome: 'all',
  overlay: new Set<string>(OVERLAY_CAPABILITIES),
  notice: new Set<string>(NOTICE_CAPABILITIES),
}

export function isCapabilityAllowedForViewKind(viewKind: ViewKind, capabilityId: string): boolean {
  if (!Object.hasOwn(VIEW_KIND_ALLOWLIST, viewKind)) return false
  const allow = VIEW_KIND_ALLOWLIST[viewKind]
  if (allow === 'all') return true
  return allow.has(capabilityId)
}
