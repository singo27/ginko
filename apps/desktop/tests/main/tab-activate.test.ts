import { describe, expect, it } from 'vitest'
import { GinkoError } from '@ginko/browser-core'
import { assertCanActivateTab } from '../../src/main/session-runtime/tab-window-binding'

describe('assertCanActivateTab', () => {
  it('可见标签允许 activate', () => {
    expect(() => assertCanActivateTab('visible')).not.toThrow()
  })

  it('后台离屏标签拒绝 activate', () => {
    try {
      assertCanActivateTab('background')
      throw new Error('应当抛出 INVALID_INPUT')
    } catch (error) {
      expect(error).toBeInstanceOf(GinkoError)
      expect((error as GinkoError).code).toBe('INVALID_INPUT')
      expect((error as GinkoError).message).toContain('后台离屏标签')
    }
  })
})
