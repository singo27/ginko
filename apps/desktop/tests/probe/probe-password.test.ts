/**
 * 隔离世界密码捕捉与自动填充探针单测（零 window 暴露、零 eval、受控禁闭）。
 */
import { describe, expect, it, vi } from 'vitest'
import type { PasswordPageEvent } from '@ginko/desktop-contracts'
import { installPasswordProbe } from '../../src/probe/probe-password'
import { createFakeDom } from './dom-harness'

function setupLoginDom() {
  const { document, window } = createFakeDom()
  const form = document.el('form')
  const userInput = document.el('input', {
    attrs: { type: 'text', name: 'username', autocomplete: 'username' },
    rect: { x: 40, y: 80, width: 240, height: 32 },
  })
  const pwdInput = document.el('input', {
    attrs: { type: 'password', name: 'password', autocomplete: 'current-password' },
    rect: { x: 40, y: 128, width: 240, height: 32 },
  })
  ;(userInput as unknown as { form: unknown }).form = form
  ;(pwdInput as unknown as { form: unknown }).form = form
  form.appendChild(userInput)
  form.appendChild(pwdInput)
  document.body.appendChild(form)

  // dom-harness 补齐 document / window 最小事件监听器与 readyState / top
  const docListeners = new Map<string, Set<(e: unknown) => void>>()
  const winListeners = new Map<string, Set<(e: unknown) => void>>()
  ;(document as unknown as Record<string, unknown>).readyState = 'complete'
  ;(document as unknown as Record<string, unknown>).documentElement = document.body
  ;(document as unknown as Record<string, unknown>).addEventListener = (type: string, fn: (e: unknown) => void) => {
    const set = docListeners.get(type) ?? new Set()
    set.add(fn)
    docListeners.set(type, set)
  }
  ;(document as unknown as Record<string, unknown>).removeEventListener = (type: string, fn: (e: unknown) => void) => {
    docListeners.get(type)?.delete(fn)
  }
  ;(window as unknown as Record<string, unknown>).top = window
  ;(window as unknown as Record<string, unknown>).addEventListener = (type: string, fn: (e: unknown) => void) => {
    const set = winListeners.get(type) ?? new Set()
    set.add(fn)
    winListeners.set(type, set)
  }

  const dispatchDoc = (type: string, event: Record<string, unknown>) => {
    for (const fn of docListeners.get(type) ?? []) {
      fn(event)
    }
  }

  return { document, window, form, userInput, pwdInput, dispatchDoc }
}

describe('probe-password 隔离世界捕捉与填充', () => {
  it('识别登录表单、聚焦上报坐标、支持填充且填充期间不反向触发保存捕捉', async () => {
    vi.useFakeTimers()
    try {
      const { document, window, userInput, pwdInput, dispatchDoc } = setupLoginDom()
      const events: PasswordPageEvent[] = []
      const probe = installPasswordProbe({
        document: document as unknown as Document,
        window: window as unknown as Window,
        location: { origin: 'https://login.example.com' } as Location,
        emit: (event) => events.push(event),
      })

      // 1) 微任务触发 page-ready
      await Promise.resolve()
      expect(events).toEqual([
        {
          kind: 'page-ready',
          origin: 'https://login.example.com',
          topLevel: true,
          hasPasswordField: true,
          hasEmptyCredentials: true,
        },
      ])

      // 2a) 当页面 WebContents 未获原生焦点（如用户正在地址栏输入）时，网页脚本触发 focusin 不得弹出候选框
      ;(document as unknown as { hasFocus?: () => boolean }).hasFocus = () => false
      dispatchDoc('focusin', { target: userInput, composedPath: () => [userInput] })
      expect(events).toHaveLength(1)

      // 2b) 页面获得原生焦点后聚焦账号框上报 field-focus 与输入框坐标
      ;(document as unknown as { hasFocus?: () => boolean }).hasFocus = () => true
      dispatchDoc('focusin', { target: userInput, composedPath: () => [userInput] })
      expect(events[1]).toEqual({
        kind: 'field-focus',
        origin: 'https://login.example.com',
        topLevel: true,
        fieldKind: 'username',
        anchorRect: { x: 40, y: 80, width: 240, height: 32 },
      })

      // 3) 接收 main 填充指令：写入值、派发 input/change（InputEvent.data 为 null 不泄漏明文），屏蔽反向 credentials-typed
      const inputEvents: string[] = []
      const inputEventData: Array<string | null | undefined> = []
      ;(userInput as unknown as { dispatchEvent: (e: Event) => boolean }).dispatchEvent = (e) => {
        inputEvents.push(`user:${e.type}`)
        if (e.type === 'input') inputEventData.push((e as InputEvent).data)
        return true
      }
      ;(pwdInput as unknown as { dispatchEvent: (e: Event) => boolean }).dispatchEvent = (e) => {
        inputEvents.push(`pwd:${e.type}`)
        if (e.type === 'input') inputEventData.push((e as InputEvent).data)
        return true
      }

      // 3a) 跨源 fill 指令（origin 不匹配当前 location.origin）严格拒填
      probe.handleCommand({
        kind: 'fill',
        origin: 'https://evil.example.com',
        username: 'spoof@example.com',
        password: 'leaked-secret',
        preferEmptyOnly: false,
        mode: 'manual',
      })
      expect(userInput.value).toBe('')
      expect(pwdInput.value).toBe('')

      // 3b) 接收同源 main 填充指令：写入值、派发 input/change，但屏蔽反向 credentials-typed
      probe.handleCommand({
        kind: 'fill',
        origin: 'https://login.example.com',
        username: 'alice@example.com',
        password: 'filled-secret',
        preferEmptyOnly: true,
        mode: 'auto',
      })
      expect(userInput.value).toBe('alice@example.com')
      expect(pwdInput.value).toBe('filled-secret')
      expect(inputEvents).toEqual(['user:input', 'user:change', 'pwd:input', 'pwd:change'])
      expect(inputEventData.every((d) => d === null || d === undefined)).toBe(true)

      // 填充后短暂静默窗口内即使收到 trusted input 也不反向捕捉
      dispatchDoc('input', { isTrusted: true, target: pwdInput, composedPath: () => [pwdInput] })
      vi.advanceTimersByTime(220)
      expect(events.some((e) => e.kind === 'credentials-typed')).toBe(false)

      // 4) 静默窗口过后，用户手动输入触发 credentials-typed
      vi.advanceTimersByTime(100)
      pwdInput.value = 'new-typed-password'
      dispatchDoc('input', { isTrusted: true, target: pwdInput, composedPath: () => [pwdInput] })
      vi.advanceTimersByTime(200)
      expect(events.at(-1)).toEqual({
        kind: 'credentials-typed',
        origin: 'https://login.example.com',
        username: 'alice@example.com',
        password: 'new-typed-password',
      })

      // 5) set-enabled: false（标签借出/受控）立即停用，零事件零填充
      probe.handleCommand({ kind: 'set-enabled', enabled: false })
      const countBefore = events.length
      dispatchDoc('focusin', { target: pwdInput, composedPath: () => [pwdInput] })
      pwdInput.value = 'typed-while-controlled'
      dispatchDoc('input', { isTrusted: true, target: pwdInput, composedPath: () => [pwdInput] })
      vi.advanceTimersByTime(300)
      expect(events).toHaveLength(countBefore)

      probe.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})
