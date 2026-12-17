/**
 * 非 macOS 关最后一扇可见窗时，是否仍有应保活的后台受控工作。
 *
 * ③ 后台 OSR 标签与保活中的 ② / 借出 ①（`parked_keepalive`）在无可见窗口时仍需进程驻留；
 * 常规人类关窗（含 `m1:check` 退出）没有这类标签，照常 `app.quit()`。
 */
export type BackgroundWorkTab = {
  render: string
  mount: string
}

export function countSurvivingBackgroundWork(tabs: readonly BackgroundWorkTab[]): number {
  return tabs.filter((tab) => tab.render === 'background' || tab.mount === 'parked_keepalive').length
}

export function hasSurvivingBackgroundWork(tabs: readonly BackgroundWorkTab[]): boolean {
  return countSurvivingBackgroundWork(tabs) > 0
}
