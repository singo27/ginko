import { describe, expect, it } from 'vitest'
import { resolveSessionUserAgent, stripClientUserAgentToken, stripElectronToken } from '../src/session/user-agent'

const NATIVE =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.7339.207 Electron/45.3.3 Safari/537.36'
const STRIPPED =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.7339.207 Safari/537.36'
const NATIVE_WITH_GINKO =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Ginko/0.3.0 Chrome/156.0.8078.100 Electron/45.3.3 Safari/537.36'
const STRIPPED_ELECTRON_ONLY =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Ginko/0.3.0 Chrome/156.0.8078.100 Safari/537.36'
const STRIPPED_CHROMIUM_ONLY =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.8078.100 Safari/537.36'

describe('stripElectronToken / stripClientUserAgentToken / resolveSessionUserAgent（0014 A）', () => {
  it('去掉 Electron/<version> 并折叠空白', () => {
    expect(stripElectronToken(NATIVE)).toBe(STRIPPED)
  })

  it('幂等：已剥离的 UA 保持不变', () => {
    expect(stripElectronToken(STRIPPED)).toBe(STRIPPED)
    expect(stripClientUserAgentToken(STRIPPED_CHROMIUM_ONLY)).toBe(STRIPPED_CHROMIUM_ONLY)
  })

  it('空串与仅空白返回空串', () => {
    expect(stripElectronToken('')).toBe('')
    expect(stripElectronToken('   ')).toBe('')
    expect(stripClientUserAgentToken('')).toBe('')
    expect(stripClientUserAgentToken('   ')).toBe('')
  })

  it('显式覆盖优先；空串与空白不算覆盖', () => {
    expect(resolveSessionUserAgent('GinkoTest/1.0', NATIVE)).toBe('GinkoTest/1.0')
    expect(resolveSessionUserAgent('GinkoTest/1.0', NATIVE_WITH_GINKO, { hideClientToken: true })).toBe('GinkoTest/1.0')
    expect(resolveSessionUserAgent(undefined, NATIVE)).toBe(STRIPPED)
    expect(resolveSessionUserAgent('', NATIVE)).toBe(STRIPPED)
    expect(resolveSessionUserAgent('  ', NATIVE)).toBe(STRIPPED)
  })

  it('hideClientToken 关闭时保留 Ginko/，开启时同时剥离 Ginko/、GinkoDev/ 与 @ginko/desktop/', () => {
    expect(resolveSessionUserAgent(undefined, NATIVE_WITH_GINKO)).toBe(STRIPPED_ELECTRON_ONLY)
    expect(resolveSessionUserAgent(undefined, NATIVE_WITH_GINKO, { hideClientToken: false })).toBe(
      STRIPPED_ELECTRON_ONLY,
    )
    expect(resolveSessionUserAgent(undefined, NATIVE_WITH_GINKO, { hideClientToken: true })).toBe(
      STRIPPED_CHROMIUM_ONLY,
    )
    expect(
      stripClientUserAgentToken(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) GinkoDev/0.3.0 Chrome/156.0.8078.100 Electron/45.3.3 Safari/537.36',
      ),
    ).toBe(STRIPPED_CHROMIUM_ONLY)
    expect(
      stripClientUserAgentToken(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) @ginko/desktop/0.1.0 Chrome/156.0.8078.100 Electron/45.3.3 Safari/537.36',
      ),
    ).toBe(STRIPPED_CHROMIUM_ONLY)
  })

  it('折叠 Electron/ 两侧多余空白，且不误删 Chrome/ Safari/', () => {
    expect(stripElectronToken('Mozilla  Electron/45.3.3  Chrome/140.0.7339.207  Safari/537.36')).toBe(
      'Mozilla Chrome/140.0.7339.207 Safari/537.36',
    )
  })

  it('内置 UA 只剩 Electron/ 或客户端标识时返回空串（调用方禁止 setUserAgent）', () => {
    expect(stripElectronToken('Electron/45.3.3')).toBe('')
    expect(resolveSessionUserAgent(undefined, 'Electron/45.3.3')).toBe('')
    expect(stripClientUserAgentToken('Ginko/0.3.0 Electron/45.3.3')).toBe('')
    expect(resolveSessionUserAgent(undefined, 'Ginko/0.3.0 Electron/45.3.3', { hideClientToken: true })).toBe('')
  })
})
