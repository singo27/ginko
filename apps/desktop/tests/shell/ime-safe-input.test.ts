/**
 * IME 输入法安全键盘守卫回归测试（modern-web-guidance `ime-safe-enter-submit` 与 `window-and-surface.md` W6）：
 * - 验证 `isImeComposing` / `onImeSafeEnter` / `onImeSafeEscape` 在 `isComposing: true` 与 `keyCode: 229` 下均阻断误触发；
 * - 源码级锁定壳层输入框不再使用无 IME 守卫的 `@keydown.enter.prevent` 或 `@keydown.esc.prevent`。
 */
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { isImeComposing, onImeSafeEnter, onImeSafeEscape } from '../../src/shell/ime'

const shellDir = join(dirname(fileURLToPath(import.meta.url)), '../../src/shell')

function walkVueFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkVueFiles(full))
    else if (entry.isFile() && full.endsWith('.vue')) out.push(full)
  }
  return out
}

function fakeKeyEvent(overrides: Partial<KeyboardEvent> & { key: string; keyCode?: number }): KeyboardEvent {
  return {
    isComposing: false,
    keyCode: 0,
    shiftKey: false,
    preventDefault: vi.fn(),
    ...overrides,
  } as unknown as KeyboardEvent
}

describe('IME 安全 Enter / Escape 键盘处理', () => {
  it('isImeComposing 同时拦截标准 isComposing 与 VK_PROCESSKEY (229)', () => {
    expect(isImeComposing({ isComposing: false, keyCode: 13 })).toBe(false)
    expect(isImeComposing({ isComposing: true, keyCode: 13 })).toBe(true)
    expect(isImeComposing({ isComposing: false, keyCode: 229 })).toBe(true)
  })

  it('onImeSafeEnter 在 IME 候选词确认阶段不阻止输入法且不触发业务提交', () => {
    const action = vi.fn()

    const composingEnter = fakeKeyEvent({ key: 'Enter', isComposing: true, keyCode: 13 })
    onImeSafeEnter(composingEnter, action)
    expect(action).not.toHaveBeenCalled()
    expect(composingEnter.preventDefault).not.toHaveBeenCalled()

    const processKeyEnter = fakeKeyEvent({ key: 'Enter', isComposing: false, keyCode: 229 })
    onImeSafeEnter(processKeyEnter, action)
    expect(action).not.toHaveBeenCalled()
    expect(processKeyEnter.preventDefault).not.toHaveBeenCalled()

    const normalEnter = fakeKeyEvent({ key: 'Enter', isComposing: false, keyCode: 13, shiftKey: true })
    onImeSafeEnter(normalEnter, action)
    expect(normalEnter.preventDefault).toHaveBeenCalledTimes(1)
    expect(action).toHaveBeenCalledWith(normalEnter)
  })

  it('onImeSafeEscape 在 IME 组合阶段保留候选框取消能力，不误关浮层或重置输入', () => {
    const action = vi.fn()

    const composingEsc = fakeKeyEvent({ key: 'Escape', isComposing: true, keyCode: 27 })
    onImeSafeEscape(composingEsc, action)
    expect(action).not.toHaveBeenCalled()
    expect(composingEsc.preventDefault).not.toHaveBeenCalled()

    const normalEsc = fakeKeyEvent({ key: 'Escape', isComposing: false, keyCode: 27 })
    onImeSafeEscape(normalEsc, action)
    expect(normalEsc.preventDefault).toHaveBeenCalledTimes(1)
    expect(action).toHaveBeenCalledWith(normalEsc)
  })

  it('全壳层 .vue 组件禁用裸 @keydown.enter.prevent / @keydown.esc.prevent', () => {
    const offenders: string[] = []
    for (const file of walkVueFiles(shellDir)) {
      const source = readFileSync(file, 'utf8')
      if (/@keydown\.(?:enter|esc)\.prevent\b/.test(source)) {
        offenders.push(relative(shellDir, file))
      }
    }
    expect(offenders).toEqual([])
  })
})
