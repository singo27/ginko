/**
 * Tier A `window-ui`：窗口几何、视图模式、浮层、决定、HTTP 认证、通知与窗口开闭（17 条能力）。
 */
import type { Plugin } from '@ginko/cordis'
import type { CommandName } from '@ginko/contracts'
import { bindChrome } from './chrome'
import { bindHttpAuth } from './http-auth'
import { bindPasswords } from './passwords'
import { bindSurfaces } from './surfaces'

export const WINDOW_UI_CAPABILITIES: readonly CommandName[] = [
  'layout.reportViewport',
  'layout.updateWindowControls',
  'ui.setViewMode',
  'ui.setContent',
  'ui.openSurface',
  'ui.closeSurface',
  'ui.reportSurfaceMetrics',
  'ui.moveSurface',
  'ui.pointerDown',
  'ui.resolveDecision',
  'ui.submitHttpAuth',
  'password.list',
  'password.save',
  'password.update',
  'password.remove',
  'password.reveal',
  'password.resolvePrompt',
  'password.applyAutofill',
  'decision.listPending',
  'notice.raise',
  'notice.dismiss',
  'notice.setExpanded',
  'app.newWindow',
  'app.closeWindow',
]

export const windowUiPlugin: Plugin = {
  name: 'window-ui',
  inject: ['core', 'capabilities', 'windowManager', 'sessionHost'],
  apply(ctx) {
    bindSurfaces(ctx)
    bindHttpAuth(ctx)
    bindPasswords(ctx)
    bindChrome(ctx)
  },
}
