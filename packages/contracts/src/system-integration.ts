/**
 * 系统托盘 / 任务栏入口与关闭行为的纯函数真源（`docs/decisions/0047`、规格 `0010`）。
 *
 * 零 `electron` / `node:` 依赖；判定表只在本文件维护，主进程薄封装不得复制分支。
 */

/** Windows JumpList / 安装包 `appId` 必须与此一致，否则任务栏分组失效。 */
export const APP_USER_MODEL_ID = 'com.ginko.browser'

export const GINKO_NEW_WINDOW_FLAG = '--ginko-new-window'
export const GINKO_OPEN_SETTINGS_FLAG = '--ginko-open-settings'

/** A：关闭到托盘后台（默认）；B：关闭最后窗口即退出。 */
export type CloseBehavior = 'tray' | 'quit'

export const DEFAULT_CLOSE_BEHAVIOR: CloseBehavior = 'tray'

export type CloseDisposition = 'allow' | 'hide' | 'confirm-background'

export type LaunchCommand = 'none' | 'new-window' | 'open-settings'

export type WindowCloseDecisionInput = {
  behavior: CloseBehavior
  quitting: boolean
  trayAvailable: boolean
  windowVisible: boolean
  visibleWindowCount: number
  hasBackgroundWork: boolean
}

/** 非法值（含缺省）回退为默认 A。 */
export function normalizeCloseBehavior(value: unknown): CloseBehavior {
  return value === 'quit' ? 'quit' : DEFAULT_CLOSE_BEHAVIOR
}

/**
 * 关闭请求判定（`0047` §2.1）：只对最后一个可见窗口分流；显式退出不走本函数。
 * 「可见」由调用方按 `isVisible() && !isMinimized()` 传入。
 */
export function decideWindowClose(input: WindowCloseDecisionInput): CloseDisposition {
  if (input.quitting) return 'allow'
  if (!input.windowVisible) return 'allow'
  if (input.visibleWindowCount > 1) return 'allow'
  if (input.behavior === 'tray' && input.trayAvailable) return 'hide'
  return input.hasBackgroundWork ? 'confirm-background' : 'allow'
}

/** JumpList / 第二实例启动参数：设置优先于新建窗口。 */
export function parseLaunchCommand(argv: readonly string[]): LaunchCommand {
  if (argv.includes(GINKO_OPEN_SETTINGS_FLAG)) return 'open-settings'
  if (argv.includes(GINKO_NEW_WINDOW_FLAG)) return 'new-window'
  return 'none'
}
