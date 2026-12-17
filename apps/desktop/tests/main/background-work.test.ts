import { describe, expect, it } from 'vitest'
import { countSurvivingBackgroundWork, hasSurvivingBackgroundWork } from '../../src/main/background-work'

describe('hasSurvivingBackgroundWork', () => {
  it('常规人类标签不阻止退出', () => {
    expect(hasSurvivingBackgroundWork([{ render: 'visible', mount: 'active_in_window' }])).toBe(false)
    expect(hasSurvivingBackgroundWork([])).toBe(false)
    expect(hasSurvivingBackgroundWork([{ render: 'visible', mount: 'detached_idle' }])).toBe(false)
    expect(countSurvivingBackgroundWork([{ render: 'visible', mount: 'active_in_window' }])).toBe(0)
  })

  it('后台 OSR 或保活中的可见标签应阻止退出', () => {
    expect(hasSurvivingBackgroundWork([{ render: 'background', mount: 'detached_idle' }])).toBe(true)
    expect(hasSurvivingBackgroundWork([{ render: 'visible', mount: 'parked_keepalive' }])).toBe(true)
    expect(
      countSurvivingBackgroundWork([
        { render: 'visible', mount: 'active_in_window' },
        { render: 'background', mount: 'detached_idle' },
        { render: 'visible', mount: 'parked_keepalive' },
      ]),
    ).toBe(2)
  })
})
