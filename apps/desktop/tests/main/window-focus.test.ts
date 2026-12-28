import { describe, expect, it } from 'vitest'
import {
  createWindowRecord,
  isEscapableEscape,
  syncWindowRecord,
  takesKeyboardFocus,
} from '../../src/main/window-focus'
import { parseWindowContentJson, type SurfaceSpec } from '@ginko/desktop-contracts'

function surface(patch: Partial<SurfaceSpec> & Pick<SurfaceSpec, 'modality' | 'geometry'>): SurfaceSpec {
  return {
    surfaceId: 's1',
    windowId: 'w1',
    slot: 'overlay',
    plane: 'float',
    band: 'float',
    openedAt: 1,
    content: { key: 'inbox' },
    dismissal: { esc: true, outside: 'none', closeButton: false },
    trust: 'trusted',
    restore: 'drop',
    ...patch,
  }
}

describe('window-focus', () => {
  it('模态与 floating 收件箱入键盘栈；anchored 与密码被动浮层默认不抢网页键焦', () => {
    expect(takesKeyboardFocus(surface({ modality: 'window', geometry: { kind: 'full' } }))).toBe(true)
    expect(takesKeyboardFocus(surface({ modality: 'none', geometry: { kind: 'floating' } }))).toBe(true)
    expect(
      takesKeyboardFocus(
        surface({
          modality: 'none',
          geometry: { kind: 'floating' },
          content: { key: 'password-autofill', props: { requestId: 'pwda_1', origin: 'https://a.test', items: [] } },
        }),
      ),
    ).toBe(false)
    expect(
      takesKeyboardFocus(
        surface({
          modality: 'none',
          geometry: { kind: 'floating', dock: 'top-right' },
          content: {
            key: 'password-save',
            props: {
              promptId: 'pwdp_1',
              origin: 'https://a.test',
              username: 'u',
              mode: 'save',
              defaultScope: 'session',
            },
          },
        }),
      ),
    ).toBe(false)
    expect(
      takesKeyboardFocus(
        surface({
          modality: 'none',
          geometry: {
            kind: 'floating',
            origin: { x: 320, y: 88 },
            size: { width: 600, height: 200 },
            allowChromeOverlap: true,
          },
          content: { key: 'omnibox', props: { sessionId: 'ses_1', activeIndex: 0, items: [] } },
        }),
      ),
    ).toBe(false)
    expect(
      takesKeyboardFocus(
        surface({ modality: 'none', geometry: { kind: 'anchored', anchor: { x: 0, y: 0, width: 1, height: 1 } } }),
      ),
    ).toBe(false)
  })

  it('Esc 仅在无修饰、非 IME、keyDown 时路由', () => {
    expect(isEscapableEscape({ type: 'keyDown', key: 'Escape' })).toBe(true)
    expect(isEscapableEscape({ type: 'keyUp', key: 'Escape' })).toBe(false)
    expect(isEscapableEscape({ type: 'keyDown', key: 'Escape', control: true })).toBe(false)
    expect(isEscapableEscape({ type: 'keyDown', key: 'Escape', isComposing: true })).toBe(false)
  })

  it('WindowRecord.generation 跟踪视图重载代次而非 planGeneration 帧计数', () => {
    const state = {
      host: {
        windowId: 'w1',
        isClosed: false,
        window: { isVisible: () => true, getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }) },
        noteLifecycle: () => {},
      },
      sessionId: 'ses_1',
      planGeneration: 42,
      viewGeneration: 2,
      hiddenByClose: false,
      contentRect: { x: 0, y: 48, width: 1200, height: 752 },
      record: createWindowRecord('w1', { x: 0, y: 0, width: 1200, height: 800 }),
    }
    syncWindowRecord(
      {
        windows: new Map(),
        viewBindings: new Map(),
        surfaces: { list: () => [], close: () => null },
        decisions: { get: () => null },
        contentModeOf: () => ({ kind: 'browse' }),
        applyPlan: () => {},
        releaseDecisionOnSurfaceClose: () => {},
      },
      state as never,
    )
    expect(state.record.generation).toBe(2)
  })

  it('parseWindowContentJson：合法视图模式还原，非法或未实现 theatre 回退 browse', () => {
    expect(parseWindowContentJson(JSON.stringify({ kind: 'settings', section: 'pairing' }))).toEqual({
      kind: 'settings',
      section: 'pairing',
    })
    expect(parseWindowContentJson(JSON.stringify({ kind: 'workspace', packageId: 'alpha', panel: 'goods' }))).toEqual({
      kind: 'workspace',
      packageId: 'alpha',
      panel: 'goods',
    })
    expect(parseWindowContentJson(JSON.stringify({ kind: 'theatre', returnTo: 'browse' }))).toEqual({ kind: 'browse' })
    expect(parseWindowContentJson('not-json')).toEqual({ kind: 'browse' })
    expect(parseWindowContentJson(null)).toEqual({ kind: 'browse' })
  })
})
