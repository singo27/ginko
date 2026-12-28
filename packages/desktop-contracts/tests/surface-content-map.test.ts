import { describe, expect, it } from 'vitest'
import { SURFACE_CONTENT_MAP, isSurfaceContentKey, type SurfaceContentKey } from '../src/surface'

describe('SurfaceContentMap', () => {
  it('每个键都有 recipe 与组件名', () => {
    const keys = Object.keys(SURFACE_CONTENT_MAP) as SurfaceContentKey[]
    expect(keys.length).toBeGreaterThan(0)
    for (const key of keys) {
      const entry = SURFACE_CONTENT_MAP[key]
      expect(entry.recipe.length).toBeGreaterThan(0)
      expect(entry.component.length).toBeGreaterThan(0)
      expect(isSurfaceContentKey(key)).toBe(true)
    }
  })

  it('穷尽已知浮层键', () => {
    expect(Object.keys(SURFACE_CONTENT_MAP)).toEqual([
      'decision',
      'http-auth',
      'password-save',
      'password-autofill',
      'omnibox',
      'inbox',
      'find',
      'settings',
      'identity-switcher',
      'identity-editor',
      'identity-exposure',
      'package-install',
      'popover:agent-tabs',
      'popover:bookmarks',
      'popover:bookmark-star',
      'popover:history',
      'popover:downloads',
      'popover:permissions',
      'popover:toolbar-item-menu',
      'popover:bookmark-editor',
    ])
    expect(isSurfaceContentKey('unknown')).toBe(false)
  })
})
