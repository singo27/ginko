/** 关闭策略主进程薄封装：可见性、空闲退出与托盘判定边界。 */
import { describe, expect, it } from 'vitest'
import { shouldQuitWhenIdle, isWindowOsVisible } from '../../src/main/bedrock/window-close-policy'

describe('shouldQuitWhenIdle', () => {
  const base = {
    quitting: false,
    selfTest: false,
    windowCount: 0,
    closeBehavior: 'tray' as const,
    trayAvailable: true,
    isDarwin: false,
    hasBackgroundWork: false,
  }

  it('自测 / 退出中 / 仍有窗口不退出', () => {
    expect(shouldQuitWhenIdle({ ...base, selfTest: true })).toBe(false)
    expect(shouldQuitWhenIdle({ ...base, quitting: true })).toBe(false)
    expect(shouldQuitWhenIdle({ ...base, windowCount: 1 })).toBe(false)
  })

  it('B 覆盖 macOS 惯例与后台任务，窗口数为 0 即退出', () => {
    expect(shouldQuitWhenIdle({ ...base, closeBehavior: 'quit', isDarwin: true, hasBackgroundWork: true })).toBe(true)
  })

  it('A 维持既有：macOS 驻留、后台保活挡住退出', () => {
    expect(shouldQuitWhenIdle({ ...base, isDarwin: true })).toBe(false)
    expect(shouldQuitWhenIdle({ ...base, hasBackgroundWork: true })).toBe(false)
    expect(shouldQuitWhenIdle(base)).toBe(true)
  })

  it('托盘不可用时 A 按 B 退出，避免无窗口无托盘驻留', () => {
    expect(shouldQuitWhenIdle({ ...base, trayAvailable: false, isDarwin: true, hasBackgroundWork: true })).toBe(true)
  })
})

describe('isWindowOsVisible', () => {
  it('最小化窗口不计入可见', () => {
    expect(isWindowOsVisible({ isVisible: () => true, isMinimized: () => false })).toBe(true)
    expect(isWindowOsVisible({ isVisible: () => true, isMinimized: () => true })).toBe(false)
    expect(isWindowOsVisible({ isVisible: () => false, isMinimized: () => false })).toBe(false)
  })
})
