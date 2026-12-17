/**
 * 通知路由：inline / notice 两档落地；os / 收件箱升级返回 NOT_IMPLEMENTED 桩。
 *
 * 权威出处：`docs/design/01-browser/window-and-surface.md` §7.2。
 */
import { GinkoError } from '@ginko/browser-core'

export type NoticeRoute = 'inline' | 'notice' | 'os' | 'inbox'

export type NoticeRouterInput = {
  windowFocused: boolean
  windowVisible: boolean
  requiresDecision: boolean
  criticalPresent: boolean
  /** 常驻 / 需持续处理 → inline 条幅。 */
  persistent?: boolean
}

export function routeNotice(input: NoticeRouterInput): NoticeRoute {
  if (input.requiresDecision) return 'inbox'
  if (input.criticalPresent) return 'notice'
  if (!input.windowVisible || !input.windowFocused) return 'os'
  if (input.persistent === true) return 'inline'
  return 'notice'
}

export function routeDesktopNotification(): never {
  throw new GinkoError('STAGE_UNAVAILABLE', '桌面通知（os）投递面尚未实现（NOT_IMPLEMENTED）', {
    reason: 'not_implemented',
  })
}

export function routeInboxUpgrade(): never {
  throw new GinkoError('STAGE_UNAVAILABLE', '收件箱升级投递面尚未实现（NOT_IMPLEMENTED）', {
    reason: 'not_implemented',
  })
}
