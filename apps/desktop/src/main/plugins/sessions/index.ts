/**
 * Tier A `sessions`：身份列表 / 状态 / 创建更新删除 / 切换 / 固定排序菜单 / 暴露面自检（11 条能力）。
 */
import type { Plugin } from '../../bedrock/api'
import type { CommandName } from '@ginko/desktop-contracts'
import { bindSessionCommands } from './session-commands'

export const SESSIONS_CAPABILITIES: readonly CommandName[] = [
  'session_list',
  'session_status',
  'session_setAllowEvaluate',
  'session_create',
  'session_update',
  'session_delete',
  'session_switch',
  'session_togglePin',
  'session_reorder',
  'session_showMenu',
  'session_inspectExposure',
]

export const sessionsPlugin: Plugin = {
  name: 'sessions',
  inject: ['core', 'capabilities', 'sessionHost', 'windowManager', 'proxyResolver'],
  apply(ctx) {
    bindSessionCommands(ctx)
  },
}
