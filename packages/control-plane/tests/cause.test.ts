/**
 * 因果帧 AsyncLocalStorage：单一实例、source 不污染 parentEventId。
 */
import { describe, expect, it } from 'vitest'
import { getCurrentCause, newRootCause, runCapabilityFrame, runSystemEventFrame } from '../src/cause'

describe('cause AsyncLocalStorage', () => {
  it('runSystemEventFrame 把源名写入 source，不占用 parentEventId', () => {
    const seen = runSystemEventFrame('will-download', { sessionId: 'ses_a' }, () => getCurrentCause())
    expect(seen?.source).toBe('will-download')
    expect(seen?.parentEventId).toBeUndefined()
    expect(seen?.traceId).toBe(seen?.callId)
  })

  it('runCapabilityFrame 与 getCurrentCause 共用同一 store', () => {
    const cause = newRootCause(1)
    runCapabilityFrame(cause, () => {
      expect(getCurrentCause()?.traceId).toBe(cause.traceId)
      expect(getCurrentCause()?.callId).toBe(cause.callId)
    })
    expect(getCurrentCause()).toBeUndefined()
  })
})
