/** 主题偏好 / 生效主题纯函数单测（默认浅色）。 */
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SHELL_TRANSPARENCY,
  DEFAULT_THEME_PREFERENCE,
  SHELL_TRANSPARENCY_LEVELS,
  isShellTransparency,
  normalizeShellTransparency,
  parseThemePreference,
  resolveEffectiveTheme,
  THEME_CHROME_PALETTE,
  THEME_WINDOW_BACKGROUND,
} from '../src/theme'
import { DEFAULT_DARK_CHROME_PALETTE } from '../src/window-chrome'

describe('壳层主题偏好', () => {
  it('默认浅色，非法值解析为 null 由调用方回退', () => {
    expect(DEFAULT_THEME_PREFERENCE).toBe('light')
    expect(parseThemePreference('system')).toBe('system')
    expect(parseThemePreference('dark')).toBe('dark')
    expect(parseThemePreference('light')).toBe('light')
    expect(parseThemePreference('blue')).toBeNull()
    expect(parseThemePreference(undefined)).toBeNull()
    expect(parseThemePreference(null)).toBeNull()
  })

  it('system 按系统深浅取向解析，显式偏好直接生效', () => {
    expect(resolveEffectiveTheme('system', true)).toBe('dark')
    expect(resolveEffectiveTheme('system', false)).toBe('light')
    expect(resolveEffectiveTheme('dark', false)).toBe('dark')
    expect(resolveEffectiveTheme('light', true)).toBe('light')
  })

  it('原生窗口底色与系统按钮 Overlay 配色随生效主题成对定义', () => {
    expect(THEME_WINDOW_BACKGROUND.dark).toBe('#12141a')
    expect(THEME_WINDOW_BACKGROUND.light).toBe('#e6ebf2')
    expect(THEME_CHROME_PALETTE.dark).toEqual({ color: '#12141a', symbolColor: '#adb5c4' })
    expect(THEME_CHROME_PALETTE.light).toEqual({ color: '#e6ebf2', symbolColor: '#434c5d' })
    expect(DEFAULT_DARK_CHROME_PALETTE).toEqual(THEME_CHROME_PALETTE.dark)
  })

  it('壳层毛玻璃透明度默认低透，严格校验并归一化非法值', () => {
    expect(DEFAULT_SHELL_TRANSPARENCY).toBe('low')
    expect(SHELL_TRANSPARENCY_LEVELS).toEqual(['opaque', 'low', 'medium', 'high'])
    for (const level of SHELL_TRANSPARENCY_LEVELS) {
      expect(isShellTransparency(level)).toBe(true)
      expect(normalizeShellTransparency(level)).toBe(level)
    }
    expect(isShellTransparency('transparent')).toBe(false)
    expect(isShellTransparency(undefined)).toBe(false)
    expect(normalizeShellTransparency('transparent')).toBe('low')
    expect(normalizeShellTransparency(undefined)).toBe('low')
    expect(normalizeShellTransparency(null)).toBe('low')
  })
})
