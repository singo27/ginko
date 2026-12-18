/**
 * IME 输入法组合态安全键盘判定（对齐 modern-web-guidance `ime-safe-enter-submit` 与 `window-and-surface.md` W6）：
 * - `event.isComposing`：标准组合态标志；
 * - `event.keyCode === 229`（`VK_PROCESSKEY`）：兼容候选词确认瞬间 `compositionend` 早于 `keydown` 的时序边界。
 */
export function isImeComposing(event: { isComposing?: boolean | undefined; keyCode?: number | undefined }): boolean {
  return event.isComposing === true || event.keyCode === 229
}

/** 单行输入框 IME 安全回车提交：组合选词期间放行给输入法，非组合态阻止默认行为并执行回调。 */
export function onImeSafeEnter(event: KeyboardEvent, action: (event: KeyboardEvent) => void): void {
  if (event.key !== 'Enter' || isImeComposing(event)) return
  event.preventDefault()
  action(event)
}

/** 输入框 IME 安全 Escape 处理（守 W6：组合选词期间按 Esc 仅取消候选词，不关闭浮层或重置输入）。 */
export function onImeSafeEscape(event: KeyboardEvent, action: (event: KeyboardEvent) => void): void {
  if (event.key !== 'Escape' || isImeComposing(event)) return
  event.preventDefault()
  action(event)
}
