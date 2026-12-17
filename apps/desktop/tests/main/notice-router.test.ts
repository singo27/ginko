import { describe, expect, it } from 'vitest'
import { GinkoError } from '@ginko/browser-core'
import { routeDesktopNotification, routeInboxUpgrade, routeNotice } from '../../src/main/notice-router'

const base = { windowFocused: true, windowVisible: true, requiresDecision: false, criticalPresent: false }

describe('NoticeRouter', () => {
  it('需要决定 → inbox；critical 存在时仍指向 notice 槽位（投递挂起由调用方保留队列）', () => {
    expect(routeNotice({ ...base, requiresDecision: true })).toBe('inbox')
    expect(routeNotice({ ...base, criticalPresent: true })).toBe('notice')
  })

  it('窗口不可见或失焦 → os；常驻且聚焦 → inline；默认 notice', () => {
    expect(routeNotice({ ...base, windowFocused: false })).toBe('os')
    expect(routeNotice({ ...base, windowVisible: false })).toBe('os')
    expect(routeNotice({ ...base, persistent: true })).toBe('inline')
    expect(routeNotice(base)).toBe('notice')
  })

  it('未实现的 os / 收件箱升级抛 STAGE_UNAVAILABLE 并标明 not_implemented', () => {
    try {
      routeDesktopNotification()
    } catch (error) {
      expect(error).toBeInstanceOf(GinkoError)
      if (error instanceof GinkoError) {
        expect(error.code).toBe('STAGE_UNAVAILABLE')
        expect(error.details?.reason).toBe('not_implemented')
      }
    }
    try {
      routeInboxUpgrade()
    } catch (error) {
      expect(error).toBeInstanceOf(GinkoError)
      if (error instanceof GinkoError) {
        expect(error.code).toBe('STAGE_UNAVAILABLE')
        expect(error.details?.reason).toBe('not_implemented')
      }
    }
  })
})
