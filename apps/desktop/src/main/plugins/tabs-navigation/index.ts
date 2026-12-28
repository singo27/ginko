/**
 * Tier A `tabs-navigation`：标签条、人的导航查找与地址栏菜单、开发者工具、受控 page.*（39 条能力）。
 */
import type { Plugin } from '../../bedrock/api'
import type { CommandName } from '@ginko/desktop-contracts'
import { bindDevToolsCommands } from './devtools'
import { bindAddressMenu } from './address-menu'
import { bindHumanNavigation } from './human-navigation'
import { bindPageInspectAct } from './page-inspect-act'
import { bindPageNavWait } from './page-nav-wait'
import { bindPageRead } from './page-read'
import { bindTabCommands, openInOtherIdentity } from './tab-commands'

export const TABS_NAVIGATION_CAPABILITIES: readonly CommandName[] = [
  'tab_list',
  'tab_open',
  'tab_close',
  'tab_activate',
  'tab_togglePin',
  'tab_toggleMute',
  'tab_reorder',
  'tab_closeOthers',
  'tab_activateIndex',
  'tab_cycle',
  'tab_showMenu',
  'nav_showAddressMenu',
  'tab_restoreRecentlyClosed',
  'nav_go',
  'nav_back',
  'nav_forward',
  'nav_reload',
  'nav_stop',
  'nav_home',
  'nav_zoom',
  'devtools_toggle',
  'devtools_inspect',
  'find_start',
  'find_update',
  'find_next',
  'find_stop',
  'page_navigate',
  'page_back',
  'page_forward',
  'page_reload',
  'page_findInPage',
  'page_wait',
  'page_snapshot',
  'page_read',
  'page_console',
  'page_network',
  'page_screenshot',
  'page_act',
  'page_evaluate',
]

export const tabsNavigationPlugin: Plugin = {
  name: 'tabs-navigation',
  inject: ['core', 'capabilities', 'sessionHost', 'windowManager', 'projection', 'writeGateSource'],
  apply(ctx) {
    ctx.on('ginko:tab/open-in-other-identity', (url, fromSessionId) => {
      openInOtherIdentity(ctx, url, fromSessionId)
    })
    bindTabCommands(ctx)
    bindHumanNavigation(ctx)
    bindAddressMenu(ctx)
    bindDevToolsCommands(ctx)
    bindPageNavWait(ctx)
    bindPageRead(ctx)
    bindPageInspectAct(ctx)
  },
}
