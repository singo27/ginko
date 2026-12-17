/** 关闭行为默认值、归一化与 `decideWindowClose()` 判定矩阵。 */
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_CLOSE_BEHAVIOR,
  decideWindowClose,
  normalizeCloseBehavior,
  parseLaunchCommand,
  type WindowCloseDecisionInput,
} from '../src/system-integration'

function input(patch: Partial<WindowCloseDecisionInput> = {}): WindowCloseDecisionInput {
  return {
    behavior: 'tray',
    quitting: false,
    trayAvailable: true,
    windowVisible: true,
    visibleWindowCount: 1,
    hasBackgroundWork: false,
    ...patch,
  }
}

describe('关闭行为契约', () => {
  it('默认 A（托盘后台），非法值回退默认', () => {
    expect(DEFAULT_CLOSE_BEHAVIOR).toBe('tray')
    expect(normalizeCloseBehavior('tray')).toBe('tray')
    expect(normalizeCloseBehavior('quit')).toBe('quit')
    expect(normalizeCloseBehavior(undefined)).toBe('tray')
    expect(normalizeCloseBehavior('hide')).toBe('tray')
    expect(normalizeCloseBehavior(null)).toBe('tray')
  })

  it('判定表：退出中 / 不可见 / 非最后可见窗口一律放行', () => {
    expect(decideWindowClose(input({ quitting: true, hasBackgroundWork: true }))).toBe('allow')
    expect(decideWindowClose(input({ windowVisible: false }))).toBe('allow')
    expect(decideWindowClose(input({ visibleWindowCount: 2 }))).toBe('allow')
    expect(decideWindowClose(input({ visibleWindowCount: 3, behavior: 'quit', hasBackgroundWork: true }))).toBe('allow')
  })

  it('A 且托盘可用：最后可见窗口隐藏', () => {
    expect(decideWindowClose(input())).toBe('hide')
    expect(decideWindowClose(input({ hasBackgroundWork: true }))).toBe('hide')
  })

  it('A 但托盘不可用：按 B 回退', () => {
    expect(decideWindowClose(input({ trayAvailable: false }))).toBe('allow')
    expect(decideWindowClose(input({ trayAvailable: false, hasBackgroundWork: true }))).toBe('confirm-background')
  })

  it('B：无后台任务放行，有后台任务先确认', () => {
    expect(decideWindowClose(input({ behavior: 'quit' }))).toBe('allow')
    expect(decideWindowClose(input({ behavior: 'quit', hasBackgroundWork: true }))).toBe('confirm-background')
  })

  it('启动参数：设置优先于新建窗口', () => {
    expect(parseLaunchCommand(['electron', '.'])).toBe('none')
    expect(parseLaunchCommand(['ginko', '--ginko-new-window'])).toBe('new-window')
    expect(parseLaunchCommand(['ginko', '--ginko-open-settings'])).toBe('open-settings')
    expect(parseLaunchCommand(['ginko', '--ginko-new-window', '--ginko-open-settings'])).toBe('open-settings')
  })
})
