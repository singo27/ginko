/**
 * Tier A `window-ui`：窗口几何、视图模式、浮层、决定、HTTP 认证、密码管理、通知与窗口开闭（25 条能力）。
 */
import type { Plugin } from '../../bedrock/api'
import type { CommandName } from '@ginko/desktop-contracts'
import { bindChrome } from './chrome'
import { bindHttpAuth } from './http-auth'
import { bindPasswordMenu } from './password-menu'
import { bindPasswords } from './passwords'
import { bindSurfaces } from './surfaces'

export const WINDOW_UI_CAPABILITIES: readonly CommandName[] = [
  'layout_reportViewport',
  'layout_updateWindowControls',
  'ui_setViewMode',
  'ui_setContent',
  'ui_openSurface',
  'ui_closeSurface',
  'ui_reportSurfaceMetrics',
  'ui_moveSurface',
  'ui_pointerDown',
  'ui_resolveDecision',
  'ui_submitHttpAuth',
  'password_list',
  'password_save',
  'password_update',
  'password_remove',
  'password_reveal',
  'password_resolvePrompt',
  'password_applyAutofill',
  'password_showMenu',
  'decision_listPending',
  'notice_raise',
  'notice_dismiss',
  'notice_setExpanded',
  'app_newWindow',
  'app_closeWindow',
]

export const windowUiPlugin: Plugin = {
  name: 'window-ui',
  inject: ['core', 'capabilities', 'windowManager', 'sessionHost'],
  apply(ctx) {
    bindSurfaces(ctx)
    bindHttpAuth(ctx)
    bindPasswords(ctx)
    bindPasswordMenu(ctx)
    bindChrome(ctx)
  },
}
