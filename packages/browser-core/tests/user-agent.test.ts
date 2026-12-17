import { describe, expect, it } from 'vitest'
import { resolveSessionUserAgent, stripElectronToken } from '../src/session/user-agent'

const NATIVE =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.7339.207 Electron/45.3.3 Safari/537.36'
const STRIPPED =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.7339.207 Safari/537.36'

describe('stripElectronToken / resolveSessionUserAgent（0014 A）', () => {
  it('去掉 Electron/<version> 并折叠空白', () => {
    expect(stripElectronToken(NATIVE)).toBe(STRIPPED)
  })

  it('幂等：已剥离的 UA 保持不变', () => {
    expect(stripElectronToken(STRIPPED)).toBe(STRIPPED)
  })

  it('空串与仅空白返回空串', () => {
    expect(stripElectronToken('')).toBe('')
    expect(stripElectronToken('   ')).toBe('')
  })

  it('显式覆盖优先；空串与空白不算覆盖', () => {
    expect(resolveSessionUserAgent('GinkoTest/1.0', NATIVE)).toBe('GinkoTest/1.0')
    expect(resolveSessionUserAgent(undefined, NATIVE)).toBe(STRIPPED)
    expect(resolveSessionUserAgent('', NATIVE)).toBe(STRIPPED)
    expect(resolveSessionUserAgent('  ', NATIVE)).toBe(STRIPPED)
  })

  it('折叠 Electron/ 两侧多余空白，且不误删 Chrome/ Safari/', () => {
    expect(stripElectronToken('Mozilla  Electron/45.3.3  Chrome/140.0.7339.207  Safari/537.36')).toBe(
      'Mozilla Chrome/140.0.7339.207 Safari/537.36',
    )
  })

  it('内置 UA 只剩 Electron/ 时返回空串（调用方禁止 setUserAgent）', () => {
    expect(stripElectronToken('Electron/45.3.3')).toBe('')
    expect(resolveSessionUserAgent(undefined, 'Electron/45.3.3')).toBe('')
  })
})
