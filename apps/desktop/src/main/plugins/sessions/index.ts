/**
 * Tier A `sessions`：身份列表 / 状态 / 创建更新删除 / 切换 / 固定排序菜单 / 暴露面自检（11 条能力）。
 */
import type { Plugin } from '@ginko/cordis'
import type { CommandName } from '@ginko/contracts'
import { bindSessionCommands } from './session-commands'

export const SESSIONS_CAPABILITIES: readonly CommandName[] = [
  'session.list',
  'session.status',
  'session.setAllowEvaluate',
  'session.create',
  'session.update',
  'session.delete',
  'session.switch',
  'session.togglePin',
  'session.reorder',
  'session.showMenu',
  'session.inspectExposure',
]

export const sessionsPlugin: Plugin = {
  name: 'sessions',
  inject: ['core', 'capabilities', 'sessionHost', 'windowManager', 'proxyResolver'],
  apply(ctx) {
    bindSessionCommands(ctx)
  },
}
