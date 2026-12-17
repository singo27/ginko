/**
 * Tier A `tabs-navigation`：标签条、人的导航查找、开发者工具、受控 page.*（38 条能力）。
 */
import type { Plugin } from '@ginko/cordis'
import type { CommandName } from '@ginko/contracts'
import { bindDevToolsCommands } from './devtools'
import { bindHumanNavigation } from './human-navigation'
import { bindPageInspectAct } from './page-inspect-act'
import { bindPageNavWait } from './page-nav-wait'
import { bindPageRead } from './page-read'
import { bindTabCommands, openInOtherIdentity } from './tab-commands'

export const TABS_NAVIGATION_CAPABILITIES: readonly CommandName[] = [
  'tab.list',
  'tab.open',
  'tab.close',
  'tab.activate',
  'tab.togglePin',
  'tab.toggleMute',
  'tab.reorder',
  'tab.closeOthers',
  'tab.activateIndex',
  'tab.cycle',
  'tab.showMenu',
  'tab.restoreRecentlyClosed',
  'nav.go',
  'nav.back',
  'nav.forward',
  'nav.reload',
  'nav.stop',
  'nav.home',
  'nav.zoom',
  'devtools.toggle',
  'devtools.inspect',
  'find.start',
  'find.update',
  'find.next',
  'find.stop',
  'page.navigate',
  'page.back',
  'page.forward',
  'page.reload',
  'page.findInPage',
  'page.wait',
  'page.snapshot',
  'page.read',
  'page.console',
  'page.network',
  'page.screenshot',
  'page.act',
  'page.evaluate',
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
    bindDevToolsCommands(ctx)
    bindPageNavWait(ctx)
    bindPageRead(ctx)
    bindPageInspectAct(ctx)
  },
}
