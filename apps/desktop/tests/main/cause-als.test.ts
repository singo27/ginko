/**
 * desktop 再导出与 `@ginko/control-plane` 必须共用同一个 AsyncLocalStorage 实例。
 */
import { describe, expect, it } from 'vitest'
import {
  getCurrentCause as fromControl,
  newRootCause,
  runCapabilityFrame,
  runSystemEventFrame,
} from '@ginko/control-plane'
import { getCurrentCause as fromDesktop } from '../../src/main/event/cause'

describe('因果帧跨包单一 ALS', () => {
  it('desktop 再导出与 control-plane 读到同一 store', () => {
    const cause = newRootCause(1)
    runCapabilityFrame(cause, () => {
      expect(fromDesktop()).toBe(fromControl())
      expect(fromDesktop()?.traceId).toBe(cause.traceId)
    })
    runSystemEventFrame('Fetch.requestPaused', { tabId: 'tab_a' }, () => {
      expect(fromDesktop()).toBe(fromControl())
      expect(fromDesktop()?.source).toBe('Fetch.requestPaused')
      expect(fromDesktop()?.parentEventId).toBeUndefined()
    })
  })
})
